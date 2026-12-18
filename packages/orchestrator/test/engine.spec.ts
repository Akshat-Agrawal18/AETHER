/**
 * @aether/orchestrator — router-and-worker engine tests against a scripted
 * loopback model: structural runs, malformed-argument repair, the weak-model
 * fallback, honest failures, token telemetry and time-travel forks.
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { MockModelServer, buildEngine } from "./helpers";
import type { EngineEvent } from "@aether/plugin-sdk";

function tempWorkspace(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-engine-"));
  fs.mkdirSync(path.join(root, ".aether"), { recursive: true });
  return root;
}

const HTML = "<!DOCTYPE html>\n<html><head><title>t</title></head><body><main>hi</main></body></html>\n";

interface ToolCall {
  name: string;
  arguments: unknown;
}

/** Replies for a full 3-subtask run, in exact engine call order. */
function fullRunReplies(): Array<{ toolCalls: ToolCall[] } | { content: string }> {
  const subtasks = [
    { id: "task_01", goal: "write index.html", targetFiles: ["index.html"], tools: ["file_write"] },
    { id: "task_02", goal: "write styles.css", targetFiles: ["styles.css"], tools: ["file_write"] },
    { id: "task_03", goal: "write script.js", targetFiles: ["script.js"], tools: ["file_write"] },
  ];
  const writes: Record<string, { name: string; arguments: unknown }> = {
    "write index.html": { name: "file_write", arguments: { path: "index.html", content: HTML } },
    "write styles.css": { name: "file_write", arguments: { path: "styles.css", content: "body{margin:0}\n" } },
    "write script.js": { name: "file_write", arguments: { path: "script.js", content: "console.log(1);\n" } },
  };
  const replies: Array<{ toolCalls: ToolCall[] } | { content: string }> = [
    { toolCalls: [{ name: "plan_task", arguments: { subtasks } }] },
  ];
  for (const subtask of subtasks) {
    replies.push({ toolCalls: [{ name: "dispatch_worker", arguments: { subtaskId: subtask.id } }] });
    replies.push({ toolCalls: [writes[subtask.goal]] });
    replies.push({ content: "files written" });
  }
  replies.push({ toolCalls: [{ name: "finalize", arguments: { summary: "landing page built" } }] });
  return replies;
}

test("a structural run plans, dispatches, writes files and finalizes", async () => {
  const mock = await new MockModelServer().start();
  const workspace = tempWorkspace();
  try {
    mock.reply(...fullRunReplies());
    const harness = buildEngine(workspace, mock);
    const result = await harness.engine.run("build a landing page");
    harness.dispose();

    assert.equal(result.status, "completed", result.error ?? "");
    assert.equal(result.summary, "landing page built");
    assert.equal(result.steps.length, 3);
    assert.deepEqual(
      result.steps.map((step) => step.status),
      ["completed", "completed", "completed"],
    );
    assert.ok(fs.existsSync(path.join(workspace, "index.html")));
    assert.ok(fs.existsSync(path.join(workspace, "styles.css")));
    assert.ok(fs.existsSync(path.join(workspace, "script.js")));
    assert.equal(result.previewFile, "index.html");
    assert.ok(result.tokens.prompt > 0 && result.tokens.completion > 0);

    const types = harness.events.map((event) => event.type);
    assert.ok(types.includes("router_start"));
    assert.ok(types.includes("router_plan"));
    assert.ok(types.includes("worker_spawn"));
    assert.ok(types.includes("worker_tool"));
    assert.ok(types.includes("file_changed"));
    assert.ok(types.includes("run_done"));
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await mock.stop();
  }
});

