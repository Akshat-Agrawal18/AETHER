/**
 * @aether/plugin-sdk — hook aggregation forensic probes: a plugin whose
 * onWorkerContext hook RETURNS a non-snapshot (undefined, garbage) must never
 * poison the chain for the hooks that follow it.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { aggregateHooks } from "../src/plugin";
import type { KernelHooks, WorkerContextSnapshot } from "../src/types";

function snapshot(messages: Array<{ role: string; content: string }>): WorkerContextSnapshot {
  return {
    sessionId: "sess_probe",
    workerId: "worker_probe",
    goal: "probe",
    messages,
    tokenBudget: 1000,
    tokensUsed: 900,
  };
}

test("REGRESSION: a hook returning undefined is a no-op, not a chain poison", async () => {
  const input = snapshot([{ role: "tool", content: "line\n".repeat(600) }]);
  // Hook 1 forgets to return (classic plugin bug). Hook 2 is a working
  // compactor. Before the fix, hook 2 received `undefined`, threw, and was
  // skipped — compaction silently lost.
  const hook1: KernelHooks = {
    onWorkerContext: async () => undefined as unknown as WorkerContextSnapshot,
  };
  const hook2: KernelHooks = {
    onWorkerContext: async (ctx) => ({
      ...ctx,
      messages: [{ role: "tool", content: "compacted" }],
      tokensUsed: 1,
    }),
  };
  const aggregated = aggregateHooks([hook1, hook2]);
  assert.ok(aggregated?.onWorkerContext, "onWorkerContext aggregated");
  const result = await aggregated.onWorkerContext(input);
  assert.ok(result, "the chain always returns a snapshot");
  assert.equal(result.messages[0].content, "compacted", "hook 2 still ran on the ORIGINAL snapshot");
  // The chain result must remain a WELL-FORMED snapshot: identity fields the
  // first hook dropped must survive, not be silently replaced with undefined.
  assert.equal(result.sessionId, input.sessionId, "sessionId survives the chain");
  assert.equal(result.workerId, input.workerId, "workerId survives the chain");
  assert.equal(result.tokenBudget, input.tokenBudget, "tokenBudget survives the chain");
  assert.equal(result.goal, input.goal, "goal survives the chain");
});

test("REGRESSION: a hook returning a garbage object is skipped, the last valid snapshot survives", async () => {
  const input = snapshot([{ role: "tool", content: "original" }]);
  const hook1: KernelHooks = {
    onWorkerContext: async () => ({ totally: "not a snapshot" }) as unknown as WorkerContextSnapshot,
  };
  const aggregated = aggregateHooks([hook1]);
  assert.ok(aggregated?.onWorkerContext);
  const result = await aggregated.onWorkerContext(input);
  assert.equal(result, input, "the input snapshot passes through unchanged");
});

test("a hook returning a snapshot with a non-array messages field is also a no-op", async () => {
  const input = snapshot([{ role: "tool", content: "original" }]);
  const hook: KernelHooks = {
    onWorkerContext: async (ctx) => ({ ...ctx, messages: "not-an-array" as unknown as WorkerContextSnapshot["messages"] }),
  };
  const aggregated = aggregateHooks([hook]);
  assert.ok(aggregated?.onWorkerContext);
  const result = await aggregated.onWorkerContext(input);
  assert.equal(result, input, "a malformed snapshot never replaces the last valid one");
});

test("a compactor hook that legitimately transforms the snapshot still chains normally", async () => {
  const input = snapshot([{ role: "tool", content: "x" }]);
  const compactor: KernelHooks = {
    onWorkerContext: async (ctx) => ({ ...ctx, messages: [...ctx.messages, { role: "user", content: "added" }] }),
  };
  const aggregated = aggregateHooks([compactor]);
  assert.ok(aggregated?.onWorkerContext);
  const result = await aggregated.onWorkerContext(input);
  assert.equal(result.messages.length, 2);
  assert.equal(result.messages[1].content, "added");
});

// ---------------------------------------------------------------------------
// Fuzz-ish battery: a snapshot whose `messages` ARRAY passes Array.isArray
// but whose ENTRIES are garbage used to poison the chain (and crash the engine
// later with an opaque TypeError reading `content` of null). The guard must
// validate the entries, not just the array.
// ---------------------------------------------------------------------------

test("REGRESSION (fuzz): a hook returning a messages array of garbage ENTRIES is a no-op, never a chain poison", async () => {
  const input = snapshot([{ role: "tool", content: "original" }]);
  const garbageMessages: unknown[] = [
    [null],
    [42],
    ["just a string"],
    [[]],
    [{ role: 1, content: "x" }],
    [{ role: "user" }],
    [{ role: "user", content: 5 }],
    [{ role: "user", content: "ok", toolCalls: "not-an-array" }],
    [{ role: "user", content: "ok", toolCalls: [null] }],
    [{ role: "user", content: "ok" }, null],
  ];
  for (const messages of garbageMessages) {
    const hook: KernelHooks = {
      onWorkerContext: async () => ({ messages }) as unknown as WorkerContextSnapshot,
    };
    const aggregated = aggregateHooks([hook]);
    assert.ok(aggregated?.onWorkerContext, "onWorkerContext aggregated");
    const result = await aggregated.onWorkerContext(input);
    assert.equal(
      result,
      input,
      `garbage messages ${JSON.stringify(messages)} must be treated as a no-op (the last valid snapshot survives)`,
    );
  }
});

test("a well-formed snapshot carrying assistant tool calls advances the chain", async () => {
  const input = snapshot([{ role: "tool", content: "x" }]);
  const hook: KernelHooks = {
    onWorkerContext: async (ctx) => ({
      ...ctx,
      messages: [
        {
          role: "assistant",
          content: "thinking",
          toolCalls: [{ id: "c1", type: "function", function: { name: "file_read", arguments: "{}" } }],
        },
      ],
    }),
  };
  const aggregated = aggregateHooks([hook]);
  const result = await aggregated.onWorkerContext(input);
  assert.equal(result.messages.length, 1);
  assert.equal(result.messages[0].role, "assistant");
  assert.equal(result.messages[0].toolCalls?.[0].function.name, "file_read");
});
