"use client";

/**
 * Syntax-toned unified diff viewer. Each line is classified by its prefix:
 * additions emerald, deletions rose, hunk headers sky-muted, file headers
 * zinc-500. A stat header summarizes additions/deletions; long lines scroll
 * horizontally so the layout never reflows.
 *
 * Rendering is bounded: a provenance node's diff can carry megabytes (a fresh
 * 5 MiB file_write lands whole in the HOW channel), so at most
 * MAX_RENDERED_LINES lines become DOM nodes — the +/− summary still counts
 * every line, and an explicit truncation row says how much was elided.
 */
const MAX_RENDERED_LINES = 2_000;

export function DiffViewer({ diff }: { diff: string }) {
  const lines = diff.split("\n");
  let additions = 0;
  let deletions = 0;
  for (const line of lines) {
    if (line.startsWith("+") && !line.startsWith("+++")) additions += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) deletions += 1;
  }
  const fileHeader = lines.find((line) => line.startsWith("diff --git")) ?? null;
  const rendered = lines.slice(0, MAX_RENDERED_LINES);
  const elided = lines.length - rendered.length;

  return (
    <div className="min-w-0">
      <div className="flex shrink-0 items-baseline justify-between gap-2 border-b border-zinc-800/80 px-3 py-1.5">
        <span className="truncate font-mono text-[10px] text-zinc-600" title={fileHeader ?? undefined}>
          {fileHeader?.replace("diff --git ", "") ?? "unified diff"}
        </span>
        <span className="shrink-0 font-mono text-[10px] tabular-nums">
          <span className="text-emerald-400">+{additions}</span>
          <span className="text-zinc-600"> </span>
          <span className="text-rose-400">−{deletions}</span>
        </span>
      </div>
      <div className="max-h-72 overflow-auto">
        <pre className="whitespace-pre font-mono text-[11px] tabular-nums">
          {rendered.map((line, index) => {
            let className = "text-zinc-500";
            if (line.startsWith("+++") || line.startsWith("---")) className = "text-zinc-600";
            else if (line.startsWith("+")) className = "bg-emerald-500/5 text-emerald-400";
            else if (line.startsWith("-")) className = "bg-rose-500/5 text-rose-400";
            else if (line.startsWith("@@")) className = "text-sky-400/70";
            return (
              <div key={index} className={className}>
                {line === "" ? " " : line}
              </div>
            );
          })}
          {elided > 0 ? (
            <div className="text-zinc-600" title={`${lines.length} lines total`}>
              … {elided.toLocaleString("en-US")} more lines not rendered ({lines.length.toLocaleString("en-US")} total)
            </div>
          ) : null}
        </pre>
      </div>
    </div>
  );
}