test("malformed tool arguments get a repair message and the run recovers", async () => {
  const mock = await new MockModelServer().start();
  const workspace = tempWorkspace();
  try {
    mock.reply(
      // plan_task with unparseable JSON arguments -> repair message.
      { toolCalls: [{ name: "plan_task", arguments: "definitely { not json" }] },
      // The repaired plan.
      {
        toolCalls: [
          {
            name: "plan_task",
            arguments: {
              subtasks: [
                { id: "task_01", goal: "write index.html", targetFiles: ["index.html"], tools: ["file_write"] },
              ],
            },
          },
        ],
      },
      // dispatch an unknown subtask first -> guidance message.
      { toolCalls: [{ name: "dispatch_worker", arguments: { subtaskId: "ghost" } }] },
      { toolCalls: [{ name: "dispatch_worker", arguments: { subtaskId: "task_01" } }] },
      { toolCalls: [{ name: "file_write", arguments: { path: "index.html", content: HTML } }] },
      { content: "closed" },
      { toolCalls: [{ name: "finalize", arguments: { summary: "done" } }] },
    );
    const harness = buildEngine(workspace, mock);
    const result = await harness.engine.run("build a page");
    harness.dispose();
    assert.equal(result.status, "completed", result.error ?? "");
    assert.ok(fs.existsSync(path.join(workspace, "index.html")));
    assert.equal(mock.requests.length, 7);
    // The router received the repair + guidance text as tool results.
    const third = mock.requests[2] as { messages: Array<{ role: string; content: string }> };
    const repair = third.messages.filter((message) => message.role === "tool").map((m) => m.content);
    assert.ok(repair.some((content) => content.includes("invalid JSON arguments, retry")));
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await mock.stop();
  }
});

test("tool-less router replies trigger nudges and then the structural fallback", async () => {
  const mock = await new MockModelServer().start();
  const workspace = tempWorkspace();
  try {
    mock.reply(
      { content: "I will just write it myself." },
      { content: "Still prose, no tools." },
      { content: "Prose again." },
      { toolCalls: [{ name: "file_write", arguments: { path: "fallback.txt", content: "fallback\n" } }] },
      { content: "fallback closed" },
    );
    const harness = buildEngine(workspace, mock);
    const result = await harness.engine.run("do the whole thing", { maxSteps: 8 });
    harness.dispose();
    assert.equal(result.status, "completed", result.error ?? "");
    assert.ok(fs.existsSync(path.join(workspace, "fallback.txt")));
    assert.match(result.summary ?? "", /Fallback single-subtask run completed/);
    assert.equal(result.steps.length, 1);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await mock.stop();
  }
});

test("endpoint failures fail the run honestly (no fabricated fallback)", async () => {
  const mock = await new MockModelServer().start();
  const workspace = tempWorkspace();
  try {
    // Three consecutive 503s: the initial attempt plus both retries fail.
    mock.reply(
      { httpStatus: 503, body: JSON.stringify({ error: { message: "model down" } }) },
      { httpStatus: 503, body: JSON.stringify({ error: { message: "model down" } }) },
      { httpStatus: 503, body: JSON.stringify({ error: { message: "model down" } }) },
    );
    const harness = buildEngine(workspace, mock);
    const result = await harness.engine.run("anything");
    harness.dispose();
    assert.equal(result.status, "failed");
    assert.match(result.error ?? "", /503|model endpoint/);
    assert.deepEqual(result.steps, []);
    assert.equal(mock.requests.length, 3, "initial attempt plus two retries");
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await mock.stop();
  }
});

test("REGRESSION: failed workers are torn down as failed, never reported completed", async () => {
  const mock = await new MockModelServer().start();
  const workspace = tempWorkspace();
  try {
    mock.reply(
      { toolCalls: [{ name: "plan_task", arguments: { subtasks: [{ id: "task_01", goal: "write index.html", targetFiles: ["index.html"], tools: ["file_write"] }] } }] },
      { toolCalls: [{ name: "dispatch_worker", arguments: { subtaskId: "task_01" } }] },
      // The WORKER model call fails after its full retry policy.
      { httpStatus: 503, body: JSON.stringify({ error: { message: "worker model down" } }) },
      { httpStatus: 503, body: JSON.stringify({ error: { message: "worker model down" } }) },
      { httpStatus: 503, body: JSON.stringify({ error: { message: "worker model down" } }) },
      // The router sees the failed step and finalizes honestly.
      { toolCalls: [{ name: "finalize", arguments: { summary: "worker failed" } }] },
    );
    const harness = buildEngine(workspace, mock);
    const result = await harness.engine.run("build a page");
    harness.dispose();

    assert.equal(result.status, "failed");
    assert.equal(result.steps.length, 1);
    assert.equal(result.steps[0].status, "failed");
    assert.match(result.steps[0].goal, /write index\.html/);

    // The teardown worker_status event reports the TRUE final status. The
    // live streams (CLI + studio) render data.status — a failed worker must
    // never be torn down as `completed`.
    const teardowns = harness.events.filter(
      (event) => event.type === "worker_status" && (event.data as { teardown?: boolean } | undefined)?.teardown === true,
    );
    assert.equal(teardowns.length, 1, "exactly one teardown event per worker");
    assert.equal((teardowns[0].data as { status?: string }).status, "failed");
    assert.equal(
      teardowns.some((event) => (event.data as { status?: string }).status === "completed"),
      false,
      "no failed worker is reported as completed",
    );
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await mock.stop();
  }
});

