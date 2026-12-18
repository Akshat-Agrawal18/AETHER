/**
 * AETHER studio — shared client state (zustand).
 *
 * One store holds every piece of UI state: drawer visibility, selection,
 * sessions, workspace tree, the live execution log and the provenance graph.
 * All client-side fetches use relative paths (platform gateway requirement).
 */

import { create } from "zustand";
import type {
  EngineEvent,
  RewindResult,
  SessionSummary,
  WHGraph,
  WHNode,
} from "@aether/plugin-sdk";
import { isBinaryFile, isHtmlFile } from "@/lib/format";

export interface WorkspaceEntry {
  path: string;
  depth: number;
  bytes: number;
  dir: boolean;
}

/** One model profile row with its live reachability verdict. */
export interface ModelStatusEntry {
  id: string;
  tier: "local" | "remote";
  purpose: "router" | "worker" | "utility";
  baseUrl: string;
  model: string;
  status: "reachable" | "unreachable" | "unknown";
  latencyMs?: number;
  /**
   * Present when the purpose's env override (AETHER_<PURPOSE>_PROFILE) is in
   * effect. Unresolved (`resolved: false`): the override names a profile the
   * router cannot resolve — every call for that purpose will fail with "no
   * model profile for purpose ..." while this row shows the fallback
   * default. Resolved: a working override deviating from models.config.json's
   * default (informational). Surfaced by /api/models so the rail tells the
   * truth; rendered defensively by `envOverrideBadge` in lib/format.ts.
   */
  envOverride?: { id: string; resolved: boolean };
}

export type HealthState = "loading" | "ok" | "error";
export type PreviewTab = "preview" | "files";
export type InspectorTab = "what" | "which" | "how" | "why";

const LOG_CAP = 500;

interface DrawerNotice {
  text: string;
  tone: "emerald" | "rose";
}

interface StudioState {
  // header
  health: HealthState;
  healthError: string | null;
  drawerOpen: boolean;
  commandOpen: boolean;

  // left rail
  sessions: SessionSummary[];
  sessionsError: string | null;
  selectedSessionId: string | null;
  treeRoot: string;
  tree: WorkspaceEntry[];
  treeTruncated: boolean;
  /** Subdirectories the tree walk could not list (surfaced, not dropped). */
  treeWarnings: string[];
  treeError: string | null;
  models: ModelStatusEntry[];
  modelsError: string | null;

  // center pane
  goal: string;
  promptFocus: number;
  running: boolean;
  log: EngineEvent[];
  streamCollapsed: boolean;
  previewTab: PreviewTab;
  previewFile: string | null;
  cacheBust: number;
  selectedFile: string | null;
  fileSource: string | null;
  fileBinary: boolean;
  /** Structured load failure for the FILES tab (e.g. too large to preview). */
  fileError: string | null;

  // developer drawer
  graph: WHGraph | null;
  graphLoading: boolean;
  graphError: string | null;
  selectedNodeId: string | null;
  inspectorTab: InspectorTab;
  rewindWorking: boolean;
  forkOpen: boolean;
  forkText: string;
  forkWorking: boolean;
  drawerNotice: DrawerNotice | null;

