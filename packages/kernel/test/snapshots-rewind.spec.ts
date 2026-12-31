/**
 * @aether/kernel — rewind-correctness regressions for the snapshot store:
 * tracked-state restores are exact and loud (a restore that cannot reach the
 * target tree's tracked state fails closed naming the paths), unusual file
 * names are handled exactly (no C-quoting misparses), and the diff synthesizer
 * is bounded and never exfiltrates or overloads.
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { GitSnapshotStore } from "../src/snapshots";
import { FILE_READ_MAX_BYTES, FILE_READ_MAX_CHARS } from "../src/tools";
import { KERNEL_TOOLS } from "../src/tools";

function makeStore(): { store: GitSnapshotStore; root: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-snap-rewind-"));
  const store = new GitSnapshotStore({
    workspaceRoot: root,
    gitDir: path.join(root, ".aether", "snapshots.git"),
    ref: "refs/aether/snapshots",
  });
  return { store, root };
}

test("restore removes tracked files with control-character names exactly (no C-quoting misparses)", { skip: process.platform === "win32" && "Windows forbids control characters in file names" }, () => {
  const { store, root } = makeStore();
  try {
    fs.writeFileSync(path.join(root, "ok.txt"), "ok\n", "utf8");
    const s1 = store.snapshot("s1");
    // A COMMITTED file whose name contains a newline: git C-quotes such names
    // in line-based listings (ls-tree without -z); the removal plan must use
    // the EXACT path or the rewind silently leaves the file in place.
    const weird = "we\nird.txt";
    fs.writeFileSync(path.join(root, weird), "reverted\n", "utf8");
    fs.writeFileSync(path.join(root, "later.txt"), "also reverted\n", "utf8");
    store.snapshot("s2");

    const result = store.restore(s1.sha);
    assert.equal(fs.existsSync(path.join(root, weird)), false, "the newline-named tracked file is removed");
    assert.equal(fs.existsSync(path.join(root, "later.txt")), false);
    assert.equal(fs.existsSync(path.join(root, "ok.txt")), true);
    assert.ok(
      result.removedFiles.includes(weird),
      `the removal is reported with the EXACT path (got ${JSON.stringify(result.removedFiles)})`,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("restore leaves never-committed files in place (compat contract for the last-step began-fallback rewind)", () => {
  const { store, root } = makeStore();
  try {
    fs.writeFileSync(path.join(root, "a.txt"), "a\n", "utf8");
    const s1 = store.snapshot("s1");
    // Deliberate documented compat: a mutating tool's post-effect output that
    // was never committed by a later snapshot SURVIVES a rewind. The
    // provenance layer's began-fallback rewind of the last step depends on
    // this; tracked-state exactness (not whole-worktree exactness) is the
    // kernel's contract. See the audit report's cross-package request for
    // sealing the last step's `when.completed` before a rewind.
    fs.writeFileSync(path.join(root, "victim.txt"), "survives\n", "utf8");
    const result = store.restore(s1.sha);
    assert.equal(fs.existsSync(path.join(root, "victim.txt")), true, "never-committed output survives");
    assert.deepEqual(result.removedFiles, [], "nothing tracked was removed");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an untracked escaping symlink survives a rewind as a link; the kernel still refuses to follow it", () => {
  const { store, root } = makeStore();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "aether-outside-"));
  try {
    fs.writeFileSync(path.join(root, "a.txt"), "a\n", "utf8");
    const s1 = store.snapshot("s1");
    fs.writeFileSync(path.join(outside, "secret.txt"), "classified\n", "utf8");
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "leak"));

    store.restore(s1.sha);
    assert.equal(fs.readFileSync(path.join(outside, "secret.txt"), "utf8"), "classified\n", "target untouched");
    assert.deepEqual(fs.readdirSync(outside), ["secret.txt"]);
    // Whether or not the link survived the rewind (never-committed entry),
    // the kernel's tool layer must refuse to follow it out of the workspace.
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

test("REGRESSION: restore fails loudly when the worktree cannot reach the target state", { skip: process.platform === "win32" && "chmod cannot make a folder read-only on Windows" }, () => {
  const { store, root } = makeStore();
  const sub = path.join(root, "sub");
  const chmodBack = (): void => {
    if (fs.existsSync(sub)) fs.chmodSync(sub, 0o755);
  };
  try {
    fs.writeFileSync(path.join(root, "a.txt"), "a\n", "utf8");
    const s0 = store.snapshot("s0");
    fs.mkdirSync(sub);
    fs.writeFileSync(path.join(sub, "x.txt"), "x\n", "utf8");
    const s1 = store.snapshot("s1");

    // Rewind to s0 (sub/x.txt is removed as tracked state), then re-create
    // an EMPTY read-only `sub` and restore s1: git cannot create sub/x.txt
    // inside it. Whichever layer catches it (read-tree hard-fails on create;
    // the planned removal fails on remove; the post-restore status check
    // reports any remaining divergence), the restore must fail LOUDLY naming
    // the path — never silently report success on a half-restored worktree.
    store.restore(s0.sha);
    fs.mkdirSync(sub);
    fs.chmodSync(sub, 0o555);
    let thrown: unknown;
    try {
      store.restore(s1.sha);
    } catch (error) {
      thrown = error;
    } finally {
      chmodBack();
    }
    assert.ok(thrown instanceof Error, "the blocked restore fails loudly, never silently");
    assert.match(thrown.message, /sub\/x\.txt/, `the offending path is named: ${thrown.message}`);
    assert.equal(
      /stale index\.lock/.test(thrown.message),
      false,
      "a permission failure is not mislabeled as a stale lock",
    );

    // Recoverable: once the condition clears, the same restore succeeds.
    store.restore(s1.sha);
    assert.equal(fs.readFileSync(path.join(sub, "x.txt"), "utf8"), "x\n");
  } finally {
    chmodBack();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("REGRESSION: a restore that cannot REMOVE a reverted file fails loudly instead of swallowing the error", { skip: process.platform === "win32" && "chmod cannot make a folder read-only on Windows" }, () => {
  const { store, root } = makeStore();
  try {
    fs.writeFileSync(path.join(root, "a.txt"), "a\n", "utf8");
    const s1 = store.snapshot("s1");
    fs.writeFileSync(path.join(root, "b.txt"), "b\n", "utf8");
    store.snapshot("s2");
    // Pre-fix this exact scenario was a SILENT success: git read-tree only
    // WARNED (unable to unlink, exit 0) and removeWorkspaceFile swallowed the
    // EACCES from fs.rmSync — the restore reported success while b.txt was
    // never removed.
    fs.chmodSync(root, 0o555);
    let thrown: unknown;
    try {
      store.restore(s1.sha);
    } catch (error) {
      thrown = error;
    } finally {
      fs.chmodSync(root, 0o755);
    }
    assert.ok(thrown instanceof Error, "the blocked removal fails the restore");
    assert.match(thrown.message, /could not remove/);
    assert.match(thrown.message, /b\.txt/, "the unremovable path is named");
    assert.equal(
      /stale index\.lock/.test(thrown.message),
      false,
      "a permission failure is not mislabeled as a stale lock",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("REGRESSION: diff synthesizes hunks for untracked files with special characters in their names", { skip: process.platform === "win32" && "Windows forbids control characters in file names" }, () => {
  const { store, root } = makeStore();
  try {
    fs.writeFileSync(path.join(root, "a.txt"), "a\n", "utf8");
    const s1 = store.snapshot("pre");
    // Git C-quotes such names in non--z listings; the untracked-file diff must
    // use the EXACT path, or the new-file hunk silently disappears.
    fs.writeFileSync(path.join(root, "new\nline.txt"), "content\n", "utf8");
    fs.writeFileSync(path.join(root, " sp ace.txt"), "spaced\n", "utf8");
    const diff = store.diff(s1.sha);
    assert.ok(diff.includes("diff --git a/new\nline.txt b/new\nline.txt"), `newline-named hunk present: ${JSON.stringify(diff)}`);
    assert.ok(diff.includes("+content"), "newline-named content present");
    assert.ok(diff.includes("diff --git a/ sp ace.txt b/ sp ace.txt"), "space-named hunk present (leading space preserved)");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("REGRESSION: diff never loads oversized untracked files and truncates huge hunks", () => {
  const { store, root } = makeStore();
  try {
    fs.writeFileSync(path.join(root, "a.txt"), "a\n", "utf8");
    const s1 = store.snapshot("pre");
    // Pre-fix the whole file was read into memory and its full content was
    // pushed into the diff that the provenance layer stores verbatim in the
    // ledger — an unbounded read/write path.
    const hugeMarker = "HUGE_MARKER_START";
    fs.writeFileSync(path.join(root, "huge.bin"), `${hugeMarker}${"x".repeat(FILE_READ_MAX_BYTES)}`, "utf8");
    const longMarker = "LONG_MARKER_START";
    fs.writeFileSync(path.join(root, "long.txt"), `${longMarker}${"y".repeat(FILE_READ_MAX_CHARS + 5000)}`, "utf8");

    const diff = store.diff(s1.sha);
    assert.equal(diff.includes(hugeMarker), false, "the oversized file is skipped, never loaded");
    assert.equal(diff.includes("huge.bin"), false, "no hunk header for the oversized file");
    assert.ok(diff.includes("long.txt"), "the long file still gets a hunk");
    assert.ok(diff.includes("+LONG_MARKER_START"), "the long hunk keeps its head");
    assert.ok(
      diff.length < FILE_READ_MAX_CHARS + 4096,
      `the total diff stays bounded (got ${diff.length} chars)`,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
