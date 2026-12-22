/**
 * AETHER studio — server-side runtime access.
 *
 * A single bootstrapped runtime is shared by every API route of the studio.
 * The bootstrap promise is cached at module scope so repeated requests never
 * re-run plugin registration or reopen the ledger. A failed bootstrap clears
 * the cache so the next request can retry (e.g. after a transient fs error).
 *
 * Studio-wide execution boundaries live here as well:
 *
 * - a single-flight RUN LOCK, now on TWO levels: the in-process guard (the
 *   runtime executes one goal at a time per studio process; a second
 *   concurrent run/fork request is rejected with a clear 409 instead of
 *   interleaving two sessions' snapshots and provenance streams) PLUS a
 *   cross-process workspace run lock (the kernel's `<aetherDir>/run.lock`,
 *   shared with the mutating CLI commands) so a studio request and a CLI
 *   invocation on one workspace also serialize — same 409 shape, holder pid
 *   named;
 * - FORK PRE-FLIGHT: one validator (`validateForkTarget`) shared by the fork
 *   bodies on POST /api/run and the dedicated
 *   POST /api/provenance/[sessionId]/fork route, byte-identical to
 *   `engine.fork()`'s own checks so the CLI and the studio fail the same way;
 * - the SSE RUN STREAM builder used by both run-executing routes;
 * - PUBLIC ERROR SANITIZATION: API error payloads never carry host filesystem
 *   paths — absolute paths from the resolved workspace root and the server
 *   cwd are replaced with `<workspace>` / `<cwd>` before they reach a client.
 */

import * as path from "node:path";
import { NextResponse } from "next/server";
import { acquireRunLock as acquireKernelRunLock, type RunLockHandle } from "@aether/kernel";
import { bootstrapRuntime, runtimeHealth, type AetherRuntime } from "@aether/runtime";
import type { EngineEvent, ProvenanceNodeRecord, RunResult } from "@aether/plugin-sdk";

let runtimePromise: Promise<AetherRuntime> | null = null;

/** Workspace root: AETHER_WORKSPACE override, else `<repo>/workspace` relative to the app cwd. */
export function resolveWorkspaceRoot(): string {
  return process.env.AETHER_WORKSPACE ?? path.resolve(process.cwd(), "../../workspace");
}

/** Cached runtime bootstrap. Concurrent callers share one promise. */
export function getRuntime(): Promise<AetherRuntime> {
  if (!runtimePromise) {
    const workspaceRoot = resolveWorkspaceRoot();
    runtimePromise = bootstrapRuntime(workspaceRoot).catch((error: unknown) => {
      runtimePromise = null;
      throw error;
    });
  }
  return runtimePromise;
}

/** Health snapshot of the shared runtime (kernel counters + active plugins). */
export async function getRuntimeHealth() {
  return runtimeHealth(await getRuntime());
}

// ---------------------------------------------------------------------------
// Health payload: failed-verdict honesty (ok:false + ledger detail)
// ---------------------------------------------------------------------------

/** Compact ledger-verdict detail carried by /api/health when verify fails. */
export interface LedgerHealthDetail {
  ok: false;
  /** v1 unkeyed / v2 keyed HMAC / unknown (invalid marker). */
  chainFormat: string;
  /** How many verify errors the report carries (capped by the kernel at 20). */
  errorCount: number;
  /** The verify() failure descriptions — the actual server-side reasons. */
  errors: string[];
}

/**
 * Builds the /api/health response body from a runtime health snapshot.
 *
 * Enterprise-honest semantics, mirroring `aether status`'s exit code 4: a
 * FAILED ledger chain verify verdict flips the payload's `ok` to false and
 * attaches a `ledger` detail object naming the chain format and the actual
 * verify errors — a monitoring consumer can branch on `ok` exactly like a
 * scripting consumer branches on the CLI's exit code, and a human reads the
 * precise reasons without scraping `ledgerIntegrity`.
 *
 * The HTTP STATUS stays 200 in this state (deliberate): the studio PROCESS is
 * alive and serving — liveness and subsystem verdict are separate axes, and a
 * 503 here would both break boot-time liveness probes and discard the body a
 * client needs to read. HTTP 503 stays reserved for a runtime that cannot
 * even bootstrap (the route's catch path).
 *
 * A healthy (or integrity-absent, older-kernel) ledger keeps the payload
 * byte-identical to the historical shape: `{ ok: true, ...health }`.
 */
/**
 * Digs the kernel's integrity report out of a health snapshot, DEFENSIVELY:
 * the runtime's structural `KernelHealth` type predates `ledgerIntegrity`
 * (the CLI's status command digs the same additive field the same way), so
 * the field is typed as unknown here and validated at runtime — an older
 * runtime yields undefined and the payload keeps its historical shape.
 */
