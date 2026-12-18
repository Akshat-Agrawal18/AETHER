"use client";

import { useEffect, useRef } from "react";
import { useStudio } from "@/lib/store";
import { fmtBytes, renderStreamEvent } from "@/lib/format";
import { cn } from "@/lib/utils";

function PromptBar() {
  const goal = useStudio((state) => state.goal);
  const setGoal = useStudio((state) => state.setGoal);
  const running = useStudio((state) => state.running);
  const startRun = useStudio((state) => state.startRun);
  const promptFocus = useStudio((state) => state.promptFocus);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (promptFocus > 0) {
      textareaRef.current?.focus();
      textareaRef.current?.select();
    }
  }, [promptFocus]);

  return (
    <div className="flex shrink-0 items-start gap-2 border-b border-zinc-800 p-2">
      <textarea
        ref={textareaRef}
        rows={1}
        value={goal}
        onChange={(event) => setGoal(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            void useStudio.getState().startRun();
          }
        }}
        placeholder="Describe the goal — the router plans, workers build, world-sim verifies."
        spellCheck={false}
        aria-label="Task goal"
        className="h-9 min-h-9 flex-1 resize-none rounded border border-zinc-800 bg-surface-2 p-2 font-sans text-sm text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:ring-2 focus:ring-sky-400"
      />
      <div className="flex flex-col items-end gap-1 pt-px">
        <button
          type="button"
          disabled={running || goal.trim().length === 0}
          onClick={() => void startRun()}
          className={cn(
            "flex items-center gap-1.5 rounded bg-zinc-100 px-3 py-1.5 text-xs font-medium text-zinc-950",
            "transition-[background-color,opacity] duration-[120ms] ease-out",
            "hover:bg-white focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 disabled:opacity-40",
          )}
        >
          {running ? (
            <span aria-hidden className="h-1.5 w-1.5 animate-pulse rounded-[2px] bg-amber-500" />
          ) : null}
          {running ? "RUNNING" : "RUN"}
        </button>
        <span className="font-mono text-[10px] text-zinc-600">⌘↩</span>
      </div>
    </div>
  );
}

function ExecutionStream() {
  const log = useStudio((state) => state.log);
  const running = useStudio((state) => state.running);
  const collapsed = useStudio((state) => state.streamCollapsed);
  const toggleCollapsed = useStudio((state) => state.toggleStreamCollapsed);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const element = scrollRef.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [log, collapsed]);

  return (
    <section aria-label="Execution stream" className="shrink-0 border-b border-zinc-800">
      <div className="flex items-center gap-2 px-3 py-1">
        <button
          type="button"
          onClick={toggleCollapsed}
          aria-expanded={!collapsed}
          className="flex items-center gap-1.5 rounded font-mono text-[10px] tracking-tight text-zinc-600 transition-[color] duration-[120ms] ease-out hover:text-zinc-400 focus:outline-none focus-visible:text-zinc-300 focus-visible:ring-2 focus-visible:ring-sky-400"
        >
          <svg
            aria-hidden
            viewBox="0 0 8 8"
            className={cn("h-2 w-2 transition-transform duration-[120ms] ease-out", collapsed ? "-rotate-90" : "")}
            fill="none"
          >
            <path d="M1 3 L4 6 L7 3" stroke="currentColor" strokeWidth="1.2" strokeLinecap="square" />
          </svg>
          EXECUTION
        </button>
        <span className="font-mono text-[10px] text-zinc-700 tabular-nums">
          {log.length > 0 ? `${log.length} events` : ""}
        </span>
        {running ? (
          <span className="ml-auto font-mono text-[10px] text-amber-400">running…</span>
        ) : null}
      </div>
      {!collapsed ? (
        <div
          ref={scrollRef}
          className="max-h-44 overflow-y-auto px-3 pb-2 font-mono text-[11px] tabular-nums"
        >
          {log.length === 0 ? (
            <div className="leading-5 text-zinc-700">idle · no events yet</div>
          ) : (
            log.map((event, index) => {
              const { time, segments } = renderStreamEvent(event);
              return (
                <div key={`${event.ts}-${index}`} className="flex gap-2 leading-5">
                  <span className="shrink-0 text-[10px] text-zinc-600">{time}</span>
                  <span className="min-w-0 break-words">
                    {segments.map((segment, segmentIndex) => (
                      <span key={segmentIndex} className={segment.className}>
                        {segment.text}
                      </span>
                    ))}
                  </span>
                </div>
              );
            })
          )}
        </div>
      ) : null}
    </section>
  );
}

