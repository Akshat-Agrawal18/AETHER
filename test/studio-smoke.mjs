/**
 * AETHER studio live smoke test.
 *
 * Boots the REAL Next.js studio (next dev, isolated port + temp workspace
 * with a scripted loopback model server), then exercises every API route the
 * UI depends on — including the security boundaries — through real HTTP:
 *
 *   node test/studio-smoke.mjs
 *
 * Time-travel symmetry: rewind and fork are proven through BOTH surfaces —
 * the dedicated mutation routes (/api/provenance/:id/rewind and
 * /api/provenance/:id/fork) and the backward-compatible fork body on
 * POST /api/run — with identical pre-flight validation (unknown session,
 * unknown/prefix/cross-session node refs, empty provenance, snapshot-less
 * nodes), identical labels (rewind → `reverted`, fork → `forked`) and the
 * shared single-flight 409 boundary.
 *
 * Requirements: `npm run build` once (workspace packages must have dist/).
 */

import { execFile, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STUDIO_DIR = path.join(REPO_ROOT, "apps", "studio");
const KERNEL_DIST = path.join(REPO_ROOT, "packages", "kernel", "dist", "index.js");
const PORT = Number(process.env.AETHER_STUDIO_SMOKE_PORT ?? 3217);
const BASE = `http://127.0.0.1:${PORT}`;

// The smoke suite pins the unknown-override marker on /api/models; an
// operator running it against a real studio must not have this set.
delete process.env.AETHER_UTILITY_PROFILE;

/**
 * Kill-tree handles for EVERY spawned dev tree, registered by main() and
 * shared with the process guards. The smoke may boot a second server (the
 * preview-policy opt-in pass) after stopping the first — both (or whichever
 * are alive) are taken down on ANY exit path.
 */
const devTrees = [];
let killDevTree = null;

/**
 * Process-level guards: a crash, an unhandled rejection, a signal or a piped
 * consumer exiting early (e.g. `| head`) must NEVER orphan the dev server —
 * a leaked next-server holds the port and hard-fails every later run. The
 * dev tree is taken down on ANY exit path; the temp workspace is disposable.
 */
function installProcessGuards() {
  const die = (code) => {
    try {
      killDevTree?.();
    } catch {
      // Best effort — the OS will reclaim the rest.
    }
    process.exit(code);
  };
  process.on("SIGINT", () => die(130));
  process.on("SIGTERM", () => die(143));
  process.on("uncaughtException", (error) => {
    console.error("studio smoke crashed:", error);
    die(1);
  });
  process.on("unhandledRejection", (reason) => {
    console.error("studio smoke crashed (unhandled rejection):", reason);
    die(1);
  });
  // EPIPE on stdout (a `| head` consumer closing early) surfaces as an
  // async 'error' event, NOT a throw inside main's try — without this
  // swallow it crashes the process before main's finally can clean up.
  process.stdout?.on?.("error", () => {});
  process.stderr?.on?.("error", () => {});
}

let failures = 0;
function check(label, condition, detail = "") {
  if (condition) {
    console.log(`  ok    ${label}`);
  } else {
    failures += 1;
    console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ""}`);
  }
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchJson(url, init) {
  const response = await fetch(url, init);
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  return { status: response.status, body };
}

/** POSTs a JSON body and returns { status, frames, done } for an SSE stream. */
async function fetchSse(url, body) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const contentType = response.headers.get("content-type") ?? "";
  const text = await response.text().catch(() => "");
  const frames = text
    .split("\n\n")
    .filter((frame) => frame.startsWith("data: "))
    .map((frame) => {
      try {
        return JSON.parse(frame.slice(6));
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  return {
    status: response.status,
    contentType,
    frames,
    done: frames.find((frame) => frame.type === "run_done"),
    failed: frames.find((frame) => frame.type === "run_failed"),
  };
}

// --- scripted loopback model server -----------------------------------------

function startMockModelServer() {
  const requests = [];
  const queue = [];
  const server = http.createServer((req, res) => {
    // A client that hangs up mid-body surfaces as a stream error; swallow it
    // instead of letting an unhandled 'error' event kill the smoke suite.
    req.on("error", () => {});
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      // Reachability probes (GET /v1/models from /api/models) get a plain 200;
      // only chat-completions POSTs consume the scripted queue. A reply may
      // carry `delayMs` to hold a run open (used for the single-flight 409
      // window so the probe is deterministic, never a race).
      if (req.method !== "POST") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      const reply = queue.shift() ?? { content: "done" };
      const respond = () => {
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
                message: {
                  role: "assistant",
                  content: reply.content ?? "",
                  ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
                },
                finish_reason: toolCalls.length > 0 ? "tool_calls" : "stop",
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 4 },
          }),
        );
      };
      if (typeof reply.delayMs === "number" && reply.delayMs > 0) {
        setTimeout(respond, reply.delayMs);
      } else {
        respond();
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}/v1`,
        requests,
        reply: (...replies) => queue.push(...replies),
        stop: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function scriptLandingPageRun(mock) {
  const subtasks = [
    { id: "task_01", goal: "write index.html", targetFiles: ["index.html"], tools: ["file_write"] },
    { id: "task_02", goal: "write styles.css", targetFiles: ["styles.css"], tools: ["file_write"] },
  ];
  mock.reply({ toolCalls: [{ name: "plan_task", arguments: { subtasks } }] });
  const files = {
    "write index.html": ["index.html", "<!DOCTYPE html>\n<html><body><h1>aether</h1></body></html>\n"],
    "write styles.css": ["styles.css", "body{margin:0}\n"],
  };
  for (const subtask of subtasks) {
    mock.reply({ toolCalls: [{ name: "dispatch_worker", arguments: { subtaskId: subtask.id } }] });
    mock.reply({ toolCalls: [{ name: "file_write", arguments: { path: files[subtask.goal][0], content: files[subtask.goal][1] } }] });
    mock.reply({ content: "written" });
  }
  mock.reply({ toolCalls: [{ name: "finalize", arguments: { summary: "built" } }] });
}

/** POST helper for the dedicated fork route. */
function postFork(sessionId, body) {
  return fetchJson(`${BASE}/api/provenance/${encodeURIComponent(sessionId)}/fork`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/**
 * Queues a reply that holds the NEXT model call open for `ms` — call it
 * BEFORE queueing a run's script so the delayed reply is consumed by the
 * run's very first model call, deterministically holding the run (and the
 * single-flight lock) open.
 */
function queueHold(mock, ms) {
  mock.reply({ content: "", delayMs: ms });
}

// --- main --------------------------------------------------------------------

async function main() {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "aether-studio-smoke-"));
  const mock = await startMockModelServer();
  fs.writeFileSync(
    path.join(workspace, "models.config.json"),
    JSON.stringify({
      profiles: { loopback: { tier: "local", baseUrl: mock.url, model: "loopback-model" } },
      defaults: { router: "loopback", worker: "loopback", utility: "loopback" },
    }),
    "utf8",
  );

  console.log("studio smoke: starting next dev…");
  // Fail fast when a previous run left a server behind: binding would silently
  // move to another port and every probe would hit the orphan instead.
  const portTaken = await new Promise((resolve) => {
    const probe = net.connect({ host: "127.0.0.1", port: PORT });
    probe.on("connect", () => {
      probe.destroy();
      resolve(true);
    });
    probe.on("error", () => resolve(false));
  });
  if (portTaken) {
    await mock.stop();
    fs.rmSync(workspace, { recursive: true, force: true });
    throw new Error(`port ${PORT} is already in use — a stale studio server is still running; kill it first`);
  }

  /**
   * Boots a next dev server for the smoke workspace. `detached: true` puts
   * the CLI and its next-server worker into their own process group so the
   * killer below can take the WHOLE tree down (a lone `dev.kill()` only
   * signals the direct child and can orphan the worker, which then holds the
   * port for the next run). Every spawned tree registers its killer with
   * `killDevTree`, which the process guards fire on ANY exit path.
   */
  const spawnDev = (extraEnv = {}) => {
    const dev = spawn(
      "node",
      [path.join(STUDIO_DIR, "node_modules", "next", "dist", "bin", "next"), "dev", "-p", String(PORT)],
      {
        cwd: STUDIO_DIR,
        env: {
          ...process.env,
          AETHER_WORKSPACE: workspace,
          NODE_ENV: "development",
          // Deliberately unknown utility profile: /api/models must surface the
          // misconfigured override (the router's route() throws for it while
          // listProfiles() would silently show the default). Runs stay functional
          // — the router/worker purposes are unaffected and the utility tier is
          // only used by best-effort enrichment, never by the smoke flows below.
          AETHER_UTILITY_PROFILE: "no-such-profile",
          ...extraEnv,
        },
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      },
    );
    const logs = [];
    dev.stdout.on("data", (chunk) => logs.push(String(chunk)));
    dev.stderr.on("data", (chunk) => logs.push(String(chunk)));
    const kill = () => {
      try {
        process.kill(-dev.pid, "SIGKILL"); // negative pid: the detached group
      } catch {
        // Group kill failed (already gone, or no group) — fall back to the child.
        dev.kill("SIGKILL");
      }
    };
    devTrees.push(kill);
    killDevTree = () => {
      for (const killOne of devTrees) {
        try {
          killOne();
        } catch {
          // Best effort — the guards sweep everything on exit anyway.
        }
      }
    };
    return { dev, logs, kill };
  };

  /** Waits for a dev server to accept /api/health (up to 150s: the first compile of the whole dev tree can be slow on a loaded machine). */
  const waitHealthy = async (logs) => {
    for (let attempt = 0; attempt < 150; attempt += 1) {
      try {
        const response = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(2000) });
        if (response.ok) return true;
      } catch {
        // not up yet
      }
      await wait(1000);
    }
    return false;
  };

  const { dev, logs: devLogs } = spawnDev();

  let healthy = false;
  try {
    healthy = await waitHealthy(devLogs);
    check("GET /api/health responds ok", healthy, devLogs.slice(-6).join(""));
    if (!healthy) throw new Error("studio never became healthy");

    const health = await fetchJson(`${BASE}/api/health`);
    check("health payload reports the workspace", health.body?.workspaceRoot === workspace, JSON.stringify(health.body).slice(0, 200));
    check("health payload lists the core plugins", Array.isArray(health.body?.plugins) && health.body.plugins.length === 3);
    check(
      "health payload surfaces the ledger chain format and verify verdict (read-only kernel consumption)",
      health.body?.ledgerIntegrity?.chainFormat === "v1" && health.body?.ledgerIntegrity?.ok === true,
      JSON.stringify(health.body?.ledgerIntegrity ?? null).slice(0, 200),
    );

    // --- workspace tree ---
    const tree = await fetchJson(`${BASE}/api/workspace/tree`);
    check("GET /api/workspace/tree lists files", tree.status === 200 && Array.isArray(tree.body?.files));
    check("tree hides .aether", !tree.body.files.some((entry) => entry.path.split("/").includes(".aether")));
    check("tree reports its warnings list", Array.isArray(tree.body?.warnings) && tree.body.warnings.length === 0);

    const models = await fetchJson(`${BASE}/api/models`);
    check("GET /api/models resolves the loopback profile", models.status === 200 && models.body?.profiles?.length === 3);
    check(
      "model profiles carry a live reachability verdict",
      models.body?.profiles?.every((profile) => profile.status === "reachable"),
      JSON.stringify(models.body?.profiles),
    );
    const utilityRow = models.body?.profiles?.find((profile) => profile.purpose === "utility");
    check(
      "models marks env overrides pointing at unknown profiles (id + unresolved)",
      utilityRow?.envOverride?.id === "no-such-profile" && utilityRow?.envOverride?.resolved === false,
      JSON.stringify(utilityRow),
    );
    check(
      "resolvable purposes carry no override marker",
      (models.body?.profiles ?? [])
        .filter((profile) => profile.purpose !== "utility")
        .every((profile) => profile.envOverride === undefined),
      JSON.stringify(models.body?.profiles),
    );

    const sessionsEmpty = await fetchJson(`${BASE}/api/sessions`);
    check("GET /api/sessions responds", sessionsEmpty.status === 200 && Array.isArray(sessionsEmpty.body?.sessions));

    const badSession = await fetchJson(`${BASE}/api/sessions/sess_unknown`);
    check("GET /api/sessions/:id 404s unknown sessions", badSession.status === 404);

    const provenanceMissing = await fetchJson(`${BASE}/api/provenance/sess_unknown`);
    check(
      "GET /api/provenance/:id 404s unknown sessions with the uniform message",
      provenanceMissing.status === 404 && provenanceMissing.body?.error === "unknown session: sess_unknown",
      JSON.stringify(provenanceMissing.body),
    );

    // --- run a goal through the SSE stream ---
    scriptLandingPageRun(mock);
    const runResponse = await fetch(`${BASE}/api/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ goal: "build a landing page" }),
    });
    check("POST /api/run streams SSE", runResponse.ok && (runResponse.headers.get("content-type") ?? "").includes("text/event-stream"));
    const runText = await runResponse.text();
    const frames = runText
      .split("\n\n")
      .filter((frame) => frame.startsWith("data: "))
      .map((frame) => JSON.parse(frame.slice(6)));
    const runDone = frames.find((frame) => frame.type === "run_done");
    check("the run stream completes with run_done", Boolean(runDone), runText.slice(-400));
    const sessionId = runDone?.sessionId;
    check("the run created files on disk", fs.existsSync(path.join(workspace, "index.html")) && fs.existsSync(path.join(workspace, "styles.css")));

    const badRun = await fetchJson(`${BASE}/api/run`, { method: "POST", body: "not json" });
    check("POST /api/run 400s malformed bodies", badRun.status === 400);

    // --- fork pre-flight on BOTH fork surfaces (shared validator) ---
    const forkUnknownSession = await fetchJson(`${BASE}/api/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "sess_unknown", nodeRef: "step_01", overridePrompt: "x" }),
    });
    check("POST /api/run 404s fork bodies with unknown sessions", forkUnknownSession.status === 404 && /unknown session: sess_unknown/.test(forkUnknownSession.body?.error ?? ""));
    const forkUnknownNode = await fetchJson(`${BASE}/api/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId, nodeRef: "step_99", overridePrompt: "x" }),
    });
    check("POST /api/run 404s fork bodies with unknown node refs", forkUnknownNode.status === 404);
    const forkPrefixRef = await fetchJson(`${BASE}/api/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId, nodeRef: `${sessionId}#step_0`, overridePrompt: "x" }),
    });
    check("POST /api/run 404s fork bodies with prefix node refs", forkPrefixRef.status === 404);

    // --- provenance on demand ---
    const graph = await fetchJson(`${BASE}/api/provenance/${sessionId}`);
    check("GET /api/provenance/:id compiles the WH graph", graph.status === 200 && graph.body?.nodes?.length === 2);
    check("graph nodes carry the five WH channels", graph.body.nodes.every(
      (node) => typeof node.what === "string" && node.which?.tool && typeof node.how?.diff === "string" && node.why && node.when?.began,
    ));
    check("graph exposes intent + causal edges",
      graph.body.edges.some((edge) => edge.type === "IntentEdge") && graph.body.edges.some((edge) => edge.type === "CausalEdge"));
    // v2: every edge carries a typed causal relation, and the mutating nodes
    // carry mutates + verifies relations (world-sim verified both writes).
    check("edges carry typed causal relations",
      graph.body.edges.every((edge) => typeof edge.relation === "string") &&
        graph.body.edges.some((edge) => edge.relation === "triggered_by") &&
        graph.body.edges.some((edge) => edge.relation === "mutates") &&
        graph.body.edges.some((edge) => edge.relation === "verifies"));
    // The route's only query param: `enrich=local` forwards the local-only WH
    // enrichment (graph stays compileable and shaped), and any OTHER value
    // degrades to the default "off" instead of erroring.
    const graphEnriched = await fetchJson(`${BASE}/api/provenance/${sessionId}?enrich=local`);
    check("GET /api/provenance/:id?enrich=local compiles the enriched graph",
      graphEnriched.status === 200 && graphEnriched.body?.nodes?.length === 2 &&
        graphEnriched.body?.edges?.length > 0,
      `got ${graphEnriched.status}`);
    const graphEnrichGarbage = await fetchJson(`${BASE}/api/provenance/${sessionId}?enrich=garbage`);
    check("an unrecognized enrich value degrades to the default off",
      graphEnrichGarbage.status === 200 && graphEnrichGarbage.body?.nodes?.length === 2,
      `got ${graphEnrichGarbage.status}`);

    // --- time travel: rewind (mutation route) ---
    const rewindBad = await fetchJson(`${BASE}/api/provenance/${sessionId}/rewind`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ nodeRef: "step_99" }),
    });
    check("rewind 404s unknown node refs with the error message", rewindBad.status === 404 && /rewind target not found/.test(rewindBad.body?.error ?? ""));
    const rewindUnknownSession = await fetchJson(`${BASE}/api/provenance/sess_unknown/rewind`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ nodeRef: "step_01" }),
    });
    check("rewind 404s unknown sessions", rewindUnknownSession.status === 404 && /unknown session: sess_unknown/.test(rewindUnknownSession.body?.error ?? ""));
    const rewindEmpty = await fetchJson(`${BASE}/api/provenance/${sessionId}/rewind`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    check("rewind 400s empty bodies", rewindEmpty.status === 400);

    const rewind = await fetchJson(`${BASE}/api/provenance/${sessionId}/rewind`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ nodeRef: "step_01" }),
    });
    check("rewind to step_01 succeeds", rewind.status === 200 && rewind.body?.nodeId === `${sessionId}#step_01`, JSON.stringify(rewind.body).slice(0, 200));
    check("rewind removed the later file", !fs.existsSync(path.join(workspace, "styles.css")));
    check("rewind kept the target file", fs.existsSync(path.join(workspace, "index.html")));
    const sessionsAfterRewind = await fetchJson(`${BASE}/api/sessions`);
    check(
      "rewind labels the session reverted (ledger + API agree)",
      sessionsAfterRewind.body?.sessions?.find((s) => s.sessionId === sessionId)?.status === "reverted",
      JSON.stringify(sessionsAfterRewind.body?.sessions?.find((s) => s.sessionId === sessionId)),
    );

    const graphAfter = await fetchJson(`${BASE}/api/provenance/${sessionId}`);
    check("graph reflects the reversion", graphAfter.body.nodes.find((node) => node.label === "step_02")?.status === "reverted");

    // --- backward compatibility: fork through the run endpoint ---
    mock.reply(
      { toolCalls: [{ name: "plan_task", arguments: { subtasks: [{ id: "task_01", goal: "rewrite index.html", targetFiles: ["index.html"], tools: ["file_write"] }] } }] },
      { toolCalls: [{ name: "dispatch_worker", arguments: { subtaskId: "task_01" } }] },
      { toolCalls: [{ name: "finalize", arguments: { summary: "forked" } }] },
      { toolCalls: [{ name: "file_write", arguments: { path: "index.html", content: "<!DOCTYPE html>\n<html><body><h1>forked</h1></body></html>\n" } }] },
      { content: "rewritten" },
    );
    const forkResponse = await fetch(`${BASE}/api/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId, nodeRef: `${sessionId}#step_01`, overridePrompt: "use a forked headline" }),
    });
    const forkText = await forkResponse.text();
    const forkDone = forkText
      .split("\n\n")
      .filter((frame) => frame.startsWith("data: "))
      .map((frame) => JSON.parse(frame.slice(6)))
      .find((frame) => frame.type === "run_done");
    check("the fork run completes", Boolean(forkDone), forkText.slice(-300));
    check("the fork rewrote the deliverable", /forked/.test(fs.readFileSync(path.join(workspace, "index.html"), "utf8")));
    const childSessionId = forkDone?.sessionId;

    // --- the dedicated fork route: symmetric with rewind and `aether fork` ---
    const forkRouteMalformed = await fetchJson(`${BASE}/api/provenance/${sessionId}/fork`, {
      method: "POST",
      body: "not json",
    });
    check("fork route 400s malformed bodies", forkRouteMalformed.status === 400);
    const forkRouteEmpty = await postFork(sessionId, {});
    check("fork route 400s empty bodies", forkRouteEmpty.status === 400 && /nodeRef/.test(forkRouteEmpty.body?.error ?? ""));
    const forkRouteBadSteps = await postFork(sessionId, { nodeRef: "step_01", overridePrompt: "x", maxSteps: 0 });
    check("fork route 400s non-positive maxSteps", forkRouteBadSteps.status === 400 && /maxSteps/.test(forkRouteBadSteps.body?.error ?? ""));

    const forkRouteUnknownSession = await postFork("sess_unknown", { nodeRef: "step_01", overridePrompt: "x" });
    check(
      "fork route 404s unknown sessions (same message as /api/run and `aether fork`)",
      forkRouteUnknownSession.status === 404 && /unknown session: sess_unknown/.test(forkRouteUnknownSession.body?.error ?? ""),
    );
    const forkRouteUnknownNode = await postFork(sessionId, { nodeRef: "step_99", overridePrompt: "x" });
    check(
      "fork route 404s unknown node refs with the engine's exact message",
      forkRouteUnknownNode.status === 404 && /fork: no provenance node matching "step_99"/.test(forkRouteUnknownNode.body?.error ?? ""),
      JSON.stringify(forkRouteUnknownNode.body),
    );
    const forkRoutePrefix = await postFork(sessionId, { nodeRef: `${sessionId}#step_0`, overridePrompt: "x" });
    check("fork route 404s prefix refs", forkRoutePrefix.status === 404 && /no provenance node matching/.test(forkRoutePrefix.body?.error ?? ""));
    const forkRouteCrossSession = childSessionId
      ? await postFork(childSessionId, { nodeRef: `${sessionId}#step_01`, overridePrompt: "x" })
      : { status: 0, body: null };
    check("fork route 404s cross-session node ids", forkRouteCrossSession.status === 404 && /no provenance node matching/.test(forkRouteCrossSession.body?.error ?? ""));

    // A completed session with NO provenance nodes (no tool ever ran).
    const noopRun = await fetchSse(`${BASE}/api/run`, { goal: "an intentionally empty goal" });
    check("an empty scripted run settles", Boolean(noopRun.done ?? noopRun.failed));
    const noopSessionId = (noopRun.done ?? noopRun.failed)?.sessionId;
    const forkRouteEmptySession = noopSessionId
      ? await postFork(noopSessionId, { nodeRef: "step_01", overridePrompt: "x" })
      : { status: 0, body: null };
    check(
      "fork route 404s sessions with no provenance nodes",
      forkRouteEmptySession.status === 404 && /has no provenance nodes to rewind to/.test(forkRouteEmptySession.body?.error ?? ""),
      JSON.stringify(forkRouteEmptySession.body),
    );

    // A blocked (world-sim denied) mutation lands as a SIMULATED node — never
    // committed. (The snapshot-less fork/rewind rejection for such nodes is
    // covered by the root integration suite at the engine level; through the
    // engine the session-final snapshot closes the last node, so the HTTP
    // surface cannot deterministically produce a both-empty WHEN channel.)
    mock.reply(
      { toolCalls: [{ name: "plan_task", arguments: { subtasks: [{ id: "task_01", goal: "patch ghost.txt", targetFiles: ["ghost.txt"], tools: ["file_patch"] }] } }] },
      { toolCalls: [{ name: "dispatch_worker", arguments: { subtaskId: "task_01" } }] },
      { toolCalls: [{ name: "file_patch", arguments: { path: "ghost.txt", find: "a", replace: "b" } }] },
    );
    const blockedRun = await fetchSse(`${BASE}/api/run`, { goal: "patch a missing file" });
    const blockedSessionId = (blockedRun.done ?? blockedRun.failed)?.sessionId;
    const blockedGraph = blockedSessionId
      ? await fetchJson(`${BASE}/api/provenance/${blockedSessionId}`)
      : { status: 0, body: null };
    const blockedNode = blockedGraph.body?.nodes?.[0];
    check(
      "blocked mutations land as simulated nodes (never committed)",
      Boolean(blockedNode) && blockedNode.status === "simulated",
      JSON.stringify(blockedNode ?? null).slice(0, 200),
    );
    check("the blocked patch never touched the workspace", !fs.existsSync(path.join(workspace, "ghost.txt")));

    // The fork itself, through the dedicated route, with a bounded budget.
    mock.reply(
      { toolCalls: [{ name: "plan_task", arguments: { subtasks: [{ id: "task_01", goal: "rewrite index.html again", targetFiles: ["index.html"], tools: ["file_write"] }] } }] },
      { toolCalls: [{ name: "dispatch_worker", arguments: { subtaskId: "task_01" } }] },
      { toolCalls: [{ name: "file_write", arguments: { path: "index.html", content: "<!DOCTYPE html>\n<html><body><h1>dedicated fork route</h1></body></html>\n" } }] },
      { content: "rewritten via the dedicated fork route" },
      { toolCalls: [{ name: "finalize", arguments: { summary: "forked via the dedicated route" } }] },
    );
    const forkRouteRun = await fetchSse(`${BASE}/api/provenance/${sessionId}/fork`, {
      nodeRef: `${sessionId}#step_01`,
      overridePrompt: "use a dedicated-fork headline",
      maxSteps: 12,
    });
    check("the dedicated fork route streams SSE", forkRouteRun.contentType.includes("text/event-stream"));
    check("the dedicated fork run completes", Boolean(forkRouteRun.done), JSON.stringify(forkRouteRun.frames.slice(-2)).slice(0, 300));
    check(
      "the dedicated fork rewrote the deliverable",
      /dedicated fork route/.test(fs.readFileSync(path.join(workspace, "index.html"), "utf8")),
    );
    const sessionsAfterFork = await fetchJson(`${BASE}/api/sessions`);
    check(
      "the fork labels the parent session forked (ledger + API agree)",
      sessionsAfterFork.body?.sessions?.find((s) => s.sessionId === sessionId)?.status === "forked",
      JSON.stringify(sessionsAfterFork.body?.sessions?.find((s) => s.sessionId === sessionId)),
    );
    const forkChildId = forkRouteRun.done?.sessionId;
    const forkChild = forkChildId ? await fetchJson(`${BASE}/api/sessions/${forkChildId}`) : { status: 0, body: null };
    check(
      "the fork child session is linked to its parent and origin node",
      forkChild.status === 200 &&
        forkChild.body?.session?.parentSessionId === sessionId &&
        forkChild.body?.session?.forkedFromNodeId === `${sessionId}#step_01`,
      JSON.stringify(forkChild.body?.session),
    );
    const forkChildGraph = forkChildId ? await fetchJson(`${BASE}/api/provenance/${forkChildId}`) : { status: 0, body: null };
    check(
      "the child graph carries the fork origin",
      forkChildGraph.status === 200 && forkChildGraph.body?.forkedFromNodeId === `${sessionId}#step_01`,
      JSON.stringify(forkChildGraph.body?.forkedFromNodeId),
    );

    // --- preview route ---
    const preview = await fetch(`${BASE}/api/preview/index.html`);
    check("GET /api/preview serves the deliverable", preview.ok && (preview.headers.get("content-type") ?? "").includes("text/html"));

    const crossOrigin = await fetch(`${BASE}/api/run`, {
      method: "POST",
      headers: { origin: "http://evil.example", "content-type": "text/plain" },
      body: "{}",
    });
    check("cross-origin mutations are refused", crossOrigin.status === 403, `got ${crossOrigin.status}`);

    // --- preview security ---
    // NOTE: fetch normalizes `../` in the URL path before the request is
    // sent, and `%2e%2e` stays a literal segment (never decoded to `..` by
    // the router), so BOTH forms end up as plain 404s. The security property
    // is that neither ever returns workspace-external content. (The route's
    // explicit `..`-segment and realpath defenses are unit-tested at the
    // handler-helper level.)
    const traversal = await fetch(`${BASE}/api/preview/../package.json`);
    check("traversal never serves workspace-external content", traversal.status !== 200);
    const encoded = await fetch(`${BASE}/api/preview/%2e%2e/package.json`);
    check("encoded traversal never serves workspace-external content", encoded.status !== 200, `got ${encoded.status}`);
    const encodedBody = await encoded.text().catch(() => "");
    check("encoded traversal does not leak repo manifests", !encodedBody.includes("\"name\": \"aether\""));
    const dotSegments = await fetch(`${BASE}/api/preview/%2e%2e%2f%2e%2e%2fpackage.json`);
    check("encoded dot-segments never serve workspace-external content", dotSegments.status !== 200, `got ${dotSegments.status}`);
    const reserved = await fetch(`${BASE}/api/preview/.aether/ledger.db`);
    check("preview rejects reserved areas", reserved.status === 403);
    // Case-insensitive volumes must not reach reserved areas by another spelling.
    const recased = await fetch(`${BASE}/api/preview/.AETHER/ledger.db`);
    check("preview never serves a recased reserved area", recased.status === 403 || recased.status === 404);
    check("preview responses are CSP-sandboxed", preview.headers.get("content-security-policy") === "sandbox allow-scripts");
    const missing = await fetch(`${BASE}/api/preview/does-not-exist.html`);
    check("preview 404s missing files", missing.status === 404);

    // --- shared preview policy: whatever the tree HIDES, preview REFUSES -----
    // One list (apps/studio/src/lib/preview-policy.ts) drives both routes:
    // hidden artifacts (dist/, .next/, db/, .zscripts/) are 403 by default.
    fs.mkdirSync(path.join(workspace, "dist"), { recursive: true });
    fs.writeFileSync(path.join(workspace, "dist", "artifact.txt"), "built artifact\n", "utf8");
    fs.mkdirSync(path.join(workspace, "db"), { recursive: true });
    fs.writeFileSync(path.join(workspace, "db", "local.db"), "db-bytes", "utf8");
    fs.mkdirSync(path.join(workspace, ".next"), { recursive: true });
    fs.writeFileSync(path.join(workspace, ".next", "cache.txt"), "cache", "utf8");
    const hiddenDist = await fetchJson(`${BASE}/api/preview/dist/artifact.txt`);
    check(
      "preview 403s hidden build artifacts by default (tree and preview agree)",
      hiddenDist.status === 403 && /hidden path/.test(hiddenDist.body?.error ?? ""),
      JSON.stringify(hiddenDist.body),
    );
    const hiddenDb = await fetchJson(`${BASE}/api/preview/db/local.db`);
    check(
      "preview 403s hidden db directories by default",
      hiddenDb.status === 403 && /hidden path/.test(hiddenDb.body?.error ?? ""),
      JSON.stringify(hiddenDb.body),
    );
    const hiddenNext = await fetchJson(`${BASE}/api/preview/.next/cache.txt`);
    check(
      "preview 403s hidden .next caches by default",
      hiddenNext.status === 403 && /hidden path/.test(hiddenNext.body?.error ?? ""),
      JSON.stringify(hiddenNext.body),
    );
    const hiddenErrorText = JSON.stringify([hiddenDist.body, hiddenDb.body, hiddenNext.body]);
    check(
      "hidden-path refusals name the escape hatch, never a host path",
      /AETHER_PREVIEW_ALLOW_HIDDEN=1/.test(hiddenErrorText) && !hiddenErrorText.includes(os.tmpdir()),
      hiddenErrorText.slice(0, 200),
    );
    // Agreement: every directory the preview refused is absent from the tree.
    const treeAfterHidden = await fetchJson(`${BASE}/api/workspace/tree`);
    check(
      "tree and preview hide the same directories (one shared list)",
      ["dist", "db", ".next", ".aether"].every(
        (name) => !treeAfterHidden.body?.files?.some((entry) => entry.path.split("/").includes(name)),
      ),
      JSON.stringify((treeAfterHidden.body?.files ?? []).map((entry) => entry.path).slice(0, 12)),
    );

    // --- encoded separators: %2F inside ONE catch-all segment -------------
    // `/api/preview/dist%2Fartifact.txt` decodes to a single segment
    // CONTAINING "/" ("dist/artifact.txt"), so the LEXICAL hidden/reserved
    // segment checks see one opaque name — only the after-symlink-resolution
    // re-check against the shared policy list can contain it. Pinned in both
    // directions: hidden dirs stay 403, reserved dirs stay 403, and traversal
    // spellings never serve workspace-external content.
    const encodedSepHidden = await fetch(`${BASE}/api/preview/dist%2Fartifact.txt`);
    check(
      "encoded-separator hidden paths stay 403 (dist via %2F)",
      encodedSepHidden.status === 403,
      `got ${encodedSepHidden.status}`,
    );
    const encodedSepHiddenDb = await fetch(`${BASE}/api/preview/db%2Flocal.db`);
    check(
      "encoded-separator hidden paths stay 403 (db via %2F)",
      encodedSepHiddenDb.status === 403,
      `got ${encodedSepHiddenDb.status}`,
    );
    const encodedSepReserved = await fetch(`${BASE}/api/preview/.aether%2Fledger.db`);
    check(
      "encoded-separator reserved paths stay 403 (.aether via %2F)",
      encodedSepReserved.status === 403,
      `got ${encodedSepReserved.status}`,
    );
    const encodedSepTraversal = await fetch(`${BASE}/api/preview/..%2F..%2Fpackage.json`);
    check(
      "encoded-separator traversal never serves workspace-external content",
      encodedSepTraversal.status !== 200,
      `got ${encodedSepTraversal.status}`,
    );
    // Double-encoded (%252F -> literal "%2F") and unicode dot look-alikes are
    // literal odd filenames: contained as 404s, never served content.
    const doubleEncoded = await fetch(`${BASE}/api/preview/dist%252Fartifact.txt`);
    check(
      "double-encoded paths never serve hidden content",
      doubleEncoded.status !== 200,
      `got ${doubleEncoded.status}`,
    );
    const fullwidthDots = await fetch(`${BASE}/api/preview/%EF%BC%8E%EF%BC%8E/package.json`);
    check(
      "unicode dot look-alikes never serve workspace-external content",
      fullwidthDots.status !== 200,
      `got ${fullwidthDots.status}`,
    );

    // NUL bytes: %00 decodes into the segment, where Node's fs layer fails
    // with ERR_INVALID_ARG_VALUE. The route must reject them LEXICALLY (the
    // same 403 bucket as `.`/`..`), never surface a 500 with an internal
    // error code.
    const nulWhole = await fetch(`${BASE}/api/preview/%00`);
    const nulWholeJson = await nulWhole.json().catch(() => null);
    check("preview 403s NUL segments (clean rejection, never a 500)", nulWhole.status === 403, `got ${nulWhole.status}`);
    const nulInside = await fetch(`${BASE}/api/preview/a%00b`);
    check("preview 403s NUL bytes inside segments", nulInside.status === 403, `got ${nulInside.status}`);
    check(
      "NUL rejections never leak internal error codes",
      !JSON.stringify(nulWholeJson ?? {}).includes("ERR_INVALID"),
      JSON.stringify(nulWholeJson),
    );

    // Windows separators and absolute-in-relative segments: both must be
    // contained (404 as a literal odd filename / 403 as an escape).
    const winSep = await fetch(`${BASE}/api/preview/a%5C..%5C..%5Cetc%2Fpasswd`);
    check("Windows-separator traversal never serves workspace-external content", winSep.status !== 200, `got ${winSep.status}`);
    const absolute = await fetch(`${BASE}/api/preview/%2Fetc%2Fpasswd`);
    const absoluteJson = await absolute.json().catch(() => null);
    check("absolute-in-relative segments are rejected as escapes", absolute.status === 403, `got ${absolute.status}`);

    // Symlink escape: a link inside the workspace pointing outside.
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "aether-smoke-outside-"));
    fs.writeFileSync(path.join(outside, "secret.txt"), "classified", "utf8");
    fs.symlinkSync(outside, path.join(workspace, "link"), "junction");
    const throughLink = await fetch(`${BASE}/api/preview/link/secret.txt`);
    check("preview rejects symlink escapes", throughLink.status === 403, `got ${throughLink.status}`);
    const throughLinkFile = await fetch(`${BASE}/api/preview/link`);
    check("preview rejects escaping symlinks themselves", throughLinkFile.status === 403, `got ${throughLinkFile.status}`);
    fs.rmSync(outside, { recursive: true, force: true });

    // Symlink-into-reserved: a link INSIDE the workspace pointing at the
    // kernel's own state directory. The lexical segment check sees "ln",
    // so only a reserved-AFTER-RESOLUTION check can stop the preview
    // endpoint from serving ledger.db / snapshots / skills to the browser.
    const reservedLink = path.join(workspace, "reserved-link");
    fs.symlinkSync(path.join(workspace, ".aether"), reservedLink, "junction");
    const throughReserved = await fetch(`${BASE}/api/preview/reserved-link/ledger.db`);
    check("preview rejects symlinks resolving into reserved areas", throughReserved.status === 403, `got ${throughReserved.status}`);
    const throughReservedSub = await fetch(`${BASE}/api/preview/reserved-link/skills/README.md`);
    check("preview rejects reserved symlinks at any depth", throughReservedSub.status === 403, `got ${throughReservedSub.status}`);
    fs.rmSync(reservedLink);

    // Symlinked FILE into a reserved dir: `ledger-link.db -> .aether/ledger.db`
    // is a FILE-shaped link (unlike the directory links above). The lexical
    // segment check sees a plain filename, so only the reserved-after-resolution
    // re-check can keep the kernel's ledger out of the browser — in the
    // harder shape where the link target is a single file, not a directory.
    const ledgerLink = path.join(workspace, "ledger-link.db");
    let fileLinked = true;
    try {
      fs.symlinkSync(path.join(workspace, ".aether", "ledger.db"), ledgerLink);
    } catch (error) {
      if (error.code !== "EPERM") throw error;
      fileLinked = false; // Windows without the symlink privilege
      console.log("studio smoke: skipping file-symlink checks (EPERM)");
    }
    if (fileLinked) {
      const throughLedgerLink = await fetch(`${BASE}/api/preview/ledger-link.db`);
      const throughLedgerLinkBody = await throughLedgerLink.text().catch(() => "");
      check(
        "a symlinked file pointing into a reserved dir stays 403",
        throughLedgerLink.status === 403,
        `got ${throughLedgerLink.status}`,
      );
      check(
        "the reserved file symlink never discloses ledger bytes",
        !throughLedgerLinkBody.includes("SQLite format 3"),
        `body=${throughLedgerLinkBody.slice(0, 120)}`,
      );
      fs.rmSync(ledgerLink);
    }

    // --- deeper encoding spellings: double-encoded, backslash, mid-path -----
    // %252e/%252f decode ONCE to literal "%2e"/"%2f" (odd filenames, 404) —
    // never to dots/slashes the router would re-interpret; double-encoded
    // segments can never smuggle hidden or workspace-external content.
    const doubleEncodedDots = await fetch(`${BASE}/api/preview/%252e%252e%252fpackage.json`);
    const doubleEncodedDotsBody = await doubleEncodedDots.text().catch(() => "");
    check(
      "double-encoded dot-slash segments are contained (never content disclosure)",
      doubleEncodedDots.status !== 200 && !doubleEncodedDotsBody.includes('"name": "aether"'),
      `got ${doubleEncodedDots.status}`,
    );
    const doubleEncodedHidden = await fetch(`${BASE}/api/preview/.aether%252Fledger.db`);
    check(
      "double-encoded reserved paths stay refused",
      doubleEncodedHidden.status !== 200,
      `got ${doubleEncodedHidden.status}`,
    );
    // Plain and encoded backslash separators: on this host "\" is an ordinary
    // filename character (a 404), never a directory separator.
    const plainBackslash = await fetch(`${BASE}/api/preview/a\\b`);
    check(
      "plain backslash separators are contained as odd filenames",
      plainBackslash.status !== 200,
      `got ${plainBackslash.status}`,
    );
    const backslashTail = await fetch(`${BASE}/api/preview/index.html%5C..%5C..%5C..%5Cetc%5Cpasswd`);
    const backslashTailBody = await backslashTail.text().catch(() => "");
    check(
      "backslash traversal tails never serve workspace-external content",
      backslashTail.status !== 200 && !backslashTailBody.includes("root:"),
      `got ${backslashTail.status}`,
    );
    // Embedded ..%2f MID-path (a real segment followed by encoded traversal):
    // whatever the router decodes, the path is contained — escape (403) or
    // odd filename (404), never the repo manifest.
    const embeddedDotDot = await fetch(`${BASE}/api/preview/dist/..%2f..%2fpackage.json`);
    const embeddedDotDotBody = await embeddedDotDot.text().catch(() => "");
    check(
      "embedded ..%2f variants mid-path never serve workspace-external content",
      embeddedDotDot.status !== 200 && !embeddedDotDotBody.includes('"name": "aether"'),
      `got ${embeddedDotDot.status}`,
    );
    // Absolute-path spellings: a double-slash (empty segment) and a plain
    // absolute-looking tail.
    const absoluteDoubleSlash = await fetch(`${BASE}/api/preview//etc/passwd`);
    const absoluteDoubleSlashBody = await absoluteDoubleSlash.text().catch(() => "");
    check(
      "absolute double-slash paths never serve workspace-external content",
      absoluteDoubleSlash.status !== 200 && !absoluteDoubleSlashBody.includes("root:"),
      `got ${absoluteDoubleSlash.status}`,
    );
    const absoluteTail = await fetch(`${BASE}/api/preview/etc/passwd`);
    check(
      "absolute-looking tails are contained as missing workspace files",
      absoluteTail.status !== 200,
      `got ${absoluteTail.status}`,
    );

    // --- concurrent runs are single-flight: the second request gets a 409 ---
    // The FIRST model reply is held open for 2.5s (queued before the run's
    // script so it is consumed by the very first call), making the in-flight
    // window deterministic for ALL THREE concurrency probes: a plain run, a
    // fork through the dedicated route, and a rewind.
    queueHold(mock, 2500);
    scriptLandingPageRun(mock);
    const runA = await fetch(`${BASE}/api/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ goal: "concurrency probe" }),
    });
    const runB = await fetchJson(`${BASE}/api/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ goal: "second run while busy" }),
    });
    check("POST /api/run 409s while another run is in flight", runB.status === 409);
    check("409 payload explains the lock", /already in flight/.test(runB.body?.error ?? ""));
    const forkWhileBusy = await postFork(sessionId, { nodeRef: "step_01", overridePrompt: "x" });
    check("the dedicated fork route 409s while another run is in flight", forkWhileBusy.status === 409 && /already in flight/.test(forkWhileBusy.body?.error ?? ""));
    const rewindWhileBusy = await fetchJson(`${BASE}/api/provenance/${sessionId}/rewind`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ nodeRef: "step_01" }),
    });
    check("rewind 409s while another run is in flight", rewindWhileBusy.status === 409 && /already in flight/.test(rewindWhileBusy.body?.error ?? ""));
    await runA.text(); // drain: the first run settles and releases the lock
    // The lock is free again after the run settles — a plain status call works.
    const afterDrain = await fetchJson(`${BASE}/api/health`);
    check("the run lock releases after the run settles", afterDrain.status === 200);

    // --- a client that disconnects mid-run never deadlocks the studio ---
    // The first model reply is held open, the reader aborts, and the run is
    // left to settle server-side. Once it does, the run lock must be free
    // again (the rewind probe below answers 404 — a 409 would mean the lock
    // leaked on the disconnected stream).
    queueHold(mock, 1500);
    scriptLandingPageRun(mock);
    const abortController = new AbortController();
    const disconnectRun = await fetch(`${BASE}/api/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ goal: "disconnect probe" }),
      signal: abortController.signal,
    });
    abortController.abort();
    await disconnectRun.text().catch(() => "");
    await wait(2300); // the held reply fires, the abandoned run settles
    const lockProbe = await fetchJson(`${BASE}/api/provenance/sess_none/rewind`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ nodeRef: "step_01" }),
    });
    check(
      "a disconnected client never leaks the run lock",
      lockProbe.status === 404,
      `got ${lockProbe.status} (${JSON.stringify(lockProbe.body ?? null).slice(0, 120)})`,
    );

    // --- the CROSS-PROCESS workspace run lock (kernel run.lock) -------------
    // An external aether process (the kernel's acquireRunLock, exactly what a
    // CLI invocation holds) makes the studio's mutating routes answer the
    // SAME uniform 409 the CLI exits 3 for — pid named, no host paths.
    const aetherDir = path.join(workspace, ".aether");
    const runLockPath = path.join(aetherDir, "run.lock");
    const holder = spawn(
      process.execPath,
      [
        "-e",
        `const { acquireRunLock } = require(${JSON.stringify(KERNEL_DIST)});` +
          `const lock = acquireRunLock(${JSON.stringify(aetherDir)});` +
          `if (!lock.held) { process.exit(2); }` +
          `console.log("held");` +
          `setInterval(() => {}, 1000);`,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    // The holder is a live aether process: the process guards must take it
    // down on any crash path too, or IT becomes the stale-lock holder.
    devTrees.push(() => {
      try {
        holder.kill("SIGKILL");
      } catch {
        // already gone
      }
    });
    let holderHeld = false;
    holder.stdout.on("data", (chunk) => {
      if (String(chunk).includes("held")) holderHeld = true;
    });
    const holderPid = await new Promise((resolve) => {
      const startedAt = Date.now();
      const poll = setInterval(() => {
        if (holderHeld || fs.existsSync(runLockPath)) {
          clearInterval(poll);
          resolve(holder.pid);
        } else if (holder.exitCode !== null || Date.now() - startedAt > 10000) {
          clearInterval(poll);
          resolve(null);
        }
      }, 50);
    });
    check(
      "the external holder acquired the workspace run lock",
      holderPid !== null,
      `holder exit=${holder.exitCode}`,
    );
    if (holderPid !== null) {
      const runWhileExternallyLocked = await fetchJson(`${BASE}/api/run`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ goal: "run while a CLI holds the lock" }),
      });
      check(
        "POST /api/run 409s while an EXTERNAL aether process holds the lock",
        runWhileExternallyLocked.status === 409,
        `got ${runWhileExternallyLocked.status}`,
      );
      check(
        "the cross-process 409 names the holder pid with the CLI's exact words",
        new RegExp(`^workspace is locked by another aether process \\(pid ${holderPid}\\)$`).test(
          runWhileExternallyLocked.body?.error ?? "",
        ),
        JSON.stringify(runWhileExternallyLocked.body),
      );
      const rewindWhileExternallyLocked = await fetchJson(
        `${BASE}/api/provenance/${sessionId}/rewind`,
        { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ nodeRef: "step_01" }) },
      );
      check(
        "rewind 409s while an EXTERNAL aether process holds the lock",
        rewindWhileExternallyLocked.status === 409 && /locked by another aether process/.test(rewindWhileExternallyLocked.body?.error ?? ""),
        JSON.stringify(rewindWhileExternallyLocked.body),
      );
      check(
        "the cross-process 409s leak no host paths",
        ![runWhileExternallyLocked.body, rewindWhileExternallyLocked.body].some((body) =>
          JSON.stringify(body ?? {}).includes(workspace) || JSON.stringify(body ?? {}).includes(os.tmpdir()),
        ),
        "a 409 payload carried an absolute host path",
      );
      // Crash the holder WITHOUT a release: the stale lock file keeps the
      // holder's (now dead) pid — the next studio run must steal it cleanly.
      holder.kill("SIGKILL");
      await new Promise((resolve) => holder.on("exit", resolve));
      check(
        "the crashed holder left a stale lock file (dead-pid steal next)",
        fs.existsSync(runLockPath),
      );
      scriptLandingPageRun(mock);
      const afterSteal = await fetchSse(`${BASE}/api/run`, { goal: "run after the external holder crashed" });
      check(
        "a studio run steals a dead holder's lock and completes",
        Boolean(afterSteal.done),
        JSON.stringify(afterSteal.frames.slice(-2)).slice(0, 300),
      );
    }

    // --- oversized text preview is refused, not buffered ---
    fs.writeFileSync(path.join(workspace, "huge.txt"), "x".repeat(5 * 1024 * 1024));
    const huge = await fetchJson(`${BASE}/api/preview/huge.txt`);
    check("GET /api/preview 413s oversized text files", huge.status === 413);

    // --- text/binary sniffing for files WITHOUT a telling extension ---
    // A NUL byte in the head means binary: served as octet-stream with the
    // authoritative x-aether-binary verdict header (the client then never
    // decodes it as text); NUL-free unknown-extension files are served as
    // text/plain under the same 4 MiB text cap as known text extensions.
    fs.writeFileSync(path.join(workspace, "blob.bin"), Buffer.from([0x00, 0x01, 0x02, 0x00, 0x03]));
    const blob = await fetch(`${BASE}/api/preview/blob.bin`);
    check(
      "NUL-bearing unknown-extension files are served as octet-stream",
      blob.ok && (blob.headers.get("content-type") ?? "") === "application/octet-stream",
    );
    check("binary responses carry the x-aether-binary verdict", blob.headers.get("x-aether-binary") === "1");

    fs.writeFileSync(path.join(workspace, "notes.dat"), "plain text with an unknown extension\n");
    const notes = await fetch(`${BASE}/api/preview/notes.dat`);
    check(
      "NUL-free unknown-extension files are served as text/plain",
      notes.ok &&
        (notes.headers.get("content-type") ?? "").includes("text/plain") &&
        (await notes.text()).includes("plain text with an unknown extension"),
    );
    check("NUL-free unknown-extension responses are not flagged binary", notes.headers.get("x-aether-binary") === null);

    fs.writeFileSync(path.join(workspace, "huge.dat"), "x".repeat(5 * 1024 * 1024));
    const hugeDat = await fetchJson(`${BASE}/api/preview/huge.dat`);
    check("sniffed-text files honor the 4 MiB text cap, not the binary cap", hugeDat.status === 413);

    fs.writeFileSync(path.join(workspace, "tiny.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const png = await fetch(`${BASE}/api/preview/tiny.png`);
    check(
      "known image extensions keep their MIME type and binary verdict",
      png.ok && (png.headers.get("content-type") ?? "").includes("image/png") && png.headers.get("x-aether-binary") === "1",
    );

    fs.writeFileSync(path.join(workspace, "tiny.gif"), Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x00, 0x00]));
    const gif = await fetch(`${BASE}/api/preview/tiny.gif`);
    check(
      "gif/ico/avif keep their real MIME type (not a bare octet-stream)",
      gif.ok && (gif.headers.get("content-type") ?? "").includes("image/gif") && gif.headers.get("x-aether-binary") === "1",
      gif.headers.get("content-type") ?? "none",
    );

    // --- CLI-parity bounds on every validating route ---
    // The CLI (packages/cli/src/validate.ts) rejects these with the EXACT same
    // message phrasing and exit 1 (pinned by the root integration suite); the
    // routes answer 400 with the same words.
    const longSessionId = "s".repeat(65);
    const forkLongSession = await postFork(longSessionId, { nodeRef: "step_01", overridePrompt: "x" });
    check(
      "fork route 400s oversized session ids (URL-param bound)",
      forkLongSession.status === 400 && /sessionId must be at most 64 characters/.test(forkLongSession.body?.error ?? ""),
    );
    const rewindLongSession = await fetchJson(`${BASE}/api/provenance/${longSessionId}/rewind`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ nodeRef: "step_01" }),
    });
    check(
      "rewind route 400s oversized session ids (URL-param bound)",
      rewindLongSession.status === 400 && /sessionId must be at most 64 characters/.test(rewindLongSession.body?.error ?? ""),
    );
    const provenanceLongSession = await fetchJson(`${BASE}/api/provenance/${longSessionId}`);
    check(
      "provenance route 400s oversized session ids (URL-param bound)",
      provenanceLongSession.status === 400 && /sessionId must be at most 64 characters/.test(provenanceLongSession.body?.error ?? ""),
    );
    const sessionDetailLong = await fetchJson(`${BASE}/api/sessions/${longSessionId}`);
    check(
      "session detail route 400s oversized session ids (URL-param bound)",
      sessionDetailLong.status === 400 && /sessionId must be at most 64 characters/.test(sessionDetailLong.body?.error ?? ""),
    );

    const runHugeGoal = await fetchJson(`${BASE}/api/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ goal: "x".repeat(4001) }),
    });
    check(
      "run 400s goals above 4000 chars with the CLI's exact message",
      runHugeGoal.status === 400 && /goal must be at most 4000 characters/.test(runHugeGoal.body?.error ?? ""),
    );
    const runHugeSteps = await fetchJson(`${BASE}/api/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ goal: "x", maxSteps: 1001 }),
    });
    check(
      "run 400s maxSteps above the 1000 ceiling (CLI parity)",
      runHugeSteps.status === 400 && /maxSteps must be <= 1000/.test(runHugeSteps.body?.error ?? ""),
    );
    const runFractionalSteps = await fetchJson(`${BASE}/api/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ goal: "x", maxSteps: 3.5 }),
    });
    check(
      "run 400s fractional maxSteps (CLI parity)",
      runFractionalSteps.status === 400 && /maxSteps must be an integer/.test(runFractionalSteps.body?.error ?? ""),
    );
    const forkEmptyOverride = await postFork(sessionId, { nodeRef: "step_01", overridePrompt: "" });
    check(
      "fork route 400s empty override prompts with the CLI's exact message",
      forkEmptyOverride.status === 400 && /overridePrompt must be a non-empty string/.test(forkEmptyOverride.body?.error ?? ""),
    );
    const forkHugeNodeRef = await postFork(sessionId, { nodeRef: "x".repeat(201), overridePrompt: "x" });
    check(
      "fork route 400s oversized node refs with the CLI's exact message",
      forkHugeNodeRef.status === 400 && /nodeRef must be at most 200 characters/.test(forkHugeNodeRef.body?.error ?? ""),
    );
    const forkHugeSteps = await postFork(sessionId, { nodeRef: "step_01", overridePrompt: "x", maxSteps: 1001 });
    check(
      "fork route 400s maxSteps above the 1000 ceiling (CLI parity)",
      forkHugeSteps.status === 400 && /maxSteps must be <= 1000/.test(forkHugeSteps.body?.error ?? ""),
    );

    // --- the workspace tree cap is exact: 2000 entries are NOT truncated ---
    const beforeBoundary = await fetchJson(`${BASE}/api/workspace/tree`);
    const currentCount = beforeBoundary.body?.files?.length ?? 0;
    const fill = 2000 - currentCount - 1; // +1 for the boundary directory itself
    check("boundary precondition: workspace below the cap", currentCount < 2000, `count=${currentCount}`);
    if (fill > 0) {
      fs.mkdirSync(path.join(workspace, "boundary"), { recursive: true });
      for (let i = 0; i < fill; i += 1) {
        fs.writeFileSync(path.join(workspace, "boundary", `b${i}.txt`), "x");
      }
    }
    const atCap = await fetchJson(`${BASE}/api/workspace/tree`);
    check(
      "exactly 2000 entries are NOT reported as truncated",
      atCap.body?.files?.length === 2000 && atCap.body?.truncated === false,
      `got ${atCap.body?.files?.length} entries, truncated=${atCap.body?.truncated}`,
    );
    fs.writeFileSync(path.join(workspace, "boundary", "over.txt"), "x");
    const overCap = await fetchJson(`${BASE}/api/workspace/tree`);
    check(
      "2001 entries cap at 2000 and report truncation",
      overCap.body?.files?.length === 2000 && overCap.body?.truncated === true,
      `got ${overCap.body?.files?.length} entries, truncated=${overCap.body?.truncated}`,
    );

    // --- the workspace tree is bounded on huge trees ---
    fs.mkdirSync(path.join(workspace, "bulk"), { recursive: true });
    for (let i = 0; i < 2100; i += 1) {
      fs.writeFileSync(path.join(workspace, "bulk", `f${i}.txt`), "x");
    }
    const treeCapped = await fetchJson(`${BASE}/api/workspace/tree`);
    check(
      "workspace tree caps at 2000 entries and reports truncation",
      treeCapped.body?.truncated === true && treeCapped.body?.files?.length === 2000,
      `got ${treeCapped.body?.files?.length} entries, truncated=${treeCapped.body?.truncated}`,
    );

    // --- failed-verdict health honesty: a tampered ledger flips ok:false ----
    // The CLI's twin (aether status exits 4) is pinned by the integration
    // suite; here the LIVE route must answer ok:false with a `ledger` detail
    // object naming the actual verify errors. The tamper is the kernel's own
    // tamper-suite shape (drop the append-only trigger, delete the newest
    // event row). HTTP status stays 200 — the studio PROCESS is alive; the
    // verdict lives in the body (liveness and subsystem verdict are separate
    // axes). Placed LAST among the ledger-touching probes: the ledger never
    // verifies again after this, and no later check depends on a healthy one.
    const { DatabaseSync } = await import("node:sqlite");
    const tamperDb = new DatabaseSync(path.join(workspace, ".aether", "ledger.db"));
    try {
      tamperDb.exec("DROP TRIGGER IF EXISTS events_append_only_no_delete");
      tamperDb.exec("DELETE FROM events WHERE rowid = (SELECT MAX(rowid) FROM events)");
    } finally {
      tamperDb.close();
    }
    const tamperedHealth = await fetchJson(`${BASE}/api/health`);
    check(
      "a tampered ledger flips /api/health to ok:false (HTTP 200 — liveness stays honest)",
      tamperedHealth.status === 200 && tamperedHealth.body?.ok === false,
      `status=${tamperedHealth.status} ok=${JSON.stringify(tamperedHealth.body?.ok)}`,
    );
    check(
      "the failed health carries the ledger detail object with the real verify errors",
      tamperedHealth.body?.ledger?.ok === false &&
        tamperedHealth.body?.ledger?.chainFormat === "v1" &&
        typeof tamperedHealth.body?.ledger?.errorCount === "number" &&
        tamperedHealth.body?.ledger?.errorCount > 0 &&
        Array.isArray(tamperedHealth.body?.ledger?.errors) &&
        tamperedHealth.body?.ledger?.errors.length > 0,
      JSON.stringify(tamperedHealth.body?.ledger ?? null).slice(0, 200),
    );
    check(
      "the failed health keeps the kernel integrity report for deep diggers",
      tamperedHealth.body?.ledgerIntegrity?.ok === false &&
        tamperedHealth.body?.ledgerIntegrity?.chainFormat === "v1",
      JSON.stringify(tamperedHealth.body?.ledgerIntegrity?.ok),
    );

    // --- error payloads keep one consistent shape across routes ---
    const errorShapes = [
      badRun,
      rewindEmpty,
      forkRouteMalformed,
      forkRouteUnknownNode,
      badSession,
      forkLongSession,
      rewindLongSession,
      runHugeGoal,
      forkEmptyOverride,
      { status: nulWhole.status, body: nulWholeJson },
      { status: absolute.status, body: absoluteJson },
    ];
    check(
      "every error payload is { error: string }",
      errorShapes.every((response) => response.body !== null && typeof response.body.error === "string" && response.body.error.length > 0),
      JSON.stringify(errorShapes.map((response) => response.body)),
    );
    // Sanitization: no error payload may leak host filesystem paths.
    check(
      "no error payload leaks host paths",
      errorShapes.every((response) => {
        const text = JSON.stringify(response.body ?? {});
        return !text.includes("/home/") && !text.includes("/tmp/") && !text.includes(os.tmpdir());
      }),
      "an error payload contained an absolute host path",
    );

    // --- preview policy opt-in: AETHER_PREVIEW_ALLOW_HIDDEN=1 -----------------
    // Next dev takes an exclusive lock on .next/dev, so the opt-in server
    // boots AFTER the default server is stopped — on the SAME port, which
    // also proves the port was properly released (the fail-fast probe at
    // the top would otherwise flag it as an orphan).
    check("the crashed holder released the workspace run lock", !fs.existsSync(runLockPath), runLockPath);
    killDevTree();
    await wait(300);
    dev.kill("SIGKILL"); // belt and braces: the direct child of the first tree
    const flagServer = spawnDev({ AETHER_PREVIEW_ALLOW_HIDDEN: "1" });
    const flagHealthy = await waitHealthy(flagServer.logs);
    check("the opt-in studio boots on the released port", flagHealthy, flagServer.logs.slice(-6).join(""));
    if (flagHealthy) {
      // Hidden-but-unreserved artifacts: fetchable again (the OLD reachability,
      // restored for operators who want the FILES tab to fetch artifacts).
      const flaggedDist = await fetch(`${BASE}/api/preview/dist/artifact.txt`);
      const flaggedDistBody = await flaggedDist.text().catch(() => "");
      check(
        "AETHER_PREVIEW_ALLOW_HIDDEN=1 serves hidden build artifacts",
        flaggedDist.ok && flaggedDistBody.includes("built artifact"),
        `got ${flaggedDist.status}`,
      );
      // The tree still hides them — the flag restores PREVIEW reachability
      // only, never tree visibility (both servers read ONE shared list).
      const flagTree = await fetchJson(`${BASE}/api/workspace/tree`);
      check(
        "the tree still hides dist/ under the opt-in flag",
        !flagTree.body?.files?.some((entry) => entry.path.split("/").includes("dist")),
        JSON.stringify((flagTree.body?.files ?? []).map((entry) => entry.path).slice(0, 12)),
      );
      // Reserved areas stay forbidden with the flag on.
      const flaggedReserved = await fetch(`${BASE}/api/preview/.aether/ledger.db`);
      check("reserved areas stay forbidden under AETHER_PREVIEW_ALLOW_HIDDEN=1", flaggedReserved.status === 403, `got ${flaggedReserved.status}`);
      const flaggedNodeModules = await fetchJson(`${BASE}/api/preview/node_modules/pkg/index.js`);
      check(
        "node_modules stays forbidden under the opt-in flag",
        flaggedNodeModules.status === 403 && /forbidden path/.test(flaggedNodeModules.body?.error ?? ""),
        JSON.stringify(flaggedNodeModules.body),
      );
      // The encoded-separator (%2F) spellings follow the SAME opt-in policy:
      // hidden-but-unreserved artifacts are restored (byte-identical body),
      // reserved areas never are — the encoded form can never be a bypass in
      // EITHER flag state.
      const flaggedEncodedDb = await fetch(`${BASE}/api/preview/db%2Flocal.db`);
      const flaggedEncodedDbBody = await flaggedEncodedDb.text().catch(() => "");
      check(
        "the opt-in flag restores hidden artifacts through the %2F spelling too",
        flaggedEncodedDb.ok && flaggedEncodedDbBody.includes("db-bytes"),
        `got ${flaggedEncodedDb.status}`,
      );
      const flaggedEncodedReserved = await fetch(`${BASE}/api/preview/.aether%2Fledger.db`);
      check(
        "reserved areas stay forbidden through the %2F spelling under the opt-in flag",
        flaggedEncodedReserved.status === 403,
        `got ${flaggedEncodedReserved.status}`,
      );
    }

    // --- shell: next build sanity is intentionally NOT run here (dev server
    // is the fastest full-fidelity check); typecheck/lint cover the rest. ---
  } finally {
    killDevTree();
    await wait(300);
    // Belt and braces: if the group somehow survived, take the direct child
    // down again and give the OS a moment to release the port.
    dev.kill("SIGKILL");
    await mock.stop();
    fs.rmSync(workspace, { recursive: true, force: true });
  }

  console.log("");
  if (failures > 0) {
    console.log(`studio smoke: ${failures} FAILURE(S)`);
    process.exitCode = 1;
  } else {
    console.log("studio smoke: all checks passed");
  }
}

// Sanity: workspace packages must be built before the studio can boot.
try {
  fs.accessSync(path.join(REPO_ROOT, "packages", "runtime", "dist", "index.js"));
} catch {
  console.error("studio smoke: run `npm run build` first — @aether/runtime/dist is missing");
  process.exit(1);
}

installProcessGuards();

main().catch((error) => {
  console.error("studio smoke crashed:", error);
  process.exitCode = 1;
});

// Keep execFile referenced for future CLI-through-studio checks.
void execFile;
