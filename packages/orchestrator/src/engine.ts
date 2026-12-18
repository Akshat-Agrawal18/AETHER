/**
 * AETHER router-and-worker engine (Layer 2).
 *
 * Structural scope isolation is the core design:
 *
 * - The persistent ROUTER talks to the model with ONLY `plan_task`,
 *   `dispatch_worker` and `finalize`. It physically has no filesystem or
 *   shell tool: the engine never executes anything but plan/dispatch/finalize
 *   on its behalf.
 * - EPHEMERAL WORKERS are spawned per subtask with a fresh, isolated context
 *   (subtask goal + scoped tool schemas + target-file contents) and torn down
 *   immediately on completion or failure. Nothing persists outside the worker
 *   function scope.
 *
 * A structural fallback keeps the run alive for weak local models: garbage
 * tool arguments get a repair message, tool-less router replies get two
 * nudges, and after that the engine synthesizes a single subtask covering the
 * whole goal and runs a real structural worker for it. Genuine endpoint
 * failures never fabricate a fallback — the run fails honestly.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  ARG_SOURCES,
  MUTATING_TOOLS,
  WORKER_TOOL_SCHEMAS,
  createLogger,
  estimateTokens,
  errorMessage,
  isValidWorkerContextSnapshot,
  newTaskId,
  randomId,
  realpathWithin,
  resolveWithin,
  truncateTail,
} from '@aether/plugin-sdk';
import type {
  AetherConfig,
  AetherEvent,
  ArgSource,
  ChatCompletionRequest,
  ChatCompletionResponse,
  ChatMessage,
  ChatToolCall,
  EngineEvent,
  EngineEventType,
  EngineService,
  EventBus,
  EventInput,
  KernelHooks,
  LedgerStore,
  ModelClient,
  ModelPurpose,
  ModelRouterService,
  RunOptions,
  RunResult,
  SessionId,
  SessionRecord,
  SessionSummary,
  SnapshotStore,
  StepSummary,
  TaskId,
  ToolCallResult,
  ToolExecutor,
} from '@aether/plugin-sdk';
import {
  DEFAULT_WORKER_TOOLS,
  PlanError,
  ROUTER_TOOLS,
  normalizePlan,
  parseStructuredToolCall,
  parseToolArguments,
  projectSubtask,
  toolResultMessage,
  toolTarget,
  type RouterSubtask,
} from './router-tools';
import { buildWorkerGoalMessage, buildWorkerSystemPrompt, hasDistilledMemory, routerNudge, ROUTER_SYSTEM_PROMPT, type TargetFileSection } from './prompts';

/** Options pinned by the composition root (see `@aether/runtime` contracts). */
export interface RouterWorkerEngineOptions {
  workspaceRoot: string;
  config: AetherConfig;
  tools: ToolExecutor;
  ledger: LedgerStore;
  snapshots: SnapshotStore;
  models: ModelRouterService;
  hooksProvider: () => KernelHooks | undefined;
  events: EventBus<EngineEvent>;
}

interface RunContext {
  session: SessionRecord;
  tokens: { prompt: number; completion: number };
  /** Cumulative wall-clock time spent in model calls for this session. */
  elapsedMs: number;
  /** Cumulative USD cost from profile pricing for this session. */
  costUsd: number;
  /** Whole-run wall clock anchor (Date.now() at run() entry) — includes tool execution. */
  wallClockStartedAt: number;
}

interface WorkerStepResult extends StepSummary {
  closingMessage: string;
}

const INVALID_ARGS_MESSAGE = 'invalid JSON arguments, retry';
/** Consecutive tool-less router replies tolerated before the structural fallback. */
const ROUTER_NUDGE_LIMIT = 2;
const WORKER_TOOL_RESULT_MAX_CHARS = 6000;
const PRIMING_FILE_MAX_CHARS = 4000;
/**
 * Default cumulative per-session model-call latency ceiling when the config
 * does not set `engine.sessionLatencyBudgetMs` (15 minutes — generous for a
 * local tier, still a hard stop against endpoint-driven hangs).
 */
export const DEFAULT_SESSION_LATENCY_BUDGET_MS = 900_000;
/**
 * Default cumulative per-session WALL-CLOCK ceiling when the config does not
 * set `engine.sessionWallClockBudgetMs` (30 minutes — the whole run including
 * tool execution, not just model-call time; a hard stop against shell-tool
 * and world-sim-driven runs that outlive any useful bound).
 */
export const DEFAULT_SESSION_WALL_CLOCK_BUDGET_MS = 1_800_000;
/** Extended client metadata published by `createModelRouter` (same package). */
interface RoutedClient extends ModelClient {
  profileId?: string;
  model?: string;
  inputUsdPerMTokens?: number;
  outputUsdPerMTokens?: number;
}

/**
 * Per-worker argument-to-effect lineage state. The engine is the only layer
 * that knows what actually shaped a worker's tool arguments, so it records
 * the zero-token classification here and hands it to the kernel with every
 * mutating call.
 */
interface WorkerLineage {
  /** Workspace-relative paths this worker read INTO its own context during execution. */
  readFiles: Set<string>;
  /** Pre-existing target files whose content was primed into the worker context before spawn. */
  primedFiles: Set<string>;
  /** True once a shell command produced output this worker observed. */
  shellObserved: boolean;
  /** True when the worker's system prompt carried distilled memory. */
  memoryInjected: boolean;
}