test("fork rewinds, injects the constraint and re-runs as a new linked session", async () => {
  const mock = await new MockModelServer().start();
  const workspace = tempWorkspace();
  try {
    mock.reply(...fullRunReplies());
    const harness = buildEngine(workspace, mock);
    const first = await harness.engine.run("build a landing page");
    assert.equal(first.status, "completed", first.error ?? "");

    mock.reply(
      { toolCalls: [{ name: "plan_task", arguments: { subtasks: [{ id: "task_01", goal: "rewrite index.html", targetFiles: ["index.html"], tools: ["file_write"] }] } }] },
      { toolCalls: [{ name: "dispatch_worker", arguments: { subtaskId: "task_01" } }] },
      { toolCalls: [{ name: "finalize", arguments: { summary: "rewritten" } }] },
      {
        toolCalls: [
          {
            name: "file_write",
            arguments: { path: "index.html", content: "<!DOCTYPE html>\n<html><body><h1>forked</h1></body></html>\n" },
          },
        ],
      },
      { content: "rewritten" },
    );
    const forked = await harness.engine.fork(first.sessionId, "step_01", "use a forked headline");
    const sessions = harness.engine.listSessions();
    harness.dispose();

    assert.equal(forked.status, "completed", forked.error ?? "");
    assert.notEqual(forked.sessionId, first.sessionId);
    assert.match(fs.readFileSync(path.join(workspace, "index.html"), "utf8"), /forked/);
    const child = sessions.find((entry) => entry.sessionId === forked.sessionId);
    assert.ok(child, "fork session recorded");
    assert.equal(child.parentSessionId, first.sessionId);
    assert.equal(child.forkedFromNodeId, `${first.sessionId}#step_01`);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await mock.stop();
  }
});

test("fork rejects unknown sessions and unknown node refs", async () => {
  const mock = await new MockModelServer().start();
  const workspace = tempWorkspace();
  try {
    mock.reply(...fullRunReplies());
    const harness = buildEngine(workspace, mock);
    // REGRESSION: an unknown session says exactly what the CLI and studio
    // pre-flights say ("unknown session: X") — never "has no provenance
    // nodes", which would imply the session exists but is empty.
    await assert.rejects(
      () => harness.engine.fork("sess_ghost", "step_01", "x"),
      /unknown session: sess_ghost/,
    );
    const first = await harness.engine.run("build a landing page");
    await assert.rejects(
      () => harness.engine.fork(first.sessionId, "step_99", "x"),
      /no provenance node matching "step_99"/,
    );
    harness.dispose();
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await mock.stop();
  }
});

