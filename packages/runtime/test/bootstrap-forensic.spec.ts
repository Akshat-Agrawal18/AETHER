/**
 * @aether/runtime — composition-root forensic probes:
 *
 * - `aether.config.json`'s `modelsConfigPath` must be honored (it was silently
 *   dropped: only the bootstrap OPTION reached the model router).
 * - `shutdown()` must release the kernel (the SQLite ledger handle), not just
 *   the plugin watcher and the event bus.
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { bootstrapRuntime } from "../src/bootstrap";

/** Minimal loopback /v1/chat/completions server. */
class LoopbackModel {
  readonly server: import("node:http").Server;
  port = 0;

  constructor() {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const http = require("node:http") as typeof import("node:http");
    this.server = http.createServer((_req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 5, completion_tokens: 2 },
        }),
      );
    });
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}/v1`;
  }

  start(): Promise<this> {
    return new Promise((resolve) => {
      this.server.listen(0, "127.0.0.1", () => {
        this.port = (this.server.address() as import("node:net").AddressInfo).port;
        resolve(this);
      });
    });
  }

  stop(): Promise<void> {
    return new Promise((resolve) => this.server.close(() => resolve()));
  }
}

function tempWorkspace(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-runtime-forensic-"));
  fs.mkdirSync(path.join(root, ".aether"), { recursive: true });
  return root;
}

test("REGRESSION: aether.config.json's modelsConfigPath is honored by the composition root", async () => {
  const loopback = await new LoopbackModel().start();
  const workspace = tempWorkspace();
  try {
    // The models config lives at a CUSTOM path declared in aether.config.json.
    // The workspace root has NO models.config.json, so without honoring the
    // config field the router would silently fall back to the embedded
    // default (a dead local endpoint) instead of the declared file.
    fs.mkdirSync(path.join(workspace, "custom"), { recursive: true });
    fs.writeFileSync(
      path.join(workspace, "custom", "models.json"),
      JSON.stringify({
        profiles: { custom: { tier: "local", baseUrl: loopback.url, model: "custom-model" } },
        defaults: { router: "custom", worker: "custom", utility: "custom" },
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(workspace, ".aether", "aether.config.json"),
      JSON.stringify({ modelsConfigPath: "custom/models.json" }),
      "utf8",
    );

    const runtime = await bootstrapRuntime(workspace);
    try {
      const response = await runtime.models.route("worker").complete({ messages: [{ role: "user", content: "hi" }] });
      assert.equal(response.profileId, "custom", "the config-declared models file routed the request");
      const profiles = runtime.models.listProfiles();
      assert.ok(
        profiles.some((profile) => profile.id === "custom" && profile.baseUrl === loopback.url),
        `profiles resolved from the custom config: ${JSON.stringify(profiles)}`,
      );
    } finally {
      runtime.shutdown();
      (runtime.ledger as unknown as { close(): void }).close();
    }
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await loopback.stop();
  }
});

test("REGRESSION: an explicit bootstrap modelsConfigPath option still takes precedence over the config file", async () => {
  const loopback = await new LoopbackModel().start();
  const workspace = tempWorkspace();
  try {
    fs.mkdirSync(path.join(workspace, "custom"), { recursive: true });
    fs.mkdirSync(path.join(workspace, "option"), { recursive: true });
    fs.writeFileSync(
      path.join(workspace, "custom", "models.json"),
      JSON.stringify({
        profiles: { custom: { tier: "local", baseUrl: loopback.url, model: "custom-model" } },
        defaults: { router: "custom", worker: "custom", utility: "custom" },
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(workspace, "option", "models.json"),
      JSON.stringify({
        profiles: { option: { tier: "local", baseUrl: loopback.url, model: "option-model" } },
        defaults: { router: "option", worker: "option", utility: "option" },
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(workspace, ".aether", "aether.config.json"),
      JSON.stringify({ modelsConfigPath: "custom/models.json" }),
      "utf8",
    );

    const runtime = await bootstrapRuntime(workspace, { modelsConfigPath: path.join(workspace, "option", "models.json") });
    try {
      const response = await runtime.models.route("worker").complete({ messages: [{ role: "user", content: "hi" }] });
      assert.equal(response.profileId, "option", "the explicit bootstrap option wins");
    } finally {
      runtime.shutdown();
      (runtime.ledger as unknown as { close(): void }).close();
    }
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await loopback.stop();
  }
});

test("REGRESSION: a config-declared models path that does not exist falls back to the standard resolution (no hard boot failure)", async () => {
  const loopback = await new LoopbackModel().start();
  const workspace = tempWorkspace();
  try {
    // The declared custom path is absent, but the standard workspace
    // models.config.json exists: the router's documented resolution order
    // must apply, and booting must not fail.
    fs.writeFileSync(
      path.join(workspace, "models.config.json"),
      JSON.stringify({
        profiles: { standard: { tier: "local", baseUrl: loopback.url, model: "standard-model" } },
        defaults: { router: "standard", worker: "standard", utility: "standard" },
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(workspace, ".aether", "aether.config.json"),
      JSON.stringify({ modelsConfigPath: "custom/models.json" }),
      "utf8",
    );

    const runtime = await bootstrapRuntime(workspace);
    try {
      const response = await runtime.models.route("worker").complete({ messages: [{ role: "user", content: "hi" }] });
      assert.equal(response.profileId, "standard", "the standard resolution order still serves the request");
    } finally {
      runtime.shutdown();
      (runtime.ledger as unknown as { close(): void }).close();
    }
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await loopback.stop();
  }
});

test("REGRESSION: shutdown() releases the kernel — the ledger is closed and further effects fail closed", async () => {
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
    // Sanity: before shutdown the kernel executes.
    const before = await runtime.kernel.execute({
      tool: "file_read",
      args: { path: "models.config.json" },
      sessionId: "sess_forensic",
    });
    assert.equal(before.ok, true, "the kernel works before shutdown");

    runtime.shutdown();
    // The kernel's own documented closed-state contract: fail closed with a
    // deterministic, content-addressed denial.
    const after = await runtime.kernel.execute({
      tool: "file_read",
      args: { path: "models.config.json" },
      sessionId: "sess_forensic",
    });
    assert.equal(after.ok, false, "the kernel fails closed after shutdown");
    assert.match(after.output, /kernel is closed/);
    // Idempotent shutdown: a second call stays a no-op.
    runtime.shutdown();
    (runtime.ledger as unknown as { close(): void }).close();
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await loopback.stop();
  }
});

// ---------------------------------------------------------------------------
// disableWorldSim escape hatch (end to end) and external-plugin-dir isolation
// ---------------------------------------------------------------------------

const GOOD_HTML = "<!DOCTYPE html>\n<html><head></head><body><div>ok</div></body></html>\n";

/** A scripted /chat/completions server whose queue drives a real run. */
class ScriptedModel {
  readonly server: import("node:http").Server;
  readonly requests: Array<Record<string, unknown>> = [];
  private readonly queue: Array<{ toolCalls?: Array<{ name: string; arguments: unknown }>; content?: string }> = [];
  port = 0;

  constructor() {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const http = require("node:http") as typeof import("node:http");
    this.server = http.createServer((req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        this.requests.push(body);
        const reply = this.queue.shift() ?? { content: "done" };
        const toolCalls = (reply.toolCalls ?? []).map((entry, index) => ({
          id: `call_${index}`,
          type: "function",
          function: { name: entry.name, arguments: JSON.stringify(entry.arguments ?? {}) },
        }));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: { role: "assistant", content: reply.content ?? "", ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}) },
                finish_reason: toolCalls.length > 0 ? "tool_calls" : "stop",
              },
            ],
            usage: { prompt_tokens: 5, completion_tokens: 2 },
          }),
        );
      });
    });
  }

  /** Queues replies (FIFO); returns itself for chaining. */
  reply(...replies: Array<{ toolCalls?: Array<{ name: string; arguments: unknown }>; content?: string }>): this {
    this.queue.push(...replies);
    return this;
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}/v1`;
  }

  start(): Promise<this> {
    return new Promise((resolve) => {
      this.server.listen(0, "127.0.0.1", () => {
        this.port = (this.server.address() as import("node:net").AddressInfo).port;
        resolve(this);
      });
    });
  }

  stop(): Promise<void> {
    return new Promise((resolve) => this.server.close(() => resolve()));
  }
}

