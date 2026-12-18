/**
 * Shared orchestrator test helpers: a scripted OpenAI-compatible
 * chat-completions server and the full engine wiring (real kernel, real
 * model router, real event bus) used by the engine tests.
 */

import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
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
import type {
  AetherConfig,
  EngineEvent,
  EngineService,
  KernelHooks,
} from "@aether/plugin-sdk";
import { RouterWorkerEngine } from "../src/engine";
import { createModelRouter } from "../src/model-router";
import type { ModelsConfig } from "../src/model-router";

export interface MockReply {
  content?: string;
  toolCalls?: Array<{ name: string; arguments: unknown }>;
  httpStatus?: number;
  body?: string;
}

/** A scripted /chat/completions server: pops one queued reply per request. */
export class MockModelServer {
  readonly server: http.Server;
  readonly requests: Array<Record<string, unknown>> = [];
  private readonly queue: MockReply[] = [];
  port = 0;

  constructor() {
    this.server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        this.requests.push(body);
        const reply = this.queue.shift() ?? { content: "done" };
        // A raw body override (any status) is sent verbatim — used to script
        // malformed-JSON 2xx responses.
        if (reply.body !== undefined) {
          res.writeHead(reply.httpStatus ?? 200, { "content-type": "application/json" });
          res.end(reply.body);
          return;
        }
        if (reply.httpStatus !== undefined && reply.httpStatus >= 400) {
          res.writeHead(reply.httpStatus, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "scripted failure" } }));
          return;
        }
        const toolCalls = (reply.toolCalls ?? []).map((entry, index) => ({
          id: `call_${index}`,
          type: "function",
          function: {
            name: entry.name,
            // String arguments pass through verbatim (to script malformed JSON);
            // everything else is serialized.
            arguments:
              typeof entry.arguments === "string" ? entry.arguments : JSON.stringify(entry.arguments ?? {}),
          },
        }));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: reply.content ?? "",
                  ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
                },
                finish_reason: toolCalls.length > 0 ? "tool_calls" : "stop",
              },
            ],
            usage: { prompt_tokens: 11, completion_tokens: 3 },
          }),
        );
      });
    });
  }

  /** Queues replies (FIFO); returns itself for chaining. */
  reply(...replies: MockReply[]): this {
    this.queue.push(...replies);
    return this;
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

  /** Writes a models.config.json routing all purposes at this server. */
  writeModelsConfig(
    workspaceRoot: string,
    profileExtras: Partial<ModelsConfig["profiles"][string]> = {},
  ): void {
    const config: ModelsConfig = {
      profiles: { mock: { tier: "local", baseUrl: this.url, model: "mock-model", ...profileExtras } },
      defaults: { router: "mock", worker: "mock", utility: "mock" },
    };
    fs.writeFileSync(path.join(workspaceRoot, "models.config.json"), JSON.stringify(config), "utf8");
  }
}

export interface EngineHarness {
  engine: EngineService;
  events: EngineEvent[];
  workspaceRoot: string;
  config: AetherConfig;
  ledger: import("@aether/plugin-sdk").LedgerStore;
  dispose(): void;
}

/**
 * Wires a real RouterWorkerEngine against a real Kernel on a temp workspace —
 * the same composition `@aether/runtime` performs (kernel + provenance capture
 * + model router + engine), minus the plugin registry (tests pass explicit
 * extra hooks instead).
 */
export function buildEngine(
  workspaceRoot: string,
  mock: MockModelServer,
  options: {
    configOverrides?: Record<string, unknown>;
    hooks?: KernelHooks;
    /** Extra profile fields (e.g. pricing) merged into the mock models config. */
    profileExtras?: Partial<ModelsConfig["profiles"][string]>;
    /**
     * When provided, written VERBATIM as the workspace models.config.json —
     * used by mixed-tier fixtures (distinct router/worker profiles with
     * different pricing) that the single-profile default cannot express.
     */
    modelsConfig?: ModelsConfig;
  } = {},
): EngineHarness {
  const config = defaultConfig(workspaceRoot);
  Object.assign(config.engine, options.configOverrides ?? {});
  if (options.modelsConfig) {
    fs.writeFileSync(
      path.join(workspaceRoot, "models.config.json"),
      JSON.stringify(options.modelsConfig),
      "utf8",
    );
  } else {
    mock.writeModelsConfig(workspaceRoot, options.profileExtras ?? {});
  }

  const kernel = new Kernel({ workspaceRoot, config });
  const eventBus = new EventBus<EngineEvent>();
  const events: EngineEvent[] = [];
  eventBus.on((event) => events.push(event));

  // Provenance capture: the production runtime registers the provenance
  // plugin whose onEvent hook builds the WH nodes — fork/rewind need them.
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
  const hooks = aggregateHooks([provenancePlugin.hooks, options.hooks].filter((entry) => Boolean(entry)));
  kernel.setHooks(hooks);

  const models = createModelRouter({ workspaceRoot });

  const engine = new RouterWorkerEngine({
    workspaceRoot,
    config,
    tools: kernel,
    ledger: kernel.ledger,
    snapshots: kernel.snapshots,
    models,
    hooksProvider: () => hooks,
    events: eventBus,
  });

  return {
    engine,
    events,
    workspaceRoot,
    config,
    ledger: kernel.ledger,
    dispose() {
      kernel.ledger.close();
    },
  };
}
