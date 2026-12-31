/**
 * AETHER Layer 1 - the immutable deterministic kernel.
 *
 * The kernel is the only channel through which the runtime mutates the
 * world. Its execution pipeline is fixed:
 *
 *   1. effect gate (deterministic policy, outside any model prompt)
 *   2. shadow-verification hook (`hooks.onEffect`, fail closed)
 *   3. pre-effect content-addressed snapshot (for every mutating tool; a
 *      failed snapshot FAILS CLOSED as a `tool_blocked` denial)
 *   4. tool execution (exceptions become failed results + `error` events)
 *   5. content-addressed result identity
 *   6. append-only `tool_call` ledger event
 *   7. zero-token observation fan-out (`hooks.onEvent`, errors isolated)
 *   8. result
 *
 * Only the kernel fans out hooks: calling the ledger or the snapshot store
 * directly never triggers plugin hooks. This is deliberate documented
 * runtime behavior so replay and tooling stay side-effect free.
 */

import * as path from 'node:path';
import * as fs from 'node:fs';
import { ARG_SOURCES, MUTATING_TOOLS, errorMessage, sha256Hex, truncateTail } from '@aether/plugin-sdk';
import type {
  AetherConfig,
  AetherEvent,
  ArgSource,
  EffectDecision,
  KernelHooks,
  TaskId,
  ToolCallRequest,
  ToolCallResult,
  ToolExecutor,
  ToolName,
  VerificationOutcome,
} from '@aether/plugin-sdk';
import { EffectGate } from './effect-gate';
import type { GateDecision } from './effect-gate';
import { SqliteLedger } from './ledger';
import type { LedgerIntegrityReport } from './ledger';
import { GitSnapshotStore } from './snapshots';
import { boundaryCodeOf } from './errors';
import { redactMetaSecrets, redactSecrets, redactTreeSecrets } from './redact';
import { KERNEL_TOOLS } from './tools';
import type { KernelToolContext } from './tools';

/** Constructor options for {@link Kernel}. */
export interface KernelOptions {
  workspaceRoot: string;
  config: AetherConfig;
  hooks?: KernelHooks;
  /**
   * Audit-storage cap for `tool_call` / `tool_blocked` event `argsJson`, in
   * UTF-8 bytes (additive; default {@link ARGS_JSON_MAX_BYTES_DEFAULT}). An
   * argument object whose serialized form exceeds the cap is ELIDED to a
   * bounded, still-valid JSON object that keeps small structural fields
   * (`path`, `command`) intact and records the elision via
   * `payload.argsTruncated` + `meta.argsTruncated`. The executed effect
   * itself is never capped or altered by this option.
   */
  argsJsonMaxBytes?: number;
}

/** Default `argsJson` audit-storage cap: 256 KiB. */
export const ARGS_JSON_MAX_BYTES_DEFAULT = 256 * 1024;
/** Per-string retained prefix (first elision pass). */
const ARGS_ELIDE_STRING_KEEP_BYTES = 2048;
/** Per-string retained prefix (second, tighter pass). */
const ARGS_ELIDE_STRING_KEEP_MIN = 128;
/** Retained array items per elided array. */
const ARGS_ELIDE_ARRAY_ITEMS = 200;
/** Maximum object depth walked by the elider (deeper values are summarized). */
const ARGS_ELIDE_MAX_DEPTH = 8;

/**
 * Defensive JSON for tool args in audit events: the args object comes from
 * model/plugin hands and may contain values JSON cannot represent (circular
 * references, BigInt). The audit write must never fail because of it —
 * pre-fix `JSON.stringify(args)` could throw INSIDE execute() after the
 * effect had already run, rejecting the whole pipeline.
 */
function stringifyArgs(args: Record<string, unknown>): string {
  try {
    return JSON.stringify(args);
  } catch {
    return '{"note":"tool args were not JSON-serializable"}';
  }
}

