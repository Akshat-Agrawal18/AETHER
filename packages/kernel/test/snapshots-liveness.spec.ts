/**
 * @aether/kernel — snapshot-store liveness and lifetime tests: git invocation
 * timeouts (a hung git must never deadlock the synchronous kernel), precise
 * stale-lock errors, and garbage collection that never deletes snapshots the
 * ledger still references.
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { GitSnapshotStore } from "../src/snapshots";
import { KERNEL_TOOLS } from "../src/tools";

function makeStore(): { store: GitSnapshotStore; root: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-snap-live-"));
  const store = new GitSnapshotStore({
    workspaceRoot: root,
    gitDir: path.join(root, ".aether", "snapshots.git"),
    ref: "refs/aether/snapshots",
  });
  return { store, root };
}

test("git invocations time out instead of deadlocking the kernel", { skip: process.platform === "win32" && "the fake git is a shell script" }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-snap-timeout-"));
  const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), "aether-git-shim-"));
  const previousPath = process.env.PATH;
  try {
    // A hostile/hanging `git` on PATH (network fs hang, locked object store...).
    fs.writeFileSync(path.join(shimDir, "git"), "#!/bin/sh\nexec /bin/sleep 30\n");
    fs.chmodSync(path.join(shimDir, "git"), 0o755);
    process.env.PATH = `${shimDir}${path.delimiter}${previousPath ?? ""}`;
    const store = new GitSnapshotStore({
      workspaceRoot: root,
      gitDir: path.join(root, ".aether", "snapshots.git"),
      ref: "refs/aether/snapshots",
      gitTimeoutMs: 400,
    });
    fs.writeFileSync(path.join(root, "a.txt"), "a\n", "utf8");
    const startedAt = Date.now();
    assert.throws(() => store.snapshot("pre"), /timed out after 400ms/);
    assert.ok(Date.now() - startedAt < 5000, "the kernel did not hang for the full sleep");
  } finally {
    if (previousPath !== undefined) process.env.PATH = previousPath;
    else delete process.env.PATH;
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(shimDir, { recursive: true, force: true });
  }
});

test("a stale index.lock surfaces a precise, actionable error", () => {
  const { store, root } = makeStore();
  try {
    store.ensureRepo();
    const lockPath = path.join(root, ".aether", "snapshots.git", "index.lock");
    fs.writeFileSync(lockPath, "stale lock left by a killed git process");
    let thrown: unknown;
    try {
      store.snapshot("pre:blocked");
    } catch (error) {
      thrown = error;
    }
    assert.ok(thrown instanceof Error, "snapshot fails while the lock is held");
    assert.match(thrown.message, /index\.lock/);
    // The failure must be actionable: name the lock AND say what to do.
    assert.match(thrown.message, /stale index\.lock.*may need manual removal/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("gc() compacts the object store but never deletes ledger-referenced snapshots", () => {
  const { store, root } = makeStore();
  const ledgerReferenced: string[] = [];
  try {
    fs.writeFileSync(path.join(root, "v1.txt"), "v1\n", "utf8");
    ledgerReferenced.push(store.snapshot("pre:one").sha);
    fs.writeFileSync(path.join(root, "v2.txt"), "v2\n", "utf8");
    ledgerReferenced.push(store.snapshot("pre:two").sha);
    // A restore moves the ref forward; older commits stay reachable ancestors.
    store.restore(ledgerReferenced[0]);
    fs.writeFileSync(path.join(root, "v3.txt"), "v3\n", "utf8");
    ledgerReferenced.push(store.snapshot("pre:three").sha);

    store.gc();

    for (const sha of ledgerReferenced) {
      assert.notEqual(
        store.readFileAt(sha, "v1.txt"),
        null,
        `ledger-referenced snapshot ${sha} must survive gc`,
      );
    }
    // The store stays fully functional after compaction.
    fs.writeFileSync(path.join(root, "v4.txt"), "v4\n", "utf8");
    const post = store.snapshot("pre:four");
    ledgerReferenced.push(post.sha);
    assert.equal(store.verifyCommits(ledgerReferenced).ok, true, "every recorded commit exists");
    const bogus = store.verifyCommits(["f".repeat(40)]);
    assert.equal(bogus.ok, false);
    assert.deepEqual(bogus.missing, ["f".repeat(40)]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("verifyCommits pinpoints missing snapshots precisely", () => {
  const { store, root } = makeStore();
  try {
    fs.writeFileSync(path.join(root, "a.txt"), "a\n", "utf8");
    const sha = store.snapshot("pre").sha;
    assert.deepEqual(store.verifyCommits([sha]), { ok: true, missing: [] });
    const broken = store.verifyCommits([sha, "e".repeat(40)]);
    assert.equal(broken.ok, false);
    assert.deepEqual(broken.missing, ["e".repeat(40)]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("restore with a symlink in the snapshot never writes or deletes outside the workspace", () => {
  const { store, root } = makeStore();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "aether-outside-"));
  try {
    fs.writeFileSync(path.join(root, "a.txt"), "a\n", "utf8");
    const s1 = store.snapshot("pre");
    // A snapshot whose tree CONTAINS a symlink pointing outside the workspace
    // (git add -A commits the link itself, not the target content).
    fs.writeFileSync(path.join(outside, "secret.txt"), "classified\n", "utf8");
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "leak"));
    fs.writeFileSync(path.join(root, "c.txt"), "c\n", "utf8");
    store.snapshot("pre:with-leak");

    store.restore(s1.sha);
    // Nothing outside was created, deleted or modified by the restore.
    assert.deepEqual(fs.readdirSync(outside), ["secret.txt"]);
    assert.equal(fs.readFileSync(path.join(outside, "secret.txt"), "utf8"), "classified\n");
    assert.equal(fs.existsSync(path.join(root, "c.txt")), false, "post-s1 file removed");
    assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "a\n");
    // If the symlink survived the rewind (its removal is skipped fail-closed),
    // the kernel's tool layer still refuses to follow it out.
    if (fs.existsSync(path.join(root, "leak"))) {
      assert.throws(
        () => KERNEL_TOOLS.file_read({ path: "leak" }, { workspaceRoot: root, env: {} }),
        /escapes workspace root/,
      );
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("a mid-restore git failure reports precisely and the workspace stays recoverable", { skip: process.platform === "win32" && "chmod cannot make a folder read-only on Windows" }, () => {
  const { store, root } = makeStore();
  try {
    fs.writeFileSync(path.join(root, "a.txt"), "a\n", "utf8");
    const s1 = store.snapshot("pre");
    fs.writeFileSync(path.join(root, "b.txt"), "b\n", "utf8");
    store.snapshot("pre:2");

    // Simulate a git write failure: the workspace (and the hidden GIT_DIR
    // inside it) becomes unwritable, so read-tree cannot remove b.txt (it
    // only WARNS, exit 0) and the kernel's own removal pass hits EACCES.
    fs.chmodSync(root, 0o555);
    let thrown: unknown;
    try {
      store.restore(s1.sha);
    } catch (error) {
      thrown = error;
    } finally {
      fs.chmodSync(root, 0o755);
    }
    assert.ok(thrown instanceof Error, "the restore fails loudly, never silently");
    assert.match(thrown.message, /could not remove.*b\.txt/, `the precise cause and path are named: ${thrown.message}`);
    assert.equal(
      /stale index\.lock/.test(thrown.message),
      false,
      "a permission failure is not mislabeled as a stale lock",
    );

    // Recoverable: once the condition clears, the exact same rewind succeeds.
    store.restore(s1.sha);
    assert.equal(fs.existsSync(path.join(root, "b.txt")), false);
    assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "a\n");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