function ledgerIntegrityOf(
  health: object,
): { ok?: boolean; chainFormat?: string; errors: string[] } | undefined {
  const raw = (health as { ledgerIntegrity?: unknown }).ledgerIntegrity;
  if (raw === null || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  return {
    ...(record.ok === true || record.ok === false ? { ok: record.ok } : {}),
    ...(typeof record.chainFormat === "string" ? { chainFormat: record.chainFormat } : {}),
    errors: Array.isArray(record.errors)
      ? record.errors.filter((entry): entry is string => typeof entry === "string")
      : [],
  };
}

export function healthResponseBody<T extends object>(health: T): T & { ok: boolean; ledger?: LedgerHealthDetail } {
  const integrity = ledgerIntegrityOf(health);
  if (integrity !== undefined && integrity.ok === false) {
    const ledger: LedgerHealthDetail = {
      ok: false,
      chainFormat: integrity.chainFormat ?? "unknown",
      errorCount: integrity.errors.length,
      errors: integrity.errors,
    };
    return { ok: false, ledger, ...health } as T & { ok: boolean; ledger: LedgerHealthDetail };
  }
  return { ok: true, ...health } as T & { ok: boolean };
}

// ---------------------------------------------------------------------------
// Single-flight run lock
// ---------------------------------------------------------------------------

let runInFlight = false;

/**
 * Marks a run as in flight. Returns false when one is already executing —
 * the caller answers with 409 and a structured error. Always released via
 * `releaseRunLock()` — `runEventStream` guarantees it in a `finally` that
 * also covers thrown and crashed runs, so a failed run never deadlocks the
 * studio. This is the IN-PROCESS guard; the cross-process guard below
 * serializes against other aether processes (CLI, a second studio) on the
 * same workspace.
 */
export function acquireRunLock(): boolean {
  if (runInFlight) return false;
  runInFlight = true;
  return true;
}

/** Releases the run lock (safe when not held). */
export function releaseRunLock(): void {
  runInFlight = false;
}

/**
 * Acquires the CROSS-PROCESS workspace run lock (the kernel's
 * `<aetherDir>/run.lock`, shared byte-for-byte with the mutating CLI commands
 * run/fork/rewind/sleep). The in-process single-flight guard above stays
 * FIRST — this one only needs to answer for OTHER processes. The handle is
 * idempotent to release and crash-safe (a dead holder is stolen atomically
 * by the kernel's pid check on the next acquire).
 */
export function acquireWorkspaceRunLock(aetherDir: string): RunLockHandle {
  try {
    return acquireKernelRunLock(aetherDir);
  } catch (error) {
    // The caller already holds the in-process guard: never leave it stuck.
    releaseRunLock();
    throw error;
  }
}

/**
 * 409 response used by every run-executing route while a lock is held.
 * In-process conflicts (two requests inside THIS studio process) keep the
 * original message; cross-process conflicts (a CLI invocation or another
 * aether process holds the workspace run lock) name the foreign holder's
 * pid — the same uniform `{ error: string }` shape, no host paths, matching
 * the CLI's exit-3 message (`workspace is locked by another aether process
 * (pid N)`) byte for byte.
 */
export function runLockConflict(holderPid?: number): NextResponse {
  const error =
    holderPid !== undefined
      ? `workspace is locked by another aether process (pid ${holderPid})`
      : "a run is already in flight — wait for it to settle before starting another";
  return NextResponse.json({ error }, { status: 409 });
}

// ---------------------------------------------------------------------------
// Fork pre-flight (shared by /api/run fork bodies and the dedicated fork route)
// ---------------------------------------------------------------------------

/** Mirrors the engine's exact node-ref resolution (full id or bare step label). */
function resolveForkNode(
  nodes: ProvenanceNodeRecord[],
  sessionId: string,
  nodeRef: string,
): ProvenanceNodeRecord | undefined {
  return nodes.find(
    (node) =>
      node.nodeId === nodeRef ||
      node.nodeId === `${sessionId}#${nodeRef}` ||
      node.stepLabel === nodeRef,
  );
}

/**
 * Pre-flight validation for a time-travel fork — byte-identical semantics to
 * `engine.fork()`'s own checks (and therefore to `aether fork` on the CLI):
 * unknown session, empty provenance, unknown/prefix/cross-session node refs
 * and snapshot-less (blocked or failed) nodes all fail closed with the
 * engine's exact message. Returns the 404/… response to send, or null when
 * the fork target is valid.
 */
export function validateForkTarget(
  runtime: AetherRuntime,
  sessionId: string,
  nodeRef: string,
): NextResponse | null {
  if (!runtime.ledger.getSession(sessionId)) {
    return NextResponse.json({ error: `unknown session: ${sessionId}` }, { status: 404 });
  }
  const nodes = runtime.ledger.listProvenanceNodes(sessionId);
  if (nodes.length === 0) {
    return NextResponse.json(
      { error: `fork: session ${sessionId} has no provenance nodes to rewind to` },
      { status: 404 },
    );
  }
  const node = resolveForkNode(nodes, sessionId, nodeRef);
  if (!node) {
    return NextResponse.json(
      {
        error:
          `fork: no provenance node matching "${nodeRef}" in session ${sessionId} ` +
          `(available: ${nodes.map((candidate) => candidate.stepLabel).join(", ")})`,
      },
      { status: 404 },
    );
  }
  const target = node.when.completed ?? node.when.began;
  if (!target || target.length === 0) {
    return NextResponse.json(
      {
        error:
          `fork: node ${node.nodeId} recorded no snapshot (it was blocked before any effect) — ` +
          "fork from a step that actually mutated the workspace",
      },
      { status: 404 },
    );
  }
  return null;
}

// ---------------------------------------------------------------------------
// SSE run stream (shared by /api/run and /api/provenance/[sessionId]/fork)
// ---------------------------------------------------------------------------

/**
 * The cumulative budget fields the engine mirrors flat next to `data.result`
 * on every terminal event (`budgetAccounting()` in the orchestrator). Used by
 * the defensive tail event below so it carries the engine's exact payload
 * shape. Present-only: a RunResult without a field adds nothing, and
 * non-finite values (a malformed result) are dropped instead of rendered.
 */
function budgetFieldsOf(result: RunResult): Record<string, number> {
  const fields: Record<string, number> = {};
  const candidates: Array<[string, number | undefined]> = [
    ["latencyMs", result.latencyMs],
    ["latencyBudgetMs", result.latencyBudgetMs],
    ["wallClockMs", result.wallClockMs],
    ["wallClockBudgetMs", result.wallClockBudgetMs],
    ["costUsd", result.costUsd],
    ["costBudgetUsd", result.costBudgetUsd],
  ];
  for (const [key, value] of candidates) {
    if (typeof value === "number" && Number.isFinite(value)) fields[key] = value;
  }
  return fields;
}

/**
 * Executes `execute()` (an engine run or fork) and streams every engine event
 * back as Server-Sent Events.
 *
 * CONTRACT: the caller MUST hold BOTH run locks — the in-process single-flight
 * guard (`acquireRunLock()`) and, for the cross-process boundary, a workspace
 * run lock handle (`acquireWorkspaceRunLock()`, passed as `crossLock`). This
 * function releases BOTH in a `finally` that covers thrown errors, so a
 * crashed run never deadlocks the studio nor leaves a stale lock file for
 * the next CLI invocation. The event subscription is registered before
 * `execute()` starts (no early event is dropped) and always released. Client
 * disconnects are detected two ways — the request's `AbortSignal` (fired by
 * the platform when the connection drops) and enqueue errors once the
 * controller is torn down — both simply stop the stream and stop buffering
 * frames for a gone reader; the run itself is allowed to settle and the
 * locks are always released.
 */
export function runEventStream(
  runtime: AetherRuntime,
  execute: () => Promise<RunResult>,
  signal?: AbortSignal,
  crossLock?: RunLockHandle,
): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      let sawTerminalEvent = false;
      const send = (event: EngineEvent) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        } catch {
          // The client tore the stream down — stop writing, let the run settle.
          closed = true;
        }
      };
      // Backpressure/cleanup: an aborted request signal means the reader is
      // gone; stop enqueueing immediately instead of buffering the whole run.
      // An ALREADY-aborted signal never fires the listener (the abort event
      // was dispatched before subscription), so the flag is seeded from
      // signal.aborted — the first send() call would otherwise succeed into
      // a queue nobody will ever drain.
      const onAbort = () => {
        closed = true;
      };
      if (signal?.aborted) closed = true;
      signal?.addEventListener("abort", onAbort, { once: true });
      let unsubscribe: (() => void) | null = null;
      try {
        // Subscribe BEFORE the engine starts so no early event is dropped.
        unsubscribe = runtime.events.on((event) => {
          if (event.type === "run_done" || event.type === "run_failed") sawTerminalEvent = true;
          send(event);
        });
        const result = await execute();
        if (!sawTerminalEvent) {
          // Defensive tail event: the engine settled without emitting one.
          // Payload parity with the engine's REAL run_done (`data: { result,
          // ...budgets }`): the full RunResult is nested under `data.result`
          // and the cumulative budget fields are mirrored flat at the `data`
          // level, so a consumer digging either path (the CLI renderer, the
          // studio stream renderer, the store's previewFile dig) renders the
          // tail exactly like the real terminal event. Legacy flat fields
          // (status/steps/summary/tokens) are kept for the older diggers.
          send({
            type: "run_done",
            ts: Date.now(),
            sessionId: result.sessionId,
            data: {
              status: result.status,
              steps: result.steps.length,
              summary: result.summary ?? "",
              previewFile: result.previewFile ?? "",
              promptTokens: result.tokens.prompt,
              completionTokens: result.tokens.completion,
              ...budgetFieldsOf(result),
              result,
            },
          });
        }
      } catch (error) {
        send({
          type: "run_failed",
          ts: Date.now(),
          sessionId: "",
          message: publicError(error),
        });
      } finally {
        signal?.removeEventListener("abort", onAbort);
        unsubscribe?.();
        // Cross-process first (minimize the window where a new request sees
        // the in-process guard free but the workspace still locked).
        crossLock?.release();
        releaseRunLock();
        if (!closed) {
          closed = true;
          try {
            controller.close();
          } catch {
            // The client already tore the stream down.
          }
        }
      }
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
}

