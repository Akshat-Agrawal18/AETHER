/**
 * @aether/plugin-sdk — utils tests: hashing, token estimates, ids, and above
 * all the two workspace containment primitives (lexical + physical).
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  estimateTokens,
  errorMessage,
  findDuplicateJsonKey,
  formatTimestamp,
  isReservedPath,
  newEventId,
  newSessionId,
  newTaskId,
  randomId,
  realpathWithin,
  resolveWithin,
  sha256Hex,
  sleep,
  truncateMiddle,
  truncateTail,
} from "../src/utils";

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "aether-utils-"));
}

test("sha256Hex matches known vectors", () => {
  assert.equal(sha256Hex(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.equal(sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(sha256Hex(Buffer.from("abc")), sha256Hex("abc"));
});

test("estimateTokens is deterministic and ~4 chars per token", () => {
  assert.equal(estimateTokens(""), 0);
  assert.equal(estimateTokens("abcd"), 1);
  assert.equal(estimateTokens("abcde"), 2);
  assert.equal(estimateTokens("a".repeat(400)), 100);
});

test("id factories produce prefixed, well-formed identifiers", () => {
  assert.match(newSessionId(), /^sess_[0-9a-f]{12}$/);
  assert.match(newEventId(), /^evt_[0-9a-f]{12}$/);
  assert.match(randomId("worker"), /^worker_[0-9a-f]{12}$/);
  assert.equal(newTaskId(1), "task_01");
  assert.equal(newTaskId(12), "task_12");
});

test("resolveWithin accepts inside paths and rejects escapes", () => {
  const root = tempDir();
  try {
    assert.equal(resolveWithin(root, "index.html"), path.resolve(root, "index.html"));
    assert.equal(resolveWithin(root, "sub/dir/file.txt"), path.resolve(root, "sub/dir/file.txt"));
    assert.equal(resolveWithin(root, "./a/../b.txt"), path.resolve(root, "b.txt"));
    assert.throws(() => resolveWithin(root, "../outside.txt"), /escapes workspace root/);
    assert.throws(() => resolveWithin(root, "sub/../../outside.txt"), /escapes workspace root/);
    assert.throws(() => resolveWithin(root, "/etc/passwd"), /escapes workspace root/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("resolveWithin resolves an absolute path that is already inside the root", () => {
  const root = tempDir();
  try {
    const inside = path.join(root, "src", "app.ts");
    assert.equal(resolveWithin(root, inside), inside);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("realpathWithin resolves ordinary and not-yet-existing paths", () => {
  const root = tempDir();
  try {
    fs.writeFileSync(path.join(root, "exists.txt"), "x", "utf8");
    fs.mkdirSync(path.join(root, "pkg"));
    assert.equal(realpathWithin(root, "exists.txt"), path.join(fs.realpathSync(root), "exists.txt"));
    const fresh = realpathWithin(root, "pkg/new-file.ts");
    assert.equal(fresh, path.join(fs.realpathSync(root), "pkg", "new-file.ts"));
    assert.equal(
      realpathWithin(root, "a/b/c/new.txt"),
      path.join(fs.realpathSync(root), "a/b/c/new.txt"),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("realpathWithin rejects symlinks that escape the workspace", () => {
  const root = tempDir();
  const outside = tempDir();
  try {
    fs.writeFileSync(path.join(outside, "secret.txt"), "classified", "utf8");
    fs.symlinkSync(outside, path.join(root, "link"));
    assert.throws(() => realpathWithin(root, "link/secret.txt"), /escapes workspace root/);
    assert.throws(() => realpathWithin(root, "link"), /escapes workspace root/);
    assert.throws(() => realpathWithin(root, "../x"), /escapes workspace root/);
    fs.mkdirSync(path.join(root, "realdir"));
    fs.symlinkSync(path.join(root, "realdir"), path.join(root, "insidelink"));
    const ok = realpathWithin(root, "insidelink/file.txt");
    assert.ok(ok.startsWith(fs.realpathSync(root)));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("isReservedPath blocks .aether and .git at any depth", () => {
  assert.equal(isReservedPath(".aether"), true);
  assert.equal(isReservedPath(".aether/ledger.db"), true);
  assert.equal(isReservedPath("sub/.git/config"), true);
  assert.equal(isReservedPath(".gitignore"), false);
  assert.equal(isReservedPath("src/app.ts"), false);
});

test("truncation helpers keep head and tail markers", () => {
  assert.equal(truncateTail("abcdef", 10), "abcdef");
  assert.ok(truncateTail("abcdef", 3).startsWith("abc"));
  assert.ok(truncateTail("abcdef", 3).includes("truncated 3 chars"));
  const middle = truncateMiddle("abcdefgh", 4);
  assert.ok(middle.includes("…"));
  assert.ok(middle.includes("truncated 4 chars"));
});

test("errorMessage and sleep behave", async () => {
  assert.equal(errorMessage(new Error("boom")), "boom");
  assert.equal(errorMessage("plain"), "plain");
  assert.ok(new Date(formatTimestamp(0)).toISOString().startsWith("1970-01-01"));
  const started = Date.now();
  await sleep(20);
  assert.ok(Date.now() - started >= 15);
});

// ---------------------------------------------------------------------------
// findDuplicateJsonKey — the shared raw-token duplicate gate both config
// loaders apply (models.config.json and aether.config.json).
// ---------------------------------------------------------------------------

test("findDuplicateJsonKey: clean JSON of any shape has no duplicate", () => {
  assert.equal(findDuplicateJsonKey("{}"), undefined);
  assert.equal(findDuplicateJsonKey("[]"), undefined);
  assert.equal(findDuplicateJsonKey('{"a":1,"b":{"c":[1,2,{"d":null}]}}'), undefined);
  // Same key in DIFFERENT objects is legal.
  assert.equal(findDuplicateJsonKey('{"a":{"x":1},"b":{"x":2}}'), undefined);
  // Escaped quotes inside string VALUES must not confuse the scanner.
  assert.equal(findDuplicateJsonKey('{"a":"b\\"c","b":"c"}'), undefined);
  assert.equal(findDuplicateJsonKey('{"a":"line\\nbreak","b":2}'), undefined);
});

test("findDuplicateJsonKey: duplicate keys at any nesting level are found", () => {
  assert.equal(findDuplicateJsonKey('{"a":1,"a":2}'), "a");
  assert.equal(findDuplicateJsonKey('{"x":{"deep":{"k":1,"k":2}}}'), "k");
  assert.equal(findDuplicateJsonKey('[{"j":1},{"j":2},{"j":3,"j":4}]'), "j");
  // The FIRST duplicate in stream order wins.
  assert.equal(findDuplicateJsonKey('{"a":1,"a":2,"b":3,"b":4}'), "a");
});

test("findDuplicateJsonKey: escape-spelled duplicates collide (decoded comparison)", () => {
  // \u0062 is "b": both spellings decode to the same object member.
  assert.equal(findDuplicateJsonKey('{"\\u0061":1,"a":2}'), "a");
  assert.equal(findDuplicateJsonKey('{"a":1,"\\u0061":2}'), "a");
  // Mixed short escapes resolve too ("\\u0062" == "b" spelled with \u0062).
  assert.equal(findDuplicateJsonKey('{"a\\u0062":1,"ab":2}'), "ab");
  // A surrogate pair \ud83d\ude00 decodes to the 2-code-unit emoji.
  assert.equal(findDuplicateJsonKey('{"\\ud83d\\ude00":1,"\\ud83d\\ude00":2}'), "\ud83d\ude00");
});

test("findDuplicateJsonKey: invalid JSON is not this scanner's error", () => {
  assert.equal(findDuplicateJsonKey('{"a":'), undefined);
  assert.equal(findDuplicateJsonKey('not json at all'), undefined);
  assert.equal(findDuplicateJsonKey('{"a":1,}'), undefined);
});

test("isReservedPath: case and NTFS spellings of reserved areas are reserved", () => {
  for (const spelling of [".GIT/config", ".AeTher/aether.config.json", "sub/.git./x", ".git::$INDEX_ALLOCATION/config"]) {
    assert.equal(isReservedPath(spelling), true, spelling);
  }
  assert.equal(isReservedPath(".github/ci.yml"), false);
  assert.equal(isReservedPath(".gitignore"), false);
});