/** A one-subtask run that writes one html file through a real worker. */
function singleSubtaskReplies(): Array<{ toolCalls?: Array<{ name: string; arguments: unknown }>; content?: string }> {
  return [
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
    { toolCalls: [{ name: "file_write", arguments: { path: "index.html", content: GOOD_HTML } }] },
    { content: "files written" },
    { toolCalls: [{ name: "finalize", arguments: { summary: "done" } }] },
  ];
}

function writeModelsConfig(workspace: string, url: string): void {
  fs.writeFileSync(
    path.join(workspace, "models.config.json"),
    JSON.stringify({
      profiles: { mock: { tier: "local", baseUrl: url, model: "mock-model" } },
      defaults: { router: "mock", worker: "mock", utility: "mock" },
    }),
    "utf8",
  );
}

test("REGRESSION: disableWorldSim disables shadow runs with ZERO residual calls (no verify events, no overlays)", async () => {
  const enabledServer = await new ScriptedModel().start();
  const disabledServer = await new ScriptedModel().start();
  const withSim = tempWorkspace();
  const withoutSim = tempWorkspace();
  try {
    writeModelsConfig(withSim, enabledServer.url);
    writeModelsConfig(withoutSim, disabledServer.url);

    // Control: a DEFAULT boot shadow-verifies the mutating effect.
    enabledServer.reply(...singleSubtaskReplies());
    const defaultRuntime = await bootstrapRuntime(withSim);
    try {
      const control = await defaultRuntime.engine.run("build a tiny page");
      assert.equal(control.status, "completed", control.error ?? "");
      const verifyEvents = defaultRuntime.ledger
        .listEvents({ sessionId: control.sessionId, kinds: ["verify_pass", "verify_fail"] });
      assert.ok(verifyEvents.length >= 1, "the default boot shadow-verifies mutating effects");
      assert.ok(fs.existsSync(path.join(withSim, ".aether", "worldsim")), "the default boot creates the overlay root");
    } finally {
      defaultRuntime.shutdown();
      (defaultRuntime.ledger as unknown as { close(): void }).close();
    }

    // The escape hatch: the same run performs ZERO shadow work.
    disabledServer.reply(...singleSubtaskReplies());
    const runtime = await bootstrapRuntime(withoutSim, { disableWorldSim: true });
    try {
      const result = await runtime.engine.run("build a tiny page");
      assert.equal(result.status, "completed", result.error ?? "");
      assert.ok(fs.existsSync(path.join(withoutSim, "index.html")), "the real effect still ran");
      const verifyEvents = runtime.ledger
        .listEvents({ sessionId: result.sessionId, kinds: ["verify_pass", "verify_fail"] });
      assert.deepEqual(verifyEvents, [], "zero verification events while disabled");
      assert.equal(
        fs.existsSync(path.join(withoutSim, ".aether", "worldsim")),
        false,
        "the overlay root was never created while disabled",
      );
    } finally {
      runtime.shutdown();
      (runtime.ledger as unknown as { close(): void }).close();
    }
  } finally {
    fs.rmSync(withSim, { recursive: true, force: true });
    fs.rmSync(withoutSim, { recursive: true, force: true });
    await enabledServer.stop();
    await disabledServer.stop();
  }
});