/**
 * Normalizes a path key for argument-to-effect lineage bookkeeping. The
 * model is free to spell the same file as `x`, `./x` or `a/../x`; exact string
 * matching would misattribute the write (and miss untrusted `tool_output`
 * flows under the `deny` trust policy), so every lineage key is normalized.
 */
function lineagePathKey(relativePath: string): string {
  const posixPath = relativePath.split(path.sep).join('/');
  const normalized = path.posix.normalize(posixPath);
  return normalized.startsWith('./') ? normalized.slice(2) : normalized;
}

/**
 * Computes the zero-token argument-source classification for a tool call
 * (v2 taxonomy). The distinction that matters for trust:
 * - `workspace_file` — content existed BEFORE the worker ran (target-file
 *   priming): developer-authored state;
 * - `tool_output` — output the worker observed DURING its execution
 *   (in-context reads): runtime-observed, untrusted;
 * - `external_web` — shell/command output the worker observed: external
 *   observation, untrusted.
 */
function classifyArgSources(
  tool: string,
  args: Record<string, unknown>,
  lineage: WorkerLineage,
): ArgSource[] {
  const sources: ArgSource[] = ['user_prompt'];
  if (lineage.memoryInjected) sources.push('memory');
  const target = typeof args.path === 'string' ? lineagePathKey(args.path) : '';
  if (target.length > 0) {
    if (lineage.readFiles.has(target)) sources.push('tool_output');
    else if (lineage.primedFiles.has(target)) sources.push('workspace_file');
    // A target that was neither loaded nor read is prompt-scoped only: the
    // plan named it, but no workspace content shaped the arguments.
  }
  if (lineage.shellObserved) sources.push('external_web');
  return sources.filter((source) => ARG_SOURCES.includes(source));
}

export class RouterWorkerEngine implements EngineService {
  private readonly options: RouterWorkerEngineOptions;
  private readonly log = createLogger('engine');

  constructor(options: RouterWorkerEngineOptions) {
    this.options = options;
  }

  // -------------------------------------------------------------------------
  // EngineService
  // -------------------------------------------------------------------------

  async run(goal: string, opts?: RunOptions): Promise<RunResult> {
    const session = this.options.ledger.beginSession(goal, {
      parentSessionId: opts?.parentSessionId,
      forkedFromNodeId: opts?.forkedFromNodeId,
    });
    const context: RunContext = {
      session,
      tokens: { prompt: 0, completion: 0 },
      elapsedMs: 0,
      costUsd: 0,
      wallClockStartedAt: Date.now(),
    };
    this.emit(session.sessionId, 'session_update', { data: { status: 'active' } });
    this.emit(session.sessionId, 'router_start', { data: { goal } });

    try {
      // Pre-flight affordability check: the cumulative budget can only stop
      // a call AFTER usage was recorded, so a goal that alone exceeds the
      // session budget would otherwise be sent to the endpoint exactly once
      // (a full bill for a run that can never complete) before the stop
      // fires. Refuse before the first request leaves the engine.
      const sessionBudget = Math.floor(this.options.config.engine.sessionTokenBudget);
      const goalTokens = estimateTokens(goal);
      if (goalTokens > sessionBudget) {
        throw new Error(
          `goal exceeds the session token budget: ~${goalTokens} estimated tokens for the goal alone, ` +
            `budget ${sessionBudget} — the run is refused before any model call`,
        );
      }
      // Pre-flight cost affordability, same discipline: with a session cost
      // budget configured, a goal whose minimum input cost alone — estimated
      // TIER-AWARE across the router AND worker purposes' declared pricing
      // (the two tiers every run sends the goal through) — exceeds the budget
      // can never fit; refuse with zero model requests. Pricing-less profiles
      // cost nothing by definition, so an unpriced setup never trips this
      // guard.
      this.assertGoalAffordable(goalTokens);
      return await this.runStructural(context, goal, opts);
    } catch (error) {
      return this.failRun(context, error);
    }
  }

  /**
   * Cost-governance pre-flight: refuses a goal whose minimum possible cost
   * (the goal's estimated input tokens priced at BOTH the router-tier and the
   * worker-tier profiles' declared input rates) already exceeds
   * `engine.sessionCostBudgetUsd`. Deterministic, zero model requests.
   *
   * Tier-awareness matters two ways: a mixed-tier setup whose ROUTER profile
   * is unpriced but whose worker is priced used to silently disable the guard
   * entirely (the estimate consulted the router profile's rate alone), and a
   * fully priced setup under-counted the worker tier's share of the minimum
   * cost — every run also sends the goal into the worker context.
   */
  private assertGoalAffordable(goalTokens: number): void {
    const costBudget = this.costBudget();
    if (costBudget === undefined) return;
    // Route resolution failures (unresolvable profiles) surface honestly on
    // the first real call; the affordability check must not mask them with a
    // different error.
    let routerRate: number;
    let workerRate: number;
    try {
      routerRate = this.inputRateFor('router');
      workerRate = this.inputRateFor('worker');
    } catch {
      return;
    }
    const inputRateSum = routerRate + workerRate;
    if (inputRateSum <= 0) return; // unpriced setup: nothing to estimate
    const goalCostUsd = (goalTokens / 1_000_000) * inputRateSum;
    if (goalCostUsd > costBudget) {
      throw new Error(
        `goal exceeds the session cost budget: ~$${roundCostUsd(goalCostUsd)} estimated minimum input cost for the goal alone ` +
          `(~${goalTokens} tokens at router-tier ${routerRate} + worker-tier ${workerRate} USD per 1M input tokens), budget $${costBudget} ` +
          `— the run is refused before any model call`,
      );
    }
  }

