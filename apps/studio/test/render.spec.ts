/**
 * @aether/studio — rendering unit tests.
 *
 * Pins the pure rendering helpers in src/lib/format.ts and the env-override
 * resolution exported by /api/models — all with literal JSON event payloads,
 * NEVER type imports for the engine-budget fields (they arrive defensively:
 * both `data.result.<field>` and flat `data.<field>` shapes, both present and
 * legacy-absent).
 *
 * The engine-budget fixtures simulate the orchestrator's additive run_done
 * fields (latencyMs/latencyBudgetMs/costUsd/costBudgetUsd) and the
 * listProfiles() `envOverride` row marker; end-to-end rendering of REAL
 * engine payloads is verified after the engine-side fields merge.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { envOverrideBadge, fmtUsd, renderStreamEvent } from "@/lib/format";
import { resolveEnvOverride } from "@/app/api/models/route";

// ---------------------------------------------------------------------------
// run_done engine-budget rendering (defensive: data.result.<f> AND data.<f>)
// ---------------------------------------------------------------------------

test("run_done legacy payloads render exactly as before (no budget noise)", () => {
  const legacy = renderStreamEvent({
    type: "run_done",
    ts: Date.now(),
    sessionId: "s",
    message: "landing page built",
    data: {
      result: {
        sessionId: "s",
        status: "completed",
        summary: "landing page built",
        steps: [{}, {}, {}],
        tokens: { prompt: 30, completion: 12 },
      },
    },
  });
  assert.equal(
    legacy.segments[0]?.text,
    "done · completed · 3 steps · landing page built",
    "no latency, no cost, no extra segments for legacy payloads",
  );
});

test("run_done appends the cumulative latency pair from data.result (integer ms)", () => {
  const line = renderStreamEvent({
    type: "run_done",
    ts: Date.now(),
    sessionId: "s",
    data: {
      result: {
        status: "completed",
        steps: [{}],
        latencyMs: 412.6,
        latencyBudgetMs: 900000,
      },
    },
  });
  assert.match(line.segments[0]?.text ?? "", / · 413ms\/900000ms$/);
  assert.ok(!line.segments[0]?.text.includes("$"), "no cost rendering without costUsd");
});

test("run_done appends the latency pair from FLAT data fields too (defensive tail shape)", () => {
  const line = renderStreamEvent({
    type: "run_done",
    ts: Date.now(),
    sessionId: "s",
    data: { status: "completed", steps: 2, latencyMs: 61.4, latencyBudgetMs: 900000 },
  });
  assert.match(line.segments[0]?.text ?? "", / · 61ms\/900000ms$/);
});

test("run_done renders latency WITHOUT the budget when only latencyMs is present", () => {
  const line = renderStreamEvent({
    type: "run_done",
    ts: Date.now(),
    sessionId: "s",
    data: { result: { status: "completed", latencyMs: 413 } },
  });
  assert.match(line.segments[0]?.text ?? "", / · 413ms$/);
});

test("run_done appends cost with and without its budget (4 dp, trailing zeros trimmed to >= 2)", () => {
  const withBudget = renderStreamEvent({
    type: "run_done",
    ts: Date.now(),
    sessionId: "s",
    data: { result: { status: "completed", costUsd: 0.0042, costBudgetUsd: 0.5 } },
  });
  assert.match(withBudget.segments[0]?.text ?? "", / · \$0\.0042\/\$0\.50$/);

  const bare = renderStreamEvent({
    type: "run_done",
    ts: Date.now(),
    sessionId: "s",
    data: { result: { status: "completed", costUsd: 0.0042 } },
  });
  assert.match(bare.segments[0]?.text ?? "", / · \$0\.0042$/);
});

test("run_done renders latency AND cost together, after status/steps/summary", () => {
  const line = renderStreamEvent({
    type: "run_done",
    ts: Date.now(),
    sessionId: "s",
    data: {
      result: {
        status: "completed",
        summary: "landing page built",
        steps: [{}, {}, {}],
        latencyMs: 413,
        latencyBudgetMs: 900000,
        costUsd: 0.0042,
        costBudgetUsd: 0.5,
      },
    },
  });
  assert.equal(
    line.segments[0]?.text,
    "done · completed · 3 steps · landing page built · 413ms/900000ms · $0.0042/$0.50",
  );
});

test("run_done ignores non-finite and negative budget fields (never NaN garbage)", () => {
  const line = renderStreamEvent({
    type: "run_done",
    ts: Date.now(),
    sessionId: "s",
    data: { result: { status: "completed", latencyMs: Number.NaN, costUsd: -1 } },
  });
  assert.equal(line.segments[0]?.text, "done · completed");
});

test("fmtUsd trims trailing zeros but keeps at least two decimals", () => {
  assert.equal(fmtUsd(0.0042), "0.0042");
  assert.equal(fmtUsd(0.5), "0.50");
  assert.equal(fmtUsd(0.1234), "0.1234");
  assert.equal(fmtUsd(0.12), "0.12");
  assert.equal(fmtUsd(0.1200), "0.12");
  assert.equal(fmtUsd(1.2), "1.20");
  assert.equal(fmtUsd(2), "2.00");
  assert.equal(fmtUsd(0.0009), "0.0009");
});

// ---------------------------------------------------------------------------
// token_usage per-call latency (studio parity with the CLI's ` · <ms>ms`)
// ---------------------------------------------------------------------------

test("token_usage renders the per-call elapsed latency, never a second line", () => {
  const withElapsed = renderStreamEvent({
    type: "token_usage",
    ts: Date.now(),
    sessionId: "s",
    data: { purpose: "router", promptTokens: 120, completionTokens: 8, elapsedMs: 412.6 },
  });
  assert.equal(withElapsed.segments[0]?.text, "tokens · router · 120+8 · 413ms");

  const without = renderStreamEvent({
    type: "token_usage",
    ts: Date.now(),
    sessionId: "s",
    data: { purpose: "worker", promptTokens: 3, completionTokens: 4 },
  });
  assert.equal(without.segments[0]?.text, "tokens · worker · 3+4");
});

// ---------------------------------------------------------------------------
// worker_tool ok:false authority (studio parity with the CLI renderer)
// ---------------------------------------------------------------------------

test("worker_tool never renders an explicit ok:false event as success", () => {
  // REGRESSION parity pin: the CLI renderer got the precedence fix in pass 4
  // (an explicit denial without an exitCode rendered emerald "ok" before it);
  // the studio's stream renderer must stay symmetric — a world-sim denial
  // must never paint emerald on either surface.
  const denied = renderStreamEvent({
    type: "worker_tool",
    ts: Date.now(),
    sessionId: "s",
    taskId: "task_01",
    data: { tool: "shell_exec", ok: false },
  });
  assert.equal(denied.segments.length, 2);
  assert.equal(denied.segments[1]?.text, " · fail");
  assert.equal(denied.segments[1]?.className, "text-rose-400", "an explicit denial is rose, never emerald");

  // The engine's real paired shape stays honest in both directions.
  const failed = renderStreamEvent({
    type: "worker_tool",
    ts: Date.now(),
    sessionId: "s",
    taskId: "task_01",
    data: { tool: "file_patch", target: "ghost.txt", ok: false, exitCode: 1 },
  });
  assert.equal(failed.segments[1]?.text, " · fail (exit 1)");
  assert.equal(failed.segments[1]?.className, "text-rose-400");

  // exitCode 0 with ok:false is STILL a denial (ok:false is authoritative).
  const zeroButDenied = renderStreamEvent({
    type: "worker_tool",
    ts: Date.now(),
    sessionId: "s",
    taskId: "task_01",
    data: { tool: "shell_exec", ok: false, exitCode: 0 },
  });
  assert.equal(zeroButDenied.segments[1]?.text, " · fail (exit 0)");
  assert.equal(zeroButDenied.segments[1]?.className, "text-rose-400");
});

test("worker_tool renders successes in emerald with their exit code", () => {
  const ok = renderStreamEvent({
    type: "worker_tool",
    ts: Date.now(),
    sessionId: "s",
    taskId: "task_01",
    data: { tool: "file_write", target: "index.html", ok: true, exitCode: 0 },
  });
  assert.equal(ok.segments[1]?.text, " · ok (exit 0)");
  assert.equal(ok.segments[1]?.className, "text-emerald-400");
  // No ok flag at all: exitCode undefined defaults to ok (the historical
  // behavior for probe-shaped events).
  const noFlags = renderStreamEvent({
    type: "worker_tool",
    ts: Date.now(),
    sessionId: "s",
    taskId: "task_01",
    data: { tool: "probe" },
  });
  assert.equal(noFlags.segments[1]?.text, " · ok");
  assert.equal(noFlags.segments[1]?.className, "text-emerald-400");
});

// ---------------------------------------------------------------------------
// env-override badge rendering (left rail, ModelRow)
// ---------------------------------------------------------------------------

test("envOverrideBadge renders amber `env: <id>?` for unresolved and `env: <id>` for resolved", () => {
  assert.deepEqual(envOverrideBadge({ id: "no-such-profile", resolved: false }), {
    text: "env: no-such-profile?",
    amber: true,
  });
  assert.deepEqual(envOverrideBadge({ id: "router-remote", resolved: true }), {
    text: "env: router-remote",
    amber: true,
  });
  // Legacy marker shape ({ profileId }) renders as unresolved too.
  assert.deepEqual(envOverrideBadge({ profileId: "legacy-id" }), {
    text: "env: legacy-id?",
    amber: true,
  });
});

test("envOverrideBadge stays null for absent or malformed markers", () => {
  assert.equal(envOverrideBadge(undefined), null);
  assert.equal(envOverrideBadge(null), null);
  assert.equal(envOverrideBadge({}), null);
  assert.equal(envOverrideBadge("router-remote"), null);
  assert.equal(envOverrideBadge({ id: 42, resolved: false }), null);
});

// ---------------------------------------------------------------------------
// /api/models env-override resolution (row marker first, inference fallback)
// ---------------------------------------------------------------------------

/** A minimal listProfiles() row — literal shape, no type imports. */
function modelRow(row: Record<string, unknown>): unknown {
  return {
    id: "qwen2.5-0.5b",
    purpose: "router",
    tier: "local",
    baseUrl: "http://127.0.0.1:8080/v1",
    model: "qwen2.5-0.5b",
    ...row,
  };
}