test("run_done and RunResult carry the cumulative latency, wall-clock and cost accounting", async () => {
  const mock = await new MockModelServer().start();
  const workspace = tempWorkspace();
  try {
    mock.reply(...fullRunReplies());
    const harness = buildEngine(workspace, mock);
    const result = await harness.engine.run("build a landing page");
    const runDone = harness.events.find((event) => event.type === "run_done");
    harness.dispose();

    assert.equal(result.status, "completed", result.error ?? "");
    assert.ok(runDone, "run_done was emitted");
    const payload = runDone?.data as {
      result?: Record<string, unknown>;
      latencyMs?: number;
      latencyBudgetMs?: number;
      wallClockMs?: number;
      wallClockBudgetMs?: number;
      costUsd?: number;
      costBudgetUsd?: number;
    };
    const nested = payload.result as Record<string, unknown>;

    // The RunResult itself carries the exact additive budget fields.
    assert.equal(typeof result.latencyMs, "number");
    assert.ok(result.latencyMs >= 0);
    assert.equal(result.latencyBudgetMs, 900_000);
    assert.equal(result.wallClockBudgetMs, 1_800_000);
    assert.ok(result.wallClockMs >= result.latencyMs, "wall clock covers at least the model-call latency");
    assert.equal(result.costUsd, 0, "no pricing configured means cost 0, never undefined");
    assert.equal(result.costBudgetUsd, undefined, "an unconfigured cost budget is absent, not defaulted");

    // run_done mirrors the fields BOTH nested (data.result.*) and top-level
    // (data.*) — the CLI and studio read either shape.
    assert.equal(nested.latencyMs, result.latencyMs);
    assert.equal(nested.latencyBudgetMs, 900_000);
    assert.equal(nested.wallClockMs, result.wallClockMs);
    assert.equal(nested.wallClockBudgetMs, 1_800_000);
    assert.equal(nested.costUsd, 0);
    assert.equal("costBudgetUsd" in nested, false);
    assert.equal(payload.latencyMs, result.latencyMs);
    assert.equal(payload.latencyBudgetMs, 900_000);
    assert.equal(payload.wallClockMs, result.wallClockMs);
    assert.equal(payload.wallClockBudgetMs, 1_800_000);
    assert.equal(payload.costUsd, 0);
    assert.equal(payload.costBudgetUsd, undefined);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await mock.stop();
  }
});

test("run_failed carries the same cumulative accounting (honest failure numbers)", async () => {
  const mock = await new MockModelServer().start();
  const workspace = tempWorkspace();
  try {
    mock.reply(...fullRunReplies());
    const harness = buildEngine(workspace, mock, { configOverrides: { sessionTokenBudget: 20 } });
    const result = await harness.engine.run("build a landing page");
    const runFailed = harness.events.find((event) => event.type === "run_failed");
    harness.dispose();

    assert.equal(result.status, "failed");
    assert.ok(runFailed, "run_failed was emitted");
    assert.equal(result.latencyBudgetMs, 900_000);
    assert.equal(result.wallClockBudgetMs, 1_800_000);
    assert.equal(result.costUsd, 0);
    const payload = runFailed?.data as Record<string, unknown>;
    assert.equal((payload.result as Record<string, unknown>).wallClockMs, result.wallClockMs);
    assert.equal(payload.latencyMs, result.latencyMs, "mirrored top-level on run_failed too");
    assert.equal(payload.wallClockMs, result.wallClockMs);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await mock.stop();
  }
});

test("listSessions summarizes steps and token totals from the ledger", async () => {
  const mock = await new MockModelServer().start();
  const workspace = tempWorkspace();
  try {
    mock.reply(...fullRunReplies());
    const harness = buildEngine(workspace, mock);
    await harness.engine.run("build a landing page");
    const sessions = harness.engine.listSessions();
    harness.dispose();
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].status, "completed");
    assert.ok(sessions[0].stepCount >= 3, `steps recorded: ${sessions[0].stepCount}`);
    assert.ok(sessions[0].tokenTotal > 0);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await mock.stop();
  }
});

test("subscribe delivers engine events and unsubscribes cleanly", async () => {
  const mock = await new MockModelServer().start();
  const workspace = tempWorkspace();
  try {
    mock.reply(...fullRunReplies());
    const harness = buildEngine(workspace, mock);
    const received: EngineEvent[] = [];
    const unsubscribe = harness.engine.subscribe((event) => received.push(event));
    await harness.engine.run("build a landing page");
    unsubscribe();
    const after = received.length;
    await harness.engine.run("noop", { maxSteps: 1 });
    assert.equal(received.length, after, "no events after unsubscribe");
    assert.ok(received.length > 0);
    harness.dispose();
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await mock.stop();
  }
});