  /**
   * The purpose's routed profile's declared input price per 1M tokens, or 0
   * when the profile declares no pricing (a cost-0 tier by definition).
   */
  private inputRateFor(purpose: ModelPurpose): number {
    const client = this.options.models.route(purpose) as RoutedClient;
    const rate = client.inputUsdPerMTokens;
    if (typeof rate === 'number' && Number.isFinite(rate) && rate > 0) return rate;
    return 0;
  }

  async fork(
    sessionId: SessionId,
    nodeRef: string,
    overridePrompt: string,
    opts?: { maxSteps?: number },
  ): Promise<RunResult> {
    // Unknown-session wording is canonical across all three surfaces (the
    // CLI and studio pre-flights say the same): an unknown session must never
    // be reported as "has no provenance nodes", which implies the session
    // exists but recorded no steps.
    const original = this.options.ledger.getSession(sessionId);
    if (!original) {
      throw new Error(`unknown session: ${sessionId}`);
    }
    const nodes = this.options.ledger.listProvenanceNodes(sessionId);
    if (nodes.length === 0) {
      throw new Error(`fork: session ${sessionId} has no provenance nodes to rewind to`);
    }
    const node = nodes.find((candidate) => candidate.nodeId === nodeRef || candidate.stepLabel === nodeRef);
    if (!node) {
      throw new Error(
        `fork: no provenance node matching "${nodeRef}" in session ${sessionId} (available: ${nodes
          .map((candidate) => candidate.stepLabel)
          .join(', ')})`,
      );
    }
    const target = node.when.completed ?? node.when.began;
    if (target.length === 0) {
      throw new Error(
        `fork: node ${node.nodeId} recorded no snapshot (it was blocked before any effect) — ` +
          'fork from a step that actually mutated the workspace',
      );
    }
    const restore = this.options.snapshots.restore(target);
    // Revert through the RESOLVED node's own step label — the raw nodeRef must
    // never reach the ledger (prefix or cross-session refs would silently
    // no-op the reversion and leave downstream nodes marked `committed`).
    // The workspace restore is the ground truth and lands FIRST; every ledger
    // mutation afterwards is recorded in an order that keeps the provenance
    // record complete even when a later step fails, and any failure is
    // rethrown with a loud divergence report — never a silent half-reverted
    // state (the same discipline provenance.rewind applies).
    try {
      const revertedNodes = this.options.ledger.markReverted(sessionId, node.stepLabel);
      await this.appendLedgerEvent({
        sessionId,
        kind: 'rewind',
        payload: {
          nodeId: node.nodeId,
          restoredToSha: target,
          removedFiles: restore.removedFiles,
          revertedNodes,
        },
      });
      await this.appendLedgerEvent({
        sessionId,
        kind: 'fork',
        payload: { parentSessionId: sessionId, nodeId: node.nodeId, overridePrompt },
      });
      // The parent is now the origin of a counterfactual branch: its session
      // record says `forked` (the run's own end timestamp stays untouched) so
      // the sessions list and the studio never drift from the ledger truth.
      this.options.ledger.setSessionStatus(sessionId, 'forked');
      this.emit(sessionId, 'session_update', { data: { status: 'forked' } });
    } catch (error) {
      this.log.error(
        `fork of ${node.nodeId} restored the workspace to ${target.slice(0, 12)}, but a ledger update failed — ` +
          `node statuses, the rewind/fork events or the session label may lag the restored state: ${errorMessage(error)}`,
      );
      throw error;
    }
    const newGoal = `${original.goal}\n\nDeveloper corrective constraint (fork override): ${overridePrompt}`;
    return this.run(newGoal, {
      parentSessionId: sessionId,
      forkedFromNodeId: node.nodeId,
      maxSteps: opts?.maxSteps,
    });
  }

  subscribe(fn: (event: EngineEvent) => void): () => void {
    return this.options.events.on(fn);
  }

  listSessions(): SessionSummary[] {
    return this.options.ledger.listSessions().map((record) => {
      const stepCount = this.options.ledger.listProvenanceNodes(record.sessionId).length;
      const llmEvents = this.options.ledger.listEvents({ sessionId: record.sessionId, kinds: ['llm_request'] });
      const tokenTotal = llmEvents.reduce((sum, event) => {
        const payload = parseEventPayload(event);
        return sum + countTokens(payload.promptTokens) + countTokens(payload.completionTokens);
      }, 0);
      return { ...record, stepCount, tokenTotal };
    });
  }

  // -------------------------------------------------------------------------
  // Structural run
  // -------------------------------------------------------------------------

