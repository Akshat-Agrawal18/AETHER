"use client";

import { FileCode2, FileImage, FileText, Folder } from "lucide-react";
import type { SessionSummary } from "@aether/plugin-sdk";
import { useStudio, type ModelStatusEntry, type WorkspaceEntry } from "@/lib/store";
import { envOverrideBadge, fmtBytes, fmtTokens, modelStatusClass, relativeAge, sessionDotClass, shortId, treeIconKind } from "@/lib/format";
import { cn } from "@/lib/utils";

function SectionLabel({ children, title }: { children: React.ReactNode; title?: string }) {
  return (
    <div
      title={title}
      className="px-3 pb-1 pt-3 font-mono text-[10px] tracking-tight text-zinc-600"
    >
      {children}
    </div>
  );
}

/**
 * One rail section's load-failure row: destructive foreground, the actual
 * error in the title (the visible line stays terse), and a retry affordance —
 * a failed refresh is never a silent blank and never leaves the operator
 * without the one action that can fix it. Props-driven (label + onRetry) so
 * the presentation is statically testable.
 */
export function RailError({ label, onRetry }: { label: string; onRetry: () => void }) {
  return (
    <div className="flex items-start gap-2 px-3 pb-1 font-mono text-[10px] leading-4 text-rose-400/90">
      <span className="min-w-0 flex-1 truncate" title={label}>
        refresh failed · {label}
      </span>
      <button
        type="button"
        onClick={onRetry}
        className="shrink-0 rounded border border-zinc-700 px-1.5 py-px font-mono text-[10px] tracking-tight text-zinc-400 transition-[background-color,color] duration-[120ms] ease-out hover:bg-zinc-800/60 hover:text-zinc-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
      >
        retry
      </button>
    </div>
  );
}

function SessionRow({ session }: { session: SessionSummary }) {
  const selectedSessionId = useStudio((state) => state.selectedSessionId);
  const selectSession = useStudio((state) => state.selectSession);
  const selected = selectedSessionId === session.sessionId;
  return (
    <button
      type="button"
      onClick={() => selectSession(session.sessionId)}
      aria-current={selected ? "true" : undefined}
      className={cn(
        "flex w-full flex-col gap-1 border-l-2 px-3 py-2 text-left",
        "transition-[background-color,border-color] duration-[120ms] ease-out",
        "focus:outline-none focus-visible:bg-zinc-800/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-sky-400",
        selected ? "border-sky-400 bg-zinc-800/60" : "border-transparent hover:bg-zinc-800/40",
      )}
    >
      <div className="flex min-w-0 items-center gap-2">
        <span
          aria-label={`session status: ${session.status}`}
          className={cn("h-1.5 w-1.5 shrink-0 rounded-[2px]", sessionDotClass(session.status))}
        />
        <span className="truncate text-xs text-zinc-300" title={session.goal}>
          {session.goal}
        </span>
      </div>
      <div className="flex items-center gap-2 font-mono text-[10px] text-zinc-600 tabular-nums">
        <span>{shortId(session.sessionId)}</span>
        <span>{session.stepCount} steps</span>
        <span>{fmtTokens(session.tokenTotal)} tok</span>
        <span className="ml-auto">{relativeAge(session.startedAtMs)}</span>
      </div>
    </button>
  );
}

function FileRow({ entry }: { entry: WorkspaceEntry }) {
  const selectedFile = useStudio((state) => state.selectedFile);
  const selectFile = useStudio((state) => state.selectFile);
  const selected = selectedFile === entry.path && !entry.dir;
  const name = entry.path.split("/").pop() ?? entry.path;
  const kind = treeIconKind(name, entry.dir);
  const Icon = kind === "folder" ? Folder : kind === "image" ? FileImage : kind === "code" ? FileCode2 : FileText;
  return (
    <button
      type="button"
      disabled={entry.dir}
      onClick={() => selectFile(entry.path)}
      aria-current={selected ? "true" : undefined}
      style={{ paddingLeft: 8 + entry.depth * 12 }}
      className={cn(
        "flex h-6 w-full items-center gap-1.5 pr-2 text-left",
        "transition-[background-color] duration-[120ms] ease-out",
        "focus:outline-none focus-visible:bg-zinc-800/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-sky-400",
        entry.dir ? "cursor-default" : "hover:bg-zinc-800/40",
        selected && "bg-zinc-800/60",
      )}
    >
      <Icon size={14} strokeWidth={1.5} className="shrink-0 text-zinc-500" aria-hidden />
      <span className={cn("truncate text-xs", selected ? "text-zinc-100" : "text-zinc-400")}>
        {name}
      </span>
      {!entry.dir ? (
        <span className="ml-auto shrink-0 font-mono text-[10px] text-zinc-700 tabular-nums">
          {fmtBytes(entry.bytes)}
        </span>
      ) : null}
    </button>
  );
}