/** Retains the longest PREFIX of `value` that fits in `keepBytes` UTF-8 bytes. */
function bytePrefix(value: string, keepBytes: number): string {
  let prefix = value.slice(0, keepBytes);
  while (prefix.length > 0 && Buffer.byteLength(prefix, 'utf8') > keepBytes) {
    prefix = prefix.slice(0, prefix.length - 1);
  }
  return prefix;
}

/** Elides an oversized string value to a bounded prefix + an explicit marker. */
function elideString(value: string, keepBytes: number): string {
  const originalBytes = Buffer.byteLength(value, 'utf8');
  const prefix = bytePrefix(value, keepBytes);
  const retainedBytes = Buffer.byteLength(prefix, 'utf8');
  return `${prefix}…[aether:argsJson elided: original ${originalBytes} bytes, retained ${retainedBytes} bytes]`;
}

/**
 * Elision walk over an already-JSON-serializable value: strings beyond
 * `keepBytes` are replaced by a retained prefix + marker, long arrays are
 * capped with a marker element, and overly deep structures are summarized.
 * Key order is preserved; small structural fields survive untouched.
 */
function elideValue(value: unknown, depth: number, keepBytes: number): unknown {
  if (typeof value === 'string') {
    return Buffer.byteLength(value, 'utf8') > keepBytes ? elideString(value, keepBytes) : value;
  }
  if (Array.isArray(value)) {
    const items = value.length > ARGS_ELIDE_ARRAY_ITEMS
      ? [
          ...value.slice(0, ARGS_ELIDE_ARRAY_ITEMS).map((item) => elideValue(item, depth + 1, keepBytes)),
          `[aether:argsJson elided: ${value.length} array items, retained ${ARGS_ELIDE_ARRAY_ITEMS}]`,
        ]
      : value.map((item) => elideValue(item, depth + 1, keepBytes));
    return items;
  }
  if (value !== null && typeof value === 'object') {
    if (depth >= ARGS_ELIDE_MAX_DEPTH) return '[aether:argsJson elided: object too deep]';
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = elideValue(item, depth + 1, keepBytes);
    }
    return out;
  }
  return value;
}

/** Result of the bounded audit serialization of tool args. */
interface BoundedArgsJson {
  json: string;
  truncated: boolean;
  originalBytes: number;
  retainedBytes: number;
}

/**
 * Bounded audit serialization of tool args (storage-amplification cap): small
 * arguments are stored byte-identically; oversized ones are elided to a
 * bounded, still-valid JSON object — the elided form keeps the structural
 * fields every consumer reads (`path`, `command`) so provenance, bio-memory
 * and renderers degrade gracefully. Deterministic: same args, same cap,
 * same output. Unserializable args keep the historical placeholder.
 *
 * NEVER THROWS: the elision walk re-enumerates the caller's object (custom
 * array methods, second-invocation getters — anything JSON.stringify itself
 * tolerated) and an exotic args object must never crash the pipeline AFTER
 * the effect already ran, the exact fail-closed contract `stringifyArgs`
 * established for JSON.stringify. Every pass and the summary fallback are
 * individually guarded; the terminal fallback is a fixed bounded literal.
 */