  private async runStructural(context: RunContext, goal: string, opts?: RunOptions): Promise<RunResult> {
    const sessionId = context.session.sessionId;
    const steps: StepSummary[] = [];
    const subtasks = new Map<string, RouterSubtask>();
    const maxRouterSteps = Math.max(1, Math.floor(opts?.maxSteps ?? this.options.config.engine.maxRouterSteps));
    const messages: ChatMessage[] = [
      { role: 'system', content: ROUTER_SYSTEM_PROMPT },
      { role: 'user', content: goal },
    ];

    let summary: string | undefined;
    let fallbackNeeded = false;
    let noToolResponses = 0;

    routerLoop: for (let step = 0; step < maxRouterSteps; step++) {
      const response = await this.callModel(context, 'router', { messages, tools: ROUTER_TOOLS });
      const assistant = response.message;

      if (!assistant.toolCalls || assistant.toolCalls.length === 0) {
        if (assistant.content.trim().length > 0) {
          messages.push({ role: 'assistant', content: assistant.content });
        }
        noToolResponses += 1;
        if (noToolResponses > ROUTER_NUDGE_LIMIT) {
          fallbackNeeded = true;
          break routerLoop;
        }
        messages.push({ role: 'user', content: routerNudge(noToolResponses) });
        continue;
      }
      noToolResponses = 0;
      messages.push({ role: 'assistant', content: assistant.content, toolCalls: assistant.toolCalls });

      for (const call of assistant.toolCalls) {
        let args: Record<string, unknown>;
        try {
          args = parseToolArguments(call.function.arguments);
        } catch {
          messages.push(toolResultMessage(call, INVALID_ARGS_MESSAGE));
          continue;
        }
        if (call.function.name === 'plan_task') {
          let planned: RouterSubtask[];
          try {
            planned = normalizePlan(args.subtasks);
          } catch (error) {
            const reason = error instanceof PlanError ? error.message : errorMessage(error);
            messages.push(toolResultMessage(call, `plan_task rejected: ${reason}`));
            continue;
          }
          for (const subtask of planned) {
            subtasks.set(subtask.id, subtask);
          }
          this.emit(sessionId, 'router_plan', { data: { subtasks: planned.map(projectSubtask) } });
          messages.push(
            toolResultMessage(call, `plan accepted: ${planned.length} subtasks (${planned.map((t) => t.id).join(', ')})`),
          );
          continue;
        }
        if (call.function.name === 'dispatch_worker') {
          const subtaskId = typeof args.subtaskId === 'string' ? args.subtaskId.trim() : '';
          const subtask = subtaskId.length > 0 ? subtasks.get(subtaskId) : undefined;
          if (!subtask) {
            const known = [...subtasks.keys()];
            messages.push(
              toolResultMessage(
                call,
                `unknown subtaskId "${subtaskId || '(missing)'}" (planned: ${known.length > 0 ? known.join(', ') : 'none'})`,
              ),
            );
            continue;
          }
          const worker = await this.runWorker(context, subtask);
          steps.push({ taskId: worker.taskId, goal: worker.goal, status: worker.status, files: worker.files });
          this.emit(sessionId, 'worker_status', { taskId: subtask.id, message: `worker ${subtask.id} ${worker.status}` });
          messages.push(
            toolResultMessage(
              call,
              `worker ${subtask.id} ${worker.status}: ${truncateTail(worker.closingMessage, 600)}` +
                (worker.files.length > 0 ? ` (files: ${worker.files.join(', ')})` : ''),
            ),
          );
          continue;
        }
        if (call.function.name === 'finalize') {
          summary =
            typeof args.summary === 'string' && args.summary.trim().length > 0 ? args.summary.trim() : 'Run finalized.';
          messages.push(toolResultMessage(call, 'run finalized'));
          break routerLoop;
        }
        messages.push(
          toolResultMessage(
            call,
            `unknown tool "${call.function.name}" for the router: the router can only call plan_task, dispatch_worker, or finalize — it cannot touch files or run commands`,
          ),
        );
      }
    }

    if (fallbackNeeded) {
      // Structural fallback for weak local models: the goal still runs as a
      // real single-subtask structural run.
      const fallbackSubtask: RouterSubtask = {
        id: newTaskId(1),
        goal,
        targetFiles: [],
        tools: [...DEFAULT_WORKER_TOOLS],
      };
      subtasks.set(fallbackSubtask.id, fallbackSubtask);
      this.emit(sessionId, 'router_plan', { data: { subtasks: [projectSubtask(fallbackSubtask)] } });
      const worker = await this.runWorker(context, fallbackSubtask);
      steps.push({ taskId: worker.taskId, goal: worker.goal, status: worker.status, files: worker.files });
      this.emit(sessionId, 'worker_status', {
        taskId: fallbackSubtask.id,
        message: `worker ${fallbackSubtask.id} ${worker.status}`,
      });
      summary = `Fallback single-subtask run ${worker.status}: ${truncateTail(worker.closingMessage, 400)}`;
    }

    if (summary === undefined) {
      const completed = steps.filter((step) => step.status === 'completed').length;
      summary =
        steps.length > 0
          ? `Router step budget exhausted after ${maxRouterSteps} steps; ${completed}/${steps.length} subtask steps completed.`
          : `Router step budget exhausted after ${maxRouterSteps} steps without a plan.`;
    }

    const allFailed = steps.length > 0 && steps.every((step) => step.status === 'failed');
    const status: 'completed' | 'failed' = allFailed ? 'failed' : 'completed';

    // Final snapshot: the provenance layer needs it to close the last node.
    const snapshotLabel = `session:${status}`;
    const snap = this.options.snapshots.snapshot(snapshotLabel, sessionId);
    this.options.ledger.recordSnapshot({
      sha: snap.sha,
      label: snapshotLabel,
      sessionId,
      filesChanged: snap.filesChanged,
    });
    await this.appendLedgerEvent({
      sessionId,
      kind: 'snapshot',
      snapshotSha: snap.sha,
      payload: { label: snapshotLabel, filesChanged: snap.filesChanged },
    });
    this.options.ledger.endSession(sessionId, status);
    this.emit(sessionId, 'session_update', { data: { status } });

    // Cumulative budget accounting (additive RunResult fields, mirrored
    // top-level in the run_done payload so every consumer — CLI line renderer,
    // studio event stream — can display `Xms/900000ms`-style progress without
    // digging into data.result).
    const budgets = this.budgetAccounting(context);
    const result: RunResult = {
      sessionId,
      status,
      summary,
      steps,
      tokens: { prompt: context.tokens.prompt, completion: context.tokens.completion },
      ...budgets,
      previewFile: fs.existsSync(path.join(this.options.workspaceRoot, 'index.html')) ? 'index.html' : undefined,
    };

    if (status === 'completed') {
      this.emit(sessionId, 'run_done', { message: summary, data: { result, ...budgets } });
    } else {
      const failure = `all ${steps.length} subtask steps failed`;
      result.error = failure;
      this.emit(sessionId, 'run_failed', { message: failure, data: { error: failure, result, ...budgets } });
    }
    return result;
  }