function TabButton({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-selected={active}
      role="tab"
      className={cn(
        "-mb-px border-b-2 px-px py-2 text-[11px] font-medium tracking-tight",
        "transition-[color,border-color] duration-[120ms] ease-out focus:outline-none",
        "focus-visible:text-zinc-100 focus-visible:ring-2 focus-visible:ring-sky-400",
        active ? "border-sky-400 text-zinc-100" : "border-transparent text-zinc-500 hover:text-zinc-300",
      )}
    >
      {children}
    </button>
  );
}

function PreviewContent() {
  const previewFile = useStudio((state) => state.previewFile);
  const cacheBust = useStudio((state) => state.cacheBust);

  if (!previewFile) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1">
        <span className="text-xs text-zinc-600">No deliverable yet</span>
        <span className="text-xs text-zinc-700">Run a task to generate one</span>
      </div>
    );
  }
  const src = `/api/preview/${previewFile.split("/").map(encodeURIComponent).join("/")}?t=${cacheBust}`;
  return (
    <iframe
      key={`${previewFile}-${cacheBust}`}
      title="Deliverable preview"
      src={src}
      sandbox="allow-scripts"
      className="min-h-0 w-full flex-1 rounded border border-zinc-800 bg-white"
    />
  );
}

/**
 * The FILES-tab load failure: destructive foreground + the one action that can
 * fix it — props-driven so the presentation is statically testable while
 * FilesContent keeps the store wiring.
 */
export function FileLoadError({ error, onRetry }: { error: string; onRetry: () => void }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
      <span title={error} className="font-mono text-[11px] leading-5 text-rose-400/90">
        {error}
      </span>
      <button
        type="button"
        onClick={onRetry}
        className="rounded border border-zinc-700 px-2.5 py-1.5 text-[11px] font-medium text-zinc-300 transition-[background-color,opacity] duration-[120ms] ease-out hover:bg-zinc-800/60 focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
      >
        retry
      </button>
    </div>
  );
}

function FilesContent() {
  const selectedFile = useStudio((state) => state.selectedFile);
  const fileSource = useStudio((state) => state.fileSource);
  const fileBinary = useStudio((state) => state.fileBinary);
  const fileError = useStudio((state) => state.fileError);
  const refreshSelectedFileSource = useStudio((state) => state.refreshSelectedFileSource);
  const tree = useStudio((state) => state.tree);

  if (!selectedFile) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1">
        <span className="text-xs text-zinc-600">No file selected</span>
        <span className="text-xs text-zinc-700">Pick one from the workspace tree</span>
      </div>
    );
  }
  const bytes = tree.find((entry) => entry.path === selectedFile)?.bytes ?? 0;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-baseline justify-between gap-2 border-b border-zinc-800/60 px-3 py-1.5">
        <span className="truncate font-mono text-[10px] text-zinc-500" title={selectedFile}>
          {selectedFile}
        </span>
        <span className="shrink-0 font-mono text-[10px] text-zinc-600 tabular-nums">
          {fmtBytes(bytes)}
        </span>
      </div>
      {fileBinary ? (
        <div className="flex min-h-0 flex-1 items-center justify-center">
          <span className="font-mono text-[11px] text-zinc-600 tabular-nums">
            binary file · {bytes.toLocaleString("en-US")} bytes
          </span>
        </div>
      ) : fileError ? (
        <FileLoadError error={fileError} onRetry={() => void refreshSelectedFileSource()} />
      ) : (
        <pre className="min-h-0 flex-1 overflow-auto whitespace-pre p-3 font-mono text-[11px] tabular-nums text-zinc-400">
          {fileSource ?? ""}
        </pre>
      )}
    </div>
  );
}

function DeliverablePane() {
  const previewTab = useStudio((state) => state.previewTab);
  const setPreviewTab = useStudio((state) => state.setPreviewTab);
  const previewFile = useStudio((state) => state.previewFile);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div role="tablist" aria-label="Deliverable" className="flex shrink-0 items-center gap-4 border-b border-zinc-800 px-3">
        <TabButton active={previewTab === "preview"} onClick={() => setPreviewTab("preview")}>
          PREVIEW
        </TabButton>
        <TabButton active={previewTab === "files"} onClick={() => setPreviewTab("files")}>
          FILES
        </TabButton>
        {previewTab === "preview" && previewFile ? (
          <span className="ml-auto truncate font-mono text-[10px] text-zinc-600 tabular-nums">
            {previewFile}
          </span>
        ) : null}
      </div>
      {previewTab === "preview" ? <PreviewContent /> : <FilesContent />}
    </div>
  );
}

export function CenterPane() {
  return (
    <main className="flex min-w-0 flex-1 flex-col bg-surface-1">
      <PromptBar />
      <ExecutionStream />
      <DeliverablePane />
    </main>
  );
}
