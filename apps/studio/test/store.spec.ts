/**
 * @aether/studio — client store unit tests.
 *
 * The store (src/lib/store.ts) is node-safe: it touches no DOM, only fetch
 * and Response/ReadableStream, which Node 22+ provides globally. Every fetch
 * is mocked here — no network, no dev server, no DOM. These tests pin the
 * guard logic that was previously verified by inspection + smoke only:
 *
 *  - `loadGraph` monotonic supersession (stale SUCCESS and stale ERROR
 *    resolutions are both dropped, never painted over a newer selection);
 *  - the rewind-in-flight guards blocking run/fork, and the run-guard
 *    symmetry blocking rewind (server-side 409s refused locally first);
 *  - `runEventStream`'s SSE abort seeding: an ALREADY-aborted signal seeds
 *    the closed flag (frames are never buffered for a gone reader).
 */

import test from "node:test";
import assert from "node:assert/strict";
import { runEventStream } from "@/lib/aether-server";
import { useStudio } from "@/lib/store";
import type { AetherRuntime } from "@aether/runtime";
import type { RunResult } from "@aether/plugin-sdk";

// ---------------------------------------------------------------------------
// fetch mocking (no network, ever)
// ---------------------------------------------------------------------------

type FetchHandler = (url: string, init?: RequestInit) => Response | Promise<Response>;

