/**
 * @aether/kernel — snapshot rewind/fork atomicity under interruption:
 * idempotent restores (a crash between the workspace restore and the ledger
 * append makes the RETRY the only recovery tool), the honest kernel state
 * such an interrupted rewind leaves behind, and clean failure when the
 * snapshot repository itself is corrupted mid-rewind.
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { GitSnapshotStore } from "../src/snapshots";
import { Kernel } from "../src/kernel";
import { defaultConfig } from "@aether/plugin-sdk";

function makeStore(): { store: GitSnapshotStore; root: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-snap-interrupt-"));
  const store = new GitSnapshotStore({
    workspaceRoot: root,
    gitDir: path.join(root, ".aether", "snapshots.git"),
    ref: "refs/aether/snapshots",
  });
  return { store, root };
}

function makeKernel(): { kernel: Kernel; root: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-kernel-interrupt-"));
  const kernel = new Kernel({ workspaceRoot: root, config: defaultConfig(root) });
  return { kernel, root };
}

test("REGRESSION: restore() is idempotent — never-committed output survives a repeated rewind (crash-retry)", () => {
  const { store, root } = makeStore();
  try {
    fs.writeFileSync(path.join(root, "a.txt"), "a\n", "utf8");
    const s1 = store.snapshot("s1");
    // A never-committed output (the documented compat contract: the
    // provenance began-fallback rewind of the LAST step depends on it
    // surviving).
    fs.writeFileSync(path.join(root, "victim.txt"), "survives\n", "utf8");
    store.restore(s1.sha);
    assert.equal(fs.existsSync(path.join(root, "victim.txt")), true, "the first rewind leaves it in place");

    // PRE-FIX: the restore's sealing commit (`add -A`) tracked victim.txt,
    // so a SECOND restore to the same state (the crash-retry path of an
    // interrupted rewind, or simply rewinding again) computed it as "in the
    // latest tree but not in the target" and REMOVED it.
    store.restore(s1.sha);
    assert.equal(
      fs.existsSync(path.join(root, "victim.txt")),
      true,
      "a repeated rewind is idempotent: never-committed output still survives",
    );
    // And tracked-state exactness holds for both rewinds.
    assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "a\n");
    // A third rewind (rewind-then-rewind-again) is equally stable.
    store.restore(s1.sha);
    assert.equal(fs.existsSync(path.join(root, "victim.txt")), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("REGRESSION: the sealed restore commit carries EXACTLY the target tree (no untracked extras tracked)", () => {
  const { store, root } = makeStore();
  try {
    fs.writeFileSync(path.join(root, "a.txt"), "a\n", "utf8");
    const s1 = store.snapshot("s1");
    fs.writeFileSync(path.join(root, "extra.txt"), "untracked\n", "utf8");
    store.restore(s1.sha);
    // The tracking ref's tree must equal the TARGET tree — not target-plus-
    // whatever-was-untracked. readFileAt proves the sealed commit's tree.
    const head = store.latestSha()!;
    assert.equal(store.readFileAt(head, "extra.txt"), null, "the seal tracked no untracked file");
    assert.equal(store.readFileAt(head, "a.txt"), "a\n", "the sealed tree carries the target's tracked state");
    // The worktree still holds the untracked file (deliberate compat)...
    assert.equal(fs.existsSync(path.join(root, "extra.txt")), true);
    // ...and the NEXT SNAPSHOT tracks it, exactly as the pre-rewind design
    // promises (every mutation is preceded by a whole-worktree snapshot).
    const after = store.snapshot("post");
    assert.equal(store.readFileAt(after.sha, "extra.txt"), "untracked\n");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("INTERRUPTION: a rewind crashed after the workspace restore leaves an honest, recoverable kernel state", async () => {
  const { kernel, root } = makeKernel();
  const session = kernel.ledger.beginSession("goal");
  try {
    await kernel.execute({
      tool: "file_write",
      args: { path: "a.txt", content: "one" },
      sessionId: session.sessionId,
    });
    // s2: the pre-snapshot of the SECOND mutation — the tree with a.txt.
    const second = await kernel.execute({
      tool: "file_write",
      args: { path: "b.txt", content: "two" },
      sessionId: session.sessionId,
    });
    const preSha = second.snapshotSha!;
    // s3: the pre-snapshot of the THIRD mutation — the tree with a.txt AND
    // b.txt (b.txt is tracked now, so the interrupted rewind below really
    // removes it; c.txt is never committed and survives by the documented
    // untracked compat contract).
    await kernel.execute({
      tool: "file_write",
      args: { path: "c.txt", content: "three" },
      sessionId: session.sessionId,
    });
    const eventsBefore = kernel.ledger.countEvents();

    // Crash window simulation: the orchestrator-level rewind = restore() +
    // ledger appends. The process died between the workspace restore and the
    // ledger append — the workspace is rolled back, the ledger knows nothing
    // of it. The kernel-level state must be honest and recoverable.
    kernel.snapshots.restore(preSha);
    assert.equal(fs.existsSync(path.join(root, "b.txt")), false, "the tracked revert really happened");
    assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "one", "the target state is restored");
    assert.equal(fs.existsSync(path.join(root, "c.txt")), true, "never-committed output survives (compat contract)");
    assert.equal(kernel.ledger.verify().ok, true, "the ledger stays verifiable (it never lied)");
    assert.equal(kernel.ledger.countEvents(), eventsBefore, "the interrupted rewind appended nothing");

    // Recovery: the re-run rewind (restore + the ledgered effects that
    // follow) works, and the kernel's next mutation snapshots the TRUE
    // post-restore state (its diff/provenance still function).
    kernel.snapshots.restore(preSha);
    const next = await kernel.execute({
      tool: "file_write",
      args: { path: "d.txt", content: "four" },
      sessionId: session.sessionId,
    });
    assert.equal(next.ok, true, "the pipeline works after the interrupted rewind");
    assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "one");
    const health = kernel.health();
    assert.equal(health.ledgerIntegrity.ok, true);
    assert.equal(health.snapshotsReady, true);
  } finally {
    kernel.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CORRUPTED REPO MID-REWIND: a pruned target commit fails cleanly with the ledger healthy", async () => {
  const { kernel, root } = makeKernel();
  const session = kernel.ledger.beginSession("goal");
  try {
    await kernel.execute({
      tool: "file_write",
      args: { path: "a.txt", content: "one" },
      sessionId: session.sessionId,
    });
    await kernel.execute({
      tool: "file_write",
      args: { path: "b.txt", content: "two" },
      sessionId: session.sessionId,
    });
    const healthBefore = kernel.health();
    assert.equal(healthBefore.snapshotsReady, true);

    // Corrupt the object store behind the kernel's back: remove the LATEST
    // commit's loose object. A rewind targeting it must fail CLEANLY (the
    // cat-file existence pre-check), the ledger must stay verifiable, and
    // the dangling ref must read as not-ready.
    const sha = kernel.snapshots.latestSha()!;
    const objectsDir = path.join(root, ".aether", "snapshots.git", "objects");
    const objectFile = path.join(objectsDir, sha.slice(0, 2), sha.slice(2));
    assert.equal(fs.existsSync(objectFile), true, "the loose object exists (no gc packed it)");
    fs.rmSync(objectFile);

    assert.throws(() => kernel.snapshots.restore(sha), /unknown snapshot commit/);
    // STRENGTHENED: the failed rewind must leave the worktree UNTOUCHED (no
    // half-applied revert) — the historical pin checked only the ledger and
    // the ready flag, not the workspace files.
    assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "one", "earlier effects stay intact");
    assert.equal(fs.readFileSync(path.join(root, "b.txt"), "utf8"), "two", "the not-yet-reverted file was never half-removed");
    assert.equal(kernel.ledger.verify().ok, true, "the ledger is healthy after the failed rewind");
    assert.equal(kernel.health().snapshotsReady, false, "the store with the pruned object reads as not ready");
  } finally {
    kernel.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
