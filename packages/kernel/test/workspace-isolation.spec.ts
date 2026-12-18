/**
 * @aether/kernel — multi-tenant workspace isolation.
 *
 * Two workspaces booted in one process (the multi-workspace posture a host
 * process may adopt) must be FULLY isolated through the kernel: no tool on
 * one workspace may read, write or execute into the other workspace or its
 * reserved `.aether` state; per-workspace state (ledger DB, snapshot repo,
 * run lock) never overlaps; a session recorded in one ledger is unknown in
 * the other (fail closed, never empty-success); and concurrent interleaved
 * effects on both workspaces leave both ledgers independently verifiable.
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Kernel } from "../src/kernel";
import { GitSnapshotStore } from "../src/snapshots";
import { SqliteLedger } from "../src/ledger";
import { defaultConfig } from "@aether/plugin-sdk";
import { acquireRunLock } from "../src/run-lock";

interface World {
  kernel: Kernel;
  root: string;
}

function makeWorld(prefix: string): World {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const kernel = new Kernel({ workspaceRoot: root, config: defaultConfig(root) });
  return { kernel, root };
}

function makeSiblings(): { parent: string; tenantA: World; tenantB: World } {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "aether-tenants-"));
  const tenantA: World = {
    root: path.join(parent, "tenant-a"),
    kernel: undefined as unknown as Kernel,
  };
  const tenantB: World = {
    root: path.join(parent, "tenant-b"),
    kernel: undefined as unknown as Kernel,
  };
  fs.mkdirSync(tenantA.root, { recursive: true });
  fs.mkdirSync(tenantB.root, { recursive: true });
  tenantA.kernel = new Kernel({ workspaceRoot: tenantA.root, config: defaultConfig(tenantA.root) });
  tenantB.kernel = new Kernel({ workspaceRoot: tenantB.root, config: defaultConfig(tenantB.root) });
  return { parent, tenantA, tenantB };
}

test("no tool on workspace A can reach workspace B or B's reserved state (lexical + physical)", async () => {
  const { parent, tenantA, tenantB } = makeSiblings();
  const sessionA = tenantA.kernel.ledger.beginSession("goal");
  fs.writeFileSync(path.join(tenantB.root, "secret.txt"), "tenant-b-secret");
  try {
    // Lexical escapes through the parent.
    for (const escapePath of [
      "../tenant-b/secret.txt",
      "../../tenant-b/secret.txt",
      path.join(tenantB.root, "secret.txt"), // absolute
    ]) {
      const result = await tenantA.kernel.execute({
        tool: "file_read",
        args: { path: escapePath },
        sessionId: sessionA.sessionId,
      });
      assert.equal(result.ok, false, `file_read must refuse ${escapePath}`);
      assert.ok(!result.output.includes("tenant-b-secret"), "no cross-tenant content leak");
    }
    // A symlink planted in A pointing into B (physical escape).
    fs.symlinkSync(path.join(tenantB.root, "secret.txt"), path.join(tenantA.root, "link.txt"));
    const viaLink = await tenantA.kernel.execute({
      tool: "file_read",
      args: { path: "link.txt" },
      sessionId: sessionA.sessionId,
    });
    assert.equal(viaLink.ok, false, "symlink escape into the sibling workspace is refused");
    assert.ok(!viaLink.output.includes("tenant-b-secret"));

    // Writes into B and into B's .aether are refused as well.
    const writeB = await tenantA.kernel.execute({
      tool: "file_write",
      args: { path: "../tenant-b/planted.txt", content: "x" },
      sessionId: sessionA.sessionId,
    });
    assert.equal(writeB.ok, false);
    const writeBState = await tenantA.kernel.execute({
      tool: "file_write",
      args: { path: "../tenant-b/.aether/ledger.db", content: "x" },
      sessionId: sessionA.sessionId,
    });
    assert.equal(writeBState.ok, false);
    // shell_exec: the CWD is physically contained through the same
    // resolveToolPath choke point — a cwd escape into B is refused. STRENGTH-
    // ENED: `ls` (not `pwd`) is allow-listed, so the refusal actually EXER-
    // CISES the cwd containment check instead of tripping the command
    // allow-list first (the historical spelling passed for the wrong reason).
    // (The command argv itself is the effect-gate's POLICY domain, not the
    // kernel's physical boundary: a shell is arbitrary code execution for
    // the OS user by design. That residual is documented here on purpose.)
    const shellCwd = await tenantA.kernel.execute({
      tool: "shell_exec",
      args: { command: ["ls"], cwd: "../tenant-b" },
      sessionId: sessionA.sessionId,
    });
    assert.equal(shellCwd.ok, false, "shell_exec cwd cannot escape into the sibling workspace");
    assert.equal(shellCwd.meta?.code, "AETHER_PATH_ESCAPE", "the cwd refusal carries the boundary code");

    assert.equal(fs.existsSync(path.join(tenantB.root, "planted.txt")), false, "nothing written into B");
    assert.equal(
      fs.readFileSync(path.join(tenantB.root, "secret.txt"), "utf8"),
      "tenant-b-secret",
      "B is untouched",
    );
  } finally {
    tenantA.kernel.close();
    tenantB.kernel.close();
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test("per-workspace state dirs never overlap: ledger, snapshots, locks", async () => {
  const { parent, tenantA, tenantB } = makeSiblings();
  const sessionA = tenantA.kernel.ledger.beginSession("a");
  const sessionB = tenantB.kernel.ledger.beginSession("b");
  // The snapshot repository is created lazily on the first pre-effect
  // snapshot — run one mutating effect per tenant first.
  await tenantA.kernel.execute({
    tool: "file_write",
    args: { path: "a.txt", content: "a" },
    sessionId: sessionA.sessionId,
  });
  await tenantB.kernel.execute({
    tool: "file_write",
    args: { path: "b.txt", content: "b" },
    sessionId: sessionB.sessionId,
  });
  try {
    const stateA = fs.realpathSync(path.join(tenantA.root, ".aether"));
    const stateB = fs.realpathSync(path.join(tenantB.root, ".aether"));
    assert.notEqual(stateA, stateB);
    assert.ok(fs.statSync(path.join(stateA, "ledger.db")).isFile());
    assert.ok(fs.statSync(path.join(stateB, "ledger.db")).isFile());
    assert.notEqual(
      fs.realpathSync(path.join(stateA, "ledger.db")),
      fs.realpathSync(path.join(stateB, "ledger.db")),
      "distinct ledger databases per workspace",
    );
    assert.ok(fs.statSync(path.join(stateA, "snapshots.git")).isDirectory());
    assert.ok(fs.statSync(path.join(stateB, "snapshots.git")).isDirectory());
    assert.notEqual(
      fs.realpathSync(path.join(stateA, "snapshots.git")),
      fs.realpathSync(path.join(stateB, "snapshots.git")),
      "distinct snapshot repositories per workspace",
    );
    // The run lock is per-workspace: holding A's must not block B's.
    const lockA = acquireRunLock(stateA);
    assert.equal(lockA.held, true);
    const lockB = acquireRunLock(stateB);
    assert.equal(lockB.held, true, "a sibling workspace's run lock is independent");
    lockA.release();
    lockB.release();
  } finally {
    tenantA.kernel.close();
    tenantB.kernel.close();
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test("a session recorded in workspace B is unknown in workspace A (fail closed, never empty-success)", async () => {
  const { parent, tenantA, tenantB } = makeSiblings();
  const sessionB = tenantB.kernel.ledger.beginSession("tenant-b goal");
  await tenantB.kernel.execute({
    tool: "file_write",
    args: { path: "work.txt", content: "b" },
    sessionId: sessionB.sessionId,
  });
  try {
    assert.equal(tenantA.kernel.ledger.getSession(sessionB.sessionId), null, "unknown session in A's ledger");
    assert.deepEqual(
      tenantA.kernel.ledger.listEvents({ sessionId: sessionB.sessionId }),
      [],
      "no event leakage across ledgers",
    );
    // Mutating through A's kernel with B's session id must fail closed, not
    // silently attach B-session history to A's ledger. Read-only probes keep
    // the historical any-label behavior (a foreign label on a read alters
    // nothing) — pinned separately below.
    const cross = await tenantA.kernel.execute({
      tool: "file_write",
      args: { path: "intruder.txt", content: "a" },
      sessionId: sessionB.sessionId,
    });
    assert.equal(cross.ok, false, "mutating under a foreign session id fails closed");
    assert.match(cross.blocked?.reason ?? "", /unknown session/, "deterministic denial wording");
    // Whatever the outcome, nothing may be recorded under B's session in A's
    // ledger, and A's ledger must stay healthy.
    const aEvents = tenantA.kernel.ledger.listEvents({ sessionId: sessionB.sessionId });
    assert.deepEqual(aEvents, [], "cross-tenant session id recorded nothing in A's ledger");
    assert.equal(tenantA.kernel.ledger.verify().ok, true, "A's ledger is still healthy");
    assert.equal(tenantB.kernel.ledger.verify().ok, true, "B's ledger is still healthy");
    void cross;
  } finally {
    tenantA.kernel.close();
    tenantB.kernel.close();
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test("concurrent interleaved effects on two workspaces leave both ledgers independently healthy", async () => {
  const { parent, tenantA, tenantB } = makeSiblings();
  const sessionA = tenantA.kernel.ledger.beginSession("a goal");
  const sessionB = tenantB.kernel.ledger.beginSession("b goal");
  try {
    const writes: Array<Promise<unknown>> = [];
    for (let index = 0; index < 12; index += 1) {
      const tenant = index % 2 === 0 ? tenantA : tenantB;
      const session = index % 2 === 0 ? sessionA : sessionB;
      writes.push(
        tenant.kernel.execute({
          tool: "file_write",
          args: { path: `file-${index}.txt`, content: `content-${index}` },
          sessionId: session.sessionId,
        }),
      );
    }
    await Promise.all(writes);
    for (const [tenant, session, count] of [
      [tenantA, sessionA, 6],
      [tenantB, sessionB, 6],
    ] as const) {
      const events = tenant.kernel.ledger.listEvents({ sessionId: session.sessionId });
      const calls = events.filter((event) => event.kind === "tool_call");
      assert.equal(calls.length, count, "each ledger carries exactly its own effects");
      assert.equal(tenant.kernel.ledger.verify().ok, true, "independently verifiable");
    }
    assert.equal(fs.readdirSync(tenantA.root).filter((entry) => entry.startsWith("file-")).length, 6);
    assert.equal(fs.readdirSync(tenantB.root).filter((entry) => entry.startsWith("file-")).length, 6);
  } finally {
    tenantA.kernel.close();
    tenantB.kernel.close();
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test("a broken snapshot repository fails closed without corrupting the tenant's ledger or workspace", async () => {
  const { kernel, root } = makeWorld("aether-iso-fail-");
  const session = kernel.ledger.beginSession("goal");
  await kernel.execute({
    tool: "file_write",
    args: { path: "first.txt", content: "one" },
    sessionId: session.sessionId,
  });
  try {
    // Corrupt the hidden snapshot repository: the NEXT mutation's
    // pre-effect snapshot must fail, and the kernel must block the effect
    // fail-closed while the ledger stays verifiable and the workspace file
    // is left exactly as it was.
    fs.rmSync(path.join(root, ".aether", "snapshots.git"), { recursive: true, force: true });
    fs.mkdirSync(path.join(root, ".aether", "snapshots.git"), { recursive: true });
    fs.writeFileSync(path.join(root, ".aether", "snapshots.git", "HEAD"), "garbage");
    const blocked = await kernel.execute({
      tool: "file_write",
      args: { path: "second.txt", content: "two" },
      sessionId: session.sessionId,
    });
    assert.equal(blocked.ok, false, "fail closed when the pre-effect snapshot cannot be taken");
    assert.equal(fs.existsSync(path.join(root, "second.txt")), false, "no half-applied effect");
    assert.equal(fs.readFileSync(path.join(root, "first.txt"), "utf8"), "one", "earlier effects intact");
    assert.equal(kernel.ledger.verify().ok, true, "the ledger is still verifiable after the failure");
    const last = kernel.ledger
      .listEvents({ sessionId: session.sessionId })
      .filter((event) => event.kind === "tool_blocked")
      .pop();
    assert.ok(last, "the blocked mutation is audited as tool_blocked");
  } finally {
    kernel.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Enterprise multi-tenant pass: the LEDGER surface, the shell-argv residual,
// and config-level containment of kernel-owned state locations.
// ---------------------------------------------------------------------------

test("LEDGER SURFACE: tenant A's full event export contains nothing from tenant B (and vice versa)", async () => {
  const { parent, tenantA, tenantB } = makeSiblings();
  const B_CONTENT = "tenant-b-content-8f3a91c";
  const B_GOAL = "tenant-b-goal-77c2b1";
  const A_CONTENT = "tenant-a-content-44d9e0";
  try {
    // A REAL session in B, with distinctive file content and a goal marker.
    const sessionB = tenantB.kernel.ledger.beginSession(B_GOAL);
    await tenantB.kernel.execute({
      tool: "file_write",
      args: { path: "work.txt", content: B_CONTENT },
      sessionId: sessionB.sessionId,
    });
    // And a real session in A.
    const sessionA = tenantA.kernel.ledger.beginSession("a goal");
    await tenantA.kernel.execute({
      tool: "file_write",
      args: { path: "work.txt", content: A_CONTENT },
      sessionId: sessionA.sessionId,
    });

    // A's FULL export (no filter): no event mentions B's session id, B's
    // goal marker or B's file content — in any field, in any column.
    const exportA = tenantA.kernel.ledger.listEvents();
    assert.ok(exportA.length > 0, "A's export is non-empty (it has its own session)");
    for (const event of exportA) {
      const blob = `${event.eventId}|${event.sessionId}|${event.payloadJson ?? ""}|${event.argsJson ?? ""}`;
      assert.ok(!blob.includes(sessionB.sessionId), "no B session id in A's export");
      assert.ok(!blob.includes(B_GOAL), "no B goal marker in A's export");
      assert.ok(!blob.includes(B_CONTENT), "no B file content in A's export");
    }
    // At-rest proof: A's raw db bytes carry none of B's material either.
    const dbBytesA = fs.readFileSync(path.join(tenantA.root, ".aether", "ledger.db")).toString("latin1");
    assert.ok(!dbBytesA.includes(B_CONTENT), "no B content in A's raw db bytes");
    assert.ok(!dbBytesA.includes(sessionB.sessionId), "no B session id in A's raw db bytes");

    // The reverse direction holds symmetrically.
    const exportB = tenantB.kernel.ledger.listEvents();
    for (const event of exportB) {
      const blob = `${event.eventId}|${event.sessionId}|${event.payloadJson ?? ""}|${event.argsJson ?? ""}`;
      assert.ok(!blob.includes(A_CONTENT), "no A content in B's export");
    }
    assert.equal(tenantA.kernel.ledger.verify().ok, true);
    assert.equal(tenantB.kernel.ledger.verify().ok, true);
  } finally {
    tenantA.kernel.close();
    tenantB.kernel.close();
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test("SHELL ARGV RESIDUAL (documented behavior): an allow-listed `cat` invoked from A with an ABSOLUTE path into B DOES read B's file", async () => {
  const { parent, tenantA, tenantB } = makeSiblings();
  const B_CONTENT = "tenant-b-classified-9d21f";
  try {
    const sessionA = tenantA.kernel.ledger.beginSession("a goal");
    fs.writeFileSync(path.join(tenantB.root, "classified.txt"), B_CONTENT, "utf8");
    // `cat` is on the default allow-list; argv[1] is an ABSOLUTE path into
    // tenant B. The effect gate's shell policy checks the EXECUTABLE name and
    // URL tokens — argv PATH arguments are the gate's POLICY domain, not the
    // kernel's physical containment choke point (which guards file tools and
    // cwd, and the shell is arbitrary code execution for the OS user by
    // design). This test PINS the actual behavior: the file IS read.
    const result = await tenantA.kernel.execute({
      tool: "shell_exec",
      args: { command: ["cat", path.join(tenantB.root, "classified.txt")] },
      sessionId: sessionA.sessionId,
    });
    assert.equal(result.ok, true, "the allow-listed command ran (documented residual)");
    assert.ok(result.output.includes(B_CONTENT), "the absolute argv path DID reach cat (pinned, not fixed here)");
    // What isolation DOES hold: B's file is not modified by the read...
    assert.equal(fs.readFileSync(path.join(tenantB.root, "classified.txt"), "utf8"), B_CONTENT);
    // ...and the cwd-based escape is still refused (pinned in the first
    // isolation test above): the kernel's physical boundary holds for every
    // channel it actually guards.
    const viaCwd = await tenantA.kernel.execute({
      tool: "shell_exec",
      args: { command: ["ls"], cwd: "../tenant-b" },
      sessionId: sessionA.sessionId,
    });
    assert.equal(viaCwd.ok, false, "shell_exec cwd into B is refused (verified again)");
    assert.equal(viaCwd.meta?.code, "AETHER_PATH_ESCAPE", "the refusal carries the boundary code");
  } finally {
    tenantA.kernel.close();
    tenantB.kernel.close();
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test("SNAPSHOT CONFIG: tenant A's snapshot store cannot be pointed at tenant B's workspace via config (fail closed)", () => {
  const { parent, tenantA, tenantB } = makeSiblings();
  const B_CONTENT = "tenant-b-snapshot-marker";
  try {
    fs.writeFileSync(path.join(tenantB.root, "b.txt"), B_CONTENT, "utf8");
    // An absolute snapshotsGitDir into B's reserved state: Kernel construction
    // fails CLOSED before any git repo is created anywhere.
    assert.throws(
      () =>
        new Kernel({
          workspaceRoot: tenantA.root,
          config: {
            ...defaultConfig(tenantA.root),
            snapshotsGitDir: path.join(tenantB.root, ".aether", "snapshots.git"),
          },
        }),
      /outside the workspace root/,
      "an absolute snapshotsGitDir into a sibling workspace is refused at construction",
    );
    assert.equal(
      fs.existsSync(path.join(tenantB.root, ".aether", "snapshots.git")),
      false,
      "no snapshot repository was created in B",
    );
    // A relative spelling escaping through the parent is refused identically.
    assert.throws(
      () =>
        new GitSnapshotStore({
          workspaceRoot: tenantA.root,
          gitDir: "../../tenant-b/.aether/snapshots.git",
          ref: "refs/aether/snapshots",
        }),
      /outside the workspace root/,
    );
    // The refusal is a typed boundary error with the stable code.
    try {
      new GitSnapshotStore({
        workspaceRoot: tenantA.root,
        gitDir: path.join(tenantB.root, ".aether", "snapshots.git"),
        ref: "refs/aether/snapshots",
      });
      assert.fail("unreachable");
    } catch (error) {
      assert.equal((error as { code?: string }).code, "AETHER_PATH_ESCAPE");
      assert.match((error as Error).message, /snapshotsGitDir/);
    }
    // B's workspace is untouched by every refusal.
    assert.equal(fs.readFileSync(path.join(tenantB.root, "b.txt"), "utf8"), B_CONTENT);
  } finally {
    // Close the kernels makeSiblings() already booted for A/B (their state
    // dirs were created inside their own roots - construction succeeded).
    tenantA.kernel.close();
    tenantB.kernel.close();
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test("STATE CONFIG: tenant A's ledger database cannot be pointed at tenant B via config (fail closed, same class)", () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "aether-tenants-ledger-"));
  const tenantA = path.join(parent, "tenant-a");
  const tenantB = path.join(parent, "tenant-b");
  fs.mkdirSync(tenantA, { recursive: true });
  fs.mkdirSync(tenantB, { recursive: true });
  try {
    assert.throws(
      () =>
        new Kernel({
          workspaceRoot: tenantA,
          config: {
            ...defaultConfig(tenantA),
            ledgerPath: path.join(tenantB, ".aether", "ledger.db"),
          },
        }),
      /outside the workspace root/,
      "an absolute ledgerPath into a sibling workspace is refused at construction",
    );
    assert.equal(
      fs.existsSync(path.join(tenantB, ".aether")),
      false,
      "no state directory (and no ledger database) was created in B",
    );
    // A relative spelling escaping through the parent is refused identically.
    assert.throws(
      () =>
        new SqliteLedger({
          dbPath: "../../tenant-b/.aether/ledger.db",
          workspaceRoot: tenantA,
        }),
      /outside the workspace root/,
    );
    try {
      new SqliteLedger({ dbPath: path.join(tenantB, ".aether", "ledger.db"), workspaceRoot: tenantA });
      assert.fail("unreachable");
    } catch (error) {
      assert.equal((error as { code?: string }).code, "AETHER_PATH_ESCAPE");
    }
    assert.equal(fs.existsSync(path.join(tenantB, ".aether")), false, "still nothing in B");
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test("SYMLINKED STATE DIR: A's `.aether` symlinked into B fails closed at construction (ledger and snapshot store)", () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "aether-tenants-symlink-"));
  const tenantA = path.join(parent, "tenant-a");
  const tenantB = path.join(parent, "tenant-b");
  fs.mkdirSync(tenantA, { recursive: true });
  fs.mkdirSync(path.join(tenantB, ".aether"), { recursive: true });
  fs.symlinkSync(path.join(tenantB, ".aether"), path.join(tenantA, ".aether"));
  try {
    // The ledger constructor resolves the nearest existing ancestor through
    // realpath: A/.aether resolves into B's state dir -> refuse.
    assert.throws(
      () => new Kernel({ workspaceRoot: tenantA, config: defaultConfig(tenantA) }),
      /outside the workspace root via symlink/,
      "a symlinked .aether pointing into the sibling workspace is refused",
    );
    assert.deepEqual(
      fs.readdirSync(path.join(tenantB, ".aether")),
      [],
      "nothing was written into B's state directory",
    );
    // The snapshot store refuses the same spelling independently.
    assert.throws(
      () =>
        new GitSnapshotStore({
          workspaceRoot: tenantA,
          gitDir: path.join(tenantA, ".aether", "snapshots.git"),
          ref: "refs/aether/snapshots",
        }),
      /outside the workspace root via symlink/,
    );
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test("RESTORE CONTAINMENT: A's snapshot restore never deletes or writes outside A's root", async () => {
  const { parent, tenantA, tenantB } = makeSiblings();
  try {
    const sessionA = tenantA.kernel.ledger.beginSession("a goal");
    await tenantA.kernel.execute({
      tool: "file_write",
      args: { path: "a.txt", content: "one" },
      sessionId: sessionA.sessionId,
    });
    const second = await tenantA.kernel.execute({
      tool: "file_write",
      args: { path: "b.txt", content: "two" },
      sessionId: sessionA.sessionId,
    });
    const preSha = second.snapshotSha!;
    // An escaping symlink is COMMITTED into A's tracked tree (snapshot's
    // `git add -A` follows links as blobs, never their targets)...
    fs.writeFileSync(path.join(tenantB.root, "victim.txt"), "tenant-b-victim-intact", "utf8");
    fs.symlinkSync(path.join(tenantB.root, "victim.txt"), path.join(tenantA.root, "esc"));
    await tenantA.kernel.execute({
      tool: "file_write",
      args: { path: "c.txt", content: "three" },
      sessionId: sessionA.sessionId,
    });

    // ...and rewinding to the earlier snapshot never touches anything OUTSIDE
    // A. `esc` (in the latest tracked tree, not in the target) is removed by
    // git's own worktree update — by UNLINKING the link, never by following
    // it: B's victim file is untouched either way.
    const restore = tenantA.kernel.snapshots.restore(preSha);
    assert.ok(Array.isArray(restore.removedFiles) && restore.removedFiles.includes("esc"), "esc was in the removal plan");
    assert.equal(fs.readFileSync(path.join(tenantB.root, "victim.txt"), "utf8"), "tenant-b-victim-intact", "B's file was never deleted or written through the link");
    assert.equal(fs.existsSync(path.join(tenantA.root, "b.txt")), false, "the tracked revert really happened in A");
    assert.equal(fs.readFileSync(path.join(tenantA.root, "a.txt"), "utf8"), "one", "the target state is restored in A");
    assert.equal(tenantA.kernel.ledger.verify().ok, true, "A's ledger stays healthy");
    assert.equal(fs.readdirSync(path.join(tenantB.root)).filter((name) => name === "victim.txt").length, 1, "B holds exactly its own files");
  } finally {
    tenantA.kernel.close();
    tenantB.kernel.close();
    fs.rmSync(parent, { recursive: true, force: true });
  }
});