  /**
   * Fatal failure path (endpoint unreachable, infrastructure error). Never
   * fabricates a fallback: the run fails honestly with a ledger `error` event.
   */
  private async failRun(context: RunContext, error: unknown): Promise<RunResult> {
    const sessionId = context.session.sessionId;
    const message = errorMessage(error);
    const budgets = this.budgetAccounting(context);
    const result: RunResult = {
      sessionId,
      status: 'failed',
      error: message,
      steps: [],
      tokens: { prompt: context.tokens.prompt, completion: context.tokens.completion },
      // Failed runs report the SAME cumulative accounting: a budget-exhausted
      // failure is the very case where the exact numbers matter most.
      ...budgets,
    };
    this.emit(sessionId, 'run_failed', { message, data: { error: message, result, ...budgets } });
    try {
      await this.appendLedgerEvent({ sessionId, kind: 'error', payload: { scope: 'engine', message } });
    } catch (ledgerError) {
      this.log.error('failed to append engine error event', ledgerError);
    }
    try {
      this.options.ledger.endSession(sessionId, 'failed');
    } catch (sessionError) {
      this.log.error(`failed to end session ${sessionId}`, sessionError);
    }
    this.emit(sessionId, 'session_update', { data: { status: 'failed' } });
    return result;
  }

  // -------------------------------------------------------------------------
  // Ephemeral workers
  // -------------------------------------------------------------------------

  private async runWorker(context: RunContext, subtask: RouterSubtask): Promise<WorkerStepResult> {
    const sessionId = context.session.sessionId;
    const workerId = randomId('worker');
    const scopedSchemas = WORKER_TOOL_SCHEMAS.filter((schema) => subtask.tools.includes(schema.function.name));
    this.emit(sessionId, 'worker_spawn', {
      taskId: subtask.id,
      workerId,
      data: { taskId: subtask.id, goal: subtask.goal, tools: [...subtask.tools] },
    });

    const files: string[] = [];
    const budget = this.options.config.engine.workerTokenBudget;
    const maxTurns = Math.max(1, Math.floor(this.options.config.engine.maxWorkerTurns));
    // The worker's FINAL outcome, tracked so the teardown event reports the
    // truth (a failed worker must never be torn down as `completed`).
    let finalStatus: 'completed' | 'failed' = 'failed';
    // Argument-to-effect lineage: captured per worker with zero model tokens.
    const lineage: WorkerLineage = {
      readFiles: new Set<string>(),
      primedFiles: new Set<string>(),
      shellObserved: false,
      memoryInjected: hasDistilledMemory(this.options.workspaceRoot),
    };
    const priming = await this.buildWorkerPrimingMessage(context, subtask);
    let messages: ChatMessage[] = [
      { role: 'system', content: buildWorkerSystemPrompt(subtask, this.options.workspaceRoot) },
      { role: 'user', content: priming.message },
    ];
    // Lineage: only target files that actually existed and were loaded into
    // the priming message count as workspace-file sources.
    for (const file of priming.loadedFiles) lineage.primedFiles.add(lineagePathKey(file));

    try {
      for (let turn = 0; turn < maxTurns; turn++) {
        // Context management before every worker model call. The compaction
        // hook is consulted on EVERY turn — the threshold policy lives in the
        // plugin (bio-memory compacts above compactionThreshold × budget), so
        // an engine-side over-budget-only gate would keep that threshold dead
        // config and make compaction a last-ditch rescue instead of the
        // progressive mechanism it is designed to be.
        let tokensUsed = estimateTokensForMessages(messages);
        const hooks = this.options.hooksProvider();
        if (hooks?.onWorkerContext) {
          try {
            const compacted = await hooks.onWorkerContext({
              sessionId,
              workerId,
              goal: subtask.goal,
              messages,
              tokenBudget: budget,
              tokensUsed,
            });
            // Same strict shape guard the SDK's aggregator applies: a snapshot
            // whose messages array carries garbage ENTRIES would otherwise
            // crash this worker later with an opaque TypeError — a misbehaving
            // hook is a no-op here too, never a run failure.
            if (isValidWorkerContextSnapshot(compacted)) {
              messages = compacted.messages;
              tokensUsed = estimateTokensForMessages(messages);
            } else if (compacted !== undefined && compacted !== null) {
              this.log.warn(
                `onWorkerContext hook returned a malformed snapshot for ${workerId} — ignoring it (the last valid context survives)`,
              );
            }
          } catch (hookError) {
            this.log.error(`onWorkerContext hook failed for ${workerId}`, hookError);
          }
        }
        // Hard stop: compaction could not bring the context under budget
        // (e.g. an oversized system prompt, which compaction must preserve
        // verbatim). Fail the worker with precise accounting instead of
        // burning the remaining turns on model calls that can never fit.
        if (tokensUsed > budget) {
          return {
            taskId: subtask.id,
            goal: subtask.goal,
            status: 'failed',
            files,
            closingMessage:
              `worker context budget exceeded: ${tokensUsed} estimated tokens > ${budget} budget ` +
              'even after compaction — the subtask context is too large to run',
          };
        }
        this.emit(sessionId, 'worker_status', { taskId: subtask.id, workerId, data: { tokensUsed, budget } });

        let response: ChatCompletionResponse;
        try {
          response = await this.callModel(context, 'worker', { messages, tools: scopedSchemas });
        } catch (error) {
          return {
            taskId: subtask.id,
            goal: subtask.goal,
            status: 'failed',
            files,
            closingMessage: `worker model call failed: ${errorMessage(error)}`,
          };
        }

        const assistant = response.message;
        if (assistant.toolCalls && assistant.toolCalls.length > 0) {
          messages.push(assistant);
          for (const call of assistant.toolCalls) {
            let args: Record<string, unknown>;
            try {
              args = parseToolArguments(call.function.arguments);
            } catch {
              messages.push(toolResultMessage(call, INVALID_ARGS_MESSAGE));
              continue;
            }
            const outcome = await this.executeWorkerTool(context, subtask, workerId, call, args, files, messages, lineage);
            if (!outcome.ok) {
              return {
                taskId: subtask.id,
                goal: subtask.goal,
                status: 'failed',
                files,
                closingMessage: `tool executor error for ${call.function.name}: ${outcome.error}`,
              };
            }
          }
          continue;
        }

        const structured = parseStructuredToolCall(assistant.content);
        if (structured) {
          const syntheticCall: ChatToolCall = {
            id: randomId('call'),
            type: 'function',
            function: { name: structured.tool, arguments: JSON.stringify(structured.args) },
          };
          messages.push({ role: 'assistant', content: assistant.content, toolCalls: [syntheticCall] });
          const outcome = await this.executeWorkerTool(
            context,
            subtask,
            workerId,
            syntheticCall,
            structured.args,
            files,
            messages,
            lineage,
          );
          if (!outcome.ok) {
            return {
              taskId: subtask.id,
              goal: subtask.goal,
              status: 'failed',
              files,
              closingMessage: `tool executor error for ${structured.tool}: ${outcome.error}`,
            };
          }
          continue;
        }

        finalStatus = 'completed';
        return {
          taskId: subtask.id,
          goal: subtask.goal,
          status: 'completed',
          files,
          closingMessage: assistant.content.trim().length > 0 ? assistant.content.trim() : `worker ${subtask.id} finished`,
        };
      }
      finalStatus = 'completed';
      return {
        taskId: subtask.id,
        goal: subtask.goal,
        status: 'completed',
        files,
        closingMessage: 'worker turn budget exhausted before an explicit close',
      };
    } finally {
      // Teardown: the worker is torn down on completion and failure alike, and
      // the teardown event reports the worker's REAL final status — the live
      // streams (CLI, studio) render this field, so a failed worker must not
      // be reported as `completed`.
      this.emit(sessionId, 'worker_status', {
        taskId: subtask.id,
        workerId,
        data: { status: finalStatus, teardown: true },
      });
    }
  }