function boundedArgsJson(args: Record<string, unknown>, maxBytes: number): BoundedArgsJson {
  const original = stringifyArgs(args);
  const originalBytes = Buffer.byteLength(original, 'utf8');
  if (originalBytes <= maxBytes) {
    return { json: original, truncated: false, originalBytes, retainedBytes: originalBytes };
  }
  // Pass 1: generous per-string prefixes; pass 2: minimal prefixes. Both
  // keep the result a VALID JSON object of the same shape.
  for (const keepBytes of [ARGS_ELIDE_STRING_KEEP_BYTES, ARGS_ELIDE_STRING_KEEP_MIN]) {
    try {
      const json = JSON.stringify(elideValue(args, 0, keepBytes));
      const retainedBytes = Buffer.byteLength(json, 'utf8');
      if (retainedBytes <= maxBytes) {
        return { json, truncated: true, originalBytes, retainedBytes };
      }
    } catch {
      // The elision walk itself is unelidable (overridden array methods,
      // re-entrant getters): fall through to the safer passes below.
    }
  }
  // Last resort (pathological field counts): a bounded summary object that
  // still names the tool's structural fields when they are small.
  try {
    const summary: Record<string, unknown> = {
      note: `tool args were elided: original ${originalBytes} bytes exceeded the ${maxBytes}-byte cap`,
      fields: Object.keys(args).slice(0, 64),
    };
    if (typeof args.path === 'string' && args.path.length < 1024) summary.path = args.path;
    if (Array.isArray(args.command) && args.command.length <= 64) {
      // Bounded WITHOUT calling the array's own methods (an args-controlled
      // `.map` may throw — the exact regression this guard exists for).
      const boundedCommand: unknown[] = [];
      for (const item of args.command) {
        boundedCommand.push(
          typeof item === 'string' && Buffer.byteLength(item, 'utf8') > 1024
            ? elideString(item, 1024)
            : item,
        );
      }
      summary.command = boundedCommand;
    }
    const json = JSON.stringify(summary);
    const retainedBytes = Buffer.byteLength(json, 'utf8');
    if (retainedBytes <= maxBytes) {
      return { json, truncated: true, originalBytes, retainedBytes };
    }
  } catch {
    // Not even the summary is constructible: the terminal fallback below.
  }
  // Terminal fallback: args that can neither be elided nor summarized are
  // STILL bounded — a fixed literal keeps the audit write valid JSON.
  const json = `{"note":"tool args exceeded the ${maxBytes}-byte cap and were not elidable (original ${originalBytes} bytes)"}`;
  return { json, truncated: true, originalBytes, retainedBytes: Buffer.byteLength(json, 'utf8') };
}

/** Process-lifetime effect-gate statistics reported by {@link Kernel.health}. */
export interface GateStats {
  /** Calls the gate allowed (including flagged trust crossings). */
  allowed: number;
  /** Calls the deterministic gate denied. */
  denied: number;
  /** Calls the shadow-verification hook denied (or crashed on). */
  hookDenied: number;
  /** Mutations blocked because the pre-effect snapshot failed (fail closed). */
  snapshotFailed: number;
}

/** Health snapshot of the kernel, consumed by the studio and the CLI. */
export interface KernelHealth {
  workspaceRoot: string;
  ledgerEvents: number;
  sessions: number;
  lastSnapshotSha: string | null;
  /** Ledger hash-chain integrity verification (fail closed, never throws). */
  ledgerIntegrity: LedgerIntegrityReport;
  /**
   * True once the hidden snapshot repository resolves a tracking ref AND the
   * head commit object actually exists (`git rev-parse` alone happily
   * resolves a ref whose object was pruned or corrupted).
   */
  snapshotsReady: boolean;
  /** Effect-gate decision statistics for this kernel process. */
  gate: GateStats;
  /** True after {@link Kernel.close} released the kernel's resources. */
  closed: boolean;
}

function isMutating(tool: ToolName): boolean {
  return MUTATING_TOOLS.includes(tool);
}

/**
 * The AETHER runtime kernel: a deterministic `ToolExecutor` wired to an
 * append-only SQLite ledger, a hidden git snapshot store and the effect
 * boundary gate. The gate applies the LEXICAL policy (traversal, reserved
 * areas, blocked patterns, write budgets, allow-lists); the single physical
 * containment choke point lives in the tools themselves (`resolveToolPath`),
 * so a symlink planted inside the workspace can never redirect an effect out
 * of the workspace or into the runtime's reserved state.
 */
