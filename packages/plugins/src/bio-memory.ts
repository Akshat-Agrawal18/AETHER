/**
 * AETHER bio-memory — biological working memory for ephemeral workers, and
 * the governed self-evolution proposer.
 *
 * Three instincts live in this module:
 *
 * 1. Context compaction (`onWorkerContext`): when a worker burns past a
 *    fraction of its token budget, oversized tool results are folded into
 *    structured head/tail summaries in place (semantics shared with the
 *    world-sim evaluator via `./compaction`, so evaluation is an exact
 *    replay). The active line-keeping rule may be a PROMOTED evolution
 *    candidate (`<aetherDir>/evolution/rules.json`), not just config. Each
 *    first compaction per worker records a bounded replay fixture in the
 *    ledger — the falsification corpus.
 * 2. Sleep consolidation (`runSleepConsolidation`): failures are clustered
 *    and distilled into versioned evolution CANDIDATES. Nothing durable is
 *    written until the candidate passes world-sim's deterministic
 *    replay/verifier checks; promoted candidates are versioned in the
 *    ledger registry and auto-revert to the last known-good version the
 *    moment re-evaluation regresses.
 * 3. Mechanism vs. state separation: durable mechanisms (AGENTS.md,
 *    skills, evolution rules) are only ever written through promoted
 *    candidates; raw episodic failure events can never corrupt them — a
 *    noisy session produces candidates that fail evaluation and are
 *    rejected with the reason recorded.
 *
 * A reachable utility endpoint may refine heuristic wording; an
 * unreachable one never blocks sleep.
 */

import {
  Services,
  SYSTEM_LEDGER_SESSION_ID,
  createLogger,
  definePlugin,
  errorMessage,
  estimateTokens,
  sha256Hex,
  truncateTail,
  type AetherConfig,
  type AetherEvent,
  type AetherPlugin,
  type ChatMessage,
  type EvolutionCandidateRecord,
  type LedgerStore,
  type ModelRouterService,
  type PluginContext,
  type SkillMutation,
  type SleepCandidateOutcome,
  type SleepResult,
  type WorkerContextSnapshot,
} from '@aether/plugin-sdk';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { MODEL_CALL_TIMEOUT_MS, oneLine, parseJsonArray, truncateLine, withTimeout } from './model-utils';
import {
  boundFixture,
  compactMessages,
  estimateTokensOf,
  type CompactionFixture,
  type CompactionRule,
} from './compaction';
import { evaluateCompactionCandidate, evaluateHeuristicCandidate } from './world-sim';

/** Deterministic remediation hints per tool. */
const SUGGESTIONS: Record<string, string> = {
  file_write: 'write smaller files or check the path',
  file_patch: 'verify the search string exists first via file_read',
  shell_exec: 'check the command allow-list and arguments',
};
const DEFAULT_SUGGESTION = 'verify preconditions before retrying';

const log = createLogger('bio-memory');

/** Registry keys of the two mechanisms bio-memory evolves. */
const TEXT_KEY = 'bio-memory:agents-md';
const RULE_KEY = 'bio-memory:compaction';

/** Hard caps for the durable heuristic text (bounded evolution). */
const MAX_HEURISTIC_LINES = 64;
const MAX_HEURISTIC_LINE_CHARS = 200;
/** Upper bound on replay fixtures considered per evaluation (newest first). */
const MAX_FIXTURES_PER_EVALUATION = 128;

interface FailureCluster {
  tool: string;
  /** First line of the failure output (empty output degrades to `error`). */
  signature: string;
  count: number;
  /** Deterministic remediation hint; always kept, even under model refinement. */
  suggestion: string;
  title: string;
  trigger: string;
  heuristic: string;
}

// ---------------------------------------------------------------------------
// Plugin: context compaction (with promoted-rule override + fixture capture)
// ---------------------------------------------------------------------------

/** Upper bound on the fixture-idempotency set: unbounded per-worker keys would grow forever in a long-lived studio. */
const MAX_TRACKED_FIXTURE_KEYS = 4096;

