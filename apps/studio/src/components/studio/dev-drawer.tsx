"use client";

import { useEffect } from "react";
import type { WHEdge, WHNode } from "@aether/plugin-sdk";
import { useStudio } from "@/lib/store";
import { truncate } from "@/lib/format";
import { cn } from "@/lib/utils";
import { ProvenanceDag } from "@/components/studio/dag";
import { Inspector } from "@/components/studio/inspector";

/**
 * The DAG pane's four states — loading, empty, failed, chain — extracted as a
 * PROPS-DRIVEN component (the same presentation/wiring split as
 * CommandBarDialog / HealthStatus) so the drawer's state presentation is
 * statically testable while the store wiring stays in DevDrawer.
 */
export function GraphBody({
  nodes,
  edges,
  selectedNodeId,
  loading,
  error,
  onRetry,
  onSelect,
}: {
  nodes: WHNode[];
  edges: WHEdge[] | undefined;
  selectedNodeId: string | null;
  loading: boolean;
  error: string | null;
  /** Retry callback for the failure state; null (no session selected) renders no retry. */
  onRetry: (() => void) | null;
  onSelect: (nodeId: string) => void;
}) {
  if (error && !loading) {
    return (
      <div className="flex h-full min-h-32 flex-col items-center justify-center gap-2 p-4 text-center">
        <span className="text-xs text-rose-400">provenance compile failed</span>
        <span className="min-w-0 break-all text-[11px] leading-4 text-zinc-500" title={error}>
          {truncate(error, 120)}
        </span>
        {onRetry ? (
          <button
            type="button"
            onClick={onRetry}
            className="rounded border border-zinc-700 px-2.5 py-1.5 text-[11px] font-medium text-zinc-300 transition-[background-color,opacity] duration-[120ms] ease-out hover:bg-zinc-800/60 focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
          >
            retry
          </button>
        ) : null}
      </div>
    );
  }
  if (loading && nodes.length === 0) {
    return (
      <div className="flex h-full min-h-24 items-center justify-center">
        <span className="font-mono text-[11px] text-zinc-600">compiling graph…</span>
      </div>
    );
  }
  if (nodes.length === 0) {
    return (
      <div className="flex h-full min-h-32 items-center justify-center p-4 text-center">
        <div>
          <div className="text-xs text-zinc-600">No provenance — run a task first</div>
          <div className="pt-1 text-[11px] leading-4 text-zinc-700">
            Every mutating step lands here as an inspectable
            <br />
            What / Which / How / Why / When node
          </div>
        </div>
      </div>
    );
  }
  return <ProvenanceDag nodes={nodes} edges={edges} selectedNodeId={selectedNodeId} onSelect={onSelect} />;
}

/**
 * Developer Mode provenance drawer: the interactive WH-ontology DAG on top and
 * the WH-INSPECTOR with time-travel actions below. Slides in over the right
 * edge; its content only renders while open. The graph is compiled lazily —
 * normal runs never pay for it.
 */
export function DevDrawer() {
  const drawerOpen = useStudio((state) => state.drawerOpen);
  const selectedSessionId = useStudio((state) => state.selectedSessionId);
  const graph = useStudio((state) => state.graph);
  const graphLoading = useStudio((state) => state.graphLoading);
  const graphError = useStudio((state) => state.graphError);
  const selectedNodeId = useStudio((state) => state.selectedNodeId);
  const selectNode = useStudio((state) => state.selectNode);
  const loadGraph = useStudio((state) => state.loadGraph);
  const sessions = useStudio((state) => state.sessions);

  useEffect(() => {
    if (drawerOpen && selectedSessionId && !graph && !graphLoading && !graphError) {
      void loadGraph(selectedSessionId);
    }
  }, [drawerOpen, selectedSessionId, graph, graphLoading, graphError, loadGraph]);

  const nodes = graph?.nodes ?? [];
  const selectedNode = nodes.find((node) => node.id === selectedNodeId);
  const session = sessions.find((s) => s.sessionId === selectedSessionId);
  const committed = nodes.filter((node) => node.status === "committed").length;
  const reverted = nodes.filter((node) => node.status === "reverted").length;
  const failed = nodes.filter((node) => node.status === "failed").length;

  return (
    <aside
      aria-hidden={!drawerOpen}
      aria-label="Developer provenance"
      className={cn(
        "absolute inset-y-0 right-0 z-20 flex w-[480px] max-w-[85vw] flex-col border-l border-zinc-800 bg-surface-1",
        "transition-transform duration-[120ms] ease-out",
        drawerOpen ? "translate-x-0" : "translate-x-full",
      )}
    >
      {drawerOpen ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex min-h-0 flex-[5] flex-col border-b border-zinc-800">
            <div className="flex shrink-0 items-center justify-between gap-2 px-3 pb-1.5 pt-2.5">
              <span className="font-mono text-[10px] tracking-tight text-zinc-600">
                WH-ONTOLOGY DAG
              </span>
              <span className="flex min-w-0 items-center gap-2">
                {graphLoading ? (
                  <span className="font-mono text-[10px] text-amber-400">compiling…</span>
                ) : null}
                {graphError ? (
                  <span title={graphError} className="truncate font-mono text-[10px] text-rose-400">
                    compile failed
                  </span>
                ) : null}
                {graph && !graphLoading && !graphError ? (
                  <span className="font-mono text-[10px] text-zinc-600 tabular-nums">
                    {nodes.length} steps · {committed} committed
                    {reverted > 0 ? ` · ${reverted} reverted` : ""}
                    {failed > 0 ? ` · ${failed} failed` : ""}
                  </span>
                ) : null}
                <span className="shrink-0 font-mono text-[10px] text-zinc-600 tabular-nums">
                  {selectedSessionId ?? ""}
                </span>
              </span>
            </div>
            {session ? (
              <div className="shrink-0 px-3 pb-1.5">
                <span
                  className="block truncate text-[11px] leading-4 text-zinc-400"
                  title={session.goal}
                >
                  {truncate(session.goal, 96)}
                </span>
                {graph?.forkedFromNodeId ? (
                  <span className="font-mono text-[10px] text-sky-400/80">
                    forked from {graph.forkedFromNodeId}
                  </span>
                ) : null}
              </div>
            ) : null}
            <div className="min-h-0 flex-1 overflow-y-auto p-2">
              <GraphBody
                nodes={nodes}
                edges={graph?.edges}
                selectedNodeId={selectedNodeId}
                loading={graphLoading}
                error={graphError}
                onRetry={selectedSessionId ? () => void loadGraph(selectedSessionId) : null}
                onSelect={selectNode}
              />
            </div>
          </div>
          <div className="flex min-h-0 flex-[6] flex-col">
            <div className="shrink-0 px-3 pb-1 pt-2">
              <span className="font-mono text-[10px] tracking-tight text-zinc-600">
                WH-INSPECTOR
              </span>
            </div>
            {graph && selectedNode ? (
              <Inspector graph={graph} node={selectedNode} />
            ) : (
              <div className="flex min-h-0 flex-1 items-center justify-center px-4 text-center">
                <span className="text-xs text-zinc-600">Select a step in the DAG to inspect it</span>
              </div>
            )}
          </div>
        </div>
      ) : null}
    </aside>
  );
}