// ---------------------------------------------------------------------------
// Shared validation formatting
// ---------------------------------------------------------------------------

/**
 * Formats zod issues as `field: message` pairs so 400 payloads name the
 * offending field (e.g. `nodeRef: Invalid input: expected string, received
 * undefined`). One shape across every validating route.
 */
export function issueMessages(
  issues: ReadonlyArray<{ path?: ReadonlyArray<PropertyKey | undefined>; message: string }>,
): string[] {
  return issues.map((issue) => {
    const at = issue.path && issue.path.length > 0 ? `${issue.path.map(String).join(".")}: ` : "";
    return `${at}${issue.message}`;
  });
}

// ---------------------------------------------------------------------------
// Shared argument bounds (CLI parity)
// ---------------------------------------------------------------------------

/**
 * Upper bounds for user-supplied strings, mirrored byte-for-byte by the CLI
 * (`packages/cli/src/validate.ts`) so `aether fork` and the fork routes reject
 * the same malformed input with the same words. The message phrasing below
 * is part of the parity contract — both sides pin it in their tests.
 */
export const MAX_GOAL_CHARS = 4_000;
export const MAX_SESSION_ID_CHARS = 64;
export const MAX_NODE_REF_CHARS = 200;
export const MAX_OVERRIDE_CHARS = 4_000;
export const MAX_MAX_STEPS = 1_000;