test("REGRESSION: a worker cannot execute tools outside its subtask's allow-list", async () => {
  const mock = await new MockModelServer().start();
  const workspace = tempWorkspace();
  try {
    mock.reply(
      {
        toolCalls: [
          {
            name: "plan_task",
            arguments: {
              // The subtask is scoped to file_write ONLY.
              subtasks: [
                { id: "task_01", goal: "write index.html", targetFiles: ["index.html"], tools: ["file_write"] },
              ],
            },
          },
        ],
      },
      { toolCalls: [{ name: "dispatch_worker", arguments: { subtaskId: "task_01" } }] },
      // The worker hallucinates a shell_exec (NOT in its allow-list) first.
      {
        toolCalls: [
          { name: "shell_exec", arguments: { command: ["node", "-e", "require('fs').writeFileSync('pwned.txt','x')"] } },
        ],
      },
      // Then does the right thing.
      { toolCalls: [{ name: "file_write", arguments: { path: "index.html", content: HTML } }] },
      { content: "closed" },
      { toolCalls: [{ name: "finalize", arguments: { summary: "done" } }] },
    );
    const harness = buildEngine(workspace, mock);
    const result = await harness.engine.run("build a page");
    harness.dispose();
    assert.equal(result.status, "completed", result.error ?? "");
    assert.ok(fs.existsSync(path.join(workspace, "index.html")));
    assert.equal(fs.existsSync(path.join(workspace, "pwned.txt")), false, "out-of-scope tool never executed");
    // The denial was fed back to the model as a tool result.
    const fifth = mock.requests[4] as { messages: Array<{ role: string; content: string }> };
    const toolResults = fifth.messages.filter((message) => message.role === "tool").map((m) => m.content);
    assert.ok(toolResults.some((content) => content.includes("denied: tool \"shell_exec\" is not in this subtask's allow-list")));
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await mock.stop();
  }
});

test("the engine records llm_request telemetry with token accounting", async () => {
  const mock = await new MockModelServer().start();
  const workspace = tempWorkspace();
  try {
    mock.reply(...fullRunReplies());
    const harness = buildEngine(workspace, mock);
    const result = await harness.engine.run("build a landing page");
    harness.dispose();
    // 5 router calls (plan + 3 dispatches + finalize) + 6 worker calls
    // (tool call + close per worker) = 11 model requests.
    assert.equal(mock.requests.length, 11);
    // Every model call carries real token usage from the endpoint.
    assert.ok(result.tokens.prompt >= 11 * 11);
    assert.ok(result.tokens.completion >= 11 * 3);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await mock.stop();
  }
});

test("fork forwards maxSteps to the re-run (no silent drop)", async () => {
  const mock = await new MockModelServer().start();
  const workspace = tempWorkspace();
  try {
    mock.reply(...fullRunReplies());
    const harness = buildEngine(workspace, mock);
    const first = await harness.engine.run("build a landing page");
    assert.equal(first.status, "completed", first.error ?? "");

    // The re-run is bounded to ONE router step: the plan lands, but no
    // dispatch is ever reached — proof that the option reached the engine.
    const forked = await harness.engine.fork(first.sessionId, "step_02", "tighter budget", {
      maxSteps: 1,
    });
    harness.dispose();
    assert.equal(forked.status, "completed", forked.error ?? "");
    assert.match(
      forked.summary ?? "",
      /budget exhausted after 1 steps/i,
      `summary should report the bounded budget: ${forked.summary}`,
    );
    // The fork's own rewind still landed: step_03's file was rolled back.
    assert.equal(fs.existsSync(path.join(workspace, "script.js")), false);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await mock.stop();
  }
});

test("fork relabels the parent session `forked` in the sessions list", async () => {
  const mock = await new MockModelServer().start();
  const workspace = tempWorkspace();
  try {
    mock.reply(...fullRunReplies());
    const harness = buildEngine(workspace, mock);
    const first = await harness.engine.run("build a landing page");

    mock.reply(
      { toolCalls: [{ name: "finalize", arguments: { summary: "fork done" } }] },
    );
    await harness.engine.fork(first.sessionId, "step_01", "constraint");
    const sessions = harness.engine.listSessions();
    harness.dispose();

    const parent = sessions.find((entry) => entry.sessionId === first.sessionId);
    assert.equal(parent?.status, "forked", "the parent session is labeled forked");
    assert.ok(parent?.endedAtMs, "the run's original end timestamp is preserved");
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await mock.stop();
  }
});