  /**
   * Builds the worker's initial user message: the subtask goal plus target
   * file contents, read through REAL `file_read` tool calls so the ledger
   * records the context assembly. Returns the message and the set of target
   * paths whose pre-existing content was actually loaded.
   */
  private async buildWorkerPrimingMessage(
    context: RunContext,
    subtask: RouterSubtask,
  ): Promise<{ message: string; loadedFiles: string[] }> {
    const sections: TargetFileSection[] = [];
    const loadedFiles: string[] = [];
    for (const relativePath of subtask.targetFiles) {
      let absolutePath: string | null = null;
      try {
        absolutePath = realpathWithin(this.options.workspaceRoot, relativePath);
      } catch {
        absolutePath = null;
      }
      if (absolutePath !== null && fs.existsSync(absolutePath)) {
        let content: string | undefined;
        try {
          const read = await this.options.tools.execute({
            tool: 'file_read',
            args: { path: relativePath },
            sessionId: context.session.sessionId,
            parentTaskId: subtask.id,
            reason: subtask.goal,
          });
          content = read.ok ? truncateTail(read.output, PRIMING_FILE_MAX_CHARS) : `(read failed: ${truncateTail(read.output, 400)})`;
        } catch (error) {
          content = `(read failed: ${errorMessage(error)})`;
        }
        sections.push({ path: relativePath, content, existed: true, validPath: true });
        loadedFiles.push(relativePath);
      } else if (absolutePath !== null) {
        sections.push({ path: relativePath, existed: false, validPath: true });
      } else {
        sections.push({ path: relativePath, existed: false, validPath: false });
      }
    }
    return { message: buildWorkerGoalMessage(subtask, sections), loadedFiles };
  }