export class Kernel implements ToolExecutor {
  readonly ledger: SqliteLedger;
  readonly snapshots: GitSnapshotStore;
  private readonly gate: EffectGate;
  private readonly workspaceRoot: string;
  private readonly toolContext: KernelToolContext;
  private hooks: KernelHooks | undefined;
  private closed = false;
  private readonly argsJsonMaxBytes: number;
  private readonly gateStats: GateStats = { allowed: 0, denied: 0, hookDenied: 0, snapshotFailed: 0 };

  constructor(options: KernelOptions) {
    this.workspaceRoot = path.resolve(options.workspaceRoot);
    if (
      options.argsJsonMaxBytes !== undefined &&
      (typeof options.argsJsonMaxBytes !== 'number' ||
        !Number.isInteger(options.argsJsonMaxBytes) ||
        options.argsJsonMaxBytes <= 0)
    ) {
      throw new Error(
        `kernel: argsJsonMaxBytes must be a positive integer, got ${String(options.argsJsonMaxBytes)}`,
      );
    }
    this.argsJsonMaxBytes = options.argsJsonMaxBytes ?? ARGS_JSON_MAX_BYTES_DEFAULT;
    // The workspace root is created up front: the ledger, the snapshot repo
    // and the containment checks all require a resolvable root directory.
    fs.mkdirSync(this.workspaceRoot, { recursive: true });
    this.ledger = new SqliteLedger({
      dbPath: options.config.ledgerPath,
      workspaceRoot: this.workspaceRoot,
    });
    try {
      this.snapshots = new GitSnapshotStore({
        workspaceRoot: this.workspaceRoot,
        gitDir: options.config.snapshotsGitDir,
        ref: options.config.snapshotsRef,
      });
    } catch (error) {
      this.ledger.close();
      throw error;
    }
    this.gate = new EffectGate(options.config.effect, this.workspaceRoot);
    this.hooks = options.hooks;
    this.toolContext = {
      workspaceRoot: this.workspaceRoot,
      env: this.gate.sanitizeEnv(),
      modelsConfigPath: options.config.modelsConfigPath,
    };
  }

  /**
   * Replaces the active hook set. Used by the composition root when plugins
   * are registered, unloaded or hot-reloaded; takes effect for the next
   * `execute` call.
   */
  setHooks(hooks: KernelHooks | undefined): void {
    this.hooks = hooks;
  }