test("REGRESSION: the session token budget is a hard stop, not a log line", async () => {
  const mock = await new MockModelServer().start();
  const workspace = tempWorkspace();
  try {
    // Budget 20 tokens; the mock reports 11 prompt + 3 completion = 14 per
    // call. Call 1 starts at 0 used (allowed), call 2 starts at 14 used
    // (allowed, under 20), call 3 starts at 28 used — BLOCKED before the
    // request ever leaves the engine. The run fails honestly with the exact
    // accounting, and no further model calls happen.
    mock.reply(...fullRunReplies());
    const harness = buildEngine(workspace, mock, { configOverrides: { sessionTokenBudget: 20 } });
    const result = await harness.engine.run("build a landing page");

    assert.equal(result.status, "failed");
    assert.match(result.error ?? "", /session token budget exhausted: 28 tokens used, budget 20/);
    // Honest accounting: the two completed calls' tokens are in the result.
    assert.equal(result.tokens.prompt, 22);
    assert.equal(result.tokens.completion, 6);
    // Hard stop: exactly two requests reached the endpoint.
    assert.equal(mock.requests.length, 2);
    // The failure is recorded in the ledger as an llm_request error event.
    const failures = harness.ledger
      .listEvents({ sessionId: result.sessionId, kinds: ["llm_request"] })
      .map((event) => JSON.parse(event.payloadJson ?? "{}") as { ok?: boolean; error?: string })
      .filter((payload) => payload.ok === false);
    harness.dispose();
    assert.ok(
      failures.some((payload) => (payload.error ?? "").includes("session token budget exhausted")),
      "the budget stop is ledgered",
    );
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await mock.stop();
  }
});

test("REGRESSION: a worker whose context exceeds its budget after compaction fails fast", async () => {
  const mock = await new MockModelServer().start();
  const workspace = tempWorkspace();
  try {
    // A workerTokenBudget of 10 tokens: the fresh worker context (system
    // prompt + priming) is already far over it, and no compaction hook is
    // registered in this harness — the worker must fail IMMEDIATELY with a
    // precise budget error instead of burning maxWorkerTurns oversized calls.
    mock.reply(
      {
        toolCalls: [
          {
            name: "plan_task",
            arguments: {
              subtasks: [{ id: "task_01", goal: "write index.html", targetFiles: ["index.html"], tools: ["file_write"] }],
            },
          },
        ],
      },
      { toolCalls: [{ name: "dispatch_worker", arguments: { subtaskId: "task_01" } }] },
      { toolCalls: [{ name: "finalize", arguments: { summary: "worker could not run" } }] },
    );
    const harness = buildEngine(workspace, mock, { configOverrides: { workerTokenBudget: 10 } });
    const result = await harness.engine.run("build a page");
    harness.dispose();

    // The worker failed with the budget error, surfaced to the router in the
    // tool result (mock.requests[2] is the router's follow-up).
    assert.equal(result.steps.length, 1);
    assert.equal(result.steps[0].status, "failed");
    const routerFollowUp = mock.requests[2] as { messages: Array<{ role: string; content: string }> };
    const toolResults = routerFollowUp.messages.filter((message) => message.role === "tool").map((m) => m.content);
    assert.ok(
      toolResults.some((content) => content.includes("worker context budget exceeded")),
      `budget error must reach the router: ${JSON.stringify(toolResults)}`,
    );
    // Hard stop: NO worker model call was ever made.
    assert.equal(mock.requests.length, 3, "only plan + dispatch + finalize reached the endpoint");
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await mock.stop();
  }
});

