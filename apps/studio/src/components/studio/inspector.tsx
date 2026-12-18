"use client";

import { useEffect, useRef } from "react";
import type { WHGraph, WHNode } from "@aether/plugin-sdk";
import { useStudio } from "@/lib/store";
import { clockOf, nodeStatusTextClass, shortSha, truncate } from "@/lib/format";
import { cn } from "@/lib/utils";
import { DiffViewer } from "@/components/studio/diff-viewer";

const TAB_KEYS = ["what", "which", "how", "why"] as const;

function InspectorTab({
  active,
  onSelect,
  children,
}: {
  active: boolean;
  onSelect: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={onSelect}
      className={cn(
        "-mb-px border-b-2 px-px py-2 text-[11px] font-medium tracking-tight",
        "transition-[color,border-color] duration-[120ms] ease-out",
        "focus:outline-none focus-visible:text-zinc-100 focus-visible:ring-1 focus-visible:ring-sky-400/50",
        active ? "border-sky-400 text-zinc-100" : "border-transparent text-zinc-500 hover:text-zinc-300",
      )}
    >
      {children}
    </button>
  );
}

function WhichRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex gap-2 px-3 py-1 font-mono text-[11px] tabular-nums">
      <span className="w-20 shrink-0 text-zinc-600">{label}</span>
      <span className="min-w-0 break-all text-zinc-300">{value}</span>
    </div>
  );
}

function WhatTab({ node }: { node: WHNode }) {
  return (
    <div className="flex flex-col gap-2 px-3 py-3">
      <p className="text-xs leading-relaxed text-zinc-300">{node.what}</p>
      <p className="text-[11px] leading-relaxed text-zinc-500">
        Recorded with zero model tokens: the WHAT line is derived from the ledger&#39;s
        immutable tool_call event, not from any summary pass.
      </p>
    </div>
  );
}

function WhichTab({ node }: { node: WHNode }) {
  const symbols = node.how.symbols ?? [];
  return (
    <div className="py-2">
      <WhichRow label="tool" value={node.which.tool} />
      {node.which.target ? <WhichRow label="target" value={node.which.target} /> : null}
      <WhichRow
        label="artifacts"
        value={node.which.artifacts.length > 0 ? node.which.artifacts.join(", ") : "—"}
      />
      {symbols.length > 0 ? <WhichRow label="symbols" value={symbols.join(" · ")} /> : null}
    </div>
  );
}

function HowTab({ node }: { node: WHNode }) {
  if (node.how.diff.trim().length === 0) {
    return (
      <div className="px-3 py-3 font-mono text-[11px] text-zinc-600 tabular-nums">
        no diff recorded · exit {node.how.exitCode}
      </div>
    );
  }
  return <DiffViewer diff={node.how.diff} />;
}

/** Tailwind classes for one argument-source chip. */
const ARG_SOURCE_CLASS: Record<string, string> = {
  user_prompt: "border-zinc-700 text-zinc-300",
  workspace_file: "border-zinc-600 text-zinc-400",
  tool_output: "border-emerald-500/30 text-emerald-400/90",
  external_web: "border-sky-400/30 text-sky-400/90",
  memory: "border-amber-400/30 text-amber-400/90",
};

const ARG_SOURCE_TITLE: Record<string, string> = {
  user_prompt: "shaped by the user's goal / subtask intent chain",
  workspace_file: "shaped by pre-existing workspace content (target-file priming)",
  tool_output: "shaped by output the worker observed during its execution (untrusted)",
  external_web: "shaped by external command/shell output (untrusted)",
  memory: "shaped by distilled memory (AGENTS.md heuristics / skills)",
};

function SourceChips({ sources }: { sources: string[] }) {
  return (
    <div className="flex flex-wrap items-center gap-1.5 pt-1">
      <span className="font-mono text-[10px] text-zinc-600">SOURCES</span>
      {sources.map((source) => (
        <span
          key={source}
          title={ARG_SOURCE_TITLE[source] ?? source}
          className={cn(
            "rounded border px-1.5 py-px font-mono text-[10px] tracking-tight",
            ARG_SOURCE_CLASS[source] ?? "border-zinc-700 text-zinc-400",
          )}
        >
          {source}
        </span>
      ))}
    </div>
  );
}