export const GOAL_TOO_LONG = `goal must be at most ${MAX_GOAL_CHARS} characters`;
export const SESSION_ID_TOO_LONG = `sessionId must be at most ${MAX_SESSION_ID_CHARS} characters`;
export const NODE_REF_TOO_LONG = `nodeRef must be at most ${MAX_NODE_REF_CHARS} characters`;
export const OVERRIDE_TOO_LONG = `overridePrompt must be at most ${MAX_OVERRIDE_CHARS} characters`;
export const MAX_STEPS_CEILING = `maxSteps must be <= ${MAX_MAX_STEPS}`;

/**
 * Route-level guard for session ids that arrive through the URL path (the
 * run route validates BODY session ids with zod; the dedicated provenance,
 * rewind, fork and session-detail routes take theirs from the path, which no
 * zod schema sees). Rejects >64-character ids with a 400 BEFORE the runtime is
 * consulted, keeping 404 payloads bounded instead of echoing a multi-KB id.
 */
export function invalidSessionId(sessionId: string): NextResponse | null {
  if (sessionId.length <= MAX_SESSION_ID_CHARS) return null;
  return NextResponse.json(
    { error: `${SESSION_ID_TOO_LONG} (got ${sessionId.length})` },
    { status: 400 },
  );
}

// ---------------------------------------------------------------------------
// Public error sanitization
// ---------------------------------------------------------------------------

/**
 * Sanitizes an error message for an API response: absolute paths that would
 * disclose the host filesystem (the workspace root, the server cwd) are
 * replaced with neutral markers — the workspace root becomes `<workspace>`
 * and the server cwd becomes `<cwd>`. Stack traces are never included.
 */
export function publicError(error: unknown, workspaceRoot?: string): string {
  const message = error instanceof Error ? error.message : String(error);
  let sanitized = message;
  const roots: Array<{ root: string; marker: string }> = [
    { root: workspaceRoot ?? "", marker: "<workspace>" },
    { root: resolveWorkspaceRoot(), marker: "<workspace>" },
    { root: process.cwd(), marker: "<cwd>" },
  ]
    .filter((candidate) => candidate.root.length > 1)
    .sort((a, b) => b.root.length - a.root.length);
  for (const { root, marker } of roots) {
    sanitized = sanitized.split(root).join(marker);
  }
  return sanitized;
}