function ModelRow({ entry }: { entry: ModelStatusEntry }) {
  const { dot, text } = modelStatusClass(entry.status);
  // Defensive: renders both the router's raw row marker ({ id, resolved }) and
  // any legacy { profileId } shape; absent markers render the plain status.
  const envBadge = envOverrideBadge(entry.envOverride);
  const envResolved = entry.envOverride?.resolved === true;
  const envOverrideId = entry.envOverride?.id ?? "";
  const title = envBadge
    ? envResolved
      ? `AETHER_${entry.purpose.toUpperCase()}_PROFILE="${envOverrideId}" resolved — this row deviates from the models.config.json default`
      : `AETHER_${entry.purpose.toUpperCase()}_PROFILE="${envOverrideId}" names a profile the ` +
        `router cannot resolve — every ${entry.purpose} call will fail until it is fixed (models.config.json)`
    : entry.status === "unknown"
      ? `${entry.id} · ${entry.model} · ${entry.tier} tier (reachability not probed)`
      : `${entry.id} · ${entry.model} · ${entry.baseUrl}`;
  return (
    <div
      title={title}
      className="flex h-6 items-center gap-2 px-3 font-mono text-[10px] tabular-nums"
    >
      <span
        aria-label={`model ${entry.purpose}: ${envBadge ? (envResolved ? "overridden" : "misconfigured override") : entry.status}`}
        className={cn("h-1.5 w-1.5 shrink-0 rounded-[2px]", envBadge ? "bg-amber-500" : dot)}
      />
      <span className="shrink-0 text-zinc-500">{entry.purpose}</span>
      <span className="min-w-0 truncate text-zinc-400">{entry.model}</span>
      <span className={cn("ml-auto shrink-0", envBadge ? "text-amber-500/90" : text)}>
        {envBadge
          ? envBadge.text
          : entry.status === "reachable" && entry.latencyMs !== undefined
            ? `${entry.latencyMs}ms`
            : entry.status === "unreachable"
              ? "offline"
              : entry.tier}
      </span>
    </div>
  );
}

export function LeftRail() {
  const sessions = useStudio((state) => state.sessions);
  const sessionsError = useStudio((state) => state.sessionsError);
  const refreshSessions = useStudio((state) => state.refreshSessions);
  const tree = useStudio((state) => state.tree);
  const treeRoot = useStudio((state) => state.treeRoot);
  const treeTruncated = useStudio((state) => state.treeTruncated);
  const treeWarnings = useStudio((state) => state.treeWarnings);
  const treeError = useStudio((state) => state.treeError);
  const refreshTree = useStudio((state) => state.refreshTree);
  const models = useStudio((state) => state.models);
  const modelsError = useStudio((state) => state.modelsError);
  const refreshModels = useStudio((state) => state.refreshModels);
  const anyModelOffline = models.some((entry) => entry.status === "unreachable");

  return (
    <aside
      aria-label="Sessions, workspace and models"
      className="flex w-[240px] shrink-0 flex-col overflow-hidden border-r border-zinc-800 bg-surface-1"
    >
      <div className="min-h-0">
        <SectionLabel>SESSIONS</SectionLabel>
        {sessionsError ? (
          <RailError label={sessionsError} onRetry={() => void refreshSessions()} />
        ) : null}
        <div className="max-h-96 overflow-y-auto">
          {sessions.length === 0 ? (
            <div className="px-3 py-2 text-xs text-zinc-600">
              No sessions yet — run a goal or <span className="font-mono">aether run</span>
            </div>
          ) : (
            sessions.map((session) => <SessionRow key={session.sessionId} session={session} />)
          )}
        </div>
      </div>
      <div className="flex min-h-0 flex-1 flex-col">
        <SectionLabel title={treeRoot}>WORKSPACE</SectionLabel>
        {treeError ? (
          <RailError label={treeError} onRetry={() => void refreshTree()} />
        ) : treeWarnings.length > 0 ? (
          <div
            title={`unlistable: ${treeWarnings.join("; ")}`}
            className="px-3 pb-1 font-mono text-[10px] text-amber-500/80"
          >
            {treeWarnings.length} unreadable director{treeWarnings.length === 1 ? "y" : "ies"}
          </div>
        ) : null}
        <div className="min-h-0 flex-1 overflow-y-auto pb-2">
          {tree.length === 0 ? (
            <div className="px-3 py-2 text-xs text-zinc-600">
              Workspace is empty — runs write deliverables here
            </div>
          ) : (
            tree.map((entry) => <FileRow key={entry.path} entry={entry} />)
          )}
          {treeTruncated ? (
            <div
              title="The workspace listing is capped to keep the studio responsive"
              className="px-3 pt-1 font-mono text-[10px] text-zinc-700"
            >
              listing truncated — large workspace
            </div>
          ) : null}
        </div>
      </div>
      <div className="shrink-0 border-t border-zinc-800/60">
        <SectionLabel
          title={
            anyModelOffline
              ? "A local model endpoint is offline — runs will fail until it is up (models.config.json)"
              : "Resolved model profiles (models.config.json) with live loopback reachability"
          }
        >
          MODELS{anyModelOffline ? " · OFFLINE" : ""}
        </SectionLabel>
        {modelsError ? (
          <RailError label={modelsError} onRetry={() => void refreshModels()} />
        ) : null}
        <div className="pb-2">
          {models.length === 0 ? (
            <div className="px-3 py-1 font-mono text-[10px] text-zinc-700">resolving profiles…</div>
          ) : (
            models.map((entry) => <ModelRow key={`${entry.purpose}-${entry.id}`} entry={entry} />)
          )}
        </div>
      </div>
    </aside>
  );
}
