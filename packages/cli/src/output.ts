/**
 * AETHER CLI output — truecolor ANSI helpers and pure formatters.
 *
 * Accents are restricted to the studio palette: emerald (verified/committed),
 * amber (simulated/pending), rose (blocked/reverted), sky (active focus),
 * zinc (everything else). NO_COLOR is honored per call so tests can toggle it.
 */

import type { EngineEvent, EngineEventType } from "@aether/plugin-sdk";

export type Tone = "zinc" | "emerald" | "amber" | "rose" | "sky";

const TONE_RGB: Record<Tone, string> = {
  zinc: "161;161;170",
  emerald: "16;185;129",
  amber: "245;158;11",
  rose: "244;63;94",
  sky: "56;189;248",
};

/** True when colors are allowed (NO_COLOR unset — per call, not cached). */
export function colorEnabled(): boolean {
  return !process.env.NO_COLOR;
}

/** Wraps `text` in a truecolor escape for the given tone; plain when NO_COLOR. */
export function color(tone: Tone, text: string): string {
  if (!colorEnabled()) return text;
  return `\u001b[38;2;${TONE_RGB[tone]}m${text}\u001b[0m`;
}

/** First 8 characters of a SHA (or an em dash when absent). */
export function shortSha(sha: string | null | undefined): string {
  if (sha === null || sha === undefined || sha.length === 0) return "-";
  return sha.slice(0, 8);
}

/** Thousands-separated token count, e.g. 1204 -> "1,204". */
export function fmtTokens(value: number): string {
  return value.toLocaleString("en-US");
}

/** Pair formatting, e.g. "1,204+356". */
export function fmtTokensPair(prompt: number, completion: number): string {
  return `${fmtTokens(prompt)}+${fmtTokens(completion)}`;
}

/**
 * Deterministic USD rendering for the engine's cumulative cost fields: four
 * decimal places, trailing zeros trimmed but never below two (`0.0042`,
 * `0.50`, `0.1234`, `2.00`). Symmetric with the studio's `fmtUsd` — the two
 * surfaces render the same payload the same way.
 */
