"use client";

import { useEffect, useRef } from "react";
import type { WHEdge, WHNode } from "@aether/plugin-sdk";
import { truncate } from "@/lib/format";
import { cn } from "@/lib/utils";

/**
 * Interactive WH-ontology DAG rendered as a vertical step chain: one card per
 * node, joined by an orthogonal spine with arrow markers. DOM (not SVG) so
 * every node is a real focusable button, the chain fits the 480px drawer at
 * any graph size, and hundreds of nodes stay cheap. The selected node is
 * scrolled into view automatically, and ARROW-UP/ARROW-DOWN walk the chain
 * (moving selection AND focus) when the list itself holds focus.
 *
 * Typed causal relations render as micro-badges: a node that re-touches an
 * artifact mutated by an earlier step shows `dep`, a world-sim verified node
 * shows `ver`, a rolled-back node shows `rev` — zero token cost, zero noise.
 */
export function ProvenanceDag({
  nodes,
  edges,
  selectedNodeId,
  onSelect,
}: {
  nodes: WHNode[];
  edges: WHEdge[] | undefined;
  selectedNodeId: string | null;
  onSelect: (nodeId: string) => void;
}) {
  const selectedRef = useRef<HTMLButtonElement | null>(null);
  const listRef = useRef<HTMLOListElement | null>(null);

  useEffect(() => {
    selectedRef.current?.scrollIntoView({ block: "nearest" });
  }, [selectedNodeId]);

  const onKeyDown = (event: React.KeyboardEvent<HTMLOListElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    if (nodes.length === 0) return;
    event.preventDefault();
    const currentIndex = nodes.findIndex((node) => node.id === selectedNodeId);
    const delta = event.key === "ArrowDown" ? 1 : -1;
    // Unselected chain: arrow keys start at the first/last node.
    const nextIndex =
      currentIndex === -1
        ? event.key === "ArrowDown"
          ? 0
          : nodes.length - 1
        : (currentIndex + delta + nodes.length) % nodes.length;
    const next = nodes[nextIndex];
    if (!next) return;
    onSelect(next.id);
    const buttons = listRef.current?.querySelectorAll<HTMLButtonElement>("button");
    buttons?.[nextIndex]?.focus();
  };

  // Per-node typed-relation flags, derived from the compiled edges.
  const relationFlags = new Map<string, { dep?: boolean; ver?: boolean; rev?: boolean }>();
  if (edges !== undefined) {
    for (const edge of edges) {
      const flags = relationFlags.get(edge.to) ?? {};
      if (edge.relation === "depends_on") flags.dep = true;
      if (edge.relation === "verifies") flags.ver = true;
      if (edge.relation === "rolls_back") flags.rev = true;
      relationFlags.set(edge.to, flags);
    }
  }

  return (
    <ol
      ref={listRef}
      role="list"
      aria-label="Provenance chain"
      onKeyDown={onKeyDown}
      className="min-w-0 outline-none"
    >
      {nodes.map((node, index) => {
        const selected = node.id === selectedNodeId;
        const statusClass = nodeStatusClass(node.status);
        const flags = relationFlags.get(node.id) ?? {};
        return (
          <li key={node.id} role="listitem" className="relative min-w-0">
            {index > 0 ? <SpineConnector /> : null}
            <button
              ref={selected ? selectedRef : null}
              type="button"
              onClick={() => onSelect(node.id)}
              aria-current={selected ? "true" : undefined}
              aria-label={`Inspect ${node.label}: ${node.what}`}
              className={cn(
                "group flex w-full min-w-0 items-start gap-2.5 rounded border px-2.5 py-2 text-left",
                "transition-[background-color,border-color,color] duration-[120ms] ease-out",
                "focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-400",
                selected
                  ? "border-sky-400/70 bg-surface-3"
                  : "border-border bg-surface-2 hover:border-zinc-700 hover:bg-surface-hover",
              )}
            >
              <span
                aria-hidden
                className={cn("mt-1 h-1.5 w-1.5 shrink-0 rounded-[2px]", statusClass.dot)}
              />
              <span className="flex min-w-0 flex-1 flex-col gap-1">
                <span className="flex min-w-0 items-baseline gap-2">
                  <span
                    className={cn(
                      "shrink-0 font-mono text-[11px] tabular-nums",
                      selected ? "text-zinc-50" : "text-zinc-200",
                    )}
                  >
                    {node.label}
                  </span>
                  <span className={cn(
                    "truncate font-mono text-[10px]",
                    node.status === "reverted" ? "text-zinc-600 line-through" : "text-zinc-500",
                  )}>
                    {node.which.target ?? node.which.tool}
                  </span>
                  <span className="ml-auto flex shrink-0 items-baseline gap-1.5 font-mono text-[10px] tabular-nums text-zinc-600">
                    <RelationBadges flags={flags} />
                    <span>exit {node.how.exitCode}</span>
                  </span>
                </span>
                <span
                  className={cn(
                    "truncate text-[11px] leading-4",
                    selected ? "text-zinc-300" : "text-zinc-500",
                  )}
                  title={node.what}
                >
                  {truncate(node.what, 72)}
                </span>
              </span>
              {node.why.triggerErrorId ? (
                <span
                  title={`recovery: retried after ${node.why.triggerErrorId}`}
                  className="mt-0.5 shrink-0 font-mono text-[10px] text-amber-400/80"
                >
                  ↻
                </span>
              ) : null}
            </button>
          </li>
        );
      })}
    </ol>
  );
}

/** Micro-badges for the typed relations targeting a node. */
function RelationBadges({ flags }: { flags: { dep?: boolean; ver?: boolean; rev?: boolean } }) {
  if (!flags.dep && !flags.ver && !flags.rev) return null;
  return (
    <span className="flex items-baseline gap-1">
      {flags.dep ? (
        <span title="depends_on: re-touches an artifact mutated by an earlier step" className="text-emerald-500/70">
          dep
        </span>
      ) : null}
      {flags.ver ? (
        <span title="verifies: passed world-sim shadow verification in an overlay" className="text-sky-400/70">
          ver
        </span>
      ) : null}
      {flags.rev ? (
        <span title="rolls_back: rolled back by a rewind" className="text-rose-400/70">
          rev
        </span>
      ) : null}
    </span>
  );
}

/** Orthogonal connector: a vertical hairline with a chevron into the next node. */
function SpineConnector() {
  return (
    <div aria-hidden className="relative h-4">
      <div className="absolute left-[15px] top-0 h-2 w-px bg-zinc-800" />
      <svg viewBox="0 0 8 8" className="absolute left-[12px] top-[7px] h-2 w-2 text-zinc-700" fill="none">
        <path d="M1 2 L4 5 L7 2" stroke="currentColor" strokeWidth="1" strokeLinecap="square" />
      </svg>
      <div className="absolute left-[15px] top-[13px] h-[3px] w-px bg-zinc-800" />
    </div>
  );
}

function nodeStatusClass(status: WHNode["status"]): { dot: string } {
  switch (status) {
    case "committed":
      return { dot: "bg-emerald-500" };
    case "simulated":
      return { dot: "bg-amber-500" };
    case "reverted":
    case "failed":
      return { dot: "bg-rose-500" };
    default:
      return { dot: "bg-zinc-500" };
  }
}
