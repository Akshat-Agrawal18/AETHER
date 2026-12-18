/**
 * AETHER studio — pure client-side formatting helpers.
 *
 * Every runtime string rendered in the studio goes through this module so the
 * execution stream, the provenance inspector and the left rails share one
 * exact visual language (mono, tabular numerals, semantic accents only).
 */

import type { EngineEvent, NodeStatus, SessionStatus } from "@aether/plugin-sdk";

export const ZINC_300 = "text-zinc-300";
export const ZINC_400 = "text-zinc-400";
export const ZINC_500 = "text-zinc-500";
export const ZINC_600 = "text-zinc-600";
export const EMERALD = "text-emerald-400";
export const AMBER = "text-amber-400";
export const ROSE = "text-rose-400";
export const SKY = "text-sky-400";

export function shortSha(sha?: string | null): string {
  return (sha ?? "").slice(0, 8);
}

export function shortId(id: string): string {
  return id.slice(0, 12);
}

export function fmtTokens(value: number): string {
  return value.toLocaleString("en-US");
}

/**
 * Deterministic USD rendering for the engine's cumulative cost fields: four
 * decimal places, trailing zeros trimmed but never below two (`0.0042`,
 * `0.50`, `0.1234`, `2.00`). Symmetric with the CLI's `fmtUsd` — the two
 * surfaces render the same payload the same way.
 */
export function fmtUsd(value: number): string {
  const text = value.toFixed(4);
  // "0.5000" -> "0.50"; "0.0042" has no trailing zeros and stays intact.
  return text.replace(/(\.\d\d\d*?)0+$/, "$1");
}