  private async executeWorkerTool(
    context: RunContext,
    subtask: RouterSubtask,
    workerId: string,
    call: ChatToolCall,
    args: Record<string, unknown>,
    files: string[],
    messages: ChatMessage[],
    lineage: WorkerLineage,
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    const sessionId = context.session.sessionId;
    // Scope isolation: a worker may only execute the tools its subtask
    // declared. The tool schemas told the model which tools exist; this is
    // the enforcement side of that contract — a hallucinated or injected
    // out-of-scope tool call is denied, not executed.
    if (!subtask.tools.includes(call.function.name)) {
      const reason =
        `tool "${call.function.name}" is not in this subtask's allow-list ` +
        `(${subtask.tools.join(", ")}) — the router must re-plan instead`;
      this.emit(sessionId, "worker_tool", {
        taskId: subtask.id,
        workerId,
        message: call.function.name,
        data: { tool: call.function.name, target: toolTarget(args), ok: false, exitCode: 1, denied: reason },
      });
      messages.push(toolResultMessage(call, `denied: ${reason}`));
      return { ok: true };
    }
    let result: ToolCallResult;
    try {
      // Zero-token argument-to-effect lineage for mutating calls: the kernel
      // persists the classification with the tool_call event and the
      // provenance WHY channel surfaces it on demand.
      const mutating = MUTATING_TOOLS.includes(call.function.name);
      result = await this.options.tools.execute({
        tool: call.function.name,
        args,
        sessionId,
        parentTaskId: subtask.id,
        reason: subtask.goal,
        ...(mutating ? { sources: classifyArgSources(call.function.name, args, lineage) } : {}),
      });
    } catch (error) {
      const message = errorMessage(error);
      this.emit(sessionId, 'worker_tool', {
        taskId: subtask.id,
        workerId,
        message: call.function.name,
        data: { tool: call.function.name, target: toolTarget(args), ok: false, exitCode: 1 },
      });
      messages.push(toolResultMessage(call, `tool executor error: ${message}`));
      return { ok: false, error: message };
    }
    this.emit(sessionId, 'worker_tool', {
      taskId: subtask.id,
      workerId,
      message: call.function.name,
      data: { tool: call.function.name, target: toolTarget(args), ok: result.ok, exitCode: result.exitCode },
    });
    const prefix = result.ok ? '' : 'ok=false\n';
    messages.push(toolResultMessage(call, prefix + truncateTail(result.output, WORKER_TOOL_RESULT_MAX_CHARS)));
    if (result.ok && typeof args.path === 'string' && args.path.length > 0) {
      // Lineage bookkeeping: a successful read puts the file's content into
      // this worker's context — later mutations of the same path can be
      // attributed to `tool_output`. Keys are normalized so `./x` and `x`
      // match (see lineagePathKey).
      if (call.function.name === 'file_read') lineage.readFiles.add(lineagePathKey(args.path));
      if (MUTATING_TOOLS.includes(call.function.name)) {
        if (!files.includes(args.path)) {
          files.push(args.path);
        }
        this.emit(sessionId, 'file_changed', { data: { path: args.path } });
      }
    }
    if (result.ok && call.function.name === 'shell_exec') {
      lineage.shellObserved = true;
    }
    return { ok: true };
  }

  // -------------------------------------------------------------------------
  // Model calls, telemetry, ledger
  // -------------------------------------------------------------------------

  /** The configured session cost budget, or undefined when the stop is disabled. */
  private costBudget(): number | undefined {
    const budget = this.options.config.engine.sessionCostBudgetUsd;
    return typeof budget === 'number' && Number.isFinite(budget) && budget > 0 ? budget : undefined;
  }

  /**
   * The cumulative budget accounting published on every terminal result:
   * cumulative model-call latency, whole-run wall clock (tool execution
   * included) and cumulative USD cost, each paired with the budget actually
   * applied. `costBudgetUsd` is present only when a cost budget is
   * configured (absent = the stop is disabled).
   */
  private budgetAccounting(context: RunContext): {
    latencyMs: number;
    latencyBudgetMs: number;
    wallClockMs: number;
    wallClockBudgetMs: number;
    costUsd: number;
    costBudgetUsd?: number;
  } {
    const costBudget = this.costBudget();
    return {
      latencyMs: Math.max(0, Math.floor(context.elapsedMs)),
      latencyBudgetMs: Math.floor(
        this.options.config.engine.sessionLatencyBudgetMs ?? DEFAULT_SESSION_LATENCY_BUDGET_MS,
      ),
      wallClockMs: Math.max(0, Date.now() - context.wallClockStartedAt),
      wallClockBudgetMs: Math.floor(
        this.options.config.engine.sessionWallClockBudgetMs ?? DEFAULT_SESSION_WALL_CLOCK_BUDGET_MS,
      ),
      costUsd: roundCostUsd(context.costUsd),
      ...(costBudget !== undefined ? { costBudgetUsd: costBudget } : {}),
    };
  }

