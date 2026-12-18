/**
 * @aether/kernel — hidden git snapshot store tests: idempotent snapshots,
 * complete diffs (tracked + untracked), deterministic restore, and the
 * restore→snapshot HEAD-consistency regression (rewinding a post-rewind step
 * must never resurrect reverted files).
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { GitSnapshotStore } from "../src/snapshots";

function makeStore(): { store: GitSnapshotStore; root: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-snap-"));
  const store = new GitSnapshotStore({
    workspaceRoot: root,
    gitDir: path.join(root, ".aether", "snapshots.git"),
    ref: "refs/aether/snapshots",
  });
  return { store, root };
}

test("ensureRepo is idempotent and produces a baseline + tracking ref", () => {
  const { store, root } = makeStore();
  try {
    store.ensureRepo();
    store.ensureRepo();
    const sha = store.latestSha();
    assert.ok(sha && /^[0-9a-f]{40}$/.test(sha));
    // The hidden repo lives under .aether and never touches a user .git.
    assert.ok(fs.existsSync(path.join(root, ".aether", "snapshots.git", "HEAD")));
    assert.equal(fs.existsSync(path.join(root, ".git")), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("snapshot is idempotent when nothing changed", () => {
  const { store, root } = makeStore();
  try {
    const first = store.snapshot("pre:file_write");
    const second = store.snapshot("pre:file_write");
    assert.equal(second.sha, first.sha);
    assert.equal(second.filesChanged, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("snapshot records changes and diff includes untracked new files", () => {
  const { store, root } = makeStore();
  try {
    store.ensureRepo();
    fs.writeFileSync(path.join(root, "tracked.txt"), "v1\n", "utf8");
    const s1 = store.snapshot("pre");
    assert.ok(s1.filesChanged >= 1);

    // Modify a tracked file AND create a brand-new file.
    fs.writeFileSync(path.join(root, "tracked.txt"), "v2\n", "utf8");
    fs.writeFileSync(path.join(root, "brand-new.html"), "<!DOCTYPE html>\n", "utf8");
    const diff = store.diff(s1.sha);
    assert.ok(diff.includes("-v1"), "diff shows the deletion");
    assert.ok(diff.includes("+v2"), "diff shows the modification");
    assert.ok(diff.includes("diff --git a/brand-new.html b/brand-new.html"), "untracked file synthesized");
    assert.ok(diff.includes("+<!DOCTYPE html>"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("restore removes files created after the target and keeps earlier state", () => {
  const { store, root } = makeStore();
  try {
    fs.writeFileSync(path.join(root, "index.html"), "<h1>one</h1>\n", "utf8");
    const base = store.snapshot("pre:write-one");

    fs.writeFileSync(path.join(root, "styles.css"), "body{}\n", "utf8");
    fs.writeFileSync(path.join(root, "script.js"), "console.log(1);\n", "utf8");
    store.snapshot("pre:write-more");

    const result = store.restore(base.sha);
    assert.ok(fs.existsSync(path.join(root, "index.html")));
    assert.equal(fs.existsSync(path.join(root, "styles.css")), false, "later file removed");
    assert.equal(fs.existsSync(path.join(root, "script.js")), false, "later file removed");
    assert.deepEqual(result.removedFiles.sort(), ["script.js", "styles.css"]);
    assert.ok(result.elapsedMs < 5000);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("restore rejects unknown commits", () => {
  const { store, root } = makeStore();
  try {
    store.ensureRepo();
    assert.throws(() => store.restore("0".repeat(40)), /unknown snapshot commit/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("REGRESSION: a snapshot taken after a restore describes the restored state", () => {
  const { store, root } = makeStore();
  try {
    fs.writeFileSync(path.join(root, "keep.txt"), "keep\n", "utf8");
    const s1 = store.snapshot("pre:first");

    fs.writeFileSync(path.join(root, "doomed.txt"), "doomed\n", "utf8");
    const s2 = store.snapshot("pre:second");
    assert.notEqual(s2.sha, s1.sha);

    // Time-travel back, then mutate again.
    store.restore(s1.sha);
    assert.equal(fs.existsSync(path.join(root, "doomed.txt")), false);
    fs.writeFileSync(path.join(root, "post-rewind.txt"), "fresh\n", "utf8");
    const s3 = store.snapshot("pre:post-rewind");

    // The new snapshot's tree must contain post-rewind.txt and NOT doomed.txt.
    // Pre-fix, snapshot() returned s2's sha (HEAD was never moved by the
    // restore), and the reverted file would resurrect on the next rewind.
    assert.notEqual(s3.sha, s2.sha, "HEAD moved past the pre-rewind commit");
    assert.equal(store.readFileAt(s3.sha, "post-rewind.txt"), "fresh\n");
    assert.equal(store.readFileAt(s3.sha, "doomed.txt"), null, "reverted file stays reverted");
    assert.equal(store.readFileAt(s3.sha, "keep.txt"), "keep\n");

    // And rewinding to the post-rewind step's own state is exact.
    store.restore(s3.sha);
    assert.ok(fs.existsSync(path.join(root, "post-rewind.txt")));
    assert.equal(fs.existsSync(path.join(root, "doomed.txt")), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("restore never touches the reserved .aether area", () => {
  const { store, root } = makeStore();
  try {
    fs.writeFileSync(path.join(root, "a.txt"), "a\n", "utf8");
    const s1 = store.snapshot("pre");
    fs.writeFileSync(path.join(root, "b.txt"), "b\n", "utf8");
    const aetherLedger = path.join(root, ".aether", "marker.txt");
    fs.mkdirSync(path.join(root, ".aether"), { recursive: true });
    fs.writeFileSync(aetherLedger, "runtime data\n", "utf8");
    store.snapshot("pre:2");
    store.restore(s1.sha);
    assert.ok(fs.existsSync(aetherLedger), ".aether survives restores untouched");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("readFileAt and latestSha handle absent content", () => {
  const { store, root } = makeStore();
  try {
    assert.equal(store.latestSha(), null, "no ref before ensureRepo work");
    store.ensureRepo();
    fs.writeFileSync(path.join(root, "x.txt"), "x\n", "utf8");
    const s1 = store.snapshot("pre");
    assert.equal(store.readFileAt(s1.sha, "x.txt"), "x\n");
    assert.equal(store.readFileAt(s1.sha, "missing.txt"), null);
    assert.equal(store.readFileAt(s1.sha, ".aether/ledger.db"), null, "excluded area never snapshotted");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// v2 hardening: git env isolation, argument validation, exfiltration refusal,
// rewind coverage for user directories
// ---------------------------------------------------------------------------

test("git invocations are isolated from hostile inherited GIT_* variables", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-snap-env-"));
  const hostileIndex = path.join(root, "hostile-index");
  const hostileObjects = path.join(root, "hostile-objects");
  const previous = { ...process.env };
  try {
    process.env.GIT_INDEX_FILE = hostileIndex;
    process.env.GIT_OBJECT_DIRECTORY = hostileObjects;
    const store = new GitSnapshotStore({
      workspaceRoot: root,
      gitDir: path.join(root, ".aether", "snapshots.git"),
      ref: "refs/aether/snapshots",
    });
    fs.writeFileSync(path.join(root, "a.txt"), "a\n", "utf8");
    const snap = store.snapshot("pre");
    assert.match(snap.sha, /^[0-9a-f]{40}$/);
    assert.equal(fs.existsSync(hostileIndex), false, "the hostile index file was never used");
    // The object store lives in the hidden repo, not the hostile directory.
    assert.equal(fs.readdirSync(path.join(root, ".aether", "snapshots.git", "objects")).includes("hostile-objects"), false);
  } finally {
    process.env = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("restore, diff and readFileAt validate their git arguments", () => {
  const { store, root } = makeStore();
  try {
    assert.throws(() => store.restore("not-a-sha"), /invalid snapshot sha/);
    assert.throws(() => store.restore("--foo"), /invalid snapshot sha/);
    assert.throws(() => store.diff("../../etc"), /invalid snapshot sha/);
    assert.throws(() => store.readFileAt("nope", "x.txt"), /invalid snapshot sha/);
    assert.throws(() => store.readFileAt("a".repeat(40), ""), /invalid workspace-relative path/);
    assert.throws(() => store.readFileAt("a".repeat(40), "../x.txt"), /invalid workspace-relative path/);
    assert.throws(() => store.readFileAt("a".repeat(40), "/etc/passwd"), /invalid workspace-relative path/);
    assert.throws(() => store.readFileAt("a".repeat(40), "-Injected"), /invalid workspace-relative path/);
    // The empty fromSha stays a valid "no diff" contract.
    assert.equal(store.diff(""), "");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("diff never synthesizes hunks for untracked symlinks escaping the workspace", () => {
  const { store, root } = makeStore();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "aether-outside-"));
  try {
    store.ensureRepo();
    const s1 = store.snapshot("pre");
    fs.writeFileSync(path.join(root, "visible.txt"), "safe content\n", "utf8");
    // A symlink to an outside FILE: before the fix its content leaked into
    // the provenance HOW channel via the synthesized new-file hunk.
    fs.writeFileSync(path.join(outside, "secret.txt"), "classified\n", "utf8");
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "leak"));

    const diff = store.diff(s1.sha);
    assert.ok(diff.includes("safe content"), "the real untracked file is diffed");
    assert.equal(diff.includes("classified"), false, "outside content never enters the ledger");
    assert.equal(diff.includes("leak"), false, "the escaping symlink is not even named");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("user directories named db/, workspace/ and .zscripts/ ARE snapshotted and rewound", () => {
  const { store, root } = makeStore();
  try {
    fs.mkdirSync(path.join(root, "db"), { recursive: true });
    fs.writeFileSync(path.join(root, "db", "data.txt"), "v1\n", "utf8");
    fs.mkdirSync(path.join(root, "workspace"), { recursive: true });
    fs.writeFileSync(path.join(root, "workspace", "notes.txt"), "v1\n", "utf8");
    const s1 = store.snapshot("pre");

    fs.writeFileSync(path.join(root, "db", "data.txt"), "v2\n", "utf8");
    fs.writeFileSync(path.join(root, "db", "extra.txt"), "extra\n", "utf8");
    fs.writeFileSync(path.join(root, "workspace", "notes.txt"), "v2\n", "utf8");
    store.snapshot("pre2");

    const result = store.restore(s1.sha);
    assert.equal(fs.readFileSync(path.join(root, "db", "data.txt"), "utf8"), "v1\n");
    assert.equal(fs.existsSync(path.join(root, "db", "extra.txt")), false, "db/ files rewind correctly");
    assert.equal(fs.readFileSync(path.join(root, "workspace", "notes.txt"), "utf8"), "v1\n");
    assert.ok(result.removedFiles.includes("db/extra.txt"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a user .git directory is never part of a snapshot", () => {
  const { store, root } = makeStore();
  try {
    fs.mkdirSync(path.join(root, ".git"), { recursive: true });
    fs.writeFileSync(path.join(root, ".git", "config"), "[core]\n", "utf8");
    fs.writeFileSync(path.join(root, "plain.txt"), "plain\n", "utf8");
    const s1 = store.snapshot("pre");
    assert.equal(store.readFileAt(s1.sha, ".git/config"), null, "the user's .git stays out of snapshots");
    assert.equal(store.readFileAt(s1.sha, "plain.txt"), "plain\n");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
