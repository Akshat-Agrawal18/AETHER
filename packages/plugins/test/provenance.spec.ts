/**
 * @aether/plugins — provenance-ontology tests: zero-token capture through a
 * real kernel pipeline, WH graph compilation, lazy (zero-model) enrichment,
 * and exact time-travel rewind semantics.
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Kernel, SqliteLedger } from "@aether/kernel";
import { ServiceContainer, Services, defaultConfig } from "@aether/plugin-sdk";
import type { AetherConfig, ModelRouterService } from "@aether/plugin-sdk";
import { createProvenancePlugin, createProvenanceService } from "../src/provenance";
import { createWorldSimPlugin } from "../src/world-sim";

interface Setup {
  kernel: Kernel;
  ledger: SqliteLedger;
  workspaceRoot: string;
  config: AetherConfig;
  modelCalls: number;
  dispose(): void;
}

function makeSetup(modelMode: "dead" | "json" = "dead"): Setup {
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aether-prov-"));
  fs.mkdirSync(path.join(workspaceRoot, ".aether"), { recursive: true });
  const config = defaultConfig(workspaceRoot);
  const kernel = new Kernel({ workspaceRoot, config });
  const services = new ServiceContainer();
  services.register(Services.Ledger, kernel.ledger);
  services.register(Services.Snapshots, kernel.snapshots);
  let modelCalls = 0;
  const models: ModelRouterService = {
    route: () => ({
      id: "stub",
      complete: async () => {
        modelCalls += 1;
        if (modelMode === "dead") throw new Error("endpoint offline");
        return {
          message: {
            role: "assistant",
            content: JSON.stringify({ step_01: "why one", step_02: "why two", step_03: "why three" }),
          },
          usage: { promptTokens: 1, completionTokens: 1 },
          profileId: "stub",
          model: "stub",
          elapsedMs: 1,
        };
      },
    }),
    listProfiles: () => [],
  };
  const plugin = createProvenancePlugin();
  void plugin.onLoad({
    manifest: plugin.manifest,
    services,
    workspaceRoot,
    config,
    log: { debug() {}, info() {}, warn() {}, error() {} },
  });
  kernel.setHooks(plugin.hooks);
  const service = createProvenanceService({
    ledger: kernel.ledger,
    snapshots: kernel.snapshots,
    models,
    workspaceRoot,
    config,
  });
  services.register(Services.Provenance, service as never);
  return {
    kernel,
    ledger: kernel.ledger,
    workspaceRoot,
    config,
    get modelCalls() {
      return modelCalls;
    },
    service,
    dispose() {
      kernel.ledger.close();
      fs.rmSync(workspaceRoot, { recursive: true, force: true });
    },
  } as Setup & { service: ReturnType<typeof createProvenanceService> };
}

type SetupWithService = Setup & { service: ReturnType<typeof createProvenanceService> };

test("capture records WH nodes with closed WHEN intervals as effects land", async () => {
  const setup = makeSetup() as SetupWithService;
  try {
    const session = setup.ledger.beginSession("build a page");
    await setup.kernel.execute({
      tool: "file_write",
      args: { path: "index.html", content: "<!DOCTYPE html><html><body></body></html>" },
      sessionId: session.sessionId,
      parentTaskId: "task_01",
    });
    await setup.kernel.execute({
      tool: "file_write",
      args: { path: "styles.css", content: "body{margin:0}\n" },
      sessionId: session.sessionId,
      parentTaskId: "task_02",
    });
    // The engine's final snapshot closes the last node's WHEN interval.
    setup.kernel.snapshots.snapshot("session:completed", session.sessionId);

    const nodes = setup.ledger.listProvenanceNodes(session.sessionId);
    assert.equal(nodes.length, 2);
    assert.deepEqual(nodes.map((node) => node.stepLabel), ["step_01", "step_02"]);
    assert.equal(nodes[0].what, "file_write index.html");
    assert.equal(nodes[0].which.tool, "file_write");
    assert.equal(nodes[0].which.target, "index.html");
    assert.ok(nodes[0].how.diff.includes("+<!DOCTYPE html>"));
    assert.equal(nodes[0].how.exitCode, 0);
    assert.equal(nodes[0].why.parentGoalId, "task_01");
    assert.match(nodes[0].when.began, /^[0-9a-f]{40}$/);
    assert.match(nodes[0].when.completed ?? "", /^[0-9a-f]{40}$/);
    assert.equal(nodes[1].parentNodeId, nodes[0].nodeId);
    assert.equal(nodes[1].status, "committed");
    // ZERO model tokens were spent capturing any of this.
    assert.equal(setup.modelCalls, 0);
  } finally {
    setup.dispose();
  }
});

test("blocked effects become simulated nodes with the denial note", async () => {
  const setup = makeSetup() as SetupWithService;
  try {
    const session = setup.ledger.beginSession("goal");
    await setup.kernel.execute({
      tool: "file_write",
      args: { path: "../escape.txt", content: "nope" },
      sessionId: session.sessionId,
    });
    const nodes = setup.ledger.listProvenanceNodes(session.sessionId);
    assert.equal(nodes.length, 1);
    assert.equal(nodes[0].status, "simulated");
    assert.match(nodes[0].why.note ?? "", /escapes workspace root/);
    assert.equal(nodes[0].how.diff, "");
    assert.equal(nodes[0].how.exitCode, 1);
  } finally {
    setup.dispose();
  }
});

test("compile builds the WH graph deterministically with zero model calls", async () => {
  const setup = makeSetup() as SetupWithService;
  try {
    const session = setup.ledger.beginSession("build a page");
    await setup.kernel.execute({
      tool: "file_write",
      args: {
        path: "index.html",
        content: "<!DOCTYPE html>\n<html>\n<head></head>\n<body>\n<div id=\"app\">hi</div>\n</body>\n</html>\n",
      },
      sessionId: session.sessionId,
      parentTaskId: "task_01",
    });
    await setup.kernel.execute({
      tool: "file_write",
      args: { path: "app.css", content: "body{}\n" },
      sessionId: session.sessionId,
      parentTaskId: "task_02",
    });
    setup.kernel.snapshots.snapshot("session:completed", session.sessionId);

    const first = await setup.service.compile(session.sessionId);
    const second = await setup.service.compile(session.sessionId);
    assert.equal(setup.modelCalls, 0, "deterministic compile spends zero model tokens");
    assert.deepEqual(first, second, "identical inputs compile identically");

    assert.equal(first["@type"], "WHOntologyGraph");
    assert.equal(first.goal, "build a page");
    assert.equal(first.nodes.length, 2);
    const intentEdge = first.edges.find((edge) => edge.type === "IntentEdge");
    assert.equal(intentEdge?.to, first.nodes[0].id);
    const causal = first.edges.filter((edge) => edge.type === "CausalEdge");
    assert.deepEqual(
      causal.map((edge) => [edge.from, edge.to]),
      [[first.nodes[0].id, first.nodes[1].id]],
    );
    // HOW symbols are extracted deterministically from the diff.
    assert.ok(first.nodes[0].how.symbols.length > 0);
  } finally {
    setup.dispose();
  }
});

test("compile with enrichment=local attaches narratives (best effort)", async () => {
  const setup = makeSetup("json") as SetupWithService;
  try {
    const session = setup.ledger.beginSession("build a page");
    await setup.kernel.execute({
      tool: "file_write",
      args: { path: "index.html", content: "<!DOCTYPE html><html></html>" },
      sessionId: session.sessionId,
    });
    setup.kernel.snapshots.snapshot("session:completed", session.sessionId);
    const graph = await setup.service.compile(session.sessionId, { enrichment: "local" });
    assert.equal(setup.modelCalls, 1, "exactly one utility call");
    assert.equal(graph.nodes[0].why.narrative, "why one");
  } finally {
    setup.dispose();
  }
});

test("rewind restores the workspace exactly and reverts downstream nodes", async () => {
  const setup = makeSetup() as SetupWithService;
  try {
    const session = setup.ledger.beginSession("build a page");
    await setup.kernel.execute({
      tool: "file_write",
      args: { path: "index.html", content: "<!DOCTYPE html><html></html>" },
      sessionId: session.sessionId,
    });
    await setup.kernel.execute({
      tool: "file_write",
      args: { path: "styles.css", content: "body{}\n" },
      sessionId: session.sessionId,
    });
    await setup.kernel.execute({
      tool: "file_write",
      args: { path: "script.js", content: "console.log(1);\n" },
      sessionId: session.sessionId,
    });
    setup.kernel.snapshots.snapshot("session:completed", session.sessionId);

    const result = await setup.service.rewind(session.sessionId, "step_01");
    assert.ok(fs.existsSync(path.join(setup.workspaceRoot, "index.html")));
    assert.equal(fs.existsSync(path.join(setup.workspaceRoot, "styles.css")), false);
    assert.equal(fs.existsSync(path.join(setup.workspaceRoot, "script.js")), false);
    assert.deepEqual(result.removedFiles.sort(), ["script.js", "styles.css"]);
    assert.deepEqual(result.revertedNodes.sort(), [
      `${session.sessionId}#step_02`,
      `${session.sessionId}#step_03`,
    ]);
    assert.ok(result.elapsedMs < 2000);

    const nodes = setup.ledger.listProvenanceNodes(session.sessionId);
    assert.equal(nodes[0].status, "committed");
    assert.equal(nodes[1].status, "reverted");
    assert.equal(nodes[2].status, "reverted");

    // Rewinding by full node id: idempotent — step_03 already transitioned to
    // reverted in the first rewind, so this reports no new transitions.
    const again = await setup.service.rewind(session.sessionId, `${session.sessionId}#step_02`);
    assert.deepEqual(again.revertedNodes, []);

    // The rewind event was recorded in the ledger.
    assert.ok(
      setup.ledger
        .listEvents({ sessionId: session.sessionId, kinds: ["rewind"] })
        .every((event) => typeof event.snapshotSha === "string"),
    );
  } finally {
    setup.dispose();
  }
});

test("REGRESSION: rewinding a post-rewind step never resurrects reverted files", async () => {
  const setup = makeSetup() as SetupWithService;
  try {
    const session = setup.ledger.beginSession("goal");
    await setup.kernel.execute({
      tool: "file_write",
      args: { path: "first.txt", content: "one\n" },
      sessionId: session.sessionId,
    });
    await setup.kernel.execute({
      tool: "file_write",
      args: { path: "second.txt", content: "two\n" },
      sessionId: session.sessionId,
    });
    setup.kernel.snapshots.snapshot("session:completed", session.sessionId);

    // Rewind past second.txt, then mutate again.
    await setup.service.rewind(session.sessionId, "step_01");
    assert.equal(fs.existsSync(path.join(setup.workspaceRoot, "second.txt")), false);
    await setup.kernel.execute({
      tool: "file_write",
      args: { path: "third.txt", content: "three\n" },
      sessionId: session.sessionId,
    });

    // Rewinding the step_03 node (created AFTER the rewind) must restore the
    // post-rewind state — not the pre-rewind tree with second.txt resurrected.
    const nodes = setup.ledger.listProvenanceNodes(session.sessionId);
    const step3 = nodes.find((node) => node.stepLabel === "step_03");
    assert.ok(step3, "the post-rewind step was captured");
    const result = await setup.service.rewind(session.sessionId, "step_03");
    assert.ok(fs.existsSync(path.join(setup.workspaceRoot, "first.txt")));
    assert.ok(fs.existsSync(path.join(setup.workspaceRoot, "third.txt")));
    assert.equal(
      fs.existsSync(path.join(setup.workspaceRoot, "second.txt")),
      false,
      "REGRESSION: the reverted file must stay reverted",
    );
    assert.deepEqual(result.removedFiles, []);
  } finally {
    setup.dispose();
  }
});

test("rewind rejects unknown sessions, refs and cross-session node ids", async () => {
  const setup = makeSetup() as SetupWithService;
  try {
    const sessionA = setup.ledger.beginSession("a");
    await setup.kernel.execute({
      tool: "file_write",
      args: { path: "a.txt", content: "a" },
      sessionId: sessionA.sessionId,
    });
    setup.kernel.snapshots.snapshot("session:completed", sessionA.sessionId);
    const sessionB = setup.ledger.beginSession("b");

    await assert.rejects(() => setup.service.rewind(sessionB.sessionId, "step_01"), /rewind target not found/);
    await assert.rejects(() => setup.service.rewind(sessionA.sessionId, "step_99"), /rewind target not found/);
    await assert.rejects(
      () => setup.service.rewind(sessionB.sessionId, `${sessionA.sessionId}#step_01`),
      /rewind target not found/,
      "a node id from ANOTHER session must not resolve",
    );
    await assert.rejects(
      () => setup.service.rewind(sessionA.sessionId, `${sessionA.sessionId}#step_0`),
      /rewind target not found/,
      "prefix matching must be rejected",
    );
  } finally {
    setup.dispose();
  }
});

test("compile rejects unknown sessions", async () => {
  const setup = makeSetup() as SetupWithService;
  try {
    await assert.rejects(() => setup.service.compile("sess_ghost"), /no session sess_ghost/);
  } finally {
    setup.dispose();
  }
});

test("failed mutating calls become FAILED nodes, never committed", async () => {
  const setup = makeSetup() as SetupWithService;
  try {
    const session = setup.ledger.beginSession("goal");
    // A file_patch whose target does not exist: the call RUNS (not blocked)
    // and fails with a non-zero exit code.
    await setup.kernel.execute({
      tool: "file_patch",
      args: { path: "ghost.txt", find: "a", replace: "b" },
      sessionId: session.sessionId,
      parentTaskId: "task_01",
    });
    setup.kernel.snapshots.snapshot("session:completed", session.sessionId);

    const nodes = setup.ledger.listProvenanceNodes(session.sessionId);
    assert.equal(nodes.length, 1);
    assert.equal(nodes[0].status, "failed", "a run-but-failed effect is a FAILED node");
    assert.equal(nodes[0].how.exitCode, 1);
    assert.match(nodes[0].when.began, /^[0-9a-f]{40}$/, "failed effects still carry their pre-snapshot");

    const graph = await setup.service.compile(session.sessionId);
    assert.equal(graph.nodes[0].status, "failed");
  } finally {
    setup.dispose();
  }
});

test("argument-to-effect sources land in the WHY channel, garbage filtered", async () => {
  const setup = makeSetup() as SetupWithService;
  try {
    const session = setup.ledger.beginSession("build a page");
    await setup.kernel.execute({
      tool: "file_write",
      args: { path: "index.html", content: "<!DOCTYPE html><html></html>" },
      sessionId: session.sessionId,
      parentTaskId: "task_01",
      reason: "write the landing page shell",
      sources: ["user_prompt", "tool_output", "bogus_source", 42 as unknown as string],
    });
    setup.kernel.snapshots.snapshot("session:completed", session.sessionId);

    const nodes = setup.ledger.listProvenanceNodes(session.sessionId);
    assert.deepEqual(nodes[0].why.sources, ["user_prompt", "tool_output"], "invalid sources are filtered");
    // The gate flagged the untrusted tool_output -> file_write crossing under
    // the default policy; the WHY channel surfaces it verbatim.
    assert.match(nodes[0].why.trustBoundary ?? "", /untrusted:tool_output -> file_write/);

    // The intent line itself is persisted with the tool_call event.
    const toolCall = setup.ledger
      .listEvents({ sessionId: session.sessionId, kinds: ["tool_call"] })
      .find((event) => event.toolName === "file_write");
    const payload = JSON.parse(toolCall?.payloadJson ?? "{}") as { reason?: string; sources?: string[] };
    assert.equal(payload.reason, "write the landing page shell");
    assert.deepEqual(payload.sources, ["user_prompt", "tool_output"]);

    const graph = await setup.service.compile(session.sessionId);
    assert.deepEqual(graph.nodes[0].why.sources, ["user_prompt", "tool_output"]);
    assert.match(graph.nodes[0].why.trustBoundary ?? "", /untrusted:tool_output -> file_write/);
  } finally {
    setup.dispose();
  }
});

test("rewind relabels the session `reverted`; a no-op rewind keeps the label", async () => {
  const setup = makeSetup() as SetupWithService;
  try {
    const session = setup.ledger.beginSession("build a page");
    await setup.kernel.execute({
      tool: "file_write",
      args: { path: "index.html", content: "<!DOCTYPE html><html></html>" },
      sessionId: session.sessionId,
    });
    await setup.kernel.execute({
      tool: "file_write",
      args: { path: "styles.css", content: "body{}\n" },
      sessionId: session.sessionId,
    });
    setup.kernel.snapshots.snapshot("session:completed", session.sessionId);
    setup.ledger.endSession(session.sessionId, "completed");
    const endedAt = setup.ledger.getSession(session.sessionId)?.endedAtMs;

    await setup.service.rewind(session.sessionId, "step_01");
    const after = setup.ledger.getSession(session.sessionId);
    assert.equal(after?.status, "reverted", "the sessions list reflects the rewind");
    assert.equal(after?.endedAtMs, endedAt, "the original end timestamp is preserved");

    // Rewinding to the LAST node reverts nothing — the label stays.
    await setup.service.rewind(session.sessionId, "step_01");
    assert.equal(setup.ledger.getSession(session.sessionId)?.status, "reverted");
  } finally {
    setup.dispose();
  }
});

test("rewinding to a snapshot-less node fails with a descriptive error", async () => {
  const setup = makeSetup() as SetupWithService;
  try {
    const session = setup.ledger.beginSession("goal");
    // A blocked write: no pre-snapshot, when.began is empty.
    await setup.kernel.execute({
      tool: "file_write",
      args: { path: "../escape.txt", content: "nope" },
      sessionId: session.sessionId,
    });
    const nodes = setup.ledger.listProvenanceNodes(session.sessionId);
    assert.equal(nodes[0].when.began, "");

    await assert.rejects(
      () => setup.service.rewind(session.sessionId, "step_01"),
      /recorded no snapshot/,
    );
  } finally {
    setup.dispose();
  }
});


test("compile materializes typed causal relations: triggered_by, mutates, depends_on, verifies, rolls_back", async () => {
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aether-prov-rel-"));
  fs.mkdirSync(path.join(workspaceRoot, ".aether"), { recursive: true });
  const config = defaultConfig(workspaceRoot);
  const kernel = new Kernel({ workspaceRoot, config });
  const services = new ServiceContainer();
  services.register(Services.Ledger, kernel.ledger);
  services.register(Services.Snapshots, kernel.snapshots);
  const models: ModelRouterService = {
    route: () => ({
      id: "stub",
      complete: async () => {
        throw new Error("endpoint offline");
      },
    }),
    listProfiles: () => [],
  };
  // Compose the REAL world-sim and provenance plugins, exactly as the runtime
  // registry aggregates them: world-sim verifies every mutation, provenance
  // observes every event.
  const worldSim = createWorldSimPlugin();
  const provenance = createProvenancePlugin();
  const pluginCtx = {
    services,
    workspaceRoot,
    config,
    log: { debug() {}, info() {}, warn() {}, error() {} },
  };
  await worldSim.onLoad({ manifest: worldSim.manifest, ...pluginCtx });
  await provenance.onLoad({ manifest: provenance.manifest, ...pluginCtx });
  kernel.setHooks({
    onEffect: (req) => worldSim.hooks!.onEffect!(req),
    onEvent: (event) => provenance.hooks!.onEvent!(event),
  });
  const service = createProvenanceService({
    ledger: kernel.ledger,
    snapshots: kernel.snapshots,
    models,
    workspaceRoot,
    config,
  });
  try {
    const session = kernel.ledger.beginSession("typed relations");
    // Two mutations of the SAME artifact: node 2 depends_on node 1.
    await kernel.execute({
      tool: "file_write",
      args: { path: "index.html", content: "<!DOCTYPE html><html><body><div>a</div></body></html>" },
      sessionId: session.sessionId,
      parentTaskId: "task_01",
    });
    await kernel.execute({
      tool: "file_write",
      args: { path: "index.html", content: "<!DOCTYPE html><html><body><div>b</div></body></html>" },
      sessionId: session.sessionId,
      parentTaskId: "task_02",
    });
    kernel.snapshots.snapshot("session:completed", session.sessionId);

    const graph = await service.compile(session.sessionId);
    assert.equal(graph.nodes.length, 2);

    // triggered_by: intent and causal chain.
    const intent = graph.edges.find((edge) => edge.type === "IntentEdge");
    assert.equal(intent?.relation, "triggered_by");
    const causal = graph.edges.find((edge) => edge.type === "CausalEdge");
    assert.equal(causal?.relation, "triggered_by");

    // mutates: both nodes -> artifact:index.html.
    const mutates = graph.edges.filter((edge) => edge.type === "ArtifactEdge");
    assert.equal(mutates.length, 2);
    for (const edge of mutates) {
      assert.equal(edge.relation, "mutates");
      assert.equal(edge.to, "artifact:index.html");
    }

    // depends_on: node 2 re-touched the artifact node 1 mutated.
    const depends = graph.edges.find((edge) => edge.type === "DependsEdge");
    assert.deepEqual(
      { from: depends?.from, to: depends?.to, relation: depends?.relation },
      { from: graph.nodes[0].id, to: graph.nodes[1].id, relation: "depends_on" },
    );
    assert.equal(depends?.label, "index.html");

    // verifies: world-sim's real verify_pass events matched to both nodes.
    const verifies = graph.edges.filter((edge) => edge.type === "VerifyEdge");
    assert.equal(verifies.length, 2, "both file_writes were shadow-verified");
    for (const edge of verifies) {
      assert.equal(edge.relation, "verifies");
      assert.match(edge.from, /^verify:/);
    }
    const verifyTargets = verifies.map((edge) => edge.to).sort();
    assert.deepEqual(verifyTargets, [graph.nodes[0].id, graph.nodes[1].id]);

    // rolls_back: rewind node 1 -> node 2 rolled back, edge recorded.
    await service.rewind(session.sessionId, "step_01");
    const afterRewind = await service.compile(session.sessionId);
    const rollsBack = afterRewind.edges.filter((edge) => edge.type === "RewindEdge");
    assert.equal(rollsBack.length, 1);
    assert.equal(rollsBack[0].relation, "rolls_back");
    assert.equal(rollsBack[0].to, graph.nodes[1].id);
    assert.match(rollsBack[0].from, /^rewind:/);

    // Determinism still holds with the full relation set.
    const again = await service.compile(session.sessionId);
    assert.deepEqual(afterRewind, again);
  } finally {
    kernel.ledger.close();
    fs.rmSync(workspaceRoot, { recursive: true, force: true });
  }
});

test("REGRESSION: a ledger failure after restore is loud, never a silent half-rewind", async () => {
  const setup = makeSetup() as SetupWithService;
  try {
    const session = setup.ledger.beginSession("build a page");
    await setup.kernel.execute({
      tool: "file_write",
      args: { path: "index.html", content: "<!DOCTYPE html><html></html>" },
      sessionId: session.sessionId,
    });
    await setup.kernel.execute({
      tool: "file_write",
      args: { path: "styles.css", content: "body{}\n" },
      sessionId: session.sessionId,
    });
    setup.kernel.snapshots.snapshot("session:completed", session.sessionId);

    // A ledger whose appendEvent fails exactly on `rewind` events — the
    // deterministic probe for the post-restore failure window.
    const flakyLedger: typeof setup.ledger = new Proxy(setup.ledger, {
      get(target, prop, receiver) {
        if (prop === "appendEvent") {
          return (input: { kind: string }) => {
            if (input.kind === "rewind") throw new Error("simulated ledger failure");
            return target.appendEvent(input as never);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    const flakyService = createProvenanceService({
      ledger: flakyLedger,
      snapshots: setup.kernel.snapshots,
      models: { route: () => ({ id: "s", complete: async () => ({}) as never }), listProfiles: () => [] },
      workspaceRoot: setup.workspaceRoot,
      config: setup.config,
    });

    // The failure PROPAGATES (no silent success)...
    await assert.rejects(() => flakyService.rewind(session.sessionId, "step_01"), /simulated ledger failure/);
    // ...while the workspace restore (the ground truth) DID land.
    assert.ok(fs.existsSync(path.join(setup.workspaceRoot, "index.html")));
    assert.equal(fs.existsSync(path.join(setup.workspaceRoot, "styles.css")), false);
    // The ledger-record ordering means nodes were reverted before the event
    // write failed — the divergence is visible and consistent with the
    // restored workspace, and the session is NOT silently relabeled.
    const nodes = setup.ledger.listProvenanceNodes(session.sessionId);
    assert.equal(nodes[1].status, "reverted");
    assert.equal(setup.ledger.getSession(session.sessionId)?.status, "active");
  } finally {
    setup.dispose();
  }
});

test("REGRESSION: the rewind event is recorded before the session relabel", async () => {
  const setup = makeSetup() as SetupWithService;
  try {
    const session = setup.ledger.beginSession("build a page");
    await setup.kernel.execute({
      tool: "file_write",
      args: { path: "index.html", content: "<!DOCTYPE html><html></html>" },
      sessionId: session.sessionId,
    });
    await setup.kernel.execute({
      tool: "file_write",
      args: { path: "styles.css", content: "body{}\n" },
      sessionId: session.sessionId,
    });
    setup.kernel.snapshots.snapshot("session:completed", session.sessionId);

    await setup.service.rewind(session.sessionId, "step_01");
    // A successful rewind leaves BOTH the event and the relabel in place.
    const rewindEvents = setup.ledger.listEvents({ sessionId: session.sessionId, kinds: ["rewind"] });
    assert.equal(rewindEvents.length, 1);
    assert.equal(setup.ledger.getSession(session.sessionId)?.status, "reverted");
  } finally {
    setup.dispose();
  }
});

test("REGRESSION: a blocked call does not leave the step before it open", async () => {
  const setup = makeSetup() as SetupWithService;
  try {
    const session = setup.ledger.beginSession("goal");
    const write = (file: string) =>
      setup.kernel.execute({ tool: "file_write", args: { path: file, content: "x\n" }, sessionId: session.sessionId });
    await write("a.txt");
    await write("../escape.txt");
    await write("b.txt");
    setup.kernel.snapshots.snapshot("session:completed", session.sessionId);

    await setup.service.rewind(session.sessionId, "step_01");
    assert.equal(fs.existsSync(path.join(setup.workspaceRoot, "a.txt")), true, "step_01's own effect survives");
    assert.equal(fs.existsSync(path.join(setup.workspaceRoot, "b.txt")), false);
  } finally {
    setup.dispose();
  }
});