export function fmtUsd(value: number): string {
  const text = value.toFixed(4);
  // "0.5000" -> "0.50"; "0.0042" has no trailing zeros and stays intact.
  return text.replace(/(\.\d\d\d*?)0+$/, "$1");
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/** HH:MM:SS local time for an engine timestamp (epoch seconds or milliseconds). */
export function fmtClock(ts: number): string {
  const ms = ts > 0 && ts < 1e12 ? ts * 1000 : ts;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "--:--:--";
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

/** Drops terminal control bytes: model and tool text must not drive the terminal. */
function printable(text: string): string {
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
}

/** Truncates to `max` characters with an ellipsis. */
export function truncate(text: string, max: number): string {
  const clean = printable(text.replace(/\s+/g, " ")).trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/** Status tone shared by sessions, workers and provenance nodes. */
export function toneForStatus(status: string): Tone {
  if (status === "completed" || status === "done" || status === "pass" || status === "ok" || status === "committed") {
    return "emerald";
  }
  if (status === "active" || status === "running" || status === "working" || status === "pending" || status === "simulated") {
    return "amber";
  }
  if (status === "failed" || status === "reverted" || status === "blocked" || status === "error") {
    return "rose";
  }
  if (status === "forked") return "sky";
  return "zinc";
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
 * are dug so the CLI renders either one identically.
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

export interface EventLine {
  time: string;
  text: string;
  tone: Tone;
}

/**
 * Renders one engine event as a single compact line. Field names inside
 * `event.data` are dug tolerantly (steps/stepCount, promptTokens/prompt, ...)
 * so the CLI keeps rendering as the engine evolves.
 */
export function renderEventLine(event: EngineEvent): EventLine {
  const data = asRecord(event.data);
  const id = event.taskId ?? event.workerId ?? pickString(data, ["taskId", "workerId"]);
  const time = fmtClock(event.ts);
  let text: string;
  let tone: Tone;
  switch (event.type as EngineEventType) {
    case "router_start": {
      text = "router · start";
      tone = "zinc";
      break;
    }
    case "router_plan": {
      const steps =
        pickNumber(data, ["steps", "stepCount", "count", "total"]) ??
        countEntries(data, ["subtasks", "steps"]);
      text = steps !== undefined ? `router · plan (${steps} steps)` : "router · plan";
      tone = "zinc";
      break;
    }
    case "worker_spawn": {
      const target = pickString(data, ["goal", "target", "file", "title", "label"]);
      text = `spawn worker ${id ?? "worker"}${target ? ` · ${target}` : ""}`;
      tone = "zinc";
      break;
    }
    case "worker_status": {
      // Two honest shapes reach this case: a real status (`data.status`, or a
      // message like `worker task_01 completed`) or the pre-call context
      // budget ping (`data.tokensUsed`/`data.budget`). Never print a literal
      // "status" placeholder for the budget ping.
      const status = pickString(data, ["status"]);
      const tokensUsed = pickNumber(data, ["tokensUsed", "tokens"]);
      const budget = pickNumber(data, ["budget", "tokenBudget"]);
      if (status !== undefined) {
        text = `${id ?? "worker"} · ${status}`;
        tone = toneForStatus(status);
      } else if (tokensUsed !== undefined && budget !== undefined) {
        text = `${id ?? "worker"} · ${fmtTokens(tokensUsed)}/${fmtTokens(budget)} tok`;
        tone = "zinc";
      } else {
        text = `${id ?? "worker"} · ${event.message ?? "status"}`;
        tone = "zinc";
      }
      break;
    }
    case "worker_tool": {
      const tool = pickString(data, ["tool", "toolName", "name"]) ?? event.message ?? "tool";
      const target = pickString(data, ["target", "path", "file"]);
      const exitCode = pickNumber(data, ["exitCode", "exit_code"]);
      // An explicit ok:false is authoritative even without an exitCode (the
      // engine always pairs them today, but the renderer must never turn a
      // denial into an emerald "ok").
      const ok =
        data?.ok === true ||
        (data?.ok !== false && (exitCode === undefined ? true : exitCode === 0));
      text =
        `${id ?? "worker"} · ${tool}${target ? ` ${target}` : ""}` +
        ` · ${ok ? "ok" : "fail"}${exitCode !== undefined ? ` (exit ${exitCode})` : ""}`;
      tone = ok ? "emerald" : "rose";
      break;
    }
    case "verify": {
      const command = pickString(data, ["command", "cmd", "tool"]) ?? event.message ?? "verify";
      const pass = data?.pass === true || data?.ok === true || event.message?.includes("pass");
      text = `verify · ${command} · ${pass ? "pass" : "fail"}`;
      tone = pass ? "emerald" : "rose";
      break;
    }
    case "file_changed": {
      text = `file · ${pickString(data, ["path", "file", "target"]) ?? event.message ?? "file"}`;
      tone = "zinc";
      break;
    }
    case "token_usage": {
      const purpose = pickString(data, ["purpose", "worker", "role", "source"]) ?? "worker";
      const prompt = pickNumber(data, ["promptTokens", "prompt_tokens", "prompt"]) ?? 0;
      const completion = pickNumber(data, ["completionTokens", "completion_tokens", "completion"]) ?? 0;
      // The engine reports the call's wall-clock cost (elapsedMs) next to the
      // token counts since the sessionLatencyBudgetMs landed; surface it on
      // the same line so the CLI's cost output shows both dimensions. Absent
      // or non-finite values add nothing (zero bloat for older event shapes).
      const elapsedMs = pickNumber(data, ["elapsedMs", "elapsed_ms"]);
      const elapsed = elapsedMs !== undefined && elapsedMs >= 0 ? ` · ${Math.round(elapsedMs)}ms` : "";
      text = `tokens · ${purpose} · ${fmtTokensPair(prompt, completion)}${elapsed}`;
      tone = "zinc";
      break;
    }
    case "session_update": {
      const status = pickString(data, ["status"]) ?? event.message ?? "update";
      text = `session · ${status}`;
      tone = toneForStatus(status);
      break;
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
      // `data.<field>`, present-only rendering — legacy payloads without them
      // render exactly as before). Latency pairs with its budget, cost pairs
      // with its budget; both append in the same style as the per-call
      // `· 413ms` on token_usage lines.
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
      text =
        `done · ${status}${steps !== undefined ? ` · ${steps} steps` : ""}` +
        `${summary !== undefined && summary !== status ? ` · ${truncate(summary, 60)}` : ""}` +
        latency +
        cost;
      tone = status === "completed" ? "emerald" : toneForStatus(status);
      break;
    }
    case "run_failed": {
      const message = event.message ?? pickString(data, ["error", "message"]) ?? "run failed";
      text = `fail · ${message}`;
      tone = "rose";
      break;
    }
    default: {
      text = `${event.type}${event.message ? ` · ${event.message}` : ""}`;
      tone = "zinc";
      break;
    }
  }
  return { time, text, tone };
}

/** Prints one engine event as `<HH:MM:SS>  <tone-colored text>`. */
export function printEventLine(
  event: EngineEvent,
  write: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
): void {
  const line = renderEventLine(event);
  write(`${color("zinc", line.time)}  ${color(line.tone, printable(line.text))}`);
}
