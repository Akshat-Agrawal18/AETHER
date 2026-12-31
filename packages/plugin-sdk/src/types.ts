/**
 * AETHER plugin SDK — canonical domain types and service contracts.
 *
 * This package is the shared contract layer of the AETHER runtime. Layer 1
 * (kernel), Layer 2 (orchestrator), Layer 3 (self-evolving plugins) and
 * Layer 4 (developer studio and CLI) all compile against the interfaces
 * defined here and are wired together at runtime by the composition root in
 * `@aether/runtime`. No layer imports another layer's implementation
 * directly: every cross-layer dependency is expressed through the service
 * interfaces in this file, resolved through the `ServiceContainer`.
 */

import type { ServiceContainer } from './container';

// ---------------------------------------------------------------------------
// Identifiers
// ---------------------------------------------------------------------------

/** Session identifier, e.g. `sess_9f2c1ab4`. */
export type SessionId = string;

/** Provenance node identifier: `${sessionId}#${stepLabel}` (e.g. `sess_x#step_02`). */
export type NodeId = string;

/** Router subtask identifier, e.g. `task_01`. */
export type TaskId = string;

/** Git object name (commit SHA-1) — the content address of a workspace snapshot. */
export type Sha = string;

// ---------------------------------------------------------------------------
// Tool calls (the only channel through which the runtime mutates the world)
// ---------------------------------------------------------------------------

export type ToolName = string;

/**
 * Tools that mutate the workspace. Every execution of one of these tools is
 * preceded by an automatic content-addressed snapshot and passes through the
 * effect boundary gate (and the `world-sim` shadow verification hook).
 */
export const MUTATING_TOOLS: readonly string[] = [
  'file_write',
  'file_patch',
  'file_delete',
  'shell_exec',
] as const;

/**
 * Argument-to-effect source classification (v2 taxonomy). Captured with zero
 * model tokens at execution time so every mutating effect can answer WHERE
 * its inputs came from, and untrusted-to-high-impact flows can be surfaced
 * (or denied) at the effect boundary:
 *
 * - `user_prompt`    — the user's goal / router intent chain
 * - `workspace_file` — pre-existing workspace content read into the worker
 *                      context before it started (target-file priming)
 * - `tool_output`    — output the worker observed DURING its own execution
 *                      (in-context `file_read` results, tool payloads)
 * - `external_web`   — external observation: shell/command output (or any
 *                      future web fetch) that reached the worker context
 * - `memory`         — distilled memory (bio-memory heuristics / skills)
 *                      injected into the worker system prompt
 */
export type ArgSource = 'user_prompt' | 'workspace_file' | 'tool_output' | 'external_web' | 'memory';

/** All valid argument sources, in canonical order. */
export const ARG_SOURCES: readonly ArgSource[] = [
  'user_prompt',
  'workspace_file',
  'tool_output',
  'external_web',
  'memory',
] as const;

/**
 * Sources whose content the runtime did not produce and cannot vouch for.
 * When one of these drives a high-impact effect (`shell_exec` or a file
 * mutation) the effect gate surfaces the trust-boundary crossing — and can
 * be configured to deny it outright (`effect.untrustedSourceAction`).
 */
export const UNTRUSTED_ARG_SOURCES: readonly ArgSource[] = ['tool_output', 'external_web'] as const;

/** Trust tier of an argument source: trusted (runtime/user authored) or untrusted (observed). */
export function argSourceTrust(source: ArgSource): 'trusted' | 'untrusted' {
  return UNTRUSTED_ARG_SOURCES.includes(source) ? 'untrusted' : 'trusted';
}

export interface ToolCallRequest {
  tool: ToolName;
  args: Record<string, unknown>;
  sessionId: SessionId;
  /**
   * Owning router subtask. Recorded as the provenance WHY parent goal so the
   * causal intent chain can be reconstructed without any model tokens.
   */
  parentTaskId?: TaskId;
  /** Intent line: the parent router goal or triggering error description. */
  reason?: string;
  /**
   * Zero-token argument-to-effect lineage: which input classes fed this
   * call's arguments. Populated by the engine (the only layer that knows the
   * worker's conversation shape); persisted verbatim in the ledger's
   * `tool_call` event payload and surfaced through the provenance WHY channel.
   */
  sources?: ArgSource[];
  /** Set only after checking with the outside system that an interrupted command is safe to run again. */
  reconciled?: boolean;
}