  // actions
  setGoal(goal: string): void;
  focusPrompt(): void;
  setCommandOpen(open: boolean): void;
  toggleDrawer(): void;
  openDrawer(): void;
  toggleStreamCollapsed(): void;
  setPreviewTab(tab: PreviewTab): void;
  togglePreviewTab(): void;
  setInspectorTab(tab: InspectorTab): void;
  setForkOpen(open: boolean): void;
  setForkText(text: string): void;
  selectSession(sessionId: string | null): void;
  selectLatestSession(): void;
  selectFile(path: string): void;
  selectNode(nodeId: string): void;
  pushEvent(event: EngineEvent): void;
  bumpCacheBust(): void;
  /** Drops a preview/selection that no longer exists after a rewind/fork. */
  reconcilePreview(): void;
  refreshHealth(): Promise<void>;
  refreshSessions(): Promise<void>;
  refreshTree(): Promise<void>;
  refreshModels(): Promise<void>;
  loadGraph(sessionId: string): Promise<void>;
  loadFileSource(path: string): Promise<void>;
  startRun(): Promise<void>;
  startFork(): Promise<void>;
  rewindTo(nodeId: string): Promise<void>;
  /** Re-fetches the FILES-tab source of the selected file after the workspace changed on disk. */
  refreshSelectedFileSource(): Promise<void>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Monotonic token for loadGraph supersession: a compile for session A that is
 * still in flight when the selection moves to B must never apply A's graph
 * over B's state. Every load increments the counter; only the newest request
 * may write graph/selectedNodeId.
 */
let graphRequestSeq = 0;

function digPreviewFile(event: EngineEvent): string | null {
  if (event.type !== "run_done" || !event.data || typeof event.data !== "object") return null;
  const data = event.data as Record<string, unknown>;
  // The engine nests the RunResult under `data.result`; the defensive tail
  // event carries `previewFile` flat. Dig both.
  const result = typeof data.result === "object" && data.result !== null
    ? (data.result as Record<string, unknown>)
    : undefined;
  for (const candidate of [data.previewFile, result?.previewFile]) {
    if (typeof candidate === "string" && candidate.length > 0) return candidate;
  }
  return null;
}

/** Reads the SSE response body of a run stream and dispatches every parsed event. */
async function pumpRunStream(
  url: string,
  body: unknown,
  onEvent: (event: EngineEvent) => void,
): Promise<void> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch (error) {
    onEvent({ type: "run_failed", ts: Date.now(), sessionId: "", message: errorMessage(error) });
    return;
  }
  if (!response.ok || !response.body) {
    let message = `run failed (HTTP ${response.status})`;
    try {
      const data = (await response.json()) as { error?: string };
      if (data.error) message = data.error;
    } catch {
      // Non-JSON error body — keep the HTTP status line.
    }
    onEvent({ type: "run_failed", ts: Date.now(), sessionId: "", message });
    return;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let separator = buffer.indexOf("\n\n");
      while (separator >= 0) {
        const frame = buffer.slice(0, separator);
        buffer = buffer.slice(separator + 2);
        if (frame.startsWith("data: ")) {
          try {
            onEvent(JSON.parse(frame.slice(6)) as EngineEvent);
          } catch {
            // Malformed frame — skip it, never kill the stream.
          }
        }
        separator = buffer.indexOf("\n\n");
      }
    }
  } catch (error) {
    // The stream itself failed (network drop, server teardown): surface it
    // as a terminal event instead of letting the rejection escape unhandled.
    onEvent({ type: "run_failed", ts: Date.now(), sessionId: "", message: errorMessage(error) });
  }
}