  /**
   * Releases every resource the kernel owns: the SQLite connection (with a
   * WAL checkpoint) and, transitively, any handle the layers hold. Git child
   * processes are strictly synchronous per operation, so no process can
   * outlive this call. Idempotent; `execute` afterwards fails closed.
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.ledger.close();
  }

  async execute(req: ToolCallRequest): Promise<ToolCallResult> {
    const tool: ToolName = req.tool;
    const args: Record<string, unknown> = req.args ?? {};
    const sessionId = req.sessionId;

    if (this.closed) {
      // The ledger is released: no audit write is possible, so the denial is
      // fully deterministic and content-addressed instead of throwing.
      const reason = 'kernel is closed (no further effects or audit writes)';
      return {
        ok: false,
        exitCode: 1,
        output: reason,
        resultHash: sha256Hex(`${tool}\n1\n${reason}`),
        blocked: { reason },
      };
    }

    // 0) Session-boundary isolation (multi-tenant posture): a MUTATING effect
    //    request carrying a session id that does not exist in THIS ledger (a
    //    foreign workspace's session, or any arbitrary string) fails closed
    //    BEFORE the gate. Nothing is persisted under the foreign id — the
    //    append-only audit trail only ever anchors MUTATIONS to sessions this
    //    kernel itself opened — and the denial is returned to the caller,
    //    whose contract (begin the session first) was violated. Read-only
    //    probes keep the historical any-label behavior (a foreign label on a
    //    read cannot alter any workspace). Wording mirrors the CLI/Studio
    //    pre-flight "unknown session: X".
    if (isMutating(tool) && this.ledger.getSession(sessionId) === null) {
      const reason = `unknown session: ${sessionId} (begin the session in this workspace's ledger first)`;
      return {
        ok: false,
        exitCode: 1,
        output: reason,
        resultHash: sha256Hex(`${tool}\n1\n${reason}`),
        blocked: { reason },
      };
    }

    // 1) Deterministic effect boundary gate. Under the `flag` policy an
    //    untrusted-to-high-impact flow is allowed but recorded; the payload
    //    persists the crossing verbatim for the provenance WHY channel. A
    //    crashing gate is a denial, never an exception (fail closed).
    let gateDecision: GateDecision;
    try {
      gateDecision = this.gate.checkTool(req);
    } catch (error) {
      gateDecision = { allowed: false, reason: `effect gate error (fail closed): ${errorMessage(error)}` };
    }
    if (!gateDecision.allowed) {
      this.gateStats.denied += 1;
      return this.recordBlocked(
        tool,
        args,
        sessionId,
        req.parentTaskId,
        gateDecision.reason ?? 'blocked by effect gate',
        undefined,
        gateDecision.code,
      );
    }
    const trustFlags = gateDecision.trustFlags ?? [];
    this.gateStats.allowed += 1;

    // 2) Shadow-verification hook for mutating tools. A throwing hook fails
    //    closed, exactly like an explicit denial.
    if (isMutating(tool) && this.hooks?.onEffect) {
      let decision: EffectDecision;
      try {
        decision = await this.hooks.onEffect({ tool, args, sessionId, workspaceRoot: this.workspaceRoot });
      } catch (error) {
        decision = { allow: false, reason: `effect hook error (fail closed): ${errorMessage(error)}` };
      }
      if (!decision || decision.allow === false) {
        const reason =
          decision && typeof decision.reason === 'string' && decision.reason.length > 0
            ? decision.reason
            : 'denied by effect hook';
        const verification: VerificationOutcome | undefined = decision && 'verification' in decision ? decision.verification : undefined;
        this.gateStats.hookDenied += 1;
        return this.recordBlocked(tool, args, sessionId, req.parentTaskId, reason, verification);
      }
    }

    // A shell command can change the outside world, which no snapshot restores. An intent with no
    // result means the outcome is unknown, so do not run it again until the caller has checked.
    // The key lets the outside service drop duplicates; it is stable only while parentTaskId is.
    const intentHash =
      tool === 'shell_exec'
        ? sha256Hex(JSON.stringify([sessionId, req.parentTaskId ?? '', args.command, args.cwd ?? '']))
        : undefined;
    if (intentHash !== undefined && req.reconciled !== true) {
      const last = this.ledger
        .listEvents({ sessionId, kinds: ['snapshot', 'tool_call'] })
        .filter((e) => e.payloadJson?.includes(intentHash))
        .pop();
      if (last?.kind === 'snapshot') {
        return this.recordBlocked(
          tool,
          args,
          sessionId,
          req.parentTaskId,
          'outcome unknown: this command started before and has no recorded result. ' +
            'Check the outside system, then retry with reconciled: true',
        );
      }
    }

    // 3) Pre-effect snapshot: every mutation is preceded by a content address
    //    of the workspace, so any step can be rewound deterministically. A
    //    snapshot (or its ledger recording) that fails closes the pipeline:
    //    without a pre-mutation snapshot the effect MUST NOT run, and the
    //    denial is recorded as a `tool_blocked` event - never swallowed.
    //    The snapshot audit-event append is inside the same guard: a ledger
    //    that cannot record the snapshot fails closed here too, instead of
    //    rejecting execute() mid-pipeline.
    let snapshotSha: string | undefined;
    if (isMutating(tool)) {
      let pre: { sha: string; filesChanged: number };
      let snapshotEvent: AetherEvent;
      try {
        pre = this.snapshots.snapshot(`pre:${tool}`, sessionId);
        this.ledger.recordSnapshot({ sha: pre.sha, label: `pre:${tool}`, sessionId, filesChanged: pre.filesChanged });
        snapshotEvent = this.ledger.appendEvent({
          sessionId,
          parentTaskId: req.parentTaskId,
          kind: 'snapshot',
          snapshotSha: pre.sha,
          payload: { label: `pre:${tool}`, filesChanged: pre.filesChanged, ...(intentHash && { intentHash }) },
        });
      } catch (error) {
        this.gateStats.snapshotFailed += 1;
        return this.recordBlocked(
          tool,
          args,
          sessionId,
          req.parentTaskId,
          `pre-effect snapshot failed (fail closed): ${errorMessage(error)}`,
        );
      }
      // Zero-token observation: the provenance layer finalizes the previous
      // node's `when.completed` from exactly this fan-out.
      await this.notify(snapshotEvent);
      snapshotSha = pre.sha;
    }

    // 4) Execute the tool. Non-zero exits are results, not exceptions; only
    //    unexpected errors surface as failed results plus `error` events.
    //    REDACTION AT INGEST (before any hashing or ledger append): tool
    //    outputs, thrown-error messages, outcome metadata AND THE TOOL ARGS
    //    can carry credential material (a command echoing request headers, an
    //    API client error quoting ?api_key=..., a spawned process printing its
    //    environment, a shell argv embedding a key); the ledger must never
    //    persist any of it. The redacted strings flow into the result hash,
    //    the tool_call payload, the argsJson audit record, the error event AND
    //    the returned result identically, so the chain hash and every
    //    consumer see one consistent (secret-free) value.
    let ok = false;
    let exitCode = 0;
    let output = '';
    let meta: Record<string, unknown> | undefined;
    // Own keys only: `constructor`/`toString` must never resolve to a handler.
    const handler = Object.hasOwn(KERNEL_TOOLS, tool) ? KERNEL_TOOLS[tool] : undefined;
    if (!handler) {
      ok = false;
      exitCode = 1;
      output = redactSecrets(`unknown tool: ${tool}`);
      await this.appendToolError(sessionId, req.parentTaskId, tool, output);
    } else {
      try {
        const context = intentHash
          ? { ...this.toolContext, env: { ...this.toolContext.env, AETHER_IDEMPOTENCY_KEY: intentHash } }
          : this.toolContext;
        const outcome = await handler(args, context);
        ok = outcome.ok;
        exitCode = outcome.exitCode;
        output = redactSecrets(outcome.output);
        meta = redactMetaSecrets(outcome.meta) as Record<string, unknown> | undefined;
      } catch (error) {
        // A thrown tool error carries a stable boundary `code` when it is a
        // KernelBoundaryError (path containment, file guards); the code is
        // surfaced additively on the failed outcome (`meta.code`) and on the
        // persisted error event (`payload.code`) for enterprise consumers.
        const message = redactSecrets(errorMessage(error));
        const code = boundaryCodeOf(error);
        ok = false;
        exitCode = 1;
        output = message;
        if (code !== undefined) meta = { code };
        await this.appendToolError(sessionId, req.parentTaskId, tool, message, code);
      }
    }

    // 5) Content-addressed result identity.
    const resultHash = sha256Hex(`${tool}\n${exitCode}\n${output}`);

    // 6) Append the immutable tool_call event. The payload carries the result
    //    plus the zero-token intent line (`reason`), the argument-to-effect
    //    source lineage (`sources`) and any trust-boundary crossing recorded
    //    by the gate (`trustBoundary`) so the provenance WHY channel can be
    //    reconstructed without any model tokens. A FAILING audit write here
    //    (disk full, chain break) never rejects the pipeline: the effect
    //    already happened, so the honest result is returned, the failure is
    //    reported loudly on stderr, recorded in the error channel and flagged
    //    on the result metadata.
    const payload: Record<string, unknown> = { ok, output: truncateTail(output, 8192), ...(intentHash && { intentHash }) };
    if (typeof req.reason === 'string' && req.reason.length > 0) {
      payload.reason = truncateTail(req.reason, 400);
    }
    if (Array.isArray(req.sources) && req.sources.length > 0) {
      payload.sources = req.sources.filter(
        (source): source is ArgSource => typeof source === 'string' && ARG_SOURCES.includes(source as ArgSource),
      );
    }
    if (trustFlags.length > 0) {
      payload.trustBoundary = trustFlags.join('; ');
    }
    let auditWriteFailed = false;
    let event: AetherEvent | undefined;
    // Audit-storage cap + REDACTION (the args channel): oversized argument
    // blobs are elided to a bounded, still-valid JSON object (the executed
    // effect is never altered), and the arguments are redacted BEFORE their
    // argsJson serialization — a shell argv or a file content embedding
    // credential material never enters the audit record at all. Benign
    // argument trees serialize byte-identically (no false positives).
    const bounded = boundedArgsJson(redactTreeSecrets(args) as Record<string, unknown>, this.argsJsonMaxBytes);
    if (bounded.truncated) {
      payload.argsTruncated = true;
      payload.argsOriginalBytes = bounded.originalBytes;
      payload.argsRetainedBytes = bounded.retainedBytes;
    }
    try {
      event = this.ledger.appendEvent({
        sessionId,
        parentTaskId: req.parentTaskId,
        kind: 'tool_call',
        toolName: tool,
        argsJson: bounded.json,
        resultHash,
        exitCode,
        snapshotSha,
        payload,
      });
    } catch (error) {
      auditWriteFailed = true;
      const detail = redactSecrets(errorMessage(error));
      console.error('[aether:kernel] tool_call audit write failed:', detail);
      await this.appendToolError(sessionId, req.parentTaskId, tool, `tool_call audit write failed: ${detail}`);
    }

    // 7) Zero-token observation fan-out; hook errors never break execution.
    if (event !== undefined) {
      await this.notify(event);
    }

    // 8) Result.
    const result: ToolCallResult = { ok, exitCode, output, resultHash };
    if (snapshotSha !== undefined) result.snapshotSha = snapshotSha;
    let resultMeta: Record<string, unknown> | undefined = meta;
    if (bounded.truncated) resultMeta = { ...(resultMeta ?? {}), argsTruncated: true };
    if (auditWriteFailed) resultMeta = { ...(resultMeta ?? {}), auditWriteFailed: true };
    if (resultMeta !== undefined) result.meta = resultMeta;
    return result;
  }

  /**
   * Ledger and snapshot statistics plus live invariant verification for the
   * health endpoint: the ledger hash chain is re-verified (fail closed), and
   * the snapshot store must resolve its tracking ref to an EXISTING commit
   * object (a dangling ref reads as not-ready). Never throws.
   */
  health(): KernelHealth {
    const lastSnapshotSha = this.snapshots.latestSha();
    const snapshotsReady =
      lastSnapshotSha !== null && this.snapshots.verifyCommits([lastSnapshotSha]).ok;
    if (this.closed) {
      return {
        workspaceRoot: this.workspaceRoot,
        ledgerEvents: -1,
        sessions: -1,
        lastSnapshotSha,
        // The closed ledger's own verify() report (fail-closed, additive
        // chainFormat: 'unknown') — the identical content the open path would
        // surface, never a divergent hand-built literal.
        ledgerIntegrity: this.ledger.verify(),
        snapshotsReady,
        gate: { ...this.gateStats },
        closed: true,
      };
    }
    return {
      workspaceRoot: this.workspaceRoot,
      ledgerEvents: this.ledger.countEvents(),
      sessions: this.ledger.countSessions(),
      lastSnapshotSha,
      ledgerIntegrity: this.ledger.verify(),
      snapshotsReady,
      gate: { ...this.gateStats },
      closed: false,
    };
  }