/** Installs a fetch mock; returns the uninstall function. */
function installFetch(handler: FetchHandler): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return Promise.resolve(handler(url, init));
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** A Response whose body is an already-complete SSE frame sequence. */
function sseResponse(frames: unknown[]): Response {
  const text = frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("");
  return new Response(text, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

/** Minimal WHNode/WHGraph fixtures (one committed node per graph). */
function graphFixture(sessionId: string, label: string): {
  "@context": Record<string, string>;
  "@type": "WHOntologyGraph";
  sessionId: string;
  goal: string;
  nodes: Array<{
    id: string;
    label: string;
    status: "committed";
    what: string;
    which: { tool: string; artifacts: string[] };
    how: { diff: string; exitCode: number; symbols: string[] };
    when: { began: string; completed: string };
    createdAtMs: number;
  }>;
  edges: [];
} {
  return {
    "@context": {},
    "@type": "WHOntologyGraph",
    sessionId,
    goal: "fixture goal",
    nodes: [
      {
        id: `${sessionId}#${label}`,
        label,
        status: "committed",
        what: "file_write index.html",
        which: { tool: "file_write", artifacts: ["index.html"] },
        how: { diff: "", exitCode: 0, symbols: [] },
        when: { began: "2024-01-01T00:00:00Z", completed: "2024-01-01T00:00:01Z" },
        createdAtMs: 0,
      },
    ],
    edges: [],
  };
}

/** A minimal completed RunResult for the SSE tail/execute paths. */
function runResultFixture(sessionId: string): RunResult {
  return {
    sessionId,
    status: "completed",
    summary: "fixture",
    steps: [],
    tokens: { prompt: 1, completion: 1 },
    previewFile: "index.html",
  } as unknown as RunResult;
}

/** Resets the shared singleton store to a pristine state before each section. */
function resetStore(): void {
  useStudio.setState({
    health: "ok",
    healthError: null,
    drawerOpen: false,
    commandOpen: false,
    sessions: [],
    sessionsError: null,
    selectedSessionId: null,
    treeRoot: "",
    tree: [],
    treeTruncated: false,
    treeWarnings: [],
    treeError: null,
    models: [],
    modelsError: null,
    goal: "",
    promptFocus: 0,
    running: false,
    log: [],
    streamCollapsed: false,
    previewTab: "preview",
    previewFile: null,
    cacheBust: 0,
    selectedFile: null,
    fileSource: null,
    fileBinary: false,
    fileError: null,
    graph: null,
    graphLoading: false,
    graphError: null,
    selectedNodeId: null,
    inspectorTab: "what",
    rewindWorking: false,
    forkOpen: false,
    forkText: "",
    forkWorking: false,
    drawerNotice: null,
  });
}

// ---------------------------------------------------------------------------
// loadGraph supersession
// ---------------------------------------------------------------------------

test("loadGraph drops a stale SUCCESS resolution (monotonic supersession)", async () => {
  resetStore();
  // Session A's compile hangs; session B's resolves. The selection moved to
  // B while A was still in flight — A's late success must never paint over
  // B's graph.
  let resolveA: (value: Response) => void = () => {};
  const hangA = new Promise<Response>((resolve) => {
    resolveA = resolve;
  });
  const graphB = graphFixture("sess_B", "step_B");
  const uninstall = installFetch((url) => {
    if (url.includes("sess_A")) return hangA;
    return jsonResponse(graphB);
  });
  try {
    const loadA = useStudio.getState().loadGraph("sess_A");
    const loadB = useStudio.getState().loadGraph("sess_B");
    await loadB;
    assert.equal(useStudio.getState().graph?.sessionId, "sess_B");
    assert.equal(useStudio.getState().selectedNodeId, "sess_B#step_B");
    assert.equal(useStudio.getState().graphLoading, false);

    // A resolves LAST with its own graph — it must be dropped.
    resolveA(jsonResponse(graphFixture("sess_A", "step_A")));
    await loadA;
    assert.equal(useStudio.getState().graph?.sessionId, "sess_B", "stale success dropped");
    assert.equal(useStudio.getState().selectedNodeId, "sess_B#step_B");
    assert.equal(useStudio.getState().graphError, null);
  } finally {
    uninstall();
  }
});

test("loadGraph drops a stale ERROR resolution (a late failure never poisons the newer graph)", async () => {
  resetStore();
  let rejectA: (reason?: unknown) => void = () => {};
  const hangA = new Promise<Response>((_resolve, reject) => {
    rejectA = reject;
  });
  const graphB = graphFixture("sess_B", "step_B");
  const uninstall = installFetch((url) => {
    if (url.includes("sess_A")) return hangA;
    return jsonResponse(graphB);
  });
  try {
    const loadA = useStudio.getState().loadGraph("sess_A");
    const loadB = useStudio.getState().loadGraph("sess_B");
    await loadB;
    assert.equal(useStudio.getState().graph?.sessionId, "sess_B");

    // A's network failure lands AFTER B succeeded — dropped, not surfaced.
    rejectA(new Error("stale compile failed"));
    await loadA.catch(() => undefined);
    assert.equal(useStudio.getState().graph?.sessionId, "sess_B", "graph intact");
    assert.equal(useStudio.getState().graphError, null, "stale error dropped");
    assert.equal(useStudio.getState().graphLoading, false);
  } finally {
    uninstall();
  }
});

test("loadGraph surfaces errors for the LATEST request (the happy error path still works)", async () => {
  resetStore();
  const uninstall = installFetch(() => jsonResponse({ error: "provenance endpoint returned HTTP 500" }, 500));
  try {
    await useStudio.getState().loadGraph("sess_latest");
    assert.equal(useStudio.getState().graph, null);
    assert.equal(useStudio.getState().graphLoading, false);
    assert.match(useStudio.getState().graphError ?? "", /HTTP 500/);
  } finally {
    uninstall();
  }
});

test("loadGraph parks the inspector on the last node of the fresh graph", async () => {
  resetStore();
  const graph = graphFixture("sess_C", "step_07");
  const uninstall = installFetch(() => jsonResponse(graph));
  try {
    await useStudio.getState().loadGraph("sess_C");
    assert.equal(useStudio.getState().selectedNodeId, "sess_C#step_07");
  } finally {
    uninstall();
  }
});

// ---------------------------------------------------------------------------
// run/fork/rewind in-flight guards (local refusals before any server 409)
// ---------------------------------------------------------------------------

test("startRun refuses to fire while a rewind is settling (rewind-in-flight guard)", async () => {
  resetStore();
  useStudio.setState({ goal: "build something", rewindWorking: true });
  let fetchCalls = 0;
  const uninstall = installFetch(() => {
    fetchCalls += 1;
    return jsonResponse({});
  });
  try {
    await useStudio.getState().startRun();
    assert.equal(fetchCalls, 0, "no request left the client under the rewind guard");
    assert.equal(useStudio.getState().running, false);
    assert.equal(useStudio.getState().log.length, 0);
  } finally {
    uninstall();
  }
});

test("startRun refuses to fire while another run is live (run-guard symmetry, client side)", async () => {
  resetStore();
  useStudio.setState({ goal: "build something", running: true });
  let fetchCalls = 0;
  const uninstall = installFetch(() => {
    fetchCalls += 1;
    return jsonResponse({});
  });
  try {
    await useStudio.getState().startRun();
    assert.equal(fetchCalls, 0, "no second run request while one is live");
  } finally {
    uninstall();
  }
});

test("startRun refuses an empty goal before any request", async () => {
  resetStore();
  useStudio.setState({ goal: "   " });
  let fetchCalls = 0;
  const uninstall = installFetch(() => {
    fetchCalls += 1;
    return jsonResponse({});
  });
  try {
    await useStudio.getState().startRun();
    assert.equal(fetchCalls, 0);
  } finally {
    uninstall();
  }
});

test("startFork refuses while a rewind is settling (rewind-in-flight guard)", async () => {
  resetStore();
  useStudio.setState({
    selectedSessionId: "sess_x",
    selectedNodeId: "sess_x#step_01",
    forkText: "make it blue",
    rewindWorking: true,
  });
  let fetchCalls = 0;
  const uninstall = installFetch(() => {
    fetchCalls += 1;
    return jsonResponse({});
  });
  try {
    await useStudio.getState().startFork();
    assert.equal(fetchCalls, 0);
    assert.equal(useStudio.getState().running, false);
    assert.equal(useStudio.getState().forkWorking, false);
  } finally {
    uninstall();
  }
});

test("startFork refuses without a selected session/node or override text", async () => {
  resetStore();
  let fetchCalls = 0;
  const uninstall = installFetch(() => {
    fetchCalls += 1;
    return jsonResponse({});
  });
  try {
    // No session selected at all.
    useStudio.setState({ selectedSessionId: null, selectedNodeId: null, forkText: "x" });
    await useStudio.getState().startFork();
    // Session but no node.
    useStudio.setState({ selectedSessionId: "sess_x", selectedNodeId: null, forkText: "x" });
    await useStudio.getState().startFork();
    // Node but no override text.
    useStudio.setState({ selectedSessionId: "sess_x", selectedNodeId: "sess_x#step_01", forkText: "  " });
    await useStudio.getState().startFork();
    assert.equal(fetchCalls, 0, "incomplete fork state never issues a request");
  } finally {
    uninstall();
  }
});

test("rewindTo refuses while a run is live and while another rewind is settling", async () => {
  resetStore();
  let fetchCalls = 0;
  const uninstall = installFetch(() => {
    fetchCalls += 1;
    return jsonResponse({});
  });
  try {
    useStudio.setState({ selectedSessionId: "sess_x", running: true });
    await useStudio.getState().rewindTo("sess_x#step_01");
    assert.equal(fetchCalls, 0, "rewind under a live run refused locally");

    useStudio.setState({ running: false, rewindWorking: true });
    await useStudio.getState().rewindTo("sess_x#step_01");
    assert.equal(fetchCalls, 0, "second rewind refused locally");
  } finally {
    uninstall();
  }
});

test("rewindTo without a selected session is a no-op", async () => {
  resetStore();
  let fetchCalls = 0;
  const uninstall = installFetch(() => {
    fetchCalls += 1;
    return jsonResponse({});
  });
  try {
    await useStudio.getState().rewindTo("sess_x#step_01");
    assert.equal(fetchCalls, 0);
  } finally {
    uninstall();
  }
});

// ---------------------------------------------------------------------------
// startRun end-to-end against a mocked SSE stream (pump + guards + bookkeeping)
// ---------------------------------------------------------------------------

test("startRun pumps an SSE stream into the log and follows the engine's session", async () => {
  resetStore();
  const runDone = {
    type: "run_done",
    ts: Date.now(),
    sessionId: "sess_engine",
    data: {
      status: "completed",
      result: { sessionId: "sess_engine", status: "completed", previewFile: "index.html", steps: [{}] },
    },
  };
  const uninstall = installFetch((url) => {
    if (url === "/api/run") {
      return sseResponse([
        { type: "router_start", ts: Date.now(), sessionId: "" },
        { type: "file_changed", ts: Date.now(), sessionId: "", data: { path: "index.html" } },
        runDone,
      ]);
    }
    // The finally-block refreshes (sessions, tree, health, models, file source).
    if (url.startsWith("/api/sessions")) return jsonResponse({ sessions: [] });
    if (url.startsWith("/api/workspace/tree")) return jsonResponse({ files: [{ path: "index.html", depth: 0, bytes: 1, dir: false }] });
    if (url.startsWith("/api/health")) return jsonResponse({ ok: true });
    if (url.startsWith("/api/models")) return jsonResponse({ profiles: [] });
    return jsonResponse({});
  });
  try {
    useStudio.setState({ goal: "build a landing page" });
    await useStudio.getState().startRun();
    const state = useStudio.getState();
    assert.equal(state.running, false, "running cleared after the stream settles");
    assert.equal(state.log.length, 3, "every SSE frame reached the log");
    assert.equal(state.previewFile, "index.html", "run_done's previewFile dug from data.result");
    assert.ok(state.cacheBust > 0, "cache bust bumped after file_changed + refreshes");
  } finally {
    uninstall();
  }
});

test("startRun surfaces a 409 lock conflict as a terminal run_failed event", async () => {
  resetStore();
  const uninstall = installFetch((url) => {
    if (url === "/api/run") return jsonResponse({ error: "workspace is locked by another aether process (pid 4242)" }, 409);
    return jsonResponse({});
  });
  try {
    useStudio.setState({ goal: "build a landing page" });
    await useStudio.getState().startRun();
    const state = useStudio.getState();
    assert.equal(state.running, false);
    const terminal = state.log[state.log.length - 1];
    assert.equal(terminal.type, "run_failed");
    assert.match(terminal.message ?? "", /locked by another aether process \(pid 4242\)/);
  } finally {
    uninstall();
  }
});

test("rewindTo reports the engine's rewind outcome and clears the working flag", async () => {
  resetStore();
  const uninstall = installFetch((url) => {
    if (url.startsWith("/api/provenance/sess_x/rewind")) {
      return jsonResponse({
        sessionId: "sess_x",
        nodeId: "sess_x#step_01",
        restoredToSha: "0123456789abcdef0123456789abcdef01234567",
        removedFiles: ["styles.css"],
        revertedNodes: ["sess_x#step_02"],
        elapsedMs: 12,
        relabeledSession: true,
      });
    }
    if (url.startsWith("/api/workspace/tree")) return jsonResponse({ files: [{ path: "index.html", depth: 0, bytes: 1, dir: false }] });
    if (url.startsWith("/api/sessions")) return jsonResponse({ sessions: [] });
    if (url.startsWith("/api/provenance/sess_x")) return jsonResponse(graphFixture("sess_x", "step_01"));
    return jsonResponse({});
  });
  try {
    useStudio.setState({ selectedSessionId: "sess_x" });
    await useStudio.getState().rewindTo("sess_x#step_01");
    const state = useStudio.getState();
    assert.equal(state.rewindWorking, false);
    assert.equal(state.drawerNotice?.tone, "emerald");
    assert.match(
      state.drawerNotice?.text ?? "",
      /rewound to sess_x#step_01 · removed 1 files · reverted 1 nodes · 12ms/,
    );
  } finally {
    uninstall();
  }
});

test("rewindTo surfaces failures honestly (rose notice, working flag cleared)", async () => {
  resetStore();
  const uninstall = installFetch((url) => {
    if (url.startsWith("/api/provenance/sess_x/rewind")) {
      return jsonResponse({ error: "rewind target not found" }, 404);
    }
    if (url.startsWith("/api/sessions")) return jsonResponse({ sessions: [] });
    if (url.startsWith("/api/provenance/sess_x")) return jsonResponse(graphFixture("sess_x", "step_01"));
    return jsonResponse({ files: [] });
  });
  try {
    useStudio.setState({ selectedSessionId: "sess_x" });
    await useStudio.getState().rewindTo("sess_x#step_99");
    const state = useStudio.getState();
    assert.equal(state.rewindWorking, false);
    assert.equal(state.drawerNotice?.tone, "rose");
    assert.match(state.drawerNotice?.text ?? "", /rewind failed · /);
  } finally {
    uninstall();
  }
});

// ---------------------------------------------------------------------------
// reconcilePreview: drops selections that no longer exist after a rewind/fork
// ---------------------------------------------------------------------------

test("reconcilePreview drops a previewFile that vanished from the tree", () => {
  resetStore();
  useStudio.setState({
    tree: [{ path: "index.html", depth: 0, bytes: 1, dir: false }],
    previewFile: "gone.html",
    selectedFile: "also-gone.txt",
    fileSource: "stale",
  });
  useStudio.getState().reconcilePreview();
  const state = useStudio.getState();
  // index.html exists in the tree, so the preview falls back to it.
  assert.equal(state.previewFile, "index.html");
  assert.equal(state.selectedFile, null, "vanished selection dropped");
  assert.equal(state.fileSource, null, "stale source dropped");
});

test("reconcilePreview drops the preview entirely when no fallback exists", () => {
  // The edge of the edge: the preview file vanished AND index.html is not
  // in the tree — the preview must go null (an honest empty pane), never
  // keep pointing at a file that no longer exists on disk.
  resetStore();
  useStudio.setState({
    tree: [{ path: "styles.css", depth: 0, bytes: 1, dir: false }],
    previewFile: "gone.html",
  });
  useStudio.getState().reconcilePreview();
  assert.equal(useStudio.getState().previewFile, null, "no stale preview without a fallback");
});

test("reconcilePreview keeps selections that still exist", () => {
  resetStore();
  useStudio.setState({
    tree: [{ path: "index.html", depth: 0, bytes: 1, dir: false }],
    previewFile: "index.html",
    selectedFile: "index.html",
    fileSource: "<html></html>",
  });
  useStudio.getState().reconcilePreview();
  const state = useStudio.getState();
  assert.equal(state.previewFile, "index.html");
  assert.equal(state.selectedFile, "index.html");
  assert.equal(state.fileSource, "<html></html>");
});

// ---------------------------------------------------------------------------
// runEventStream: SSE abort seeding from signal?.aborted
// ---------------------------------------------------------------------------

interface Emitter {
  emit(event: { type: string; ts: number; sessionId: string; data?: unknown }): void;
}

/** A runtime stub that only provides the event bus runEventStream needs. */
function emitterRuntime(): { runtime: AetherRuntime; emitter: Emitter } {
  let handler: ((event: { type: string; ts: number; sessionId: string; data?: unknown }) => void) | null = null;
  const emitter: Emitter = {
    emit(event) {
      handler?.(event);
    },
  };
  const runtime = {
    events: {
      on(cb: (event: { type: string; ts: number; sessionId: string; data?: unknown }) => void) {
        handler = cb;
        return () => {
          handler = null;
        };
      },
    },
  } as unknown as AetherRuntime;
  return { runtime, emitter };
}

/** Reads the whole SSE body of a runEventStream response as parsed frames. */
async function drainSse(response: Response): Promise<Array<{ type: string }>> {
  const text = await response.text();
  return parseSse(text);
}

function parseSse(text: string): Array<{ type: string }> {
  return text
    .split("\n\n")
    .filter((frame) => frame.startsWith("data: "))
    .map((frame) => JSON.parse(frame.slice(6)) as { type: string });
}

/**
 * Frames that arrive within `budgetMs`, then the body is cancelled — for an
 * ABORTED reader the producer deliberately never closes the stream, so a
 * plain text() would hang forever (exactly the property under test).
 */
async function drainAvailableSse(response: Response, budgetMs = 250): Promise<Array<{ type: string }>> {
  assert.ok(response.body, "SSE responses carry a body");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const deadline = Date.now() + budgetMs;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    let chunk: ReadableStreamReadResult<Uint8Array>;
    try {
      chunk = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          setTimeout(() => reject(new Error("budget exhausted")), remaining);
        }),
      ]);
    } catch {
      break; // no further frame arrives promptly — that IS the property under test
    }
    if (chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
  }
  await reader.cancel().catch(() => {});
  return parseSse(buffer);
}

