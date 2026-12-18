/**
 * @aether/kernel — forensic audit regressions for the snapshot store: the
 * untracked-file diff synthesizer must not exfiltrate a path swapped to an
 * escaping symlink AFTER the containment check (TOCTOU), and the tracking
 * ref must never be parseable as a git option (config-driven injection).
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire } from "node:module";
import { GitSnapshotStore } from "../src/snapshots";

function makeStore(): { store: GitSnapshotStore; root: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-snap-forensic-"));
  const store = new GitSnapshotStore({
    workspaceRoot: root,
    gitDir: path.join(root, ".aether", "snapshots.git"),
    ref: "refs/aether/snapshots",
  });
  return { store, root };
}

/**
 * Runs `body` while `fs.realpathSync` (the REAL node:fs module object, which
 * is what the kernel source reads) swaps `target` for a symlink to `victim`
 * right after the `swapOnCall`-th resolution of `target` — i.e. AFTER the
 * containment check has already cleared the path.
 */
function withSwapAfterResolve(target: string, victim: string, swapOnCall: number, body: () => void): void {
  const realFs = createRequire(import.meta.url)("node:fs") as typeof fs;
  const realRealpath = realFs.realpathSync;
  let targetCalls = 0;
  realFs.realpathSync = ((probe: fs.PathLike) => {
    const result = realRealpath(probe);
    if (path.resolve(String(probe)) === target) {
      targetCalls += 1;
      if (targetCalls === swapOnCall) {
        fs.rmSync(target, { force: true });
        fs.symlinkSync(victim, target);
      }
    }
    return result;
  }) as typeof fs.realpathSync;
  try {
    body();
  } finally {
    realFs.realpathSync = realRealpath;
  }
}

test("REGRESSION (TOCTOU): diff never exfiltrates an untracked file swapped to an escaping symlink", () => {
  const { store, root } = makeStore();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "aether-outside-"));
  try {
    fs.writeFileSync(path.join(root, "base.txt"), "base\n", "utf8");
    const s1 = store.snapshot("pre");
    fs.writeFileSync(path.join(root, "untracked.txt"), "safe\n", "utf8");
    const victim = path.join(outside, "secret.txt");
    fs.writeFileSync(victim, "CLASSIFIED-LEAK", "utf8");
    const target = path.join(fs.realpathSync(root), "untracked.txt");

    // diff() resolves the untracked path through the containment choke point
    // and then reads it: pre-fix, the read (fs.readFileSync, no O_NOFOLLOW)
    // followed a symlink swapped in right after the resolution and the
    // outside content entered the ledger's provenance HOW channel.
    withSwapAfterResolve(target, victim, 1, () => {
      const diff = store.diff(s1.sha);
      assert.equal(
        diff.includes("CLASSIFIED-LEAK"),
        false,
        "outside content must never be synthesized into a diff hunk",
      );
    });
    assert.equal(fs.readFileSync(victim, "utf8"), "CLASSIFIED-LEAK", "the victim is untouched");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("REGRESSION: the tracking ref is validated — no git option injection via config", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-snap-ref-"));
  try {
    const gitDir = path.join(root, ".aether", "snapshots.git");
    for (const hostile of [
      "-d", // git would parse this as update-ref's delete option
      "refs/../../evil", // traversal inside the ref name
      "refs evil", // whitespace
      "refs/x\u0000y", // NUL byte
      "refs/evil.lock", // lockfile collision
      "HEAD.lock",
      "", // empty
    ]) {
      assert.throws(
        () => new GitSnapshotStore({ workspaceRoot: root, gitDir, ref: hostile }),
        /invalid snapshots ref/,
        `ref ${JSON.stringify(hostile)} must be rejected at construction`,
      );
    }
    // The documented default ref still constructs and works end to end.
    const store = new GitSnapshotStore({ workspaceRoot: root, gitDir, ref: "refs/aether/snapshots" });
    fs.writeFileSync(path.join(root, "a.txt"), "a\n", "utf8");
    const snap = store.snapshot("pre");
    assert.match(snap.sha, /^[0-9a-f]{40}$/);
    assert.equal(store.latestSha(), snap.sha);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
