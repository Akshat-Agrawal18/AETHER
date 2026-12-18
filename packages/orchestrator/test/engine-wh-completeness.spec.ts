/**
 * @aether/orchestrator — zero-bloat + WH completeness pin (B3):
 *
 * A normal 5-mutating-step run (the production composition: kernel +
 * world-sim shadow verification + provenance capture + the router-and-worker
 * engine) must produce EXACTLY the structural ledger events — no replayed or
 * duplicated events, no empty-event inflation, no prompt-token spend on
 * provenance bookkeeping — while the world-history (WH) provenance record
 * stays COMPLETE: every mutating step gets its WH node, its parent linkage
 * and its full file diff, and the compiled graph's edges follow exact
 * arithmetic (1 intent + 4 causal + 5 artifact + 5 verify).
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Kernel } from "@aether/kernel";
import { createProvenancePlugin, createProvenanceService, createWorldSimPlugin } from "@aether/plugins";
import {
  EventBus,
  ServiceContainer,
  Services,
  aggregateHooks,
  createLogger,
  defaultConfig,
} from "@aether/plugin-sdk";
import type { AetherConfig, EngineEvent, EventKind } from "@aether/plugin-sdk";
import { MockModelServer } from "./helpers";
import { RouterWorkerEngine } from "../src/engine";
import { createModelRouter } from "../src/model-router";

function tempWorkspace(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-engine-wh-"));
  fs.mkdirSync(path.join(root, ".aether"), { recursive: true });
  return root;
}

/** Five distinct files, each with a unique PINMARK marker in its content. */
const FILES = ["index.html", "styles.css", "script.js", "about.html", "assets.css"];

function fileContent(name: string): string {
  if (name.endsWith(".html")) {
    return `<!DOCTYPE html>\n<html><head></head><body><div>PINMARK-${name}</div></body></html>\n`;
  }
  if (name.endsWith(".js")) {
    // Must pass world-sim's derived `node --check` verification for .js.
    return `console.log("PINMARK-${name}");\n`;
  }
  return `/* PINMARK-${name} */\nbody{margin:0}\n`;
}

interface ToolCall {
  name: string;
  arguments: unknown;
}

/** Replies for a single-subtask run whose worker writes exactly 5 files. */
function fiveWriteReplies(): Array<{ toolCalls: ToolCall[] } | { content: string }> {
  return [
    {
      toolCalls: [
        {
          name: "plan_task",
          arguments: {
            subtasks: [
              {
                id: "task_01",
                goal: "write five files",
                targetFiles: FILES,
                tools: ["file_write"],
              },
            ],
          },
        },
      ],
    },
    { toolCalls: [{ name: "dispatch_worker", arguments: { subtaskId: "task_01" } }] },
    // ONE worker turn carrying all five mutating tool calls: five effects,
    // five WH nodes, five diffs — the exact arithmetic under test.
    {
      toolCalls: FILES.map((name) => ({ name: "file_write", arguments: { path: name, content: fileContent(name) } })),
    },
    { content: "five files written" },
    { toolCalls: [{ name: "finalize", arguments: { summary: "five files done" } }] },
  ];
}

