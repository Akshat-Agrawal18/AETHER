/**
 * @aether/orchestrator — structural router capability registry and tolerant
 * JSON parsing tests.
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_WORKER_TOOLS,
  PlanError,
  ROUTER_TOOL_NAMES,
  ROUTER_TOOLS,
  normalizePlan,
  parseStructuredToolCall,
  parseToolArguments,
  projectSubtask,
  toolResultMessage,
  toolTarget,
} from "../src/router-tools";
import { WORKER_TOOL_SCHEMAS } from "@aether/plugin-sdk";

test("the router capability registry contains ONLY planning tools", () => {
  assert.deepEqual(ROUTER_TOOL_NAMES, ["plan_task", "dispatch_worker", "finalize"]);
  const workerToolNames = new Set(WORKER_TOOL_SCHEMAS.map((tool) => tool.function.name));
  for (const name of ROUTER_TOOL_NAMES) {
    assert.equal(workerToolNames.has(name), false, `router must not hold worker tool "${name}"`);
  }
});

test("normalizePlan validates, assigns ids, filters tools and target files", () => {
  // Non-object entries fail the whole plan (strict: the router must re-plan).
  assert.throws(() => normalizePlan(["not an object"]), /must be an object with a "goal" string/);

  const plan = normalizePlan([
    { goal: "write the html", targetFiles: ["index.html", "", 42], tools: ["file_write", "teleport"] },
    { id: "custom", goal: "  style it  " },
  ]);
  assert.equal(plan.length, 2);
  assert.equal(plan[0].id, "task_01");
  assert.equal(plan[0].goal, "write the html");
  assert.deepEqual(plan[0].targetFiles, ["index.html"]);
  assert.deepEqual(plan[0].tools, ["file_write"], "unknown tools filtered");
  assert.equal(plan[1].id, "custom");
  assert.deepEqual(plan[1].tools, [...DEFAULT_WORKER_TOOLS]);
});

test("normalizePlan rejects unusable plans with PlanError", () => {
  assert.throws(() => normalizePlan("nope"), PlanError);
  assert.throws(() => normalizePlan([]), PlanError);
  assert.throws(() => normalizePlan([{ goal: "   " }]), PlanError);
  assert.throws(() => normalizePlan([{ goal: "ok" }, { goal: "" }]), PlanError);
});

test("REGRESSION: normalizePlan rejects duplicate subtask ids (no silent subtask loss)", () => {
  // Explicit duplicate ids: the engine's subtask map would silently REPLACE
  // the first subtask, losing its goal without any signal.
  assert.throws(
    () =>
      normalizePlan([
        { id: "task_01", goal: "first" },
        { id: "task_01", goal: "second" },
      ]),
    (error: Error) => {
      assert.ok(error instanceof PlanError);
      assert.match(error.message, /reuses id "task_01"/);
      return true;
    },
  );
  // Auto-assigned ids must not collide with explicit ids either.
  assert.throws(
    () =>
      normalizePlan([
        { id: "task_02", goal: "first" },
        { goal: "auto id becomes task_02" },
      ]),
    /reuses id "task_02"/,
  );
  // Distinct ids (explicit or auto) still pass.
  const plan = normalizePlan([
    { id: "custom", goal: "first" },
    { goal: "auto" },
  ]);
  assert.deepEqual(plan.map((subtask) => subtask.id), ["custom", "task_02"]);
});

test("REGRESSION: normalizePlan bounds model-generated plan content (token-bloat prevention)", () => {
  // A subtask goal is model-generated, untrusted, and lands VERBATIM in the
  // worker system prompt — which compaction must preserve byte-identical. An
  // uncapped goal therefore permanently inflates every model call of the
  // worker that runs it.
  const hugeGoal = "x".repeat(50_000);
  const [bounded] = normalizePlan([{ goal: hugeGoal }]);
  assert.ok(
    bounded.goal.length <= 2000 + 100,
    `goal must be capped, got ${bounded.goal.length} chars`,
  );
  assert.match(bounded.goal, /truncated 4\d{4} chars/, "the cap leaves an explicit marker");

  // Same class of bloat via the target-file priming: an unbounded targetFiles
  // array multiplies the 4000-char priming sections without any bound.
  const manyFiles = Array.from({ length: 100 }, (_, i) => `file_${i}.txt`);
  const [fileBounded] = normalizePlan([{ goal: "g", targetFiles: manyFiles }]);
  assert.ok(
    fileBounded.targetFiles.length <= 16,
    `targetFiles must be capped, got ${fileBounded.targetFiles.length}`,
  );
  assert.deepEqual(
    fileBounded.targetFiles,
    manyFiles.slice(0, 16),
    "the cap keeps the first declared files in plan order (deterministic)",
  );

  // And the plan itself: a 500-entry plan would flood the router context with
  // ids and dispatch bookkeeping. It is rejected so the model re-plans.
  assert.throws(
    () => normalizePlan(Array.from({ length: 500 }, () => ({ goal: "g" }))),
    (error: Error) => {
      assert.ok(error instanceof PlanError);
      assert.match(error.message, /maximum of 32/);
      return true;
    },
  );
  // Exactly at the cap the plan is still accepted.
  assert.equal(normalizePlan(Array.from({ length: 32 }, (_, i) => ({ goal: `g${i}` }))).length, 32);
});

test("parseToolArguments tolerates prose and fences, throws on garbage", () => {
  assert.deepEqual(parseToolArguments('{"a":1}'), { a: 1 });
  assert.deepEqual(parseToolArguments('```json\n{"a": [2]}\n```'), { a: [2] });
  assert.deepEqual(parseToolArguments('Sure! Here it is: {"a": {"b": 2}} hope that helps'), {
    a: { b: 2 },
  });
  assert.throws(() => parseToolArguments("no json anywhere"), /no JSON object/);
  assert.throws(() => parseToolArguments("[1,2,3]"), /not an object/);
});

test("parseStructuredToolCall finds a fenced {tool,args} block", () => {
  const found = parseStructuredToolCall(
    'Working on it.\n```json\n{"tool": "file_write", "args": {"path": "a.txt", "content": "x"}}\n```\nDone.',
  );
  assert.deepEqual(found, { tool: "file_write", args: { path: "a.txt", content: "x" } });
  assert.equal(parseStructuredToolCall("just prose"), null);
  assert.equal(
    parseStructuredToolCall('```\n{"tool": "no_args_field"}\n```'),
    null,
    "args object is required",
  );
  assert.equal(parseStructuredToolCall(""), null);
});

test("toolResultMessage correlates results with their calls", () => {
  const message = toolResultMessage(
    { id: "c1", type: "function", function: { name: "plan_task", arguments: "{}" } },
    "accepted",
  );
  assert.equal(message.role, "tool");
  assert.equal(message.toolCallId, "c1");
  assert.equal(message.name, "plan_task");
  assert.equal(message.content, "accepted");
});

test("toolTarget extracts the best-effort target label", () => {
  assert.equal(toolTarget({ path: "a.txt" }), "a.txt");
  assert.equal(toolTarget({ command: ["node", "-v"] }), "node");
  assert.equal(toolTarget({}), null);
});

test("projectSubtask copies subtask fields defensively", () => {
  const [subtask] = normalizePlan([{ goal: "g", targetFiles: ["a"], tools: ["file_read"] }]);
  const projected = projectSubtask(subtask);
  projected.targetFiles.push("mutated");
  assert.deepEqual(subtask.targetFiles, ["a"], "projection copies arrays");
});
