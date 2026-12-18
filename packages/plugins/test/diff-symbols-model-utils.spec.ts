/**
 * @aether/plugins — deterministic diff symbol extraction and the shared
 * model-call helpers.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { extractChangedSymbols } from "../src/diff-symbols";
import { oneLine, parseJsonArray, parseJsonObject, truncateLine, withTimeout } from "../src/model-utils";
import { compactToolResult } from "../src/compaction";

test("extractChangedSymbols pulls declarations from added lines only", () => {
  const diff = [
    "diff --git a/app.ts b/app.ts",
    "--- a/app.ts",
    "+++ b/app.ts",
    "@@ -1,3 +1,9 @@",
    " context line",
    "-removed line",
    "+export function buildPage() {",
    "+export const layout = 1;",
    "+class Router {}",
    "+  indented function ignored() {}",
    "+<div class=\"hero\">",
    "+.hero .title {",
    "+export function buildPage() {",
    "+let x = 1;",
  ].join("\n");
  // Order: first-seen, de-duplicated, capped. Indented mid-line declarations
  // are NOT symbols (only column-0 declarations are).
  assert.deepEqual(extractChangedSymbols(diff), [
    "buildPage",
    "layout",
    "Router",
    "div",
    ".hero .title",
    "x",
  ]);
});

test("extractChangedSymbols handles empty and deletion-only diffs", () => {
  assert.deepEqual(extractChangedSymbols(""), []);
  assert.deepEqual(extractChangedSymbols("--- a/x\n+++ b/x\n-old line\n-another"), []);
  // The +++ header itself is never treated as an addition.
  assert.deepEqual(extractChangedSymbols("+++ a/x\n+const a = 1;"), ["a"]);
});

test("withTimeout resolves fast winners and rejects on timeout", async () => {
  assert.equal(await withTimeout(Promise.resolve(42), 1000), 42);
  await assert.rejects(() => withTimeout(new Promise(() => {}), 40), /timed out after 40ms/);
  await assert.rejects(() => withTimeout(Promise.reject(new Error("boom")), 1000), /boom/);
});

test("oneLine and truncateLine collapse model output safely", () => {
  assert.equal(oneLine("a\n b  c\n"), "a b c");
  assert.equal(oneLine(42), "");
  assert.equal(truncateLine("hello world", 8), "hello w…");
  assert.equal(truncateLine("short", 10), "short");
});

test("parseJsonArray and parseJsonObject tolerate surrounding prose and fences", () => {
  assert.deepEqual(parseJsonArray('[{"a":1}]'), [{ a: 1 }]);
  assert.deepEqual(parseJsonArray("Here you go:\n```json\n[1, 2]\n```\nthanks"), [1, 2]);
  assert.equal(parseJsonArray("no array here"), undefined);

  assert.deepEqual(parseJsonObject('{"k":"v"}'), { k: "v" });
  assert.deepEqual(parseJsonObject('sure! {"step_01": "why"} hope it helps'), { step_01: "why" });
  assert.equal(parseJsonObject("not an object"), undefined);
  // The outermost balanced substring is used.
  assert.deepEqual(parseJsonObject('x {"a":{"b":1}} y'), { a: { b: 1 } });
});

test("REGRESSION: compactToolResult keeps middle lines that fit the head+tail budget", () => {
  // 20 lines with keepHead=12/keepTail=12: everything fits, so no line may be
  // silently dropped and no omission marker may appear.
  const fitting = Array.from({ length: 20 }, (_, i) => `line-${i}`).join("\n");
  const compacted = compactToolResult(fitting, 12, 12);
  const body = compacted.split("\n").slice(1); // drop the <<aether:compacted>> header
  assert.equal(body.includes("line-12"), true, "middle line 12 survives");
  assert.equal(body.includes("line-15"), true, "middle line 15 survives");
  assert.equal(body.includes("line-19"), true, "the last line survives");
  assert.equal(compacted.includes("lines omitted"), false, "nothing was omitted");

  // Genuinely oversized content still drops the middle with the marker.
  const oversized = Array.from({ length: 188 }, (_, i) => `line-${i}`).join("\n");
  const compactedBig = compactToolResult(oversized, 12, 12);
  assert.match(compactedBig, /lines=188/);
  assert.match(compactedBig, /164 lines omitted/);
  assert.equal(compactedBig.includes("line-100"), false, "the middle is dropped when oversized");
  assert.equal(compactedBig.split("\n").includes("line-187"), true, "the tail survives");
});