  private async callModel(
    context: RunContext,
    purpose: ModelPurpose,
    req: ChatCompletionRequest,
  ): Promise<ChatCompletionResponse> {
    const startedAt = Date.now();
    let profileId = 'unknown';
    let model = 'unknown';
    try {
      // Cost governance, hard stop: the cumulative per-session token budget is
      // enforced BEFORE the request leaves the engine — a runaway router loop
      // or an oversized worker context can never keep spending past it. The
      // error carries the exact accounting; failRun turns it into an honest
      // failed run (and the catch below ledger it as an llm_request error).
      const sessionBudget = Math.floor(this.options.config.engine.sessionTokenBudget);
      const used = context.tokens.prompt + context.tokens.completion;
      if (used >= sessionBudget) {
        throw new Error(
          `session token budget exhausted: ${used} tokens used, budget ${sessionBudget} — the run stops before further model calls`,
        );
      }
      // Latency governance, hard stop: the cumulative wall-clock time spent in
      // model calls is capped per session too — a run wedged in slow or
      // timing-out endpoints (retries + fallback chains multiply the worst
      // case across every router step and worker turn) must fail honestly
      // with the exact accounting instead of hanging for hours.
      const latencyBudget = Math.floor(this.options.config.engine.sessionLatencyBudgetMs ?? DEFAULT_SESSION_LATENCY_BUDGET_MS);
      if (context.elapsedMs >= latencyBudget) {
        throw new Error(
          `session latency budget exhausted: ${context.elapsedMs}ms spent in model calls, budget ${latencyBudget}ms ` +
            '— the run stops before further model calls',
        );
      }
      // Wall-clock governance, hard stop: the WHOLE run (tool execution
      // included — shell timeouts, world-sim shadow verification) has a
      // ceiling too. Model-call latency alone cannot bound a run whose tools
      // are the slow part; this stop is ledgered exactly like the latency one.
      const wallClockBudget = Math.floor(
        this.options.config.engine.sessionWallClockBudgetMs ?? DEFAULT_SESSION_WALL_CLOCK_BUDGET_MS,
      );
      const wallClockMs = Date.now() - context.wallClockStartedAt;
      if (wallClockMs >= wallClockBudget) {
        throw new Error(
          `session wall clock budget exhausted: ${wallClockMs}ms elapsed including tool execution, budget ${wallClockBudget}ms ` +
            '— the run stops before further model calls',
        );
      }
      // Cost governance, hard stop: cumulative USD cost from profile pricing
      // is capped when `engine.sessionCostBudgetUsd` is configured (absent =
      // disabled). Checked before every call; the exact accounting rides the
      // error, ledgered as a failed llm_request like every other stop.
      const costBudget = this.costBudget();
      if (costBudget !== undefined && context.costUsd >= costBudget) {
        throw new Error(
          `session cost budget exhausted: $${roundCostUsd(context.costUsd)} spent, budget $${costBudget} ` +
            '— the run stops before further model calls',
        );
      }
      const client = this.options.models.route(purpose) as RoutedClient;
      profileId = typeof client.profileId === 'string' && client.profileId.length > 0 ? client.profileId : client.id;
      model = typeof client.model === 'string' && client.model.length > 0 ? client.model : 'unknown';
      const response = await client.complete(req);
      // Attribute the request to the endpoint that actually served it: under
      // the router's deterministic fallback the serving profile may differ
      // from the routed client's primary.
      if (typeof response.profileId === 'string' && response.profileId.length > 0) profileId = response.profileId;
      if (typeof response.model === 'string' && response.model.length > 0) model = response.model;
      let promptTokens = response.usage?.promptTokens ?? 0;
      let completionTokens = response.usage?.completionTokens ?? 0;
      if (promptTokens === 0 && completionTokens === 0) {
        promptTokens = estimateTokens(JSON.stringify(req.messages));
        completionTokens = estimateTokens(response.message.content ?? '');
      }
      context.tokens.prompt += promptTokens;
      context.tokens.completion += completionTokens;
      context.elapsedMs += Math.max(0, Math.floor(response.elapsedMs));
      // Cumulative USD cost from the serving profile's declarative pricing
      // (computed by the router over reported usage, or the same estimates the
      // token accounting above falls back to). Unpriced profiles contribute 0.
      if (typeof response.costUsd === 'number' && Number.isFinite(response.costUsd) && response.costUsd > 0) {
        context.costUsd = roundCostUsd(context.costUsd + response.costUsd);
      }
      this.emit(context.session.sessionId, 'token_usage', {
        data: { purpose, profileId, model, promptTokens, completionTokens, elapsedMs: response.elapsedMs },
      });
      await this.appendLedgerEvent({
        sessionId: context.session.sessionId,
        kind: 'llm_request',
        toolName: 'model_router',
        payload: {
          purpose,
          profileId,
          model,
          ok: true,
          elapsedMs: response.elapsedMs,
          promptTokens,
          completionTokens,
        },
      });
      return response;
    } catch (error) {
      const message = errorMessage(error);
      await this.appendLedgerEvent({
        sessionId: context.session.sessionId,
        kind: 'llm_request',
        toolName: 'model_router',
        payload: {
          purpose,
          profileId,
          model,
          ok: false,
          elapsedMs: Date.now() - startedAt,
          promptTokens: 0,
          completionTokens: 0,
          error: message,
        },
      });
      throw error;
    }
  }

  /** Appends a ledger event and fans it out to the kernel hooks. */
  private async appendLedgerEvent(input: EventInput): Promise<void> {
    const event = this.options.ledger.appendEvent(input);
    const hooks = this.options.hooksProvider();
    if (hooks?.onEvent) {
      try {
        await hooks.onEvent(event);
      } catch (error) {
        this.log.error('onEvent hook error', error);
      }
    }
  }

  private emit(
    sessionId: SessionId,
    type: EngineEventType,
    fields: { message?: string; workerId?: string; taskId?: TaskId; data?: Record<string, unknown> } = {},
  ): void {
    this.options.events.emit({ type, ts: Date.now(), sessionId, ...fields });
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Rounds USD amounts to micro-dollars (deterministic serialization). */
function roundCostUsd(usd: number): number {
  return Math.round(usd * 1_000_000) / 1_000_000;
}

function estimateTokensForMessages(messages: ChatMessage[]): number {
  let total = 0;
  for (const message of messages) {
    total += estimateTokens(message.content ?? '');
    if (message.toolCalls && message.toolCalls.length > 0) {
      total += estimateTokens(JSON.stringify(message.toolCalls));
    }
  }
  return total;
}

function parseEventPayload(event: AetherEvent): Record<string, unknown> {
  if (typeof event.payloadJson !== 'string' || event.payloadJson.length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(event.payloadJson);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function countTokens(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}