test("REGRESSION: a broken external plugin file is isolated — boot continues with the core plugins", async () => {
  const loopback = await new LoopbackModel().start();
  const workspace = tempWorkspace();
  try {
    // A plugin module that throws on require, plus a valid one that registers
    // nothing harmful: the directory load must isolate the broken file.
    const pluginsDir = path.join(workspace, ".aether", "plugins");
    fs.mkdirSync(pluginsDir, { recursive: true });
    fs.writeFileSync(path.join(pluginsDir, "broken.plugin.cjs"), "throw new Error('boom on require');\n", "utf8");
    fs.writeFileSync(
      path.join(pluginsDir, "noop.plugin.cjs"),
      'module.exports = { manifest: { name: "noop", version: "1.0.0", description: "", capabilities: [] }, ' +
        'onLoad: async () => {}, onUnload: async () => {} };\n',
      "utf8",
    );
    writeModelsConfig(workspace, loopback.url);

    const runtime = await bootstrapRuntime(workspace);
    try {
      // The broken plugin did not take the boot down; the noop plugin loaded;
      // the core plugins are all active.
      const active = runtime.registry.getActive().map((entry) => entry.manifest.name).sort();
      assert.deepEqual(active, ["bio-memory", "noop", "provenance-ontology", "world-sim"]);
      // Plugin lifecycle events are ledgered under the reserved pseudo-session.
      const lifecycle = runtime.ledger
        .listEvents({ sessionId: require("@aether/orchestrator").pluginLifecycleSessionId(), kinds: ["plugin_loaded", "plugin_unloaded"] });
      assert.ok(lifecycle.length >= 4, `plugin loads are ledgered under the pseudo-session (${lifecycle.length})`);
    } finally {
      runtime.shutdown();
      (runtime.ledger as unknown as { close(): void }).close();
    }
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await loopback.stop();
  }
});

// ---------------------------------------------------------------------------
// B4: startup fail-closed on an internally inconsistent models.config.json —
// a config whose fallback chain (or defaults) references an unknown profile
// must refuse the BOOT, never silently degrade to a partial routing.
// ---------------------------------------------------------------------------

test("REGRESSION: an inconsistent models config fails the BOOT closed (unknown fallback target, unknown default)", async () => {
  const workspace = tempWorkspace();
  const loopback = await new LoopbackModel().start();
  try {
    // Case 1: a fallback chain referencing a profile that does not exist.
    fs.writeFileSync(
      path.join(workspace, "models.config.json"),
      JSON.stringify({
        profiles: {
          mock: { tier: "local", baseUrl: loopback.url, model: "mock-model" },
        },
        defaults: { router: "mock", worker: "mock", utility: "mock" },
        fallbacks: { worker: ["ghost-profile"] },
      }),
      "utf8",
    );
    await assert.rejects(
      () => bootstrapRuntime(workspace),
      (error: Error) => {
        assert.match(error.message, /fallbacks\.worker.*unknown profile "ghost-profile"/);
        return true;
      },
      "an unknown fallback target refuses the boot",
    );

    // Case 2: a purpose default pointing at an undefined profile.
    fs.writeFileSync(
      path.join(workspace, "models.config.json"),
      JSON.stringify({
        profiles: {
          mock: { tier: "local", baseUrl: loopback.url, model: "mock-model" },
        },
        defaults: { router: "ghost", worker: "mock", utility: "mock" },
      }),
      "utf8",
    );
    await assert.rejects(
      () => bootstrapRuntime(workspace),
      (error: Error) => {
        assert.match(error.message, /default "router" references unknown profile "ghost"/);
        return true;
      },
      "an unknown default refuses the boot",
    );
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await loopback.stop();
  }
});