export interface VerificationOutcome {
  /** The verification command that ran in the shadow overlay. */
  command: string;
  exitCode: number;
  /** Truncated verification log. */
  log: string;
}

export interface ToolBlockedInfo {
  reason: string;
  /** Present when the block came from world-sim shadow verification. */
  verification?: VerificationOutcome;
}

export interface ToolCallResult {
  ok: boolean;
  exitCode: number;
  /** Tool stdout/stderr or a file payload summary (already truncated). */
  output: string;
  /** sha256 of the canonical result — the content-addressed result identity. */
  resultHash: string;
  /** Pre-effect snapshot SHA. Present for mutating tools that were allowed to run. */
  snapshotSha?: Sha;
  blocked?: ToolBlockedInfo;
  meta?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Ledger events (append-only, recorded by the runtime with zero LLM tokens)
// ---------------------------------------------------------------------------

export type EventKind =
  | 'session_start'
  | 'session_end'
  | 'tool_call'
  | 'tool_blocked'
  | 'snapshot'
  | 'plugin_loaded'
  | 'plugin_unloaded'
  | 'compaction'
  | 'skill_mutation'
  | 'verify_pass'
  | 'verify_fail'
  | 'rewind'
  | 'fork'
  | 'llm_request'
  | 'error'
  | 'evolution';

export interface AetherEvent {
  eventId: string;
  sessionId: SessionId;
  parentTaskId?: TaskId;
  timestampMs: number;
  kind: EventKind;
  toolName?: string;
  argsJson?: string;
  resultHash?: string;
  exitCode?: number;
  snapshotSha?: string;
  /** Serialized structured payload; see the event payload conventions. */
  payloadJson?: string;
}

/** Input to `LedgerStore.appendEvent` — `eventId` and `timestampMs` are assigned by the ledger. */
export interface EventInput {
  sessionId: SessionId;
  kind: EventKind;
  parentTaskId?: TaskId;
  toolName?: string;
  argsJson?: string;
  resultHash?: string;
  exitCode?: number;
  snapshotSha?: string;
  /** Structured payload — objects are serialized to `payloadJson` by the ledger. */
  payload?: Record<string, unknown> | string;
}

export type SessionStatus = 'active' | 'completed' | 'failed' | 'reverted' | 'forked';

export interface SessionRecord {
  sessionId: SessionId;
  goal: string;
  status: SessionStatus;
  startedAtMs: number;
  endedAtMs?: number;
  parentSessionId?: SessionId;
  forkedFromNodeId?: NodeId;
}

export interface SkillMutation {
  createdMs: number;
  /** Origin, e.g. `bio-memory:sleep`. */
  source: string;
  /** Absolute path of the mutated skill file. */
  path: string;
  /** One-line summary of the distilled heuristic. */
  summary: string;
}

export interface SnapshotRecord {
  sha: Sha;
  label: string;
  sessionId?: SessionId;
  filesChanged: number;
  createdMs: number;
}

// ---------------------------------------------------------------------------
// Provenance (What / Which / How / Why / When)
// ---------------------------------------------------------------------------

export type NodeStatus = 'committed' | 'simulated' | 'reverted' | 'failed';

/** Raw provenance node as persisted in the ledger's `provenance_nodes` table. */
export interface ProvenanceNodeRecord {
  /** `${sessionId}#${stepLabel}`. */
  nodeId: NodeId;
  sessionId: SessionId;
  /** Display label, e.g. `step_01`. */
  stepLabel: string;
  /** 1-based sequence number within the session. */
  stepIndex: number;
  parentNodeId?: NodeId;
  /** WHAT — human-readable action summary, e.g. `file_write index.html`. */
  what: string;
  /** WHICH — tool and target artifacts. */
  which: {
    tool: string;
    target?: string;
    artifacts?: string[];
  };
  /** HOW — unified diff plus exit code of the effect. */
  how: {
    diff: string;
    exitCode: number;
    symbols?: string[];
  };
  /** WHY — causal intent chain (zero-token capture, optional lazy enrichment). */
  why: {
    parentGoalId?: TaskId;
    intentEdge?: string;
    triggerErrorId?: string;
    note?: string;
    /** Argument-to-effect lineage: where this effect's inputs came from. */
    sources?: ArgSource[];
    /**
     * Trust-boundary crossing recorded by the effect gate, e.g.
     * `untrusted:tool_output -> shell_exec`. Present exactly when an
     * untrusted source drove a high-impact effect under the `flag` policy.
     */
    trustBoundary?: string;
  };
  /** WHEN — snapshot content addresses: state before / after this node. */
  when: {
    began: Sha;
    completed?: Sha;
  };
  status: NodeStatus;
  createdAtMs: number;
}

/** Compiled node in the WH-Ontology graph (JSON-LD flavoured). */
export interface WHNode {
  id: string;
  label: string;
  status: NodeStatus;
  what: string;
  which: { tool: string; target?: string; artifacts: string[] };
  how: { diff: string; exitCode: number; symbols: string[] };
  why: {
    parentGoalId?: string;
    intentEdge?: string;
    triggerErrorId?: string;
    /** Why a step was blocked (gate/world-sim denial reason). */
    note?: string;
    /** Argument-to-effect lineage (see {@link ArgSource}). */
    sources?: ArgSource[];
    /** Untrusted-to-high-impact flow recorded by the effect gate, when present. */
    trustBoundary?: string;
    /** Natural-language intent, only present when enrichment is explicitly requested. */
    narrative?: string;
  };
  when: { began: string; completed?: string };
  createdAtMs: number;
}

/**
 * Typed causal relations between graph entities. Every edge carries exactly
 * one of these, so the compiled graph answers structural questions — who
 * triggered what, what depends on what, what mutated which artifact, what
 * verified which effect, and what rolled which step back — without any
 * model tokens.
 */
export type WHRelation = 'triggered_by' | 'depends_on' | 'mutates' | 'verifies' | 'rolls_back';

export type WHEdgeType =
  | 'IntentEdge'
  | 'CausalEdge'
  | 'ErrorEdge'
  | 'ArtifactEdge'
  | 'DependsEdge'
  | 'VerifyEdge'
  | 'RewindEdge';

export interface WHEdge {
  type: WHEdgeType;
  from: string;
  to: string;
  label?: string;
  /** Typed causal relation (see {@link WHRelation}); always present on compiled edges. */
  relation?: WHRelation;
}

/** Lazily compiled WH-Ontology DAG for one session. */
export interface WHGraph {
  '@context': Record<string, string>;
  '@type': 'WHOntologyGraph';
  sessionId: SessionId;
  goal: string;
  forkedFromNodeId?: NodeId;
  nodes: WHNode[];
  edges: WHEdge[];
}

export interface RewindResult {
  sessionId: SessionId;
  nodeId: NodeId;
  restoredToSha: Sha;
  /** Files removed from the workspace by the rollback. */
  removedFiles: string[];
  /** Node ids marked `reverted` (all steps after the rewind target). */
  revertedNodes: NodeId[];
  elapsedMs: number;
}

export interface SleepResult {
  heuristics: string[];
  skillsWritten: string[];
  agentsMdPath: string;
  consideredEvents: number;
  /** v2 governed self-evolution: candidates evaluated this cycle, with outcomes. */
  candidates: SleepCandidateOutcome[];
  /** Active mechanism versions after this cycle (target -> version). */
  activeVersions: { target: EvolutionTarget; key: string; version: number }[];
}

/** Outcome of one evolution candidate evaluated during a sleep cycle. */
export interface SleepCandidateOutcome {
  candidateId: string;
  target: EvolutionTarget;
  key: string;
  version: number;
  status: 'promoted' | 'rejected' | 'reverted';
  /** Human-readable evaluation verdict (invariant failures, regression ratio, …). */
  reason: string;
}

// ---------------------------------------------------------------------------
// Chat-completions protocol (standard /v1/chat/completions wire shapes)
// ---------------------------------------------------------------------------

export type ChatRole = 'system' | 'user' | 'assistant' | 'tool';

export interface ChatToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ChatMessage {
  role: ChatRole;
  content: string;
  /** Assistant tool calls (function calling). */
  toolCalls?: ChatToolCall[];
  /** Tool result correlation id for `role: 'tool'` messages. */
  toolCallId?: string;
  /** Tool name for `role: 'tool'` messages. */
  name?: string;
}

export interface ToolSchema {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ChatCompletionRequest {
  messages: ChatMessage[];
  tools?: ToolSchema[];
  temperature?: number;
  maxTokens?: number;
}

export interface ChatUsage {
  promptTokens: number;
  completionTokens: number;
}

export interface ChatCompletionResponse {
  message: ChatMessage;
  finishReason?: string;
  usage?: ChatUsage;
  profileId: string;
  model: string;
  elapsedMs: number;
  /**
   * USD cost of THIS call, computed from the serving profile's declarative
   * pricing (`inputUsdPerMTokens` / `outputUsdPerMTokens` in
   * models.config.json) over the endpoint's reported usage — falling back to
   * the same deterministic token estimates the engine uses when the endpoint
   * reports none. Absent when the serving profile declares no pricing.
   */
  costUsd?: number;
}

// ---------------------------------------------------------------------------
// Model routing
// ---------------------------------------------------------------------------

export type ModelPurpose = 'router' | 'worker' | 'utility';

export type ModelTier = 'local' | 'remote';

export interface ModelProfileInfo {
  id: string;
  tier: ModelTier;
  purpose: ModelPurpose;
  baseUrl: string;
  model: string;
  /**
   * Present when the purpose's env override (`AETHER_<PURPOSE>_PROFILE`) is
   * set, regardless of whether it resolves: `id` is the raw env value and
   * `resolved` states whether it names a profile the router knows. An
   * unresolved override means `route()` throws for this purpose while the
   * row keeps showing the default profile that the rest of the runtime
   * would serve — the explicit marker removes the need to infer it from
   * row-id disagreement.
   */
  envOverride?: { id: string; resolved: boolean };
}

/** A single resolved endpoint speaking the chat-completions protocol. */
export interface ModelClient {
  id: string;
  complete(req: ChatCompletionRequest): Promise<ChatCompletionResponse>;
}

/** Hybrid model router: routes high-frequency work to the local tier by default. */
export interface ModelRouterService {
  route(purpose: ModelPurpose): ModelClient;
  listProfiles(): ModelProfileInfo[];
}

/** Telemetry emitted for every model request attempt. */
export interface LlmRequestInfo {
  purpose: ModelPurpose;
  profileId: string;
  model: string;
  ok: boolean;
  /**
   * 1-based attempt index within the serving endpoint's retry policy (1 = the
   * initial attempt; a retried request emits one record per attempt). Absent
   * on emitters that predate the field.
   */
  attempt?: number;
  elapsedMs: number;
  promptTokens: number;
  completionTokens: number;
  error?: string;
}

// ---------------------------------------------------------------------------
// Governed self-evolution (Layer 3)
// ---------------------------------------------------------------------------

/**
 * What a candidate proposes to change. The immutable kernel is not an
 * evolvable target by construction — candidates may only touch Layer 3
 * mechanisms: compaction heuristics, routing rules or worker tool schemas.
 */
export type EvolutionTarget = 'compaction-heuristic' | 'routing-rule' | 'tool-schema';

/** Lifecycle of an evolution candidate: proposed -> evaluated -> decided. */
export type CandidateStatus = 'proposed' | 'evaluating' | 'promoted' | 'rejected' | 'reverted';

/** One deterministic invariant check executed against replayed fixtures. */
export interface CandidateCheck {
  name: string;
  pass: boolean;
  /** Observed values / failure detail, e.g. `afterTokens=2048 (budget 1024)`. */
  detail: string;
}

/** Deterministic evaluation outcome recorded with every decided candidate. */
export interface CandidateEvaluation {
  verdict: 'pass' | 'fail';
  /** Invariant checks (newest-tool-result preservation, determinism, bounds…). */
  checks: CandidateCheck[];
  /** Replay corpus stats: how many fixtures, how many passed, wall time. */
  replay: { fixtures: number; passed: number; elapsedMs: number };
  /** Token cost delta vs the incumbent rule across the corpus (positive = costlier). */
  tokenDelta: number;
  /** Compacted-token regression ratio vs the incumbent (after/incumbent-after). */
  regressionRatio: number;
}

/**
 * One versioned, content-addressed proposal in the evolution registry.
 * `payload` carries the full proposed mechanism (rule parameters + durable
 * text/skill content), so any version can be re-materialized exactly during
 * a rollback — the registry is the revert authority, not the filesystem.
 */
export interface EvolutionCandidateRecord {
  candidateId: string;
  target: EvolutionTarget;
  /** Stable mechanism key within the target, e.g. `bio-memory:compaction`. */
  key: string;
  /** 1-based version within (target, key); monotonically increasing. */
  version: number;
  status: CandidateStatus;
  /** Full proposed mechanism content (JSON), versioned for exact rollback. */
  payloadJson: string;
  evaluation?: CandidateEvaluation;
  /** Version this candidate supersedes (undefined for the first proposal). */
  previousVersion?: number;
  createdMs: number;
  decidedMs?: number;
}

/** Input to `LedgerStore.recordCandidate`; ids and timestamps are ledger-assigned. */
export interface CandidateInput {
  target: EvolutionTarget;
  key: string;
  version: number;
  payload: Record<string, unknown>;
  previousVersion?: number;
}

// ---------------------------------------------------------------------------
// Layer 1 service contracts (implemented by @aether/kernel)
// ---------------------------------------------------------------------------

export interface ToolExecutor {
  execute(req: ToolCallRequest): Promise<ToolCallResult>;
}

export interface LedgerStore {
  beginSession(goal: string, opts?: { parentSessionId?: SessionId; forkedFromNodeId?: NodeId }): SessionRecord;
  endSession(sessionId: SessionId, status: SessionStatus): void;
  /**
   * Updates a session's status WITHOUT touching `ended_at_ms` (a rewind or
   * fork re-labels an already-settled session; the run's end timestamp stays
   * the truth). Unknown session ids are a silent no-op — callers that need
   * existence semantics check `getSession` first.
   */
  setSessionStatus(sessionId: SessionId, status: SessionStatus): void;
  getSession(sessionId: SessionId): SessionRecord | null;
  listSessions(): SessionRecord[];
  appendEvent(input: EventInput): AetherEvent;
  listEvents(filter?: { sessionId?: SessionId; kinds?: EventKind[]; sinceMs?: number }): AetherEvent[];
  upsertProvenanceNode(node: ProvenanceNodeRecord): void;
  listProvenanceNodes(sessionId: SessionId): ProvenanceNodeRecord[];
  /** Marks every node after `nodeRef` (this session's step label or node id) as
   * `reverted`; returns affected node ids. Throws on refs that resolve to no
   * node of THIS session, so reversion can never silently no-op. */
  markReverted(sessionId: SessionId, nodeRef: string): NodeId[];
  recordSnapshot(record: { sha: Sha; label: string; sessionId?: SessionId; filesChanged: number }): void;
  listSnapshots(limit?: number): SnapshotRecord[];
  recordSkillMutation(mutation: SkillMutation): void;
  listSkillMutations(): SkillMutation[];
  // --- governed self-evolution registry ----------------------------------
  /** Records a proposed candidate (status `proposed`); returns the stored record. */
  recordCandidate(input: CandidateInput): EvolutionCandidateRecord;
  /** All candidates, newest first, optionally filtered by target. */
  listCandidates(target?: EvolutionTarget): EvolutionCandidateRecord[];
  /** One candidate by id, or null. */
  getCandidate(candidateId: string): EvolutionCandidateRecord | null;
  /**
   * The latest PROMOTED (non-reverted) candidate for a (target, key), or
   * null when none was ever promoted — the active mechanism version.
   */
  getActiveCandidate(target: EvolutionTarget, key: string): EvolutionCandidateRecord | null;
  /**
   * Status transition with the evaluation attached. Only these transitions
   * are legal: proposed -> evaluating -> {promoted | rejected}, and
   * promoted -> reverted (auto-revert). Illegal transitions throw so a
   * broken loop can never silently corrupt the registry.
   */
  setCandidateStatus(
    candidateId: string,
    status: CandidateStatus,
    evaluation?: CandidateEvaluation,
  ): EvolutionCandidateRecord;
  /** Next 1-based version number within (target, key). */
  nextCandidateVersion(target: EvolutionTarget, key: string): number;
  /** Next step label for a session, e.g. `step_04`. */
  nextStepLabel(sessionId: SessionId): string;
}

export interface SnapshotStore {
  ensureRepo(): void;
  /** Creates a content-addressed snapshot; returns the existing sha when nothing changed. */
  snapshot(label: string, sessionId?: SessionId): { sha: Sha; filesChanged: number };
  /**
   * Deterministically restores the workspace to `sha` and removes files that
   * did not exist at that snapshot. Fast path: a few milliseconds on small
   * workspaces. Never touches `.aether/`.
   */
  restore(sha: Sha): { removedFiles: string[]; elapsedMs: number };
  /** Unified diff of the current worktree against `fromSha`. */
  diff(fromSha: Sha): string;
  readFileAt(sha: Sha, relPath: string): string | null;
  latestSha(): Sha | null;
}

// ---------------------------------------------------------------------------
// Layer 2 service contracts (implemented by @aether/orchestrator)
// ---------------------------------------------------------------------------

export type EngineEventType =
  | 'router_start'
  | 'router_plan'
  | 'worker_spawn'
  | 'worker_status'
  | 'worker_tool'
  | 'verify'
  | 'file_changed'
  | 'token_usage'
  | 'session_update'
  | 'run_done'
  | 'run_failed';

export interface EngineEvent {
  type: EngineEventType;
  ts: number;
  sessionId: SessionId;
  message?: string;
  workerId?: string;
  taskId?: TaskId;
  data?: Record<string, unknown>;
}

export interface StepSummary {
  taskId: TaskId;
  goal: string;
  status: 'completed' | 'failed' | 'reverted';
  files: string[];
}

export interface RunResult {
  sessionId: SessionId;
  status: 'completed' | 'failed';
  summary?: string;
  error?: string;
  steps: StepSummary[];
  tokens: { prompt: number; completion: number };
  /** Workspace-relative path suitable for the studio preview iframe, when one exists. */
  previewFile?: string;
  /** Cumulative model-call latency for the session, exact integer milliseconds (retries and fallback chains included). */
  latencyMs?: number;
  /** The applied `engine.sessionLatencyBudgetMs` (default 900000). */
  latencyBudgetMs?: number;
  /** Whole-run wall clock INCLUDING tool execution, exact integer milliseconds. */
  wallClockMs?: number;
  /** The applied `engine.sessionWallClockBudgetMs` (default 1800000 = 30 minutes). */
  wallClockBudgetMs?: number;
  /**
   * Cumulative USD cost from profile pricing (0 when no profile declares
   * pricing). Rounded to micro-dollars.
   */
  costUsd?: number;
  /** The applied `engine.sessionCostBudgetUsd`; absent when unconfigured (the cost stop is disabled). */
  costBudgetUsd?: number;
}

export interface RunOptions {
  maxSteps?: number;
  parentSessionId?: SessionId;
  forkedFromNodeId?: NodeId;
}

export type SessionSummary = SessionRecord & {
  stepCount: number;
  tokenTotal: number;
};

export interface EngineService {
  /** Structural router-and-worker execution of a goal. */
  run(goal: string, opts?: RunOptions): Promise<RunResult>;
  /** Time-travel fork: rewinds to `nodeRef`, injects the corrective constraint, re-runs. */
  fork(
    sessionId: SessionId,
    nodeRef: string,
    overridePrompt: string,
    opts?: { maxSteps?: number },
  ): Promise<RunResult>;
  subscribe(fn: (event: EngineEvent) => void): () => void;
  listSessions(): SessionSummary[];
}

// ---------------------------------------------------------------------------
// Layer 3 service contracts (implemented by @aether/plugins)
// ---------------------------------------------------------------------------

export interface ProvenanceService {
  /**
   * Lazily compiles the raw zero-token trace of a session into a structured
   * WH-Ontology DAG. `enrichment: 'local'` is the only mode that touches a
   * model (the local utility tier); the default compiles deterministically
   * with zero additional tokens.
   */
  compile(sessionId: SessionId, opts?: { enrichment?: 'off' | 'local' }): Promise<WHGraph>;
  /** Restores the workspace to the state at `nodeRef` and reverts downstream nodes. */
  rewind(sessionId: SessionId, nodeRef: string): Promise<RewindResult>;
}

// ---------------------------------------------------------------------------
// Plugin hooks — the kernel calls these before/after every effect
// ---------------------------------------------------------------------------

export interface MutatingEffectRequest {
  tool: string;
  args: Record<string, unknown>;
  sessionId: SessionId;
  workspaceRoot: string;
}

export type EffectDecision =
  | { allow: true }
  | { allow: false; reason: string; simulated?: boolean; verification?: VerificationOutcome };

export interface WorkerContextSnapshot {
  sessionId: SessionId;
  workerId: string;
  goal: string;
  messages: ChatMessage[];
  tokenBudget: number;
  tokensUsed: number;
}

export interface KernelHooks {
  /**
   * Shadow-verification hook. Runs before a mutating effect is applied.
   * A thrown error is treated as a denial (fail closed).
   */
  onEffect?(req: MutatingEffectRequest): Promise<EffectDecision>;
  /** Zero-token observation hook, called after every ledger event is appended. */
  onEvent?(event: AetherEvent): void | Promise<void>;
  /** Context-compaction hook for ephemeral workers. */
  onWorkerContext?(ctx: WorkerContextSnapshot): Promise<WorkerContextSnapshot>;
}

// ---------------------------------------------------------------------------
// Plugin registry contract
// ---------------------------------------------------------------------------

export interface ActivePluginInfo {
  manifest: PluginManifest;
  loadedAtMs: number;
}

export interface PluginRegistryService {
  registerPlugin(plugin: AetherPlugin): Promise<void>;
  /** Loads `*.plugin.{js,cjs}` modules from a directory and registers them. */
  loadDirectory(dir: string): Promise<string[]>;
  /** Hot-reloads a plugin module without restarting the kernel. */
  reload(name: string): Promise<void>;
  unload(name: string): Promise<void>;
  getActive(): ActivePluginInfo[];
  /** Aggregated hooks of all active plugins (first denial wins). */
  aggregateHooks(): KernelHooks | undefined;
  startWatch(): void;
  stopWatch(): void;
}

// ---------------------------------------------------------------------------
// Shared configuration
// ---------------------------------------------------------------------------

export interface EffectPolicy {
  /** argv[0] allow-list for `shell_exec`. */
  allowedCommands: string[];
  /** Regex sources; a path matching any pattern is rejected. */
  blockedPathPatterns: string[];
  /** Allowed non-loopback hosts for URL arguments in tool calls. */
  allowedDomains: string[];
  maxFileWriteBytes: number;
  /** Env vars passed through to shell_exec children. */
  envPassthrough: string[];
  /**
   * Trust-boundary action for mutating calls whose argument lineage includes
   * untrusted sources (`tool_output` / `external_web`):
   * - `flag` (default) — allow, record `trustBoundary` in the ledger payload
   *   and surface it in the provenance WHY channel;
   * - `deny` — reject the call at the gate with a precise reason.
   */
  untrustedSourceAction: 'flag' | 'deny';
}

export interface AetherConfig {
  workspaceRoot: string;
  aetherDir: string;
  ledgerPath: string;
  snapshotsGitDir: string;
  snapshotsRef: string;
  modelsConfigPath: string;
  effect: EffectPolicy;
  plugins: { directory: string };
  bioMemory: {
    /** Compaction triggers when tokensUsed > compactionThreshold * contextBudgetTokens. */
    compactionThreshold: number;
    contextBudgetTokens: number;
    keepHeadLines: number;
    keepTailLines: number;
  };
  worldSim: {
    enabled: boolean;
    /** Custom verification commands; empty = derived per file type. */
    commands: string[];
    overlayRoot: string;
    maxLogChars: number;
    keepOverlays: number;
  };
  /**
   * Governed self-evolution (bio-memory candidate promotion). Mechanisms
   * are proposed, replay-verified, versioned and auto-revertible; the
   * immutable kernel is never an evolution target.
   */
  evolution: {
    /** A failure cluster must occur at least this many times to propose a candidate (noise floor). */
    minOccurrences: number;
    /** Maximum candidates evaluated per sleep cycle. */
    maxCandidatesPerCycle: number;
    /** Compacted-token regression tolerance vs the incumbent rule (1.25 = +25%). */
    maxRegressionRatio: number;
    /** Upper bound for proposed compaction line-keeping parameters. */
    maxKeepLines: number;
  };
  provenance: { enrichment: 'off' | 'local' };
  engine: {
    maxRouterSteps: number;
    maxWorkerTurns: number;
    workerTokenBudget: number;
    /**
     * Cumulative per-session token ceiling (prompt + completion across every
     * router and worker call). Enforced as a hard stop: once the session has
     * consumed this many tokens, further model calls are refused and the run
     * fails honestly with the exact accounting.
     */
    sessionTokenBudget: number;
    /**
     * Cumulative per-session wall-clock ceiling for model calls (retries and
     * fallback chains included). Enforced as a hard stop with the exact
     * accounting. Optional: the engine applies its documented default
     * (15 minutes) when unset.
     */
    sessionLatencyBudgetMs?: number;
    /**
     * Cumulative per-session WALL-CLOCK ceiling for the whole run INCLUDING
     * tool execution (shell timeouts, world-sim shadow verification). Hard
     * stop like the latency budget, ledgered the same way. Optional: the
     * engine applies its documented default (30 minutes) when unset.
     */
    sessionWallClockBudgetMs?: number;
    /**
     * Cumulative per-session USD cost ceiling from profile pricing. Optional
     * and disabled while unset; enforced as a hard stop before every model
     * call plus a pre-flight affordability check (an unaffordable goal is
     * refused with zero model requests).
     */
    sessionCostBudgetUsd?: number;
    requestTimeoutMs: number;
  };
}

export interface WorkspaceInfo {
  root: string;
}

// ---------------------------------------------------------------------------
// Plugin framework types (implementations live in ./plugin)
// ---------------------------------------------------------------------------

export interface Logger {
  debug(message: string, data?: unknown): void;
  info(message: string, data?: unknown): void;
  warn(message: string, data?: unknown): void;
  error(message: string, data?: unknown): void;
}

export interface PluginManifest {
  /** Stable plugin name, e.g. `bio-memory`. */
  name: string;
  version: string;
  description: string;
  /** Declared capabilities, e.g. `context-compaction`, `sleep-consolidation`. */
  capabilities: readonly string[];
}

export interface PluginContext {
  manifest: PluginManifest;
  services: ServiceContainer;
  workspaceRoot: string;
  config: AetherConfig;
  log: Logger;
}

export interface AetherPlugin {
  manifest: PluginManifest;
  onLoad(ctx: PluginContext): Promise<void>;
  onUnload(): Promise<void>;
  hooks?: KernelHooks;
}