export function createBioMemoryPlugin(): AetherPlugin {
  let ctx: PluginContext | undefined;
  /** (sessionId, workerId) pairs whose compaction fixture is already recorded. */
  const fixtureRecorded = new Set<string>();
  const trackFixtureKey = (key: string): boolean => {
    // Idempotency guard per worker; worker ids are random, so a coarse cap
    // with clear-on-overflow can never alias a live worker's key in practice.
    // Returns true when the key was ALREADY tracked (and records it otherwise).
    if (fixtureRecorded.size >= MAX_TRACKED_FIXTURE_KEYS) fixtureRecorded.clear();
    const alreadyTracked = fixtureRecorded.has(key);
    if (!alreadyTracked) fixtureRecorded.add(key);
    return alreadyTracked;
  };
  return definePlugin({
    manifest: {
      name: 'bio-memory',
      version: '0.2.0',
      description:
        'Biological working memory: compacts oversized worker context windows in place (rule optionally evolved through governed candidates), records replay fixtures, and distills failure heuristics through regression-gated, versioned, auto-revertible candidates during sleep consolidation.',
      capabilities: ['context-compaction', 'sleep-consolidation', 'self-evolution'],
    },
    onLoad: (pluginCtx) => {
      ctx = pluginCtx;
      fixtureRecorded.clear();
    },
    onUnload: () => {
      ctx = undefined;
      fixtureRecorded.clear();
    },
    hooks: {
      onWorkerContext: async (snapshot) => compactWorkerContext(ctx, snapshot, trackFixtureKey),
    },
  });
}

async function compactWorkerContext(
  ctx: PluginContext | undefined,
  snapshot: WorkerContextSnapshot,
  /** Returns true when the key was already tracked; records it otherwise. */
  trackFixtureKey: (key: string) => boolean,
): Promise<WorkerContextSnapshot> {
  if (!ctx) return snapshot;
  const { compactionThreshold } = ctx.config.bioMemory;
  if (snapshot.tokensUsed <= compactionThreshold * snapshot.tokenBudget) return snapshot;

  // The active rule: a promoted evolution candidate overrides the config
  // baseline — this is the mechanism a candidate actually changes at runtime.
  const rule = readActiveRule(ctx.config);

  const messages = compactMessages(snapshot.messages, rule);

  const afterTokens = estimateTokensOf(messages);

  const ledger = ctx.services.tryResolve(Services.Ledger);
  if (ledger) {
    const fixtureKey = `${snapshot.sessionId}:${snapshot.workerId}`;
    const recordFixture = !trackFixtureKey(fixtureKey);
    ledger.appendEvent({
      sessionId: snapshot.sessionId,
      kind: 'compaction',
      payload: {
        workerId: snapshot.workerId,
        beforeTokens: snapshot.tokensUsed,
        afterTokens,
        budget: snapshot.tokenBudget,
        rule,
        ...(recordFixture
          ? { fixture: boundFixture(snapshot.messages, snapshot.tokenBudget, snapshot.tokensUsed, rule) }
          : {}),
      },
    });
  }
  return { ...snapshot, messages, tokensUsed: afterTokens };
}

// ---------------------------------------------------------------------------
// Evolution rules file (the durable mechanism a candidate promotes)
// ---------------------------------------------------------------------------

interface RulesFile {
  target: 'compaction-heuristic';
  key: string;
  version: number;
  candidateId: string;
  rule: CompactionRule;
}

function rulesFilePath(config: AetherConfig): string {
  return path.join(config.aetherDir, 'evolution', 'rules.json');
}

/** The active compaction rule: promoted candidate, else the config baseline. */
function readActiveRule(config: AetherConfig): CompactionRule {
  const fallback: CompactionRule = {
    keepHeadLines: config.bioMemory.keepHeadLines,
    keepTailLines: config.bioMemory.keepTailLines,
  };
  let raw: string;
  try {
    raw = fs.readFileSync(rulesFilePath(config), 'utf8');
  } catch {
    return fallback; // absent rules: the config baseline governs
  }
  try {
    const parsed = JSON.parse(raw) as Partial<RulesFile>;
    if (
      parsed.target === 'compaction-heuristic' &&
      parsed.key === RULE_KEY &&
      typeof parsed.candidateId === 'string' &&
      typeof parsed.version === 'number' &&
      typeof parsed.rule?.keepHeadLines === 'number' &&
      typeof parsed.rule?.keepTailLines === 'number'
    ) {
      return { keepHeadLines: parsed.rule.keepHeadLines, keepTailLines: parsed.rule.keepTailLines };
    }
    log.warn(`evolution rules.json is malformed — the config baseline governs: ${truncateTail(raw, 200)}`);
  } catch (error) {
    log.warn(`evolution rules.json is not valid JSON — the config baseline governs: ${errorMessage(error)}`);
  }
  return fallback;
}

