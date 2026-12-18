/**
 * @aether/orchestrator — forensic engine probes:
 *
 * - Context isolation pins (router sees whitelisted fields only; workers never
 *   see router-internal state; the router cannot trigger effects directly).
 * - Governance gaps: an unaffordable goal must fail BEFORE the first model
 *   call; a per-session latency budget must be a hard stop; the compaction
 *   hook must run every worker turn (the plugin threshold governs, not the
 *   engine budget); a fork whose ledger update fails after the workspace
 *   restore must report the divergence loudly.
 * - Lineage: path forms like `./x` vs `x` must not break argument-source
 *   classification (missed untrusted flows under the `deny` policy).
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Kernel } from "@aether/kernel";
import { createProvenancePlugin } from "@aether/plugins";
import {
  EventBus,
  ServiceContainer,
  Services,
  aggregateHooks,
  createLogger,
  defaultConfig,
} from "@aether/plugin-sdk";
import type { AetherConfig, EngineEvent, KernelHooks, LedgerStore } from "@aether/plugin-sdk";
import { MockModelServer } from "./helpers";
import { RouterWorkerEngine } from "../src/engine";
import { createModelRouter } from "../src/model-router";
import { ROUTER_SYSTEM_PROMPT } from "../src/prompts";

function tempWorkspace(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-engine-forensic-"));
  fs.mkdirSync(path.join(root, ".aether"), { recursive: true });
  return root;
}

const HTML = "<!DOCTYPE html>\n<html><head><title>t</title></head><body><main>hi</main></body></html>\n";

interface ToolCall {
  name: string;
  arguments: unknown;
}

/** A minimal one-subtask run: plan -> dispatch -> write -> close -> finalize. */
function singleSubtaskReplies(goal: string, target: string): Array<{ toolCalls: ToolCall[] } | { content: string }> {
  return [
    {
      toolCalls: [
        {
          name: "plan_task",
          arguments: {
            subtasks: [{ id: "task_01", goal, targetFiles: [target], tools: ["file_write"] }],
          },
        },
      ],
    },
    { toolCalls: [{ name: "dispatch_worker", arguments: { subtaskId: "task_01" } }] },
    { toolCalls: [{ name: "file_write", arguments: { path: target, content: HTML } }] },
    { content: "files written" },
    { toolCalls: [{ name: "finalize", arguments: { summary: "done" } }] },
  ];
}

interface RequestShape {
  messages: Array<{ role: string; content: string }>;
  tools?: Array<{ function: { name: string } }>;
}

function isRouterRequest(request: Record<string, unknown>): boolean {
  const tools = (request as RequestShape).tools ?? [];
  return tools.some((tool) => tool.function?.name === "plan_task");
}

// ---------------------------------------------------------------------------
// Isolation pins (verified-solid invariants, now regression-locked)
// ---------------------------------------------------------------------------