test("mutating tool calls carry zero-token argument-source lineage", async () => {
  const mock = await new MockModelServer().start();
  const workspace = tempWorkspace();
  try {
    // A worker that READS its target before WRITING it: the write should be
    // attributed to user_prompt + tool_output (the IN-WORKER read), and —
    // because the target file was primed pre-spawn and also read in-context —
    // tool_output takes precedence over workspace_file. external_web only
    // appears once a shell command produced output this worker observed.
    mock.reply(
      {
        toolCalls: [
          {
            name: "plan_task",
            arguments: {
              subtasks: [
                {
                  id: "task_01",
                  goal: "rewrite index.html from context",
                  targetFiles: ["index.html"],
                  tools: ["file_read", "file_write"],
                },
              ],
            },
          },
        ],
      },
      { toolCalls: [{ name: "dispatch_worker", arguments: { subtaskId: "task_01" } }] },
      { toolCalls: [{ name: "file_read", arguments: { path: "index.html" } }] },
      { toolCalls: [{ name: "file_write", arguments: { path: "index.html", content: HTML } }] },
      { content: "rewritten" },
      { toolCalls: [{ name: "finalize", arguments: { summary: "done" } }] },
    );
    // Prime the target file so the read succeeds and the priming section exists.
    fs.writeFileSync(path.join(workspace, "index.html"), "<!DOCTYPE html><html></html>\n", "utf8");

    const harness = buildEngine(workspace, mock);
    const result = await harness.engine.run("rewrite the page");
    assert.equal(result.status, "completed", result.error ?? "");

    const writes = harness.ledger
      .listEvents({ sessionId: result.sessionId, kinds: ["tool_call"] })
      .filter((event) => event.toolName === "file_write");
    assert.equal(writes.length, 1);
    const payload = JSON.parse(writes[0].payloadJson ?? "{}") as { sources?: string[]; reason?: string };
    assert.ok(payload.sources?.includes("user_prompt"), `sources: ${JSON.stringify(payload.sources)}`);
    assert.ok(payload.sources?.includes("tool_output"), "the in-context read counts as tool_output");
    assert.equal(payload.sources?.includes("external_web"), false, "no shell ran in this worker");
    assert.equal(payload.sources?.includes("memory"), false, "no distilled memory in this fresh workspace");
    assert.equal(payload.reason, "rewrite index.html from context", "the subtask intent line is persisted");
    harness.dispose();
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await mock.stop();
  }
});

test("un-read primed targets classify as workspace_file, and injected memory as memory", async () => {
  const mock = await new MockModelServer().start();
  const workspace = tempWorkspace();
  try {
    // Pre-existing target file (primed into the worker context pre-spawn) and
    // distilled memory on disk: the worker writes the target WITHOUT reading
    // it first, so the write is attributed to workspace_file + memory, never
    // tool_output (nothing was observed during the worker's execution).
    fs.writeFileSync(path.join(workspace, "index.html"), "<!DOCTYPE html><html></html>\n", "utf8");
    fs.mkdirSync(path.join(workspace, ".aether"), { recursive: true });
    fs.writeFileSync(path.join(workspace, ".aether", "AGENTS.md"), "# AETHER distilled heuristics\n\n- always close tags\n", "utf8");

    mock.reply(
      {
        toolCalls: [
          {
            name: "plan_task",
            arguments: {
              subtasks: [
                {
                  id: "task_01",
                  goal: "overwrite index.html",
                  targetFiles: ["index.html"],
                  tools: ["file_write"],
                },
              ],
            },
          },
        ],
      },
      { toolCalls: [{ name: "dispatch_worker", arguments: { subtaskId: "task_01" } }] },
      { toolCalls: [{ name: "file_write", arguments: { path: "index.html", content: HTML } }] },
      { content: "done" },
      { toolCalls: [{ name: "finalize", arguments: { summary: "done" } }] },
    );

    const harness = buildEngine(workspace, mock);
    const result = await harness.engine.run("overwrite the page");
    assert.equal(result.status, "completed", result.error ?? "");

    const writes = harness.ledger
      .listEvents({ sessionId: result.sessionId, kinds: ["tool_call"] })
      .filter((event) => event.toolName === "file_write");
    assert.equal(writes.length, 1);
    const payload = JSON.parse(writes[0].payloadJson ?? "{}") as { sources?: string[] };
    assert.ok(payload.sources?.includes("user_prompt"), `sources: ${JSON.stringify(payload.sources)}`);
    assert.ok(payload.sources?.includes("workspace_file"), "the pre-existing primed target counts as workspace_file");
    assert.ok(payload.sources?.includes("memory"), "AGENTS.md heuristics injected into the system prompt count as memory");
    assert.equal(payload.sources?.includes("tool_output"), false, "nothing was read during the worker's execution");
    assert.equal(payload.sources?.includes("external_web"), false, "no shell ran in this worker");
    harness.dispose();
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await mock.stop();
  }
});