function writeRulesFile(config: AetherConfig, rules: RulesFile): void {
  const file = rulesFilePath(config);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(rules, null, 2)}\n`, 'utf8');
}

function removeRulesFile(config: AetherConfig): void {
  try {
    fs.rmSync(rulesFilePath(config), { force: true });
  } catch {
    // Absent rules are already the baseline.
  }
}

// ---------------------------------------------------------------------------
// Replay corpus
// ---------------------------------------------------------------------------

function isChatMessage(value: unknown): value is ChatMessage {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<ChatMessage>;
  return typeof candidate.role === 'string' && typeof candidate.content === 'string';
}

/** Newest-first bounded replay corpus parsed from `compaction` ledger events. */
function loadCompactionFixtures(ledger: LedgerStore, cap = MAX_FIXTURES_PER_EVALUATION): CompactionFixture[] {
  const fixtures: CompactionFixture[] = [];
  const events = ledger.listEvents({ kinds: ['compaction'] });
  for (let i = events.length - 1; i >= 0 && fixtures.length < cap; i--) {
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(events[i].payloadJson ?? '{}') as Record<string, unknown>;
    } catch {
      continue;
    }
    const fixture = payload.fixture;
    if (typeof fixture !== 'object' || fixture === null) continue;
    const candidate = fixture as Record<string, unknown>;
    if (!Array.isArray(candidate.messages) || !candidate.messages.every(isChatMessage)) continue;
    if (typeof candidate.tokenBudget !== 'number' || typeof candidate.tokensUsed !== 'number') continue;
    const rule = candidate.rule as { keepHeadLines?: unknown; keepTailLines?: unknown } | undefined;
    fixtures.push({
      messages: candidate.messages as ChatMessage[],
      tokenBudget: candidate.tokenBudget,
      tokensUsed: candidate.tokensUsed,
      rule: {
        keepHeadLines: typeof rule?.keepHeadLines === 'number' ? rule.keepHeadLines : 12,
        keepTailLines: typeof rule?.keepTailLines === 'number' ? rule.keepTailLines : 12,
      },
    });
  }
  return fixtures;
}

// ---------------------------------------------------------------------------
// Sleep consolidation (governed self-evolution)
// ---------------------------------------------------------------------------

/**
 * Distills the ledger's failure signal into durable heuristics THROUGH the
 * candidate registry: cluster -> propose -> world-sim deterministic
 * evaluation -> promote (versioned, revertible) or reject (reason recorded).
 * The active compaction rule is re-evaluated first and auto-reverts to the
 * last known-good version when fresh fixtures expose a regression.
 */
export async function runSleepConsolidation(options: {
  ledger: LedgerStore;
  models: ModelRouterService;
  workspaceRoot: string;
  config: AetherConfig;
}): Promise<SleepResult> {
  const { ledger, models, workspaceRoot, config } = options;
  const candidates: SleepCandidateOutcome[] = [];

  // --- 0) Auto-revert: re-falsify the active compaction rule -----------------
  const activeRuleCandidate = ledger.getActiveCandidate('compaction-heuristic', RULE_KEY);
  if (activeRuleCandidate) {
    const revert = await maybeAutoRevertRule(ledger, config, activeRuleCandidate);
    if (revert) candidates.push(revert);
  }

  // --- 1) Cluster the failure signal (episodic state, never written raw) -----
  const failureEvents = ledger
    .listEvents({ kinds: ['tool_call', 'tool_blocked', 'error'] })
    .filter((event) => event.exitCode !== 0);
  const consideredEvents = failureEvents.length;

  const clusters = clusterFailures(failureEvents, config.evolution.minOccurrences);
  // Deterministic-derivation replay: re-derive the clustering from the same
  // events and byte-compare — a falsifiable stability check, zero tokens.
  const derivationStable = JSON.stringify(clusterFailures(failureEvents, config.evolution.minOccurrences)) === JSON.stringify(clusters);
  const top = clusters.slice(0, config.evolution.maxCandidatesPerCycle);

  if (top.length > 0) await refineWithModel(top, models, config, ledger);
  const heuristics = top.map((cluster) => cluster.heuristic);

  // --- 2) Text mechanism candidate (AGENTS.md + skills) ----------------------
  const agentsMdPath = path.join(workspaceRoot, '.aether', 'AGENTS.md');
  const incumbentLines = readAgentsMdLines(agentsMdPath);
  const fresh = heuristics.filter((line) => !incumbentLines.has(`- ${line}`));
  let skillsWritten: string[] = [];
  if (fresh.length > 0 && derivationStable) {
    const outcome = proposeTextCandidate(ledger, config, fresh, incumbentLines, top, agentsMdPath);
    candidates.push(outcome.outcome);
    if (outcome.promoted) {
      // Skills are secondary, idempotent materializations (unchanged files are
      // skipped): a mid-write failure here is logged and retried by the next
      // sleep cycle — it must never crash the cycle or revert the promoted
      // text mechanism (AGENTS.md already carries the heuristics).
      try {
        skillsWritten = writeSkillFiles(ledger, workspaceRoot, top);
      } catch (error) {
        log.warn(`skill materialization failed (the next sleep retries idempotently): ${errorMessage(error)}`);
      }
    }
  } else if (fresh.length > 0 && !derivationStable) {
    // Unstable derivation is a broken runtime invariant: record nothing.
    candidates.push({
      candidateId: '(not recorded)',
      target: 'compaction-heuristic',
      key: TEXT_KEY,
      version: 0,
      status: 'rejected',
      reason: 'deterministic-derivation replay diverged — no candidate recorded',
    });
  }

  // --- 3) Compaction-rule candidate (numeric mechanism, replay-gated) --------
  const ruleOutcome = await proposeCompactionRuleCandidate(ledger, config);
  if (ruleOutcome) candidates.push(ruleOutcome);

  // --- 4) Result --------------------------------------------------------------
  // Re-query the registry AFTER the cycle: a revert above may have restored
  // an earlier promoted version as the active mechanism.
  const finalRuleActive = ledger.getActiveCandidate('compaction-heuristic', RULE_KEY);
  const finalTextActive = ledger.getActiveCandidate('compaction-heuristic', TEXT_KEY);
  const activeVersions = [
    ...(finalRuleActive
      ? [{ target: finalRuleActive.target, key: finalRuleActive.key, version: finalRuleActive.version }]
      : []),
    ...(finalTextActive
      ? [{ target: finalTextActive.target, key: finalTextActive.key, version: finalTextActive.version }]
      : []),
  ];
  return { heuristics, skillsWritten, agentsMdPath, consideredEvents, candidates, activeVersions };
}

// --- clustering -----------------------------------------------------------------

function clusterFailures(failureEvents: AetherEvent[], minOccurrences: number): FailureCluster[] {
  const clusters: FailureCluster[] = [];
  const clusterIndex = new Map<string, number>();
  for (const event of failureEvents) {
    const tool = event.toolName ?? 'error';
    const signature = firstLineOfOutput(event) || 'error';
    const key = `${tool}:${signature}`;
    const existing = clusterIndex.get(key);
    if (existing === undefined) {
      const suggestion = SUGGESTIONS[tool] ?? DEFAULT_SUGGESTION;
      clusters.push({
        tool,
        signature,
        count: 1,
        suggestion,
        title: truncateLine(`${tool} failure: ${signature}`, 80),
        trigger: signature,
        heuristic: `When using ${tool}, ${signature} — prefer ${suggestion}`,
      });
      clusterIndex.set(key, clusters.length - 1);
    } else {
      clusters[existing].count += 1;
    }
  }
  // Noise floor: a cluster must repeat before it can drive evolution.
  const significant = clusters.filter((cluster) => cluster.count >= minOccurrences);
  // Stable sort: equal frequencies keep first-seen order.
  significant.sort((a, b) => b.count - a.count);
  return significant;
}

/** First line of the event's recorded output; `reason` covers blocked tools. */
function firstLineOfOutput(event: AetherEvent): string {
  let output = '';
  try {
    const payload = event.payloadJson ? (JSON.parse(event.payloadJson) as Record<string, unknown>) : {};
    for (const key of ['output', 'error', 'reason']) {
      const value = payload[key];
      if (typeof value === 'string' && value.length > 0) {
        output = value;
        break;
      }
    }
  } catch {
    // Malformed payloads carry no failure signature.
  }
  const firstLine = output.split('\n')[0] ?? '';
  return firstLine.trim();
}

// --- text candidate ---------------------------------------------------------------

function readAgentsMdLines(agentsMdPath: string): Set<string> {
  const lines = new Set<string>();
  try {
    for (const line of fs.readFileSync(agentsMdPath, 'utf8').split('\n')) lines.add(line);
  } catch {
    // Absent AGENTS.md: empty incumbent.
  }
  return lines;
}

function proposeTextCandidate(
  ledger: LedgerStore,
  config: AetherConfig,
  fresh: string[],
  incumbentLines: Set<string>,
  clusters: FailureCluster[],
  agentsMdPath: string,
): { outcome: SleepCandidateOutcome; promoted: boolean } {
  const version = ledger.nextCandidateVersion('compaction-heuristic', TEXT_KEY);
  const incumbentContent = [...incumbentLines].filter((line) => line.startsWith('- ')).join('\n');
  const freshLines = fresh.map((line) => `- ${line}`);
  // The MECHANISM the candidate proposes is the FULL materialized content
  // (incumbent heuristics + the fresh delta), not the delta alone: the
  // evaluator's append-only check must verify the incumbent survives in the
  // mechanism, and its bounds check must cap the CUMULATIVE size of AGENTS.md,
  // not just one cycle's additions. Evaluating only the delta made
  // append-only unsatisfiable by construction after the first promotion (the
  // delta is filtered to exclude incumbent lines) and froze the durable text
  // mechanism forever.
  const mergedLines =
    incumbentContent.length > 0 ? [...incumbentContent.split('\n').filter((line) => line.length > 0), ...freshLines] : freshLines;
  const mergedContent = mergedLines.join('\n');
  const payload = {
    lines: freshLines,
    // Full proposed mechanism content — the exact re-materialization source
    // for a future rollback of this version.
    content: mergedContent,
    skills: clusters
      .filter((cluster) => fresh.includes(cluster.heuristic))
      .map((cluster) => ({
        slug: `${kebabCase(cluster.tool)}-${sha256Hex(`${cluster.tool}:${cluster.signature}`).slice(0, 8)}`,
        title: cluster.title,
        trigger: cluster.trigger,
        heuristic: cluster.heuristic,
        suggestion: cluster.suggestion,
      })),
  };
  const record = ledger.recordCandidate({
    target: 'compaction-heuristic',
    key: TEXT_KEY,
    version,
    payload,
    previousVersion: version > 1 ? version - 1 : undefined,
  });
  ledger.setCandidateStatus(record.candidateId, 'evaluating');
  const evaluation = evaluateHeuristicCandidate({
    derivedContent: mergedContent,
    incumbentContent,
    maxLines: MAX_HEURISTIC_LINES,
    maxLineLength: MAX_HEURISTIC_LINE_CHARS,
  });
  if (evaluation.verdict === 'pass') {
    // Registry-first (the registry is the revert authority), then materialize.
    // A materialization failure (read-only fs, mid-write crash, …) must not
    // leave a PROMOTED-but-unmaterialized candidate: the candidate is
    // reverted (legal promoted -> reverted transition) and the durable text
    // stays byte-identical to the incumbent.
    ledger.setCandidateStatus(record.candidateId, 'promoted', evaluation);
    try {
      appendAgentsMd(agentsMdPath, fresh);
    } catch (error) {
      const reason = `materialization failed, candidate reverted and the durable text is unchanged: ${errorMessage(error)}`;
      log.error(`AGENTS.md materialization failed for candidate ${record.candidateId}: ${errorMessage(error)}`);
      try {
        ledger.setCandidateStatus(record.candidateId, 'reverted', evaluation);
      } catch (revertError) {
        log.error(`failed to revert candidate ${record.candidateId} after a materialization failure`, revertError);
      }
      return { promoted: false, outcome: { candidateId: record.candidateId, target: record.target, key: record.key, version, status: 'reverted', reason } };
    }
    return {
      promoted: true,
      outcome: {
        candidateId: record.candidateId,
        target: record.target,
        key: record.key,
        version,
        status: 'promoted',
        reason: `${freshLines.length} new heuristic line(s) passed deterministic checks (append-only, bounded at ${mergedLines.length}/${MAX_HEURISTIC_LINES} cumulative lines, duplicate-free)`,
      },
    };
  }
  ledger.setCandidateStatus(record.candidateId, 'rejected', evaluation);
  return {
    promoted: false,
    outcome: {
      candidateId: record.candidateId,
      target: record.target,
      key: record.key,
      version,
      status: 'rejected',
      reason: failedChecksOf(evaluation),
    },
  };
}

function appendAgentsMd(agentsMdPath: string, heuristics: string[]): void {
  const aetherDir = path.dirname(agentsMdPath);
  fs.mkdirSync(aetherDir, { recursive: true });
  if (!fs.existsSync(agentsMdPath)) {
    fs.writeFileSync(agentsMdPath, '# AETHER distilled heuristics\n', 'utf8');
  }
  const section = `\n## Distilled heuristics (${new Date().toISOString()})\n\n${heuristics
    .map((line) => `- ${line}`)
    .join('\n')}\n`;
  fs.appendFileSync(agentsMdPath, section, 'utf8');
}

function writeSkillFiles(ledger: LedgerStore, workspaceRoot: string, clusters: FailureCluster[]): string[] {
  // Zero clusters write nothing — not even the skills directory.
  if (clusters.length === 0) return [];
  const skillsDir = path.join(workspaceRoot, '.aether', 'skills');
  fs.mkdirSync(skillsDir, { recursive: true });
  const written: string[] = [];
  for (const cluster of clusters) {
    const slug = `${kebabCase(cluster.tool)}-${sha256Hex(`${cluster.tool}:${cluster.signature}`).slice(0, 8)}`;
    const skillPath = path.join(skillsDir, `${slug}.md`);
    const content = `---\nname: ${cluster.title}\ntrigger: ${cluster.trigger}\nsource: aether sleep\n---\n\n${cluster.heuristic}\n\nRemediation: ${cluster.suggestion}\n`;
    if (fs.existsSync(skillPath) && fs.readFileSync(skillPath, 'utf8') === content) {
      continue; // idempotent: an unchanged skill file is not rewritten
    }
    fs.writeFileSync(skillPath, content, 'utf8');
    const mutation: SkillMutation = {
      createdMs: Date.now(),
      source: 'bio-memory:sleep',
      path: skillPath,
      summary: truncateTail(cluster.heuristic, 200),
    };
    ledger.recordSkillMutation(mutation);
    written.push(skillPath);
  }
  return written;
}

// --- compaction-rule candidate ------------------------------------------------------

/**
 * Proposes a bounded numeric rule change when the failure signal matches the
 * over-compaction failure mode (`file_patch`/`file_write` "not found" after a
 * compacted context): keep more tail lines so the content the worker needs
 * survives. The candidate is replay-gated over the recorded fixture corpus —
 * no corpus, no promotion.
 */
async function proposeCompactionRuleCandidate(
  ledger: LedgerStore,
  config: AetherConfig,
): Promise<SleepCandidateOutcome | null> {
  const failureEvents = ledger
    .listEvents({ kinds: ['tool_call', 'tool_blocked'] })
    .filter((event) => (event.exitCode ?? 0) !== 0);
  const overCompacted = failureEvents.some((event) => {
    const tool = event.toolName ?? '';
    if (tool !== 'file_patch' && tool !== 'file_write') return false;
    return /not found|no such|missing|absent/i.test(firstLineOfOutput(event));
  });
  if (!overCompacted) return null;

  const baseline: CompactionRule = {
    keepHeadLines: config.bioMemory.keepHeadLines,
    keepTailLines: config.bioMemory.keepTailLines,
  };
  const active = ledger.getActiveCandidate('compaction-heuristic', RULE_KEY);
  const activeRule = active ? parseRulePayload(active.payloadJson, baseline) : baseline;
  const proposed: CompactionRule = {
    keepHeadLines: activeRule.keepHeadLines,
    keepTailLines: Math.min(activeRule.keepTailLines + 4, config.evolution.maxKeepLines),
  };
  if (proposed.keepTailLines === activeRule.keepTailLines) {
    return null; // already at the ceiling: nothing left to propose
  }

  const version = ledger.nextCandidateVersion('compaction-heuristic', RULE_KEY);
  const record = ledger.recordCandidate({
    target: 'compaction-heuristic',
    key: RULE_KEY,
    version,
    payload: { rule: proposed, motivation: 'file_patch/file_write not-found failures after compaction' },
    previousVersion: active ? active.version : undefined,
  });
  ledger.setCandidateStatus(record.candidateId, 'evaluating');
  const fixtures = loadCompactionFixtures(ledger);
  const evaluation = evaluateCompactionCandidate({
    candidate: proposed,
    incumbent: baseline,
    fixtures,
    maxKeepLines: config.evolution.maxKeepLines,
    maxRegressionRatio: config.evolution.maxRegressionRatio,
  });
  if (evaluation.verdict === 'pass') {
    ledger.setCandidateStatus(record.candidateId, 'promoted', evaluation);
    try {
      writeRulesFile(config, {
        target: 'compaction-heuristic',
        key: RULE_KEY,
        version,
        candidateId: record.candidateId,
        rule: proposed,
      });
    } catch (error) {
      // Same governance rule as the text mechanism: a promoted rule that
      // could not be materialized is reverted — the config baseline keeps
      // governing, never a half-applied evolution.
      const reason = `materialization failed, candidate reverted and the config baseline governs: ${errorMessage(error)}`;
      log.error(`rules.json materialization failed for candidate ${record.candidateId}: ${errorMessage(error)}`);
      try {
        ledger.setCandidateStatus(record.candidateId, 'reverted', evaluation);
      } catch (revertError) {
        log.error(`failed to revert candidate ${record.candidateId} after a materialization failure`, revertError);
      }
      return {
        candidateId: record.candidateId,
        target: record.target,
        key: record.key,
        version,
        status: 'reverted',
        reason,
      };
    }
    return {
      candidateId: record.candidateId,
      target: record.target,
      key: record.key,
      version,
      status: 'promoted',
      reason: `keepTailLines ${activeRule.keepTailLines} -> ${proposed.keepTailLines} passed replay over ${fixtures.length} fixture(s) (ratio ${evaluation.regressionRatio})`,
    };
  }
  ledger.setCandidateStatus(record.candidateId, 'rejected', evaluation);
  return {
    candidateId: record.candidateId,
    target: record.target,
    key: record.key,
    version,
    status: 'rejected',
    reason: failedChecksOf(evaluation),
  };
}

// --- auto-revert ----------------------------------------------------------------------

/**
 * Re-falsifies the promoted compaction rule against the FULL fixture corpus
 * (including fixtures recorded under the promoted rule itself). Any invariant
 * failure or regression beyond tolerance reverts to the previous version —
 * or to the config baseline when there is no previous promoted version. The
 * rules file and the ledger registry are updated atomically in sequence.
 */
async function maybeAutoRevertRule(
  ledger: LedgerStore,
  config: AetherConfig,
  active: EvolutionCandidateRecord,
): Promise<SleepCandidateOutcome | null> {
  const baseline: CompactionRule = {
    keepHeadLines: config.bioMemory.keepHeadLines,
    keepTailLines: config.bioMemory.keepTailLines,
  };
  const payload = safeParseRecord(active.payloadJson);
  const rule = parseRuleOf(payload, baseline);
  const fixtures = loadCompactionFixtures(ledger);
  const evaluation = evaluateCompactionCandidate({
    candidate: rule,
    incumbent: baseline,
    fixtures,
    maxKeepLines: config.evolution.maxKeepLines,
    maxRegressionRatio: config.evolution.maxRegressionRatio,
  });
  if (evaluation.verdict === 'pass') return null;

  ledger.setCandidateStatus(active.candidateId, 'reverted', evaluation);
  const previous =
    active.previousVersion !== undefined
      ? ledger
          .listCandidates('compaction-heuristic')
          .find((record) => record.key === RULE_KEY && record.version === active.previousVersion && record.status === 'promoted')
      : undefined;
  if (previous) {
    const previousRule = parseRuleOf(safeParseRecord(previous.payloadJson), baseline);
    try {
      writeRulesFile(config, {
        target: 'compaction-heuristic',
        key: RULE_KEY,
        version: previous.version,
        candidateId: previous.candidateId,
        rule: previousRule,
      });
    } catch (error) {
      // The registry reverted, but the stale rules file still names the
      // regressed rule: report the divergence loudly (the operator must fix
      // the filesystem), never silently swallow it.
      log.error(
        `auto-revert of candidate ${active.candidateId} marked the registry reverted, but re-materializing version ${previous.version} failed — rules.json is stale: ${errorMessage(error)}`,
      );
    }
  } else {
    removeRulesFile(config);
  }
  return {
    candidateId: active.candidateId,
    target: active.target,
    key: active.key,
    version: active.version,
    status: 'reverted',
    reason: `regression on re-evaluation: ${failedChecksOf(evaluation)} — restored ${
      previous ? `version ${previous.version}` : 'the config baseline'
    }`,
  };
}

// --- shared helpers -------------------------------------------------------------------

function safeParseRecord(json: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(json) as unknown;
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Parses a candidate rule payload defensively: a corrupt registry entry degrades to `fallback`, never crashes sleep. */
function parseRuleOf(payload: Record<string, unknown>, fallback: CompactionRule): CompactionRule {
  const rule = payload.rule as Partial<CompactionRule> | undefined;
  if (
    typeof rule?.keepHeadLines === 'number' &&
    Number.isFinite(rule.keepHeadLines) &&
    typeof rule?.keepTailLines === 'number' &&
    Number.isFinite(rule.keepTailLines)
  ) {
    return { keepHeadLines: rule.keepHeadLines, keepTailLines: rule.keepTailLines };
  }
  log.warn(`evolution candidate rule payload is malformed — using the config baseline`);
  return fallback;
}

/** `parseRuleOf` for a raw payloadJson string. */
function parseRulePayload(json: string, fallback: CompactionRule): CompactionRule {
  return parseRuleOf(safeParseRecord(json), fallback);
}

function failedChecksOf(evaluation: { checks: { name: string; pass: boolean; detail: string }[] }): string {
  const failed = evaluation.checks.filter((check) => !check.pass);
  return failed.length > 0 ? failed.map((check) => `${check.name} (${check.detail})`).join('; ') : 'unknown failure';
}

/**
 * Attempts exactly one utility-tier call to replace the deterministic
 * heuristics. Any failure — no profile, network error, timeout, malformed
 * JSON — silently keeps the deterministic lines. The call itself (success or
 * failure) is LEDGERED as an `llm_request` event under the reserved system
 * pseudo-session with the same token accounting the engine's calls carry:
 * sleep runs outside any engine session, but its model spend must stay
 * visible and honest in the ledger, never silent.
 */
async function refineWithModel(
  clusters: FailureCluster[],
  models: ModelRouterService,
  config: AetherConfig,
  ledger: LedgerStore,
): Promise<void> {
  const startedAt = Date.now();
  let profileId = 'unknown';
  let model = 'unknown';
  try {
    const client = models.route('utility');
    // Routed clients carry their extended metadata (profileId/model) when the
    // router provides it; the contract minimum is `id` + `complete`.
    const extended = client as { profileId?: unknown; model?: unknown };
    if (typeof extended.profileId === 'string' && extended.profileId.length > 0) profileId = extended.profileId;
    if (typeof extended.model === 'string' && extended.model.length > 0) model = extended.model;
    const requestMessages: ChatMessage[] = [
      {
        role: 'system',
        content:
          'You distill failure heuristics from autonomous agent tool failures. Respond ONLY with a JSON array of objects, each with the string fields "title", "heuristic" and "trigger".',
      },
      {
        role: 'user',
        content: JSON.stringify(
          clusters.map((cluster) => ({ tool: cluster.tool, signature: cluster.signature, count: cluster.count })),
        ),
      },
    ];
    const response = await withTimeout(
      client.complete({ messages: requestMessages }),
      Math.min(config.engine.requestTimeoutMs, MODEL_CALL_TIMEOUT_MS),
    );
    // Token accounting with the engine's exact fallback: reported usage when
    // the endpoint provides it, else the deterministic char-based estimate.
    const promptTokens =
      response.usage?.promptTokens ?? estimateTokens(JSON.stringify(requestMessages));
    const completionTokens = response.usage?.completionTokens ?? estimateTokens(response.message.content ?? '');
    if (typeof response.profileId === 'string' && response.profileId.length > 0) profileId = response.profileId;
    if (typeof response.model === 'string' && response.model.length > 0) model = response.model;
    appendUtilityLedgerEvent(ledger, {
      ok: true,
      profileId,
      model,
      elapsedMs: response.elapsedMs,
      promptTokens,
      completionTokens,
    });
    const parsed = parseJsonArray(response.message.content);
    if (!parsed) return;
    // Positional alignment: reply item i refines cluster i. An INVALID item
    // skips that cluster (it keeps the deterministic heuristic) WITHOUT
    // shifting every later item onto the wrong cluster — a shifted mapping
    // attached refined text to failures it was not derived from.
    for (let i = 0; i < parsed.length && i < clusters.length; i += 1) {
      const cluster = clusters[i];
      const record = parsed[i] as Record<string, unknown>;
      const title = oneLine(record.title);
      const heuristic = oneLine(record.heuristic);
      const trigger = oneLine(record.trigger);
      if (!title || !heuristic) continue;
      cluster.title = title;
      cluster.heuristic = heuristic;
      if (trigger) cluster.trigger = trigger;
    }
  } catch (error) {
    // Documented fallback: an unreachable or misbehaving utility endpoint never
    // blocks sleep consolidation — but it is REPORTED (and ledgered as a
    // failed call), never silent, so a misconfigured utility tier stays
    // visible to the operator.
    appendUtilityLedgerEvent(ledger, {
      ok: false,
      profileId,
      model,
      elapsedMs: Date.now() - startedAt,
      promptTokens: 0,
      completionTokens: 0,
      error: errorMessage(error),
    });
    log.warn(`utility-tier heuristic refinement failed, keeping deterministic heuristics: ${errorMessage(error)}`);
  }
}

/**
 * Ledgers one utility-tier model call made by sleep consolidation under the
 * reserved system pseudo-session (same event shape the engine's `callModel`
 * writes). A ledger write failure must never break sleep — it is warned on.
 */
function appendUtilityLedgerEvent(ledger: LedgerStore, payload: Record<string, unknown>): void {
  try {
    ledger.appendEvent({
      sessionId: SYSTEM_LEDGER_SESSION_ID,
      kind: 'llm_request',
      toolName: 'model_router',
      payload: { purpose: 'utility', phase: 'sleep:heuristic-refinement', ...payload },
    });
  } catch (error) {
    log.warn(`failed to ledger the sleep utility model call: ${errorMessage(error)}`);
  }
}

function kebabCase(text: string): string {
  const kebab = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return kebab.length > 0 ? kebab : 'skill';
}