  // --- internals ---------------------------------------------------------------

  private async recordBlocked(
    tool: ToolName,
    args: Record<string, unknown>,
    sessionId: string,
    parentTaskId: TaskId | undefined,
    rawReason: string,
    verification?: VerificationOutcome,
    code?: string,
  ): Promise<ToolCallResult> {
    // Gate denials can echo attacker-controlled text (paths, URLs with
    // ?api_key=..., argv); redaction at ingest keeps the denial reason out
    // of the ledger and the operator log while the denial itself (exit code,
    // blocked result) is unchanged. The optional stable boundary `code`
    // (additive) rides the persisted tool_blocked event and the blocked
    // result's meta for machine-readable branching.
    const reason = redactSecrets(rawReason);
    const payload: Record<string, unknown> = { reason };
    if (verification !== undefined) payload.verification = verification;
    if (code !== undefined) payload.code = code;
    // Audit-storage cap + REDACTION applies to denials too: a blocked call with
    // a huge (or secret-bearing) argument payload must not be amplified into
    // the ledger either — the arguments are redacted before their argsJson
    // serialization, exactly like the tool_call path.
    const bounded = boundedArgsJson(redactTreeSecrets(args) as Record<string, unknown>, this.argsJsonMaxBytes);
    if (bounded.truncated) {
      payload.argsTruncated = true;
      payload.argsOriginalBytes = bounded.originalBytes;
      payload.argsRetainedBytes = bounded.retainedBytes;
    }
    let event: AetherEvent | undefined;
    try {
      event = this.ledger.appendEvent({
        sessionId,
        parentTaskId,
        kind: 'tool_blocked',
        toolName: tool,
        argsJson: bounded.json,
        exitCode: 1,
        payload,
      });
    } catch (error) {
      // The ledger itself is failing: report loudly instead of replacing the
      // gate's denial with an audit-write exception.
      console.error('[aether:kernel] tool_blocked audit write failed:', redactSecrets(errorMessage(error)));
    }
    if (event !== undefined) await this.notify(event);
    const blockedResult: ToolCallResult = {
      ok: false,
      exitCode: 1,
      output: reason,
      resultHash: sha256Hex(`${tool}\n1\n${reason}`),
      blocked: verification !== undefined ? { reason, verification } : { reason },
    };
    const resultMeta: Record<string, unknown> = {};
    if (code !== undefined) resultMeta.code = code;
    if (bounded.truncated) resultMeta.argsTruncated = true;
    if (Object.keys(resultMeta).length > 0) blockedResult.meta = resultMeta;
    return blockedResult;
  }