test("runEventStream seeds closed from an ALREADY-aborted signal (no frames buffered for a gone reader)", async () => {
  const { runtime } = emitterRuntime();
  const controller = new AbortController();
  controller.abort(); // the abort event fired BEFORE the subscription
  let executed = false;
  const response = runEventStream(
    runtime,
    async () => {
      executed = true;
      return runResultFixture("sess_aborted");
    },
    controller.signal,
  );
  const frames = await drainAvailableSse(response);
  assert.equal(executed, true, "the run itself is allowed to settle");
  assert.equal(frames.length, 0, "zero frames enqueued for the already-gone reader");
});

test("runEventStream stops enqueueing the moment the signal aborts mid-run", async () => {
  const { runtime, emitter } = emitterRuntime();
  const controller = new AbortController();
  let release!: (result: RunResult) => void;
  const execute = new Promise<RunResult>((resolve) => {
    release = resolve;
  });
  const response = runEventStream(runtime, () => execute, controller.signal);
  // Before the abort: frames flow.
  emitter.emit({ type: "router_start", ts: Date.now(), sessionId: "" });
  controller.abort();
  // After the abort: buffered-for-nobody frames must never enqueue.
  emitter.emit({ type: "worker_spawn", ts: Date.now(), sessionId: "" });
  release(runResultFixture("sess_midrun"));
  const frames = await drainAvailableSse(response);
  assert.equal(frames.length, 1, "only the pre-abort frame was delivered");
  assert.equal(frames[0]?.type, "router_start");
});