test("PIN: the router context strictly excludes worker tool outputs, budgets and other sessions' data", async () => {
  const mock = await new MockModelServer().start();
  const workspace = tempWorkspace();
  try {
    // The worker reads a file whose content carries a unique marker; the write
    // carries a second marker. The ROUTER must never see either.
    fs.writeFileSync(path.join(workspace, "index.html"), "SECRET_FILE_MARKER_IN_READ_OUTPUT\n", "utf8");
    mock.reply(
      {
        toolCalls: [
          {
            name: "plan_task",
            arguments: {
              subtasks: [{ id: "task_01", goal: "rewrite index.html", targetFiles: ["index.html"], tools: ["file_read", "file_write"] }],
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
    const { buildEngine } = await import("./helpers");
    const harness = buildEngine(workspace, mock);
    const result = await harness.engine.run("rewrite the page with marker read");
    assert.equal(result.status, "completed", result.error ?? "");

    const routerRequests = mock.requests.filter(isRouterRequest);
    assert.ok(routerRequests.length >= 3, `router requests observed: ${routerRequests.length}`);
    for (const request of routerRequests) {
      const serialized = JSON.stringify(request.messages);
      // 1) No worker tool output (the file_read result never reaches the router).
      assert.ok(!serialized.includes("SECRET_FILE_MARKER_IN_READ_OUTPUT"), "worker tool output leaked into the router context");
      // 2) No router-internal accounting fields.
      assert.ok(!serialized.includes("tokensUsed"), "budget accounting leaked into the router context");
      assert.ok(!serialized.includes("tokenBudget"), "budget accounting leaked into the router context");
      // 3) No worker-scoped tool schemas: the router only ever sees plan/dispatch/finalize.
      for (const tool of request.tools ?? []) {
        assert.ok(
          ["plan_task", "dispatch_worker", "finalize"].includes(tool.function.name),
          `router offered a non-router tool: ${tool.function.name}`,
        );
      }
    }
    harness.dispose();
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await mock.stop();
  }
});

test("PIN: the worker context strictly excludes router-internal state (system prompt, transcript, nudges)", async () => {
  const mock = await new MockModelServer().start();
  const workspace = tempWorkspace();
  try {
    mock.reply(...singleSubtaskReplies("write index.html", "index.html"));
    const { buildEngine } = await import("./helpers");
    const harness = buildEngine(workspace, mock);
    const result = await harness.engine.run("build a landing page");
    assert.equal(result.status, "completed", result.error ?? "");

    const workerRequests = mock.requests.filter((request) => !isRouterRequest(request));
    assert.ok(workerRequests.length >= 1, "worker requests observed");
    const routerMarker = ROUTER_SYSTEM_PROMPT.slice(0, 60); // "You are the AETHER structural task router"
    for (const request of workerRequests) {
      const serialized = JSON.stringify(request.messages);
      // 1) The router's identity never enters a worker context.
      assert.ok(!serialized.includes(routerMarker), "router system prompt leaked into a worker context");
      // 2) No router transcript (the plan/dispatch tool result round-trips).
      assert.ok(!serialized.includes("plan accepted:"), "router transcript leaked into a worker context");
      // 3) No router nudge discipline text.
      assert.ok(!serialized.includes("Plain text is not a valid response"), "router nudge text leaked into a worker context");
      // 4) Worker sees its own ephemeral identity.
      assert.ok(serialized.includes("AETHER ephemeral worker"), "worker system prompt missing");
    }
    harness.dispose();
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await mock.stop();
  }
});

test("PIN: the router cannot trigger effects directly — mutating tool calls are refused without execution", async () => {
  const mock = await new MockModelServer().start();
  const workspace = tempWorkspace();
  try {
    // The router tries to write a file with a tool it does not have. The
    // engine must refuse it, tell the router why, and never touch the fs.
    mock.reply(
      { toolCalls: [{ name: "file_write", arguments: { path: "hijack.html", content: HTML } }] },
      // ...and then tries the STRUCTURED-TEXT channel (the fenced
      // {"tool": ...} fallback) — that channel only exists for workers, so
      // for the router it is plain prose, not a tool call.
      {
        content:
          'I will write it myself:\n```json\n{"tool": "file_write", "args": {"path": "hijack-structured.html", "content": "<html></html>"}}\n```',
      },
      { toolCalls: [{ name: "finalize", arguments: { summary: "no direct effects" } }] },
    );
    const { buildEngine } = await import("./helpers");
    const harness = buildEngine(workspace, mock);
    const result = await harness.engine.run("try to write directly");
    harness.dispose();
    assert.equal(result.status, "completed");
    assert.ok(!fs.existsSync(path.join(workspace, "hijack.html")), "the router must never create files");
    assert.ok(!fs.existsSync(path.join(workspace, "hijack-structured.html")), "the structured-text channel is worker-only");

    // The refusal is fed back to the router as a tool result.
    const followUps = mock.requests.filter(isRouterRequest).slice(1);
    const refusal = followUps
      .flatMap((request) => (request.messages ?? []).filter((message) => message.role === "tool").map((message) => message.content))
      .find((content) => content.includes("unknown tool") || content.includes("cannot touch files"));
    assert.ok(refusal, "the router received an explicit refusal for its mutating tool call");
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await mock.stop();
  }
});

// ---------------------------------------------------------------------------
// Governance gaps
// ---------------------------------------------------------------------------

test("REGRESSION: a goal that cannot fit the session token budget fails BEFORE any model call", async () => {
  const mock = await new MockModelServer().start();
  const workspace = tempWorkspace();
  try {
    // Budget 100 tokens; the goal alone estimates to 1000 tokens. The
    // cumulative budget check only fires BETWEEN calls, so without a
    // pre-flight guard the engine happily sends the oversized goal to the
    // endpoint once (a full bill for a run that can never complete).
    const goal = "x".repeat(4000);
    const { buildEngine } = await import("./helpers");
    const harness = buildEngine(workspace, mock, { configOverrides: { sessionTokenBudget: 100 } });
    const result = await harness.engine.run(goal);

    assert.equal(result.status, "failed");
    assert.match(result.error ?? "", /goal exceeds the session token budget/);
    assert.match(result.error ?? "", /1000/);
    // Hard stop: NOTHING reached the endpoint.
    assert.equal(mock.requests.length, 0, "no model call may leave the engine for an unaffordable goal");
    // The failure is ledgered for auditability.
    const errors = harness.ledger.listEvents({ sessionId: result.sessionId, kinds: ["error"] });
    harness.dispose();
    assert.ok(errors.length >= 1, "the unaffordable-goal failure is recorded in the ledger");
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await mock.stop();
  }
});

test("REGRESSION: the cumulative session latency budget is a hard stop before the model call", async () => {
  const mock = await new MockModelServer().start();
  const workspace = tempWorkspace();
  try {
    // A sub-millisecond budget floors to 0ms: the very first model call is
    // blocked deterministically (independent of how fast the endpoint is).
    const { buildEngine } = await import("./helpers");
    const harness = buildEngine(workspace, mock, { configOverrides: { sessionLatencyBudgetMs: 0.5 } });
    const result = await harness.engine.run("build a landing page");

    assert.equal(result.status, "failed");
    assert.match(result.error ?? "", /session latency budget exhausted/);
    assert.equal(mock.requests.length, 0, "no model call may leave the engine once the latency budget is spent");
    // The stop is auditable as a failed llm_request event.
    const failures = harness.ledger
      .listEvents({ sessionId: result.sessionId, kinds: ["llm_request"] })
      .map((event) => JSON.parse(event.payloadJson ?? "{}") as { ok?: boolean; error?: string })
      .filter((payload) => payload.ok === false);
    harness.dispose();
    assert.ok(
      failures.some((payload) => (payload.error ?? "").includes("session latency budget exhausted")),
      "the latency budget stop is ledgered",
    );
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await mock.stop();
  }
});

test("REGRESSION: the onWorkerContext hook runs every worker turn — the plugin threshold governs compaction", async () => {
  const mock = await new MockModelServer().start();
  const workspace = tempWorkspace();
  try {
    // bio-memory's compactionThreshold (0.75) is the documented trigger for
    // compaction, but the engine only invoked the hook when the context was
    // ALREADY over the 100% budget — the threshold was dead config in the
    // composed runtime. The engine must delegate threshold policy to the
    // plugin: the hook is consulted on every worker model call.
    const invocations: Array<{ tokensUsed: number; tokenBudget: number }> = [];
    const hook: KernelHooks = {
      onWorkerContext: async (ctx) => {
        invocations.push({ tokensUsed: ctx.tokensUsed, tokenBudget: ctx.tokenBudget });
        return ctx;
      },
    };
    mock.reply(...singleSubtaskReplies("write index.html", "index.html"));
    const { buildEngine } = await import("./helpers");
    const harness = buildEngine(workspace, mock, { hooks: hook });
    const result = await harness.engine.run("build a page");
    harness.dispose();

    assert.equal(result.status, "completed", result.error ?? "");
    assert.ok(invocations.length >= 1, "the compaction hook was consulted during a small (under-budget) worker context");
    assert.ok(
      invocations.every((call) => call.tokensUsed <= call.tokenBudget),
      `hook consulted under budget (plugin threshold policy): ${JSON.stringify(invocations)}`,
    );
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await mock.stop();
  }
});

test("REGRESSION: path-form differences never break argument-source lineage (./x vs x)", async () => {
  const mock = await new MockModelServer().start();
  const workspace = tempWorkspace();
  try {
    // The worker READS './index.html' but WRITES 'index.html'. With exact
    // string matching the read never matched the write target, and the write
    // was misattributed to workspace_file — an untrusted tool_output flow
    // would be missed under the `deny` trust policy.
    fs.writeFileSync(path.join(workspace, "index.html"), "<!DOCTYPE html><html></html>\n", "utf8");
    mock.reply(
      {
        toolCalls: [
          {
            name: "plan_task",
            arguments: {
              subtasks: [
                {
                  id: "task_01",
                  goal: "rewrite index.html after reading it",
                  targetFiles: ["index.html"],
                  tools: ["file_read", "file_write"],
                },
              ],
            },
          },
        ],
      },
      { toolCalls: [{ name: "dispatch_worker", arguments: { subtaskId: "task_01" } }] },
      { toolCalls: [{ name: "file_read", arguments: { path: "./index.html" } }] },
      { toolCalls: [{ name: "file_write", arguments: { path: "index.html", content: HTML } }] },
      { content: "rewritten" },
      { toolCalls: [{ name: "finalize", arguments: { summary: "done" } }] },
    );

    const { buildEngine } = await import("./helpers");
    const harness = buildEngine(workspace, mock);
    const result = await harness.engine.run("rewrite the page");
    assert.equal(result.status, "completed", result.error ?? "");

    const writes = harness.ledger
      .listEvents({ sessionId: result.sessionId, kinds: ["tool_call"] })
      .filter((event) => event.toolName === "file_write");
    assert.equal(writes.length, 1);
    const payload = JSON.parse(writes[0].payloadJson ?? "{}") as { sources?: string[] };
    harness.dispose();
    assert.ok(
      payload.sources?.includes("tool_output"),
      `the './x' read must classify the 'x' write as tool_output: ${JSON.stringify(payload.sources)}`,
    );
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await mock.stop();
  }
});

// ---------------------------------------------------------------------------
// Budget governance: wall clock and cost (additive ceilings)
// ---------------------------------------------------------------------------

test("REGRESSION: the session wall-clock budget is a hard stop before the model call", async () => {
  const mock = await new MockModelServer().start();
  const workspace = tempWorkspace();
  try {
    // A sub-millisecond budget floors to 0ms: the very first model call is
    // blocked deterministically. Wall clock includes tool execution, so it is
    // checked exactly like the latency budget — before every model call, with
    // the exact accounting in the error and a ledgered failed llm_request.
    const { buildEngine } = await import("./helpers");
    const harness = buildEngine(workspace, mock, { configOverrides: { sessionWallClockBudgetMs: 0.5 } });
    const result = await harness.engine.run("build a landing page");

    assert.equal(result.status, "failed");
    assert.match(result.error ?? "", /session wall clock budget exhausted/);
    assert.equal(mock.requests.length, 0, "no model call may leave the engine once the wall clock is spent");
    // The stop is auditable as a failed llm_request event, exactly like the
    // latency stop.
    const failures = harness.ledger
      .listEvents({ sessionId: result.sessionId, kinds: ["llm_request"] })
      .map((event) => JSON.parse(event.payloadJson ?? "{}") as { ok?: boolean; error?: string })
      .filter((payload) => payload.ok === false);
    harness.dispose();
    assert.ok(
      failures.some((payload) => (payload.error ?? "").includes("session wall clock budget exhausted")),
      "the wall-clock budget stop is ledgered",
    );
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await mock.stop();
  }
});

test("REGRESSION: the session cost budget is a hard stop with exact USD accounting", async () => {
  const mock = await new MockModelServer().start();
  const workspace = tempWorkspace();
  try {
    // Priced profile: 1 USD per 1M input AND output tokens. The mock reports
    // 11 prompt + 3 completion = 14 tokens => $0.000014 per call. Budget
    // $0.00002: call 1 (cost 0 so far, allowed), call 2 ($0.000014, under),
    // call 3 blocked with $0.000028 on the books.
    const { buildEngine } = await import("./helpers");
    const harness = buildEngine(workspace, mock, {
      configOverrides: { sessionCostBudgetUsd: 0.00002 },
      profileExtras: { inputUsdPerMTokens: 1, outputUsdPerMTokens: 1 },
    });
    const result = await harness.engine.run("build a landing page");

    assert.equal(result.status, "failed");
    assert.match(result.error ?? "", /session cost budget exhausted/);
    assert.match(result.error ?? "", /\$0\.000028 spent, budget \$0\.00002/);
    assert.equal(mock.requests.length, 2, "exactly the two affordable calls reached the endpoint");
    assert.equal(result.costUsd, 0.000028, "the failed run reports the exact cumulative cost");
    assert.equal(result.costBudgetUsd, 0.00002, "the applied budget rides the result");
    const failures = harness.ledger
      .listEvents({ sessionId: result.sessionId, kinds: ["llm_request"] })
      .map((event) => JSON.parse(event.payloadJson ?? "{}") as { ok?: boolean; error?: string })
      .filter((payload) => payload.ok === false);
    harness.dispose();
    assert.ok(
      failures.some((payload) => (payload.error ?? "").includes("session cost budget exhausted")),
      "the cost budget stop is ledgered",
    );
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await mock.stop();
  }
});

test("REGRESSION: a goal that cannot fit the session COST budget is refused before any model call", async () => {
  const mock = await new MockModelServer().start();
  const workspace = tempWorkspace();
  try {
    // Input pricing 100 USD per 1M tokens: a 4000-char goal estimates to
    // 1000 tokens => $0.1 of input cost for the goal alone. A $0.05 budget
    // can never fit — refuse with ZERO model requests (same discipline as the
    // token pre-flight).
    const goal = "x".repeat(4000);
    const { buildEngine } = await import("./helpers");
    const harness = buildEngine(workspace, mock, {
      configOverrides: { sessionCostBudgetUsd: 0.05 },
      profileExtras: { inputUsdPerMTokens: 100 },
    });
    const result = await harness.engine.run(goal);

    assert.equal(result.status, "failed");
    assert.match(result.error ?? "", /goal exceeds the session cost budget/);
    assert.match(result.error ?? "", /~1000 tokens/);
    assert.equal(mock.requests.length, 0, "no model call may leave the engine for an unaffordable goal");
    assert.equal(result.costUsd, 0);
    const errors = harness.ledger.listEvents({ sessionId: result.sessionId, kinds: ["error"] });
    harness.dispose();
    assert.ok(errors.length >= 1, "the refusal is recorded in the ledger");
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await mock.stop();
  }
});

test("REGRESSION: a priced run accumulates costUsd across every model call", async () => {
  const mock = await new MockModelServer().start();
  const workspace = tempWorkspace();
  try {
    // 5-call single-subtask run at 1/1 USD per 1M tokens: each call reports
    // 11+3 tokens => $0.000014, total $0.00007 for the run.
    mock.reply(...singleSubtaskReplies("write index.html", "index.html"));
    const { buildEngine } = await import("./helpers");
    const harness = buildEngine(workspace, mock, {
      profileExtras: { inputUsdPerMTokens: 1, outputUsdPerMTokens: 1 },
    });
    const result = await harness.engine.run("build a landing page");
    harness.dispose();

    assert.equal(result.status, "completed", result.error ?? "");
    assert.equal(mock.requests.length, 5);
    assert.equal(result.costUsd, 0.00007);
    assert.equal(result.costBudgetUsd, undefined, "no cost budget configured -> no budget field");
    // Latency accounting is extended to completion and is plausible.
    assert.ok(result.latencyMs >= 0);
    assert.ok(result.wallClockMs >= result.latencyMs);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await mock.stop();
  }
});

// ---------------------------------------------------------------------------
// Self-evolution zero-noise pin (normal path)
// ---------------------------------------------------------------------------

test("PIN: a normal successful run carries ZERO evolution noise — no candidate text, no meta injections, no WH blobs, no extra model calls", async () => {
  const mock = await new MockModelServer().start();
  const workspace = tempWorkspace();
  try {
    mock.reply(...singleSubtaskReplies("write index.html", "index.html"));
    const { buildEngine } = await import("./helpers");
    const harness = buildEngine(workspace, mock);
    const result = await harness.engine.run("build a landing page");
    assert.equal(result.status, "completed", result.error ?? "");

    // 1) Exactly the structural calls happened — no extra model call is
    //    attributable to evolution, provenance or sleep in the normal path
    //    (3 router calls + 2 worker calls for the single-subtask script).
    assert.equal(mock.requests.length, 5, "only the scripted router+worker calls hit the endpoint");

    // 2) Every prompt and every in-context assistant message sent to the model
    //    is free of evolution/candidate/WH text.
    const forbidden: Array<[string, RegExp]> = [
      ["candidate text", /candidate/i],
      ["evolution noise", /evolution|evolv/i],
      ["world-sim noise", /world-sim|worldsim|overlay/i],
      ["provenance WH noise", /provenance|WH-ontology|WHOntology/i],
      ["verification noise", /verify_pass|verify_fail|shadow verification/i],
      ["compaction noise", /compaction|bio-memory/i],
      ["distilled-memory injection", /AGENTS\.md|distilled heuristics|skills:/i],
    ];
    for (const request of mock.requests) {
      const serialized = JSON.stringify(request);
      for (const [label, pattern] of forbidden) {
        assert.ok(!pattern.test(serialized), `${label} leaked into a model-facing payload: ${serialized.slice(0, 300)}`);
      }
    }

    // 3) The ledger shows zero evolution side effects: no candidates recorded,
    //    no compaction events, no failed shadow verifications.
    assert.equal(harness.ledger.listCandidates().length, 0, "no evolution candidates exist in the normal path");
    const compaction = harness.ledger.listEvents({ sessionId: result.sessionId, kinds: ["compaction"] });
    assert.equal(compaction.length, 0, "no compaction fired for an under-budget context");
    const verifyFail = harness.ledger.listEvents({ sessionId: result.sessionId, kinds: ["verify_fail"] });
    harness.dispose();
    assert.equal(verifyFail.length, 0, "no failed shadow verifications in the normal path");
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await mock.stop();
  }
});

// ---------------------------------------------------------------------------
// fork atomicity
// ---------------------------------------------------------------------------

/** buildEngine, but the engine's ledger is wrapped by a Proxy (fault injection). */
function buildEngineWithLedgerFault(
  workspaceRoot: string,
  mock: MockModelServer,
  fault: { method: string; error: Error },
): { engine: RouterWorkerEngine; dispose(): void } {
  const config: AetherConfig = defaultConfig(workspaceRoot);
  mock.writeModelsConfig(workspaceRoot);

  const kernel = new Kernel({ workspaceRoot, config });
  const eventBus = new EventBus<EngineEvent>();

  const services = new ServiceContainer();
  services.register(Services.Ledger, kernel.ledger);
  services.register(Services.Snapshots, kernel.snapshots);
  const provenancePlugin = createProvenancePlugin();
  void provenancePlugin.onLoad({
    manifest: provenancePlugin.manifest,
    services,
    workspaceRoot,
    config,
    log: createLogger("provenance"),
  });
  const hooks = aggregateHooks([provenancePlugin.hooks].filter((entry) => Boolean(entry)));
  kernel.setHooks(hooks);

  const faultingLedger: LedgerStore = new Proxy(kernel.ledger, {
    get(target, property, receiver) {
      if (property === fault.method) {
        return () => {
          throw fault.error;
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });

  const models = createModelRouter({ workspaceRoot });
  const engine = new RouterWorkerEngine({
    workspaceRoot,
    config,
    tools: kernel,
    ledger: faultingLedger,
    snapshots: kernel.snapshots,
    models,
    hooksProvider: () => hooks,
    events: eventBus,
  });
  return { engine, dispose: () => kernel.ledger.close() };
}

test("REGRESSION: a fork whose ledger update fails after the workspace restore reports the divergence loudly", async () => {
  const mock = await new MockModelServer().start();
  const workspace = tempWorkspace();
  try {
    // Two mutating steps so a fork from step_01 has a downstream file to
    // revert (styles.css exists only after step_02).
    const subtasks = [
      { id: "task_01", goal: "write index.html", targetFiles: ["index.html"], tools: ["file_write"] },
      { id: "task_02", goal: "write styles.css", targetFiles: ["styles.css"], tools: ["file_write"] },
    ];
    mock.reply(
      { toolCalls: [{ name: "plan_task", arguments: { subtasks } }] },
      { toolCalls: [{ name: "dispatch_worker", arguments: { subtaskId: "task_01" } }] },
      { toolCalls: [{ name: "file_write", arguments: { path: "index.html", content: HTML } }] },
      { content: "written" },
      { toolCalls: [{ name: "dispatch_worker", arguments: { subtaskId: "task_02" } }] },
      { toolCalls: [{ name: "file_write", arguments: { path: "styles.css", content: "body{margin:0}\n" } }] },
      { content: "written" },
      { toolCalls: [{ name: "finalize", arguments: { summary: "done" } }] },
    );

    const harness = buildEngineWithLedgerFault(workspace, mock, {
      method: "markReverted",
      error: new Error("injected ledger write failure"),
    });
    const first = await harness.engine.run("build a landing page");
    assert.equal(first.status, "completed", first.error ?? "");
    assert.ok(fs.existsSync(path.join(workspace, "styles.css")), "step_02 landed");

    // Capture the divergence log: the failure must be loud, not silent.
    const originalError = console.error;
    const captured: unknown[][] = [];
    console.error = (...args: unknown[]) => {
      captured.push(args);
    };
    let forkError: unknown;
    try {
      await harness.engine.fork(first.sessionId, "step_01", "corrective constraint");
    } catch (error) {
      forkError = error;
    } finally {
      console.error = originalError;
    }
    harness.dispose();

    // The ledger failure propagates (never swallowed)...
    assert.ok(forkError instanceof Error);
    assert.match(forkError.message, /injected ledger write failure/);
    // ...the workspace restore DID land (the divergence is real, not hypothetical)...
    assert.ok(!fs.existsSync(path.join(workspace, "styles.css")), "the restore removed the downstream file");
    assert.ok(fs.existsSync(path.join(workspace, "index.html")), "the restore kept the target's own effect");
    // ...and the divergence is reported loudly.
    const loud = captured.some((args) =>
      args.some((arg) => typeof arg === "string" && arg.includes("ledger") && arg.includes("restored")),
    );
    assert.ok(loud, `a divergence report was logged: ${JSON.stringify(captured).slice(0, 400)}`);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await mock.stop();
  }
});

// ---------------------------------------------------------------------------
// Misbehaving-hook robustness (B10 discipline, fuzzed): a hook that returns a
// snapshot whose messages array contains garbage ENTRIES must be a no-op for
// the ENGINE too — the engine's own guard previously accepted any array and
// crashed later with an opaque `TypeError` (reading `content` of null),
// failing the whole run.
// ---------------------------------------------------------------------------

test("REGRESSION: an onWorkerContext hook returning garbage message entries is a no-op, not an opaque run failure", async () => {
  const mock = await new MockModelServer().start();
  const workspace = tempWorkspace();
  try {
    mock.reply(...singleSubtaskReplies("write index.html", "index.html"));
    const { buildEngine } = await import("./helpers");
    const harness = buildEngine(workspace, mock, {
      hooks: {
        onWorkerContext: async (ctx) => ({ ...ctx, messages: [null, 42] }) as unknown as typeof ctx,
      },
    });
    const result = await harness.engine.run("build a landing page");
    assert.equal(
      result.status,
      "completed",
      `the malformed hook must not fail the run (error: ${result.error ?? "none"})`,
    );
    assert.ok(fs.existsSync(path.join(workspace, "index.html")), "the worker still executed its subtask");
    harness.dispose();
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await mock.stop();
  }
});

// ---------------------------------------------------------------------------
// Tier-aware cost pre-flight (pass-7 work item: v5 remaining item 4). The
// pre-flight estimate used to consult ONLY the router-purpose profile's input
// rate: (a) a mixed-tier setup with an UNPRICED router and a PRICED worker
// silently disabled the guard entirely; (b) with both priced, the estimate
// ignored the worker tier's share of the goal's minimum input cost — every
// run sends the goal to the router AND into the worker context, so the honest
// minimum is the SUM of both tiers' input rates over the goal tokens.
// ---------------------------------------------------------------------------

/** A two-profile mixed-tier models config on one mock server. */
function mixedTierModelsConfig(
  mock: MockModelServer,
  routerRate?: number,
  workerRate?: number,
): import("../src/model-router").ModelsConfig {
  return {
    profiles: {
      "router-mock": {
        tier: "local",
        baseUrl: mock.url,
        model: "router-model",
        ...(routerRate !== undefined ? { inputUsdPerMTokens: routerRate } : {}),
      },
      "worker-mock": {
        tier: "local",
        baseUrl: mock.url,
        model: "worker-model",
        ...(workerRate !== undefined ? { inputUsdPerMTokens: workerRate } : {}),
      },
    },
    defaults: { router: "router-mock", worker: "worker-mock", utility: "router-mock" },
  };
}

test("REGRESSION: an UNPRICED router tier no longer disables the cost pre-flight when the worker tier is priced", async () => {
  const mock = await new MockModelServer().start();
  const workspace = tempWorkspace();
  try {
    // Router tier free, worker tier 100 USD per 1M input tokens: a 4000-char
    // goal estimates to ~1000 tokens => $0.1 of worker-tier input cost alone.
    // The old pre-flight consulted only the router rate and returned early.
    const goal = "x".repeat(4000);
    const { buildEngine } = await import("./helpers");
    const harness = buildEngine(workspace, mock, {
      configOverrides: { sessionCostBudgetUsd: 0.05 },
      modelsConfig: mixedTierModelsConfig(mock, undefined, 100),
    });
    const result = await harness.engine.run(goal);
    harness.dispose();

    assert.equal(result.status, "failed");
    assert.match(result.error ?? "", /goal exceeds the session cost budget/);
    assert.equal(mock.requests.length, 0, "no model call may leave the engine for an unaffordable goal");
    assert.equal(result.costUsd, 0);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await mock.stop();
  }
});

test("REGRESSION: the pre-flight estimate sums BOTH tiers' input rates over the goal tokens (exact priced fixtures)", async () => {
  const mock = await new MockModelServer().start();
  const workspace = tempWorkspace();
  try {
    // Router 10 + worker 100 USD per 1M input tokens; a 4000-char goal
    // estimates to ~1000 tokens => tier-aware minimum $0.11. The router-only
    // estimate ($0.01) would pass this $0.05 budget and let the run start.
    const goal = "x".repeat(4000);
    const { buildEngine } = await import("./helpers");
    const harness = buildEngine(workspace, mock, {
      configOverrides: { sessionCostBudgetUsd: 0.05 },
      modelsConfig: mixedTierModelsConfig(mock, 10, 100),
    });
    const result = await harness.engine.run(goal);

    assert.equal(result.status, "failed");
    assert.match(result.error ?? "", /goal exceeds the session cost budget/);
    assert.match(result.error ?? "", /\$0\.11/, "the tier-aware estimate is exact");
    assert.match(result.error ?? "", /~1000 tokens/);
    assert.match(result.error ?? "", /router-tier 10/);
    assert.match(result.error ?? "", /worker-tier 100/);
    assert.equal(mock.requests.length, 0, "the refusal happens before any model call");
    assert.equal(result.costUsd, 0);
    const errors = harness.ledger.listEvents({ sessionId: result.sessionId, kinds: ["error"] });
    harness.dispose();
    assert.ok(errors.length >= 1, "the refusal is recorded in the ledger");
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await mock.stop();
  }
});

test("PIN: unpriced tiers with a cost budget configured keep the output shape identical (no false refusal)", async () => {
  const mock = await new MockModelServer().start();
  const workspace = tempWorkspace();
  try {
    mock.reply(...singleSubtaskReplies("write index.html", "index.html"));
    const { buildEngine } = await import("./helpers");
    const harness = buildEngine(workspace, mock, {
      configOverrides: { sessionCostBudgetUsd: 0.5 },
      modelsConfig: mixedTierModelsConfig(mock),
    });
    const result = await harness.engine.run("build a landing page");
    harness.dispose();

    assert.equal(result.status, "completed", result.error ?? "");
    assert.equal(mock.requests.length, 5, "the normal structural run is untouched");
    assert.equal(result.costUsd, 0, "an unpriced setup stays cost-0");
    assert.equal(result.costBudgetUsd, 0.5, "the configured budget still rides the result");
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await mock.stop();
  }
});

test("PIN: a tier-aware estimate below the budget never refuses a mixed-tier priced run", async () => {
  const mock = await new MockModelServer().start();
  const workspace = tempWorkspace();
  try {
    mock.reply(...singleSubtaskReplies("write index.html", "index.html"));
    const { buildEngine } = await import("./helpers");
    const harness = buildEngine(workspace, mock, {
      configOverrides: { sessionCostBudgetUsd: 0.05 },
      modelsConfig: mixedTierModelsConfig(mock, 10, 100),
    });
    const result = await harness.engine.run("build a landing page");
    harness.dispose();

    // ~20-token goal at (10 + 100) USD per 1M => ~$0.0022 minimum — well under
    // the $0.05 budget, so the run must proceed and complete normally.
    assert.equal(result.status, "completed", result.error ?? "");
    assert.ok(mock.requests.length > 0, "an affordable goal reaches the endpoint");
    assert.ok((result.costUsd ?? 0) > 0, "the priced worker calls accumulate their cost");
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await mock.stop();
  }
});

// ---------------------------------------------------------------------------
// Cost governance under failure+retry+fallback: the budget hard stop cannot
// be bypassed by a run whose every worker call first burns a failing primary
// (retried mid-run) and is then served by a priced fallback — the cumulative
// accounting must still accumulate over the serving endpoint and trip the
// stop with exact numbers.
// ---------------------------------------------------------------------------

test("REGRESSION: the cost budget cannot be bypassed by a mid-run failure+retry+fallback sequence — cumulative accounting holds", async () => {
  // The worker's PRIMARY endpoint always answers 503 (retried per its policy,
  // then exhausted); a priced fallback profile serves the actual replies.
  const flaky = await new MockModelServer().start();
  const live = await new MockModelServer().start();
  const workspace = tempWorkspace();
  try {
    const { buildEngine } = await import("./helpers");
    const harness = buildEngine(workspace, live, {
      // 4 affordable model calls at $0.000014 each (11 prompt + 3 completion
      // tokens at 1/1 USD per 1M tokens): the 5th call hits the stop.
      configOverrides: { sessionCostBudgetUsd: 0.000056 },
      modelsConfig: {
        profiles: {
          flaky: {
            tier: "local",
            baseUrl: flaky.url,
            model: "flaky-model",
            retry: { attempts: 2, backoffMs: 10 },
            inputUsdPerMTokens: 1,
            outputUsdPerMTokens: 1,
          },
          live: {
            tier: "local",
            baseUrl: live.url,
            model: "live-model",
            inputUsdPerMTokens: 1,
            outputUsdPerMTokens: 1,
          },
        },
        defaults: { router: "live", worker: "flaky", utility: "live" },
        fallbacks: { worker: ["live"] },
      },
    });
    // The worker's primary burns exactly 2 attempts (503, 503) per worker
    // model call before the fallback serves — 2 worker calls => 4 failures.
    for (let i = 0; i < 4; i++) {
      flaky.reply({ httpStatus: 503, body: JSON.stringify({ error: { message: "primary down" } }) });
    }
    live.reply(...singleSubtaskReplies("write index.html", "index.html"));
    const result = await harness.engine.run("build a landing page");

    // The run fails honestly on the budget stop — the retries and the fallback
    // walk did NOT let it slip past the cap.
    assert.equal(result.status, "failed");
    assert.match(result.error ?? "", /session cost budget exhausted/);
    assert.match(result.error ?? "", /\$0\.000056 spent, budget \$0\.000056/);
    // The accounting is exact: 4 served calls × $0.000014. The 4 FAILED
    // attempts on the flaky primary charged nothing (each is usage-less, so
    // no phantom cost inflated the ledger), and the cost of every call was
    // attributed from the SERVING (fallback) profile.
    assert.equal(result.costUsd, 0.000056, "exact cumulative cost across the failure+retry+fallback sequence");
    // The mid-run failures actually happened: 2 attempts per worker call on
    // the failing primary…
    assert.equal(flaky.requests.length, 4, "the worker primary burned its retry policy on both worker calls");
    // …and the fallback served exactly the 4 affordable calls (plan, dispatch,
    // both worker turns); the 5th (finalize) was refused before dispatch.
    assert.equal(live.requests.length, 4, "the budget stop fired before the 5th call left the engine");
    // The stop is ledgered like every other governance stop.
    const failures = harness.ledger
      .listEvents({ sessionId: result.sessionId, kinds: ["llm_request"] })
      .map((event) => JSON.parse(event.payloadJson ?? "{}") as { ok?: boolean; error?: string })
      .filter((payload) => payload.ok === false);
    assert.ok(
      failures.some((payload) => (payload.error ?? "").includes("session cost budget exhausted")),
      "the budget stop over a failure+retry sequence is ledgered",
    );
    harness.dispose();
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await flaky.stop();
    await live.stop();
  }
});