export function truncate(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/** HH:MM:SS (local) for an engine timestamp (seconds or epoch milliseconds). */
export function clockOf(ts: number): string {
  const ms = ts > 0 && ts < 1e12 ? ts * 1000 : ts;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "--:--:--";
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

/** Compact relative age: `now`, `42s`, `5m`, `3h`, `2d`, `Mar 4`. */
export function relativeAge(epochMs: number, nowMs: number = Date.now()): string {
  const delta = Math.max(0, nowMs - epochMs);
  if (delta < 10_000) return "now";
  if (delta < 60_000) return `${Math.floor(delta / 1000)}s`;
  if (delta < 3_600_000) return `${Math.floor(delta / 60_000)}m`;
  if (delta < 86_400_000) return `${Math.floor(delta / 3_600_000)}h`;
  if (delta < 7 * 86_400_000) return `${Math.floor(delta / 86_400_000)}d`;
  return new Date(epochMs).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

/** Human byte size: `12 B`, `1.2 kB`, `3.4 MB`. */
export function fmtBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} kB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// ---------------------------------------------------------------------------
// Execution stream rendering
// ---------------------------------------------------------------------------

export interface StreamSegment {
  text: string;
  className: string;
}

export interface StreamLine {
  time: string;
  segments: StreamSegment[];
}

function asRecord(data: unknown): Record<string, unknown> | undefined {
  return typeof data === "object" && data !== null ? (data as Record<string, unknown>) : undefined;
}

function pickString(data: Record<string, unknown> | undefined, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = data?.[key];
    if (typeof value === "string" && value.length > 0) return value;
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return undefined;
}

function pickNumber(data: Record<string, unknown> | undefined, keys: string[]): number | undefined {
  for (const key of keys) {
    const value = data?.[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

/**
 * The nested `data.result` record of a terminal run event: the engine emits
 * `run_done`/`run_failed` with the full RunResult nested under `data.result`,
 * while defensive tail events carry the fields flat under `data`. Both shapes
 * are dug so the stream renders either one identically (same fix as the CLI
 * renderer — the two surfaces stay symmetric).
 */
function pickResult(data: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  return asRecord(data?.result);
}

/** Counts a step array (`data.steps`, `data.result.steps`, `data.subtasks`). */
function countEntries(data: Record<string, unknown> | undefined, keys: string[]): number | undefined {
  for (const key of keys) {
    const value = data?.[key];
    if (Array.isArray(value)) return value.length;
  }
  return undefined;
}

function toneForStatus(status: string): string {
  if (status === "completed" || status === "done" || status === "pass" || status === "ok") return EMERALD;
  if (status === "active" || status === "running" || status === "working" || status === "pending") return AMBER;
  if (status === "failed" || status === "reverted" || status === "blocked" || status === "error") return ROSE;
  if (status === "forked") return SKY;
  return ZINC_400;
}

function line(segments: StreamSegment[]): StreamSegment[] {
  return segments.filter((segment) => segment.text.length > 0);
}

/**
 * Renders one EngineEvent as stream segments. Field names inside `event.data`
 * are dug tolerantly (steps/stepCount, promptTokens/prompt, ...) so the studio
 * stays rendering-compatible with the engine as it evolves.
 */
export function renderStreamEvent(event: EngineEvent): StreamLine {
  const data = asRecord(event.data);
  const id = event.taskId ?? event.workerId ?? pickString(data, ["taskId", "workerId"]);
  const time = clockOf(event.ts);
  switch (event.type) {
    case "router_start":
      return { time, segments: line([{ text: "router · start", className: ZINC_400 }]) };
    case "router_plan": {
      const steps =
        pickNumber(data, ["steps", "stepCount", "count", "total"]) ??
        countEntries(data, ["subtasks", "steps"]);
      return {
        time,
        segments: line([
          {
            text: steps !== undefined ? `router · plan (${steps} steps)` : "router · plan",
            className: ZINC_400,
          },
        ]),
      };
    }
    case "worker_spawn": {
      const target = pickString(data, ["goal", "target", "file", "title", "label"]);
      return {
        time,
        segments: line([
          { text: `spawn worker ${id ?? "worker"}${target ? ` · ${target}` : ""}`, className: ZINC_300 },
        ]),
      };
    }
    case "worker_status": {
      // Two honest shapes reach this case: a real status (`data.status`, or a
      // message like `worker task_01 completed`) or the pre-call context
      // budget ping (`data.tokensUsed`/`data.budget`). Never render a literal
      // "status" placeholder for the budget ping.
      const status = pickString(data, ["status"]);
      const tokensUsed = pickNumber(data, ["tokensUsed", "tokens"]);
      const budget = pickNumber(data, ["budget", "tokenBudget"]);
      if (status !== undefined) {
        return { time, segments: line([{ text: `${id ?? "worker"} · ${status}`, className: toneForStatus(status) }]) };
      }
      if (tokensUsed !== undefined && budget !== undefined) {
        return {
          time,
          segments: line([
            { text: `${id ?? "worker"} · `, className: ZINC_500 },
            { text: `${fmtTokens(tokensUsed)}/${fmtTokens(budget)} tok`, className: ZINC_600 },
          ]),
        };
      }
      return { time, segments: line([{ text: `${id ?? "worker"} · ${event.message ?? "status"}`, className: ZINC_400 }]) };
    }
    case "worker_tool": {
      const tool = pickString(data, ["tool", "toolName", "name"]) ?? event.message ?? "tool";
      const target = pickString(data, ["target", "path", "file"]);
      const exitCode = pickNumber(data, ["exitCode", "exit_code"]);
      // An explicit ok:false is authoritative even without an exitCode — the
      // stream must never render a denial in emerald (same precedence fix as
      // the CLI renderer; the two surfaces stay symmetric).
      const ok =
        data?.ok === true ||
        (data?.ok !== false && (exitCode === undefined ? true : exitCode === 0));
      return {
        time,
        segments: line([
          { text: `${id ?? "worker"} · ${tool}${target ? ` ${target}` : ""}`, className: ZINC_300 },
          {
            text: ` · ${ok ? "ok" : "fail"}${exitCode !== undefined ? ` (exit ${exitCode})` : ""}`,
            className: ok ? EMERALD : ROSE,
          },
        ]),
      };
    }
    case "verify": {
      const command = pickString(data, ["command", "cmd", "tool"]) ?? event.message ?? "verify";
      const pass = data?.pass === true || data?.ok === true || event.message?.includes("pass");
      return {
        time,
        segments: line([
          { text: `verify · ${command} · `, className: ZINC_400 },
          { text: pass ? "pass" : "fail", className: pass ? EMERALD : ROSE },
        ]),
      };
    }
    case "file_changed": {
      const file = pickString(data, ["path", "file", "target"]) ?? event.message ?? "file";
      return { time, segments: line([{ text: `file · ${file}`, className: ZINC_500 }]) };
    }
    case "token_usage": {
      const purpose = pickString(data, ["purpose", "worker", "role", "source"]) ?? "worker";
      const prompt = pickNumber(data, ["promptTokens", "prompt_tokens", "prompt"]) ?? 0;
      const completion = pickNumber(data, ["completionTokens", "completion_tokens", "completion"]) ?? 0;
      // Per-call wall-clock cost, symmetric with the CLI's token line: shown
      // when the engine reports it (sessionLatencyBudgetMs era), absent for
      // older event shapes — never extra noise.
      const elapsedMs = pickNumber(data, ["elapsedMs", "elapsed_ms"]);
      const elapsed = elapsedMs !== undefined && elapsedMs >= 0 ? ` · ${Math.round(elapsedMs)}ms` : "";
      return {
        time,
        segments: line([
          {
            text: `tokens · ${purpose} · ${fmtTokens(prompt)}+${fmtTokens(completion)}${elapsed}`,
            className: ZINC_600,
          },
        ]),
      };
    }
    case "session_update": {
      const status = pickString(data, ["status"]) ?? event.message ?? "update";
      return { time, segments: line([{ text: `session · ${status}`, className: toneForStatus(status) }]) };
    }
    case "run_done": {
      const result = pickResult(data);
      const status =
        pickString(data, ["status"]) ??
        pickString(result, ["status"]) ??
        event.message ??
        "completed";
      const steps =
        pickNumber(data, ["steps", "stepCount"]) ??
        pickNumber(result, ["steps", "stepCount"]) ??
        countEntries(result, ["steps"]);
      const summary =
        pickString(result, ["summary"]) ??
        pickString(data, ["summary"]) ??
        (data === undefined ? event.message : undefined);
      // Engine budget fields (defensive: `data.result.<field>` AND flat
      // `data.<field>`, present-only rendering — legacy payloads without
      // them render exactly as before). Latency pairs with its budget,
      // cost pairs with its budget; both append in the same style as the
      // per-call `· 413ms` on token_usage lines.
      const latencyMs = pickNumber(data, ["latencyMs"]) ?? pickNumber(result, ["latencyMs"]);
      const latencyBudgetMs =
        pickNumber(data, ["latencyBudgetMs"]) ?? pickNumber(result, ["latencyBudgetMs"]);
      const costUsd = pickNumber(data, ["costUsd"]) ?? pickNumber(result, ["costUsd"]);
      const costBudgetUsd =
        pickNumber(data, ["costBudgetUsd"]) ?? pickNumber(result, ["costBudgetUsd"]);
      const latency =
        latencyMs !== undefined && latencyMs >= 0
          ? ` · ${Math.round(latencyMs)}ms${
              latencyBudgetMs !== undefined && latencyBudgetMs >= 0 ? `/${Math.round(latencyBudgetMs)}ms` : ""
            }`
          : "";
      const cost =
        costUsd !== undefined && costUsd >= 0
          ? ` · $${fmtUsd(costUsd)}${
              costBudgetUsd !== undefined && costBudgetUsd >= 0 ? `/$${fmtUsd(costBudgetUsd)}` : ""
            }`
          : "";
      return {
        time,
        segments: line([
          {
            text:
              `done · ${status}${steps !== undefined ? ` · ${steps} steps` : ""}` +
              `${summary !== undefined && summary !== status ? ` · ${truncate(summary, 60)}` : ""}` +
              latency +
              cost,
            className: status === "completed" ? EMERALD : toneForStatus(status),
          },
        ]),
      };
    }
    case "run_failed": {
      const message = event.message ?? pickString(data, ["error", "message"]) ?? "run failed";
      return { time, segments: line([{ text: `fail · ${message}`, className: ROSE }]) };
    }
    default:
      return {
        time,
        segments: line([{ text: event.message ?? event.type, className: ZINC_500 }]),
      };
  }
}

// ---------------------------------------------------------------------------
// Status colors
// ---------------------------------------------------------------------------

export function sessionDotClass(status: SessionStatus): string {
  switch (status) {
    case "completed":
      return "bg-emerald-500";
    case "active":
      return "bg-amber-500";
    case "failed":
    case "reverted":
      return "bg-rose-500";
    case "forked":
      return "bg-sky-400";
    default:
      return "bg-zinc-500";
  }
}

export function nodeStatusTextClass(status: NodeStatus): string {
  switch (status) {
    case "committed":
      return EMERALD;
    case "simulated":
      return AMBER;
    case "reverted":
    case "failed":
      return ROSE;
    default:
      return ZINC_400;
  }
}

export function nodeStatusFill(status: NodeStatus): string {
  switch (status) {
    case "committed":
      return "#10B981";
    case "simulated":
      return "#F59E0B";
    case "reverted":
    case "failed":
      return "#F43F5E";
    default:
      return "#71717A";
  }
}

// ---------------------------------------------------------------------------
// Model status colors
// ---------------------------------------------------------------------------

export type ModelStatus = "reachable" | "unreachable" | "unknown";

/** Tailwind classes for the model status dot + latency text. */
export function modelStatusClass(status: ModelStatus): { dot: string; text: string } {
  switch (status) {
    case "reachable":
      return { dot: "bg-emerald-500", text: EMERALD };
    case "unreachable":
      return { dot: "bg-rose-500", text: ROSE };
    default:
      return { dot: "bg-zinc-500", text: ZINC_500 };
  }
}

// ---------------------------------------------------------------------------
// Env-override badge (left rail, ModelRow)
// ---------------------------------------------------------------------------

/** The amber `env: <id>` / `env: <id>?` badge verdict for a model row. */
export interface EnvOverrideBadge {
  text: string;
  amber: boolean;
}

/**
 * Renders the left rail's env-override badge DEFENSIVELY: the marker may be
 * the router's raw row shape (`{ id, resolved }`) or the studio's own legacy
 * inference marker (`{ profileId }`, always unresolved). Unresolved overrides
 * (a purpose whose every call will fail) render the trailing `?`; resolved
 * ones (a working override deviating from models.config.json's default)
 * render bare. Absent or malformed markers render nothing.
 */
export function envOverrideBadge(value: unknown): EnvOverrideBadge | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const id =
    typeof record.id === "string" && record.id.length > 0
      ? record.id
      : typeof record.profileId === "string" && record.profileId.length > 0
        ? record.profileId
        : undefined;
  if (id === undefined) return null;
  return { text: `env: ${id}${record.resolved === true ? "" : "?"}`, amber: true };
}

// ---------------------------------------------------------------------------
// Workspace file classification
// ---------------------------------------------------------------------------

export type TreeIconKind = "folder" | "code" | "text" | "image";

const CODE_EXTENSIONS = new Set([
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "json", "css", "scss", "html", "htm", "yaml", "yml", "sh", "py",
]);
const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "webp", "gif", "svg", "ico", "avif"]);
const TEXT_EXTENSIONS = new Set(["md", "txt", "log", "csv", "env", "gitignore", "aetherignore"]);

function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : "";
}

export function treeIconKind(name: string, dir: boolean): TreeIconKind {
  if (dir) return "folder";
  const ext = extensionOf(name);
  if (CODE_EXTENSIONS.has(ext)) return "code";
  if (IMAGE_EXTENSIONS.has(ext)) return "image";
  if (TEXT_EXTENSIONS.has(ext)) return "text";
  return "text";
}

export function isHtmlFile(path: string): boolean {
  const ext = extensionOf(path);
  return ext === "html" || ext === "htm";
}

/** Extensions that should never be decoded as UTF-8 text in the FILES tab. */
export function isBinaryFile(path: string): boolean {
  const ext = extensionOf(path);
  return IMAGE_EXTENSIONS.has(ext) || ["db", "sqlite", "woff", "woff2", "ttf", "eot", "pdf", "zip", "gz"].includes(ext);
}