test("resolveEnvOverride passes a row-carried envOverride marker through verbatim", () => {
  // Agent B's listProfiles() rows carry the raw override + resolution state.
  assert.deepEqual(
    resolveEnvOverride(modelRow({ envOverride: { id: "router-remote", resolved: true } }), undefined),
    { id: "router-remote", resolved: true },
  );
  assert.deepEqual(
    resolveEnvOverride(modelRow({ envOverride: { id: "no-such-profile", resolved: false } }), "no-such-profile"),
    { id: "no-such-profile", resolved: false },
  );
});

test("resolveEnvOverride falls back to the disagreement inference for legacy rows", () => {
  // Legacy rows carry NO marker: an override naming a profile the router does
  // not know (env id != row id) is inferred exactly as today.
  assert.deepEqual(
    resolveEnvOverride(modelRow({}), "no-such-profile"),
    { id: "no-such-profile", resolved: false },
  );
  // No override exported, or the override resolves to THIS row: no marker.
  assert.equal(resolveEnvOverride(modelRow({}), undefined), undefined);
  assert.equal(resolveEnvOverride(modelRow({}), "qwen2.5-0.5b"), undefined);
});

test("resolveEnvOverride treats a malformed row-carried marker as absent (fail to inference)", () => {
  assert.equal(
    resolveEnvOverride(modelRow({ envOverride: "router-remote" }), undefined),
    undefined,
  );
  assert.deepEqual(
    resolveEnvOverride(modelRow({ envOverride: 42 }), "no-such-profile"),
    { id: "no-such-profile", resolved: false },
  );
});