export const useStudio = create<StudioState>()((set, get) => ({
  health: "loading",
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

  setGoal: (goal) => set({ goal }),
  focusPrompt: () => set((state) => ({ promptFocus: state.promptFocus + 1 })),
  setCommandOpen: (open) => set({ commandOpen: open }),
  toggleDrawer: () => {
    const next = !get().drawerOpen;
    set({ drawerOpen: next });
    if (next) get().selectLatestSession();
  },
  openDrawer: () => {
    set({ drawerOpen: true });
    get().selectLatestSession();
  },
  toggleStreamCollapsed: () => set((state) => ({ streamCollapsed: !state.streamCollapsed })),
  setPreviewTab: (tab) => set({ previewTab: tab }),
  togglePreviewTab: () =>
    set((state) => ({ previewTab: state.previewTab === "preview" ? "files" : "preview" })),
  setInspectorTab: (tab) => set({ inspectorTab: tab }),
  setForkOpen: (open) => set({ forkOpen: open, drawerNotice: null }),
  setForkText: (text) => set({ forkText: text }),

  selectSession: (sessionId) => {
    set({ selectedSessionId: sessionId, selectedNodeId: null, graph: null, graphError: null });
    if (sessionId && get().drawerOpen) void get().loadGraph(sessionId);
  },

  selectLatestSession: () => {
    const { sessions, selectedSessionId } = get();
    if (selectedSessionId) {
      if (get().drawerOpen && !get().graph) void get().loadGraph(selectedSessionId);
      return;
    }
    const latest = sessions[0];
    if (!latest) return;
    get().selectSession(latest.sessionId);
  },

  selectFile: (path) => {
    set({ selectedFile: path, fileError: null });
    if (isHtmlFile(path)) {
      set({ previewFile: path, previewTab: "preview" });
      void get().loadFileSource(path);
    } else if (isBinaryFile(path)) {
      set({ fileSource: null, fileBinary: true, previewTab: "files" });
    } else {
      void get().loadFileSource(path);
      set({ previewTab: "files" });
    }
  },

  selectNode: (nodeId) => set({ selectedNodeId: nodeId, forkOpen: false, drawerNotice: null }),

  pushEvent: (event) => {
    const log = [...get().log, event].slice(-LOG_CAP);
    if (event.type === "file_changed") {
      set({ log, cacheBust: get().cacheBust + 1 });
      return;
    }
    const previewFile = digPreviewFile(event);
    if (previewFile) {
      set({ log, previewFile });
      return;
    }
    set({ log });
  },

  bumpCacheBust: () => set((state) => ({ cacheBust: state.cacheBust + 1 })),

  reconcilePreview: () => {
    const { previewFile, selectedFile, tree } = get();
    const exists = (candidate: string | null): boolean =>
      candidate !== null && tree.some((entry) => entry.path === candidate && !entry.dir);
    const patches: Partial<StudioState> = {};
    if (previewFile !== null && !exists(previewFile)) {
      const index = tree.find((entry) => entry.path === "index.html" && !entry.dir);
      patches.previewFile = index ? index.path : null;
    }
    if (selectedFile !== null && !exists(selectedFile)) {
      patches.selectedFile = null;
      patches.fileSource = null;
      patches.fileBinary = false;
      patches.fileError = null;
    }
    if (Object.keys(patches).length > 0) set(patches);
  },

  refreshHealth: async () => {
    try {
      const response = await fetch("/api/health");
      if (!response.ok) throw new Error(`health endpoint returned HTTP ${response.status}`);
      // The route reports ok:false with a `ledger` detail object when the
      // ledger chain verify verdict is FAILED — surface the ACTUAL server
      // message instead of a vague "unhealthy".
      const data = (await response.json()) as {
        ok?: boolean;
        ledger?: { chainFormat?: string; errorCount?: number; errors?: string[] };
      };
      if (data.ok !== true) {
        const detail = data.ledger;
        throw new Error(
          detail
            ? `ledger verification failed (${detail.errorCount ?? 0} error${
                (detail.errorCount ?? 0) === 1 ? "" : "s"
              } · chain ${detail.chainFormat ?? "unknown"})`
            : "runtime reported unhealthy state",
        );
      }
      set({ health: "ok", healthError: null });
    } catch (error) {
      set({ health: "error", healthError: errorMessage(error) });
    }
  },

  refreshSessions: async () => {
    try {
      const response = await fetch("/api/sessions");
      if (!response.ok) throw new Error(`sessions endpoint returned HTTP ${response.status}`);
      const data = (await response.json()) as { sessions?: SessionSummary[] };
      const sessions = (data.sessions ?? []).slice().sort((a, b) => b.startedAtMs - a.startedAtMs);
      set({ sessions, sessionsError: null });
    } catch (error) {
      // Keep the previous list, but surface the failure honestly.
      set({ sessionsError: errorMessage(error) });
    }
  },

  refreshTree: async () => {
    try {
      const response = await fetch("/api/workspace/tree");
      if (!response.ok) throw new Error(`tree endpoint returned HTTP ${response.status}`);
      const data = (await response.json()) as {
        root?: string;
        files?: WorkspaceEntry[];
        truncated?: boolean;
        warnings?: string[];
      };
      const tree = data.files ?? [];
      const state = get();
      const patches: Partial<StudioState> = {
        tree,
        treeRoot: data.root ?? "",
        treeTruncated: data.truncated === true,
        treeWarnings: data.warnings ?? [],
        treeError: null,
      };
      if (!state.previewFile) {
        const index = tree.find((entry) => entry.path === "index.html");
        if (index) patches.previewFile = index.path;
      }
      set(patches);
    } catch (error) {
      // Keep the previous tree, but surface the failure honestly.
      set({ treeError: errorMessage(error) });
    }
  },

  refreshModels: async () => {
    try {
      const response = await fetch("/api/models");
      if (!response.ok) throw new Error(`models endpoint returned HTTP ${response.status}`);
      const data = (await response.json()) as { profiles?: ModelStatusEntry[] };
      set({ models: data.profiles ?? [], modelsError: null });
    } catch (error) {
      // Keep the previous model statuses, but surface the failure honestly.
      set({ modelsError: errorMessage(error) });
    }
  },

  loadGraph: async (sessionId) => {
    // Supersession token: the LAST requested graph wins. A slow compile for a
    // previously-selected session resolving after a later selection change is
    // dropped instead of painting a stale graph over the new selection.
    const request = ++graphRequestSeq;
    set({ graphLoading: true, graphError: null });
    try {
      const response = await fetch(`/api/provenance/${encodeURIComponent(sessionId)}`);
      if (!response.ok) {
        const data = (await response.json().catch(() => ({}))) as { error?: string };
        throw new Error(data.error ?? `provenance endpoint returned HTTP ${response.status}`);
      }
      const graph = (await response.json()) as WHGraph;
      if (request !== graphRequestSeq) return;
      const lastNode: WHNode | undefined = graph.nodes[graph.nodes.length - 1];
      set({ graph, graphLoading: false, selectedNodeId: lastNode ? lastNode.id : null });
    } catch (error) {
      if (request !== graphRequestSeq) return;
      set({ graph: null, graphLoading: false, graphError: errorMessage(error) });
    }
  },

  loadFileSource: async (path) => {
    try {
      const response = await fetch(`/api/preview/${path.split("/").map(encodeURIComponent).join("/")}`);
      if (!response.ok) {
        let message = `file request returned HTTP ${response.status}`;
        try {
          const data = (await response.json()) as { error?: string };
          if (data.error) message = data.error;
        } catch {
          // Non-JSON error body — keep the HTTP status line.
        }
        if (get().selectedFile === path) set({ fileSource: null, fileBinary: false, fileError: message });
        return;
      }
      // The server's verdict is authoritative: a binary response (NUL-sniffed
      // for unknown extensions) must never be decoded into a giant garbage
      // string — park it as a binary placeholder and drop the transfer.
      if (response.headers.get("x-aether-binary") === "1") {
        await response.body?.cancel().catch(() => {});
        if (get().selectedFile === path) set({ fileSource: null, fileBinary: true, fileError: null });
        return;
      }
      const source = await response.text();
      if (get().selectedFile === path) set({ fileSource: source, fileBinary: false, fileError: null });
    } catch (error) {
      if (get().selectedFile === path) {
        set({ fileSource: null, fileBinary: false, fileError: errorMessage(error) });
      }
    }
  },

  startRun: async () => {
    const goal = get().goal.trim();
    // Same in-flight guard as rewindTo: starting a run while a rewind is
    // settling would only answer 409 server-side — refuse locally first.
    if (!goal || get().running || get().rewindWorking) return;
    set({ running: true, log: [] });
    // Track the session the engine settles on so the drawer follows the run
    // instead of silently keeping the previous session selected.
    let runSessionId: string | null = null;
    try {
      await pumpRunStream("/api/run", { goal }, (event) => {
        if ((event.type === "run_done" || event.type === "run_failed") && event.sessionId) {
          runSessionId = event.sessionId;
        }
        get().pushEvent(event);
      });
    } finally {
      set({ running: false });
      if (runSessionId) get().selectSession(runSessionId);
      await Promise.allSettled([get().refreshSessions(), get().refreshTree(), get().refreshHealth(), get().refreshModels()]);
      get().reconcilePreview();
      // The run may have rewritten the currently inspected file — reload its
      // source so the FILES tab never shows pre-run content.
      await get().refreshSelectedFileSource();
      get().bumpCacheBust();
    }
  },

  startFork: async () => {
    const state = get();
    const overridePrompt = state.forkText.trim();
    if (
      !state.selectedSessionId ||
      !state.selectedNodeId ||
      !overridePrompt ||
      state.running ||
      state.rewindWorking
    ) {
      return;
    }
    set({ running: true, forkWorking: true, log: [] });
    // The fork creates a NEW session; follow it as soon as the engine settles.
    // The dedicated fork route validates exactly like `aether fork` (unknown
    // session / node / snapshot-less targets 404 before the stream opens) and
    // streams the same SSE events as /api/run.
    let runSessionId: string | null = null;
    try {
      await pumpRunStream(
        `/api/provenance/${encodeURIComponent(state.selectedSessionId)}/fork`,
        { nodeRef: state.selectedNodeId, overridePrompt },
        (event) => {
          if ((event.type === "run_done" || event.type === "run_failed") && event.sessionId) {
            runSessionId = event.sessionId;
          }
          get().pushEvent(event);
        },
      );
    } finally {
      set({ running: false, forkWorking: false, forkOpen: false, forkText: "" });
      await Promise.allSettled([get().refreshSessions(), get().refreshTree(), get().refreshHealth(), get().refreshModels()]);
      const target = runSessionId ?? get().selectedSessionId;
      if (target) {
        get().selectSession(target);
        await get().loadGraph(target);
      }
      get().reconcilePreview();
      // The fork rewound the workspace before re-running — the FILES tab must
      // not keep showing the pre-fork content of a surviving file.
      await get().refreshSelectedFileSource();
      get().bumpCacheBust();
    }
  },

  rewindTo: async (nodeId) => {
    const sessionId = get().selectedSessionId;
    // Same in-flight guard as startRun/startFork: rewinding under a live run
    // would only answer 409 server-side; refuse locally first.
    if (!sessionId || get().rewindWorking || get().running) return;
    set({ rewindWorking: true, drawerNotice: null });
    try {
      const response = await fetch(
        `/api/provenance/${encodeURIComponent(sessionId)}/rewind`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ nodeRef: nodeId }),
        },
      );
      const data = (await response.json().catch(() => ({}))) as RewindResult & { error?: string };
      if (!response.ok) throw new Error(data.error ?? `rewind returned HTTP ${response.status}`);
      set({
        drawerNotice: {
          text:
            `rewound to ${data.nodeId} · removed ${data.removedFiles.length} files · ` +
            `reverted ${data.revertedNodes.length} nodes · ${data.elapsedMs}ms`,
          tone: "emerald",
        },
      });
    } catch (error) {
      set({ drawerNotice: { text: `rewind failed · ${errorMessage(error)}`, tone: "rose" } });
    } finally {
      set({ rewindWorking: false });
      await Promise.allSettled([get().refreshTree(), get().refreshSessions()]);
      get().reconcilePreview();
      // A rewind restores an OLDER version of surviving files — reload the
      // FILES-tab source so it never keeps showing post-rewind-stale content.
      await get().refreshSelectedFileSource();
      if (sessionId) {
        await get().loadGraph(sessionId);
        // "You are here": park the inspector on the rewind target, not the
        // (now reverted) last node.
        const nodes = get().graph?.nodes ?? [];
        if (nodes.some((node) => node.id === nodeId)) set({ selectedNodeId: nodeId });
      }
      get().bumpCacheBust();
    }
  },

  refreshSelectedFileSource: async () => {
    const selectedFile = get().selectedFile;
    // Nothing selected, or an extension-classified binary (its source was
    // never loaded) — nothing to refresh.
    if (!selectedFile || isBinaryFile(selectedFile)) return;
    await get().loadFileSource(selectedFile);
  },
}));