/** Compact typed-relation summary: the incoming causal edges of one node. */
function IncomingRelations({ graph, node }: { graph: WHGraph; node: WHNode }) {
  const relations = graph.edges.filter((edge) => edge.to === node.id);
  if (relations.length === 0) return null;
  const grouped = new Map<string, string[]>();
  for (const edge of relations) {
    const relation = edge.relation ?? edge.type;
    const entry = grouped.get(relation) ?? [];
    entry.push(edge.label ?? edge.from);
    grouped.set(relation, entry);
  }
  const relationClass: Record<string, string> = {
    triggered_by: "text-zinc-500",
    depends_on: "text-emerald-400/90",
    verifies: "text-sky-400/90",
    rolls_back: "text-rose-400/90",
    mutates: "text-zinc-600",
  };
  return (
    <div className="flex flex-col gap-0.5 pt-1 font-mono text-[10px] leading-4 tabular-nums">
      <span className="text-zinc-600">RELATIONS</span>
      {[...grouped.entries()].map(([relation, labels]) => (
        <div key={relation} className="flex items-baseline gap-1.5">
          <span className="text-zinc-600">←</span>
          <span className={relationClass[relation] ?? "text-zinc-500"}>{relation}</span>
          <span className="min-w-0 truncate text-zinc-600" title={labels.join("; ")}>
            {labels.join("; ")}
          </span>
        </div>
      ))}
    </div>
  );
}

function WhyTab({ graph, node }: { graph: WHGraph; node: WHNode }) {
  const sources = node.why.sources ?? [];
  return (
    <div className="flex flex-col gap-1.5 px-3 py-3">
      <div className="flex items-baseline gap-2">
        <span className="font-mono text-[10px] text-zinc-600">INTENT EDGE</span>
        <span className="truncate font-mono text-[10px] text-zinc-600" title={graph.goal}>
          {truncate(graph.goal, 64)}
        </span>
      </div>
      <div className="flex flex-col gap-0.5 font-mono text-[11px] tabular-nums">
        <div className="text-zinc-500">goal:{graph.sessionId}</div>
        {node.why.parentGoalId ? (
          <div className="flex items-baseline gap-1.5">
            <span className="text-zinc-600">└─</span>
            <span className="text-zinc-300">task:{node.why.parentGoalId}</span>
          </div>
        ) : null}
        <div className="flex items-baseline gap-1.5">
          <span className="text-zinc-600">└─</span>
          <span className="text-zinc-100">{node.label}</span>
        </div>
      </div>
      {sources.length > 0 ? <SourceChips sources={sources} /> : null}
      {node.why.trustBoundary ? (
        <div
          title="The effect gate recorded an untrusted-to-high-impact argument flow at execution time"
          className="rounded border border-rose-500/40 bg-rose-500/5 px-1.5 py-1 font-mono text-[10px] leading-4 text-rose-400/90"
        >
          TRUST BOUNDARY · {node.why.trustBoundary}
        </div>
      ) : null}
      <IncomingRelations graph={graph} node={node} />
      {node.why.triggerErrorId ? (
        <div className="font-mono text-[11px] text-amber-400/90 tabular-nums">
          recovery · retry after {node.why.triggerErrorId}
        </div>
      ) : null}
      {node.why.note ? (
        <div className="font-mono text-[10px] leading-4 text-zinc-500">{node.why.note}</div>
      ) : null}
      {node.why.narrative ? (
        <p className="pt-1.5 text-xs leading-relaxed text-zinc-400">{node.why.narrative}</p>
      ) : null}
    </div>
  );
}