  /**
   * Persists a tool failure as an `error` event. The message is REDACTED at
   * ingest (a thrown tool error can embed credential material) and the
   * optional stable boundary `code` (additive `payload.code`) lets
   * enterprise consumers branch on the failure class.
   */
  private async appendToolError(
    sessionId: string,
    parentTaskId: TaskId | undefined,
    tool: ToolName,
    message: string,
    code?: string,
  ): Promise<void> {
    let event: AetherEvent | undefined;
    try {
      event = this.ledger.appendEvent({
        sessionId,
        parentTaskId,
        kind: 'error',
        toolName: tool,
        payload: {
          scope: `tool:${tool}`,
          message,
          ...(code !== undefined ? { code } : {}),
        },
      });
    } catch (error) {
      // The ledger itself is failing: never let an audit-write failure mask
      // the tool failure it is describing.
      console.error('[aether:kernel] error audit write failed:', redactSecrets(errorMessage(error)));
      return;
    }
    await this.notify(event);
  }

  private async notify(event: AetherEvent): Promise<void> {
    const onEvent = this.hooks?.onEvent;
    if (!onEvent) return;
    try {
      await onEvent(event);
    } catch (error) {
      console.error('[aether:kernel] onEvent hook error:', redactSecrets(errorMessage(error)));
    }
  }
}
