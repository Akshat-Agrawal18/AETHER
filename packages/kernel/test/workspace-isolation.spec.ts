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
    // resolveToolPath choke point — a cwd escape into B is refused. (The
    // command argv itself is the effect-gate's POLICY domain, not the
    // kernel's physical boundary: a shell is arbitrary code execution for
    // the OS user by design. That residual is documented here on purpose.)
    const shellCwd = await tenantA.kernel.execute({
      tool: "shell_exec",
      args: { command: ["pwd"], cwd: "../tenant-b" },
      sessionId: sessionA.sessionId,
    });
    assert.equal(shellCwd.ok, false, "shell_exec cwd cannot escape into the sibling workspace");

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