test("PIN: a 5-mutating-step normal run produces exactly the structural ledger events and a COMPLETE WH graph (5 nodes, 4 parent edges, 5 full diffs, zero bloat)", async () => {
  const mock = await new MockModelServer().start();
  const workspace = tempWorkspace();
  try {
    mock.writeModelsConfig(workspace);
    mock.reply(...fiveWriteReplies());

    // The production composition, minus the plugin registry: world-sim's
    // effect gate + provenance capture + the engine, over a real kernel.
    const config: AetherConfig = defaultConfig(workspace);
    const kernel = new Kernel({ workspaceRoot: workspace, config });
    const eventBus = new EventBus<EngineEvent>();
    const events: EngineEvent[] = [];
    eventBus.on((event) => events.push(event));

    const services = new ServiceContainer();
    services.register(Services.Ledger, kernel.ledger);
    services.register(Services.Snapshots, kernel.snapshots);
    const provenancePlugin = createProvenancePlugin();
    void provenancePlugin.onLoad({
      manifest: provenancePlugin.manifest,
      services,
      workspaceRoot: workspace,
      config,
      log: createLogger("provenance"),
    });
    const worldSimPlugin = createWorldSimPlugin();
    void worldSimPlugin.onLoad({
      manifest: worldSimPlugin.manifest,
      services,
      workspaceRoot: workspace,
      config,
      log: createLogger("world-sim"),
    });
    const hooks = aggregateHooks([provenancePlugin.hooks, worldSimPlugin.hooks]);
    kernel.setHooks(hooks);

    const models = createModelRouter({ workspaceRoot: workspace });
    const engine = new RouterWorkerEngine({
      workspaceRoot: workspace,
      config,
      tools: kernel,
      ledger: kernel.ledger,
      snapshots: kernel.snapshots,
      models,
      hooksProvider: () => hooks,
      events: eventBus,
    });

    const result = await engine.run("write five files");

    // --- 1) Zero bloat: exactly the 5 scripted model calls (3 router + 2
    // worker turns) — no extra call for verification, provenance or
    // bookkeeping, and no provenance/verification noise in any prompt.
    assert.equal(result.status, "completed", result.error ?? "");
    assert.equal(mock.requests.length, 5, "only the scripted router+worker calls hit the endpoint");
    for (const request of mock.requests) {
      const serialized = JSON.stringify(request);
      assert.ok(
        !/provenance|WHOntology|worldsim|verify_pass|verify_fail/.test(serialized),
        `provenance/verification bookkeeping leaked into a model-facing payload: ${serialized.slice(0, 200)}`,
      );
    }

    // --- 2) Exact per-kind ledger arithmetic (no replayed, duplicated or
    // inflated events): 1 session_start + 5 llm_request + 5 verify_pass +
    // 6 snapshot (5 pre-effect + 1 session-final) + 5 tool_call + 1
    // session_end = 23 events, and NOTHING else.
    const all = kernel.ledger.listEvents({ sessionId: result.sessionId });
    const counts = new Map<string, number>();
    for (const event of all) {
      counts.set(event.kind, (counts.get(event.kind) ?? 0) + 1);
    }
    const expected: Array<[EventKind, number]> = [
      ["session_start", 1],
      ["llm_request", 5],
      ["verify_pass", 5],
      ["snapshot", 6],
      ["tool_call", 5],
      ["session_end", 1],
    ];
    assert.deepEqual(
      [...counts.entries()].sort(([a], [b]) => a.localeCompare(b)),
      expected
        .map(([kind, count]) => [kind, count] as [string, number])
        .sort(([a], [b]) => a.localeCompare(b)),
      `the ledger carries exactly the structural events (total ${all.length})`,
    );
    assert.equal(all.length, 23, "no extra events of any kind (zero bloat)");
    assert.equal(kernel.ledger.listCandidates().length, 0, "no evolution candidates in the normal path");

    // --- 3) WH completeness: exactly 5 nodes, one per mutating step, with
    // the full parent chain (4 parent links) and COMPLETE per-step diffs.
    const nodes = kernel.ledger.listProvenanceNodes(result.sessionId);
    assert.equal(nodes.length, 5, "exactly one WH node per mutating step");
    assert.deepEqual(
      nodes.map((node) => node.stepLabel),
      ["step_01", "step_02", "step_03", "step_04", "step_05"],
    );
    for (let i = 1; i < nodes.length; i++) {
      assert.equal(nodes[i].parentNodeId, nodes[i - 1].nodeId, `step_${i + 1} links to its parent step`);
    }
    assert.equal(nodes.filter((node) => node.status === "committed").length, 5, "every step committed");
    assert.equal(nodes.filter((node) => node.how.exitCode === 0).length, 5, "every step's exit code recorded");
    // Every node's HOW diff carries its OWN file's full content — the diff is
    // complete, not truncated to a summary.
    for (let i = 0; i < nodes.length; i++) {
      assert.ok(
        nodes[i].how.diff.includes(`PINMARK-${FILES[i]}`),
        `node step_0${i + 1} diff is complete for ${FILES[i]}`,
      );
      assert.ok(
        nodes[i].how.diff.includes(`+++ b/${FILES[i]}`),
        `node step_0${i + 1} diff names its target file`,
      );
    }
    // WHEN intervals are closed (the final session snapshot closes node 5).
    assert.ok(nodes.every((node) => node.when.completed !== undefined), "every node's WHEN interval is closed");

    // --- 4) The compiled WH graph follows exact edge arithmetic: 1 IntentEdge
    // + 4 CausalEdge (the parent chain) + 5 ArtifactEdge (one per artifact) +
    // 5 VerifyEdge (world-sim's per-effect verdicts) — and compiles with ZERO
    // additional model calls (provenance is zero-token by design).
    const provenance = createProvenanceService({
      ledger: kernel.ledger,
      snapshots: kernel.snapshots,
      models,
      workspaceRoot: workspace,
      config,
    });
    const graph = await provenance.compile(result.sessionId);
    assert.equal(graph.nodes.length, 5);
    assert.equal(graph.nodes[0].id, nodes[0].nodeId, "the compiled graph reflects the recorded nodes");
    const byType = new Map<string, number>();
    for (const edge of graph.edges) {
      byType.set(edge.type, (byType.get(edge.type) ?? 0) + 1);
    }
    assert.deepEqual(
      [...byType.entries()].sort(([a], [b]) => a.localeCompare(b)),
      [
        ["ArtifactEdge", 5],
        ["CausalEdge", 4],
        ["IntentEdge", 1],
        ["VerifyEdge", 5],
      ],
      "the compiled graph's edges follow exact arithmetic",
    );
    assert.equal(graph.edges.length, 15, "no duplicate or spurious edges");
    assert.equal(mock.requests.length, 5, "compiling the WH graph spent zero model tokens");
    // Every compiled node keeps the complete diff channel.
    for (let i = 0; i < graph.nodes.length; i++) {
      assert.ok(graph.nodes[i].how.diff.includes(`PINMARK-${FILES[i]}`));
    }

    // --- 5) The run's own artifacts all exist on disk (the graph is not a
    // fiction over an empty workspace).
    for (const file of FILES) {
      assert.ok(fs.existsSync(path.join(workspace, file)), `${file} was written`);
    }

    kernel.ledger.close();
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await mock.stop();
  }
});
