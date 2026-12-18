/**
 * @aether/runtime — composition-root tests: the wiring the engine and studio
 * rely on (kernel -> engine -> plugins order, routing-decision auditability),
 * exercised against a scripted loopback chat-completions server.
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { pluginLifecycleSessionId } from "@aether/orchestrator";
import { bootstrapRuntime } from "../src/bootstrap";

/** Minimal loopback /v1/chat/completions server (one JSON reply per request). */
class LoopbackModel {
  readonly server: http.Server;
  port = 0;

  constructor() {
    this.server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 5, completion_tokens: 2 },
          }),
        );
      });
    });
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}/v1`;
  }

  start(): Promise<this> {
    return new Promise((resolve) => {
      this.server.listen(0, "127.0.0.1", () => {
        this.port = (this.server.address() as AddressInfo).port;
        resolve(this);
      });
    });
  }

  stop(): Promise<void> {
    return new Promise((resolve) => this.server.close(() => resolve()));
  }
}

function tempWorkspace(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-runtime-"));
  fs.mkdirSync(path.join(root, ".aether"), { recursive: true });
  return root;
}

test("REGRESSION: the model router's per-attempt telemetry is ledgered (routing decisions auditable)", async () => {
  const loopback = await new LoopbackModel().start();
  const workspace = tempWorkspace();
  try {
    // Primary is a dead endpoint; the deterministic fallback chain points at
    // the live loopback. The request SUCCEEDS via the fallback.
    fs.writeFileSync(
      path.join(workspace, "models.config.json"),
      JSON.stringify({
        profiles: {
          "worker-dead": { tier: "local", baseUrl: "http://127.0.0.1:9/v1", model: "dead-model", timeoutMs: 300 },
          "worker-live": { tier: "local", baseUrl: loopback.url, model: "live-model" },
        },
        defaults: { router: "worker-live", worker: "worker-dead", utility: "worker-live" },
        fallbacks: { worker: ["worker-live"] },
      }),
      "utf8",
    );

    const runtime = await bootstrapRuntime(workspace);
    try {
      const response = await runtime.models.route("worker").complete({ messages: [{ role: "user", content: "hi" }] });
      // The fallback profile actually served the request.
      assert.equal(response.profileId, "worker-live");

      // The routing decision is auditable in the ledger: the dead primary's
      // FAILED attempts AND the successful fallback are all recorded under the
      // reserved system pseudo-session, with profile, model, cost and outcome.
      const attempts = runtime.ledger
        .listEvents({ sessionId: pluginLifecycleSessionId(), kinds: ["llm_request"] })
        .map((event) => JSON.parse(event.payloadJson ?? "{}") as {
          phase?: string;
          profileId?: string;
          model?: string;
          ok?: boolean;
          promptTokens?: number;
          error?: string;
        })
        .filter((payload) => payload.phase === "attempt");
      const deadAttempts = attempts.filter((payload) => payload.profileId === "worker-dead");
      const liveAttempts = attempts.filter((payload) => payload.profileId === "worker-live");
      assert.ok(deadAttempts.length >= 3, `primary failure attempts recorded: ${deadAttempts.length}`);
      assert.ok(deadAttempts.every((payload) => payload.ok === false && typeof payload.error === "string"));
      assert.ok(liveAttempts.length >= 1, "the successful fallback attempt is recorded");
      assert.ok(liveAttempts.some((payload) => payload.ok === true && (payload.promptTokens ?? 0) > 0));

      // Session-scoped accounting is NOT polluted: attempt events live under
      // the system pseudo-session, never under a run session.
      const sessionScoped = runtime.ledger
        .listEvents({ kinds: ["llm_request"] })
        .filter((event) => event.sessionId !== pluginLifecycleSessionId());
      assert.equal(sessionScoped.length, 0, "no engine session existed, so no session-scoped llm events");
    } finally {
      runtime.shutdown();
      (runtime.ledger as unknown as { close(): void }).close();
    }
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await loopback.stop();
  }
});

test("bootstrap wires the full stack: kernel, engine, plugins, provenance and sleep", async () => {
  const loopback = await new LoopbackModel().start();
  const workspace = tempWorkspace();
  try {
    fs.writeFileSync(
      path.join(workspace, "models.config.json"),
      JSON.stringify({
        profiles: { mock: { tier: "local", baseUrl: loopback.url, model: "mock-model" } },
        defaults: { router: "mock", worker: "mock", utility: "mock" },
      }),
      "utf8",
    );
    const runtime = await bootstrapRuntime(workspace);
    try {
      // Wiring order result: all core services resolvable, hooks live.
      assert.equal(runtime.config.workspaceRoot, path.resolve(workspace));
      assert.deepEqual(
        runtime.registry.getActive().map((entry) => entry.manifest.name).sort(),
        ["bio-memory", "provenance-ontology", "world-sim"],
      );
      assert.ok(runtime.container.has(require("@aether/plugin-sdk").Services.Engine));
      assert.ok(runtime.container.has(require("@aether/plugin-sdk").Services.Provenance));

      // The engine runs end to end through the composed runtime (the mock
      // model replies with plain text -> structural fallback -> one worker).
      const result = await runtime.engine.run("build a tiny page", { maxSteps: 4 });
      assert.equal(result.status, "completed", result.error ?? "");
      assert.ok(result.sessionId.length > 0);

      // Sleep consolidation is wired and deterministic on a fresh workspace.
      const sleep = await runtime.runSleep();
      assert.equal(sleep.consideredEvents, 0);
      assert.deepEqual(sleep.candidates, []);
    } finally {
      runtime.shutdown();
      (runtime.ledger as unknown as { close(): void }).close();
    }
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await loopback.stop();
  }
});

test("REGRESSION: the composed runtime surfaces the run budget accounting end to end (result + run_done event)", async () => {
  const loopback = await new LoopbackModel().start();
  const workspace = tempWorkspace();
  try {
    fs.writeFileSync(
      path.join(workspace, "models.config.json"),
      JSON.stringify({
        profiles: {
          mock: {
            tier: "local",
            baseUrl: loopback.url,
            model: "mock-model",
            inputUsdPerMTokens: 3,
            outputUsdPerMTokens: 5,
          },
        },
        defaults: { router: "mock", worker: "mock", utility: "mock" },
      }),
      "utf8",
    );
    const runtime = await bootstrapRuntime(workspace);
    try {
      const events: import("@aether/plugin-sdk").EngineEvent[] = [];
      const unsubscribe = runtime.events.on((event) => events.push(event));
      const result = await runtime.engine.run("build a tiny page", { maxSteps: 4 });
      unsubscribe();

      assert.equal(result.status, "completed", result.error ?? "");
      // The additive budget fields survive the composition root: the composed
      // config anchors latency (15 min) and wall clock (30 min) defaults, no
      // cost budget is configured, and pricing flows from the profile to the
      // cumulative costUsd.
      assert.equal(result.latencyBudgetMs, 900_000);
      assert.equal(result.wallClockBudgetMs, 1_800_000);
      assert.ok(typeof result.latencyMs === "number" && result.latencyMs >= 0);
      assert.ok(typeof result.wallClockMs === "number" && result.wallClockMs >= result.latencyMs!);
      assert.ok(typeof result.costUsd === "number" && result.costUsd > 0, "priced profile -> cumulative cost > 0");
      assert.equal(result.costBudgetUsd, undefined);

      // The run_done event mirrors the fields both nested and top-level.
      const runDone = events.find((event) => event.type === "run_done");
      assert.ok(runDone, "run_done was emitted");
      const data = runDone?.data as Record<string, unknown>;
      const nested = data.result as Record<string, unknown>;
      assert.equal(nested.latencyBudgetMs, 900_000);
      assert.equal(nested.wallClockBudgetMs, 1_800_000);
      assert.equal(nested.costUsd, result.costUsd);
      assert.equal(data.latencyMs, result.latencyMs);
      assert.equal(data.wallClockMs, result.wallClockMs);
      assert.equal(data.costUsd, result.costUsd);
      assert.equal(data.costBudgetUsd, undefined);
    } finally {
      runtime.shutdown();
      (runtime.ledger as unknown as { close(): void }).close();
    }
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await loopback.stop();
  }
});