/** WH-INSPECTOR + time-travel footer for the selected provenance node. */
export function Inspector({ graph, node }: { graph: WHGraph; node: WHNode | undefined }) {
  const inspectorTab = useStudio((state) => state.inspectorTab);
  const setInspectorTab = useStudio((state) => state.setInspectorTab);
  const rewindTo = useStudio((state) => state.rewindTo);
  const rewindWorking = useStudio((state) => state.rewindWorking);
  const forkOpen = useStudio((state) => state.forkOpen);
  const setForkOpen = useStudio((state) => state.setForkOpen);
  const forkText = useStudio((state) => state.forkText);
  const setForkText = useStudio((state) => state.setForkText);
  const startFork = useStudio((state) => state.startFork);
  const forkWorking = useStudio((state) => state.forkWorking);
  const running = useStudio((state) => state.running);
  const drawerNotice = useStudio((state) => state.drawerNotice);
  const forkInputRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (forkOpen) forkInputRef.current?.focus();
  }, [forkOpen]);

  if (!node) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center px-4 text-center">
        <span className="text-xs text-zinc-600">Select a step in the DAG to inspect it</span>
      </div>
    );
  }

  const isLastNode = graph.nodes[graph.nodes.length - 1]?.id === node.id;
  const switchTab = (tab: (typeof TAB_KEYS)[number]) => () => setInspectorTab(tab);
  const tabIndex = TAB_KEYS.indexOf(inspectorTab);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap items-baseline gap-x-3 gap-y-1 border-b border-zinc-800/60 px-3 pb-2 pt-2">
        <span className="font-mono text-sm text-zinc-100 tabular-nums">{node.label}</span>
        <span className={cn("font-mono text-[11px]", nodeStatusTextClass(node.status))}>
          {node.status}
        </span>
        <span className="ml-auto font-mono text-[10px] text-zinc-600 tabular-nums">
          {clockOf(node.createdAtMs)} · {shortSha(node.when.began)}→
          {node.when.completed ? shortSha(node.when.completed) : "…"}
        </span>
      </div>
      <div
        role="tablist"
        aria-label="WH inspector channels"
        className="flex shrink-0 items-center gap-4 border-b border-zinc-800 px-3"
        onKeyDown={(event) => {
          if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
            event.preventDefault();
            const delta = event.key === "ArrowRight" ? 1 : -1;
            const next = TAB_KEYS[(tabIndex + delta + TAB_KEYS.length) % TAB_KEYS.length];
            setInspectorTab(next);
          }
        }}
      >
        {TAB_KEYS.map((tab) => (
          <InspectorTab key={tab} active={inspectorTab === tab} onSelect={switchTab(tab)}>
            {tab.toUpperCase()}
          </InspectorTab>
        ))}
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {inspectorTab === "what" ? <WhatTab node={node} /> : null}
        {inspectorTab === "which" ? <WhichTab node={node} /> : null}
        {inspectorTab === "how" ? <HowTab node={node} /> : null}
        {inspectorTab === "why" ? <WhyTab graph={graph} node={node} /> : null}
      </div>
      <div className="shrink-0 border-t border-zinc-800 p-2">
        {drawerNotice ? (
          <div
            className={cn(
              "px-0.5 pb-2 font-mono text-[10px] leading-4 tabular-nums",
              drawerNotice.tone === "emerald" ? "text-emerald-400" : "text-rose-400",
            )}
          >
            {drawerNotice.text}
          </div>
        ) : null}
        {forkOpen ? (
          <div className="flex flex-col gap-2">
            <textarea
              ref={forkInputRef}
              rows={3}
              value={forkText}
              onChange={(event) => setForkText(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  setForkOpen(false);
                } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                  event.preventDefault();
                  event.stopPropagation();
                  if (forkText.trim().length > 0 && !running && !forkWorking) void startFork();
                }
              }}
              placeholder={`Corrective constraint injected at ${node.label} — the runtime rewinds here, re-plans and re-runs…`}
              spellCheck={false}
              className="resize-none rounded border border-zinc-800 bg-[#111113] p-2 font-mono text-xs leading-5 text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:ring-1 focus:ring-sky-400"
            />
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={running || forkWorking || forkText.trim().length === 0}
                onClick={() => void startFork()}
                className="rounded border border-sky-400/40 px-2.5 py-1.5 text-[11px] font-medium text-sky-400 transition-[background-color,opacity] duration-[120ms] ease-out hover:bg-sky-500/10 focus:outline-none focus-visible:ring-1 focus-visible:ring-sky-400/60 disabled:opacity-40"
              >
                LAUNCH FORK
              </button>
              <button
                type="button"
                disabled={running || forkWorking}
                onClick={() => setForkOpen(false)}
                className="rounded border border-zinc-700 px-2.5 py-1.5 text-[11px] font-medium text-zinc-400 transition-[background-color,opacity] duration-[120ms] ease-out hover:bg-zinc-800/60 focus:outline-none focus-visible:ring-1 focus-visible:ring-zinc-500 disabled:opacity-40"
              >
                CANCEL
              </button>
              <span className="ml-auto font-mono text-[10px] text-zinc-600">⌘↩ fork · esc close</span>
            </div>
          </div>
        ) : (
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={isLastNode || rewindWorking || running}
              onClick={() => void rewindTo(node.id)}
              title={isLastNode ? "The last step has nothing after it to rewind" : undefined}
              className="rounded border border-rose-500/40 px-2.5 py-1.5 text-[11px] font-medium text-rose-400 transition-[background-color,opacity] duration-[120ms] ease-out hover:bg-rose-500/10 focus:outline-none focus-visible:ring-1 focus-visible:ring-rose-400/60 disabled:opacity-40"
            >
              REWIND TO HERE
            </button>
            <button
              type="button"
              disabled={rewindWorking || running}
              onClick={() => setForkOpen(true)}
              className="rounded border border-sky-400/40 px-2.5 py-1.5 text-[11px] font-medium text-sky-400 transition-[background-color,opacity] duration-[120ms] ease-out hover:bg-sky-500/10 focus:outline-none focus-visible:ring-1 focus-visible:ring-sky-400/60 disabled:opacity-40"
            >
              FORK WITH OVERRIDE
            </button>
            {rewindWorking ? (
              <span className="font-mono text-[11px] text-amber-400">working…</span>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}