test("runEventStream appends a defensive tail event when the engine settles silently", async () => {
  const { runtime } = emitterRuntime();
  const response = runEventStream(runtime, () => Promise.resolve(runResultFixture("sess_tail")), undefined);
  const frames = await drainSse(response);
  assert.equal(frames.length, 1);
  assert.equal(frames[0]?.type, "run_done");
});

test("runEventStream's defensive tail carries the engine budget fields at BOTH payload levels", async () => {
  // REGRESSION: the defensive tail (engine settled without emitting a
  // terminal event) used to send only the legacy flat fields — a consumer
  // digging `data.result.latencyMs` or the flat `data.latencyMs` the way it
  // does for the engine's real run_done payload rendered NOTHING for the tail.
  // The tail must mirror the engine's exact terminal shape: full RunResult
  // nested under `data.result` AND the budget fields flat at the `data` level.
  const { runtime } = emitterRuntime();
  const result = {
    ...runResultFixture("sess_budget_tail"),
    latencyMs: 413,
    latencyBudgetMs: 900000,
    wallClockMs: 1200,
    wallClockBudgetMs: 1800000,
    costUsd: 0.0042,
  } as RunResult;
  const response = runEventStream(runtime, () => Promise.resolve(result), undefined);
  const text = await response.text();
  const frame = JSON.parse(text.split("\n\n").find((chunk) => chunk.startsWith("data: "))!.slice(6)) as {
    type: string;
    data: Record<string, unknown> & { result: Record<string, unknown> };
  };
  assert.equal(frame.type, "run_done");
  assert.equal(frame.data.latencyMs, 413, "flat latencyMs");
  assert.equal(frame.data.latencyBudgetMs, 900000, "flat latencyBudgetMs");
  assert.equal(frame.data.wallClockMs, 1200, "flat wallClockMs");
  assert.equal(frame.data.wallClockBudgetMs, 1800000, "flat wallClockBudgetMs");
  assert.equal(frame.data.costUsd, 0.0042, "flat costUsd");
  assert.equal(frame.data.result.latencyMs, 413, "nested result.latencyMs");
  assert.equal(frame.data.result.costUsd, 0.0042, "nested result.costUsd");
  assert.equal(frame.data.result.sessionId, "sess_budget_tail", "the nested result is the RunResult itself");
  // Legacy flat diggers keep their fields too (status/steps/summary/tokens).
  assert.equal(frame.data.status, "completed");
  assert.equal(frame.data.steps, 0);
  assert.equal(frame.data.promptTokens, 1);
});

test("runEventStream's defensive tail omits absent budget fields (legacy results stay lean)", async () => {
  const { runtime } = emitterRuntime();
  const response = runEventStream(runtime, () => Promise.resolve(runResultFixture("sess_legacy_tail")), undefined);
  const text = await response.text();
  const frame = JSON.parse(text.split("\n\n").find((chunk) => chunk.startsWith("data: "))!.slice(6)) as {
    data: Record<string, unknown> & { result: Record<string, unknown> };
  };
  // The nested result is still present (engine parity — the engine always
  // nests it), but every ABSENT budget field stays absent at BOTH levels.
  assert.equal(frame.data.result.sessionId, "sess_legacy_tail", "the engine-parity nested result");
  assert.ok(!("latencyMs" in frame.data), "no flat latency without a budget-bearing result");
  assert.ok(!("costUsd" in frame.data), "no flat cost without a budget-bearing result");
  assert.ok(!("latencyMs" in frame.data.result), "no nested latency either");
});
