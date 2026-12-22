/**
 * AETHER provenance-ontology — the memory of WHY.
 *
 * This plugin is both an observer and a service:
 *
 * - `onEvent` silently captures a zero-token What/Which/How/Why/When trace
 *   node for every mutating tool call (and every blocked attempt) into the
 *   ledger's provenance table. `snapshot` events close the WHEN interval of
 *   the newest open node, which is what makes rewind-to-step exact.
 * - `createProvenanceService` compiles the raw trace of a session into a
 *   WH-ontology DAG (intent, causal and recovery edges) — deterministically,
 *   with zero model tokens unless `enrichment: 'local'` is requested — and
 *   implements time travel: `rewind` restores the workspace to a node's
 *   completed snapshot and reverts every downstream step.
 */

import {
  ARG_SOURCES,
  MUTATING_TOOLS,
  Services,
  createLogger,
  definePlugin,
  errorMessage,
  type AetherConfig,
  type AetherEvent,
  type AetherPlugin,
  type ArgSource,
  type LedgerStore,
  type ModelRouterService,
  type PluginContext,
  type ProvenanceNodeRecord,
  type ProvenanceService,
  type SnapshotStore,
  type WHEdge,
  type WHGraph,
  type WHNode,
} from '@aether/plugin-sdk';
import { performance } from 'node:perf_hooks';
import { extractChangedSymbols } from './diff-symbols';
import { MODEL_CALL_TIMEOUT_MS, isRecord, parseJsonObject, parseJsonRecord, truncateLine, withTimeout } from './model-utils';

const log = createLogger('provenance');

export function createProvenancePlugin(): AetherPlugin {
  let ctx: PluginContext | undefined;
  // Last failed tool event per (session, parent task): the causal error edge
  // for the next successful retry. In-memory by design — it is capture state,
  // not history — and FIFO-bounded so a long-lived studio cannot leak memory
  // through never-recovered failures.
  const lastFailureByTask = new Map<string, string>();
  const rememberFailure = (key: string, eventId: string): void => {
    if (lastFailureByTask.size >= MAX_TRACKED_FAILURES) {
      const oldest = lastFailureByTask.keys().next().value;
      if (oldest !== undefined) lastFailureByTask.delete(oldest);
    }
    lastFailureByTask.set(key, eventId);
  };
  const forgetFailure = (key: string): void => {
    lastFailureByTask.delete(key);
  };
  const failureFor = (key: string): string | undefined => lastFailureByTask.get(key);
  return definePlugin({
    manifest: {
      name: 'provenance-ontology',
      version: '0.1.0',
      description:
        'Captures a zero-token What/Which/How/Why/When provenance trace per session and compiles it into a WH-ontology DAG with snapshot-exact time travel.',
      capabilities: ['provenance-capture', 'ontology-compile', 'time-travel'],
    },
    onLoad: (pluginCtx) => {
      ctx = pluginCtx;
    },
    onUnload: () => {
      ctx = undefined;
      lastFailureByTask.clear();
    },
    hooks: {
      onEvent: (event) => {
        if (!ctx) return;
        const ledger = ctx.services.tryResolve(Services.Ledger);
        const snapshots = ctx.services.tryResolve(Services.Snapshots);
        if (!ledger || !snapshots) return;
        captureEvent(ledger, snapshots, { rememberFailure, forgetFailure, failureFor }, event);
      },
    },
  });
}

/** Bounded failure-edge capture state (see `createProvenancePlugin`). */
interface FailureEdgeStore {
  rememberFailure(key: string, eventId: string): void;
  forgetFailure(key: string): void;
  failureFor(key: string): string | undefined;
}

/** Upper bound on the in-memory failure-edge map. */
const MAX_TRACKED_FAILURES = 4096;

// ---------------------------------------------------------------------------
// Zero-token capture
// ---------------------------------------------------------------------------

function captureEvent(
  ledger: LedgerStore,
  snapshots: SnapshotStore,
  failures: FailureEdgeStore,
  event: AetherEvent,
): void {
  if (event.kind === 'tool_call' || event.kind === 'tool_blocked') {
    if (!event.toolName || !MUTATING_TOOLS.includes(event.toolName)) return;
    captureMutatingEvent(ledger, snapshots, failures, event);
    return;
  }
  if (event.kind === 'snapshot') {
    const nodes = ledger.listProvenanceNodes(event.sessionId);
    // Every open node: a blocked call takes no snapshot of its own, so closing
    // only the newest would leave the step before it pointing at its pre-state.
    for (const node of nodes) {
      if (node.when.completed === undefined) {
        ledger.upsertProvenanceNode({ ...node, when: { ...node.when, completed: event.snapshotSha ?? '' } });
      }
    }
  }
  // All other kinds are irrelevant for provenance capture.
}

function captureMutatingEvent(
  ledger: LedgerStore,
  snapshots: SnapshotStore,
  failures: FailureEdgeStore,
  event: AetherEvent,
): void {
  const sessionId = event.sessionId;
  const stepLabel = ledger.nextStepLabel(sessionId);
  const args = parseJsonRecord(event.argsJson);
  const target =
    typeof args.path === 'string'
      ? args.path
      : Array.isArray(args.command)
        ? args.command.map(String).join(' ')
        : '';
  const existing = ledger.listProvenanceNodes(sessionId);
  const parentNodeId = existing.length > 0 ? existing[existing.length - 1].nodeId : undefined;
  const failureKey = `${sessionId}:${event.parentTaskId ?? ''}`;
  const succeeded = (event.exitCode ?? 0) === 0;
  const isBlocked = event.kind === 'tool_blocked';
  const pendingFailure = failures.failureFor(failureKey);

  let why: ProvenanceNodeRecord['why'];
  if (isBlocked) {
    why = { parentGoalId: event.parentTaskId, intentEdge: `goal→${stepLabel}`, note: blockNote(event) };
  } else if (succeeded && pendingFailure !== undefined) {
    // error → success retry: record the causal error edge.
    why = { parentGoalId: event.parentTaskId, intentEdge: `goal→${stepLabel}`, triggerErrorId: pendingFailure };
  } else {
    why = { parentGoalId: event.parentTaskId, intentEdge: `goal→${stepLabel}` };
  }
  // Argument-to-effect lineage + trust boundary: the kernel persisted the
  // engine's zero-token classification (and any gate-recorded crossing) in
  // the tool_call payload; keep both in the WHY channel.
  const payload = parseJsonRecord(event.payloadJson);
  const sources = Array.isArray(payload.sources)
    ? payload.sources.filter((source): source is ArgSource =>
        typeof source === 'string' && (ARG_SOURCES as readonly string[]).includes(source),
      )
    : undefined;
  if (sources !== undefined && sources.length > 0) {
    why = { ...why, sources };
  }
  if (typeof payload.trustBoundary === 'string' && payload.trustBoundary.length > 0) {
    why = { ...why, trustBoundary: payload.trustBoundary };
  }

  ledger.upsertProvenanceNode({
    nodeId: `${sessionId}#${stepLabel}`,
    sessionId,
    stepLabel,
    stepIndex: stepIndexFromLabel(stepLabel),
    parentNodeId,
    what: `${event.toolName} ${target}`.trim(),
    which: {
      tool: event.toolName ?? 'unknown',
      ...(typeof args.path === 'string' ? { target: args.path } : {}),
      artifacts: typeof args.path === 'string' ? [args.path] : [],
    },
    how: isBlocked
      ? { diff: '', exitCode: event.exitCode ?? 1 }
      : { diff: snapshots.diff(event.snapshotSha ?? ''), exitCode: event.exitCode ?? 0 },
    why,
    when: { began: event.snapshotSha ?? '' },
    // A mutating call that ran but failed (non-zero exit, not a denial) is a
    // FAILED step — never 'committed': the DAG must not show an emerald dot
    // for an effect that did not land.
    status: isBlocked ? 'simulated' : succeeded ? 'committed' : 'failed',
    createdAtMs: Date.now(),
  });

  if (isBlocked || !succeeded) {
    failures.rememberFailure(failureKey, event.eventId);
  } else {
    // The pending failure was consumed by the recovery edge above.
    failures.forgetFailure(failureKey);
  }
}

/** Block reason; keeps the shadow-verification command when present. */
function blockNote(event: AetherEvent): string {
  const payload = parseJsonRecord(event.payloadJson);
  const reason = typeof payload.reason === 'string' && payload.reason.length > 0 ? payload.reason : 'blocked by effect gate';
  const verification = payload.verification;
  if (isRecord(verification) && typeof verification.command === 'string' && verification.command.length > 0) {
    return `${reason} [verification: ${verification.command}]`;
  }
  return reason;
}

function stepIndexFromLabel(stepLabel: string): number {
  const match = /(\d+)\s*$/.exec(stepLabel);
  return match ? Number.parseInt(match[1], 10) : 0;
}

// ---------------------------------------------------------------------------
// Provenance service: compile + rewind
// ---------------------------------------------------------------------------

export function createProvenanceService(options: {
  ledger: LedgerStore;
  snapshots: SnapshotStore;
  models: ModelRouterService;
  workspaceRoot: string;
  config: AetherConfig;
}): ProvenanceService {
  const { ledger, snapshots, models, config } = options;
  return {
    async compile(sessionId, compileOpts) {
      const enrichment = compileOpts?.enrichment ?? config.provenance.enrichment;
      const session = ledger.getSession(sessionId);
      if (!session) throw new Error(`no session ${sessionId}`);
      const records = ledger.listProvenanceNodes(sessionId);
      const nodes: WHNode[] = records.map(toWHNode);

      const edges: WHEdge[] = [];
      if (nodes.length > 0) {
        edges.push({
          type: 'IntentEdge',
          from: `goal:${sessionId}`,
          to: nodes[0].id,
          label: truncateLine(session.goal, 80),
          relation: 'triggered_by',
        });
        for (let i = 0; i + 1 < nodes.length; i++) {
          edges.push({ type: 'CausalEdge', from: nodes[i].id, to: nodes[i + 1].id, relation: 'triggered_by' });
        }
      }
      for (const node of nodes) {
        if (node.why.triggerErrorId) {
          edges.push({ type: 'ErrorEdge', from: `error:${node.why.triggerErrorId}`, to: node.id, label: 'recovery', relation: 'triggered_by' });
        }
      }

      // --- typed causal relations over the session's raw event history ----------
      // Every relation below is derived deterministically from ledger facts;
      // none of them costs a model token.
      const history = ledger.listEvents({ sessionId });

      // mutates: node -> artifact, for every committed mutation.
      for (const node of nodes) {
        for (const artifact of node.which.artifacts) {
          if (node.status === 'committed' || node.status === 'reverted' || node.status === 'failed') {
            edges.push({ type: 'ArtifactEdge', from: node.id, to: `artifact:${artifact}`, label: artifact, relation: 'mutates' });
          }
        }
      }

      // depends_on: a later node that re-touches an artifact mutated by an
      // earlier node structurally depends on that earlier state.
      for (let j = 1; j < nodes.length; j++) {
        const later = nodes[j];
        for (let i = 0; i < j; i++) {
          const earlier = nodes[i];
          const shared = later.which.artifacts.find((artifact) => earlier.which.artifacts.includes(artifact));
          if (shared !== undefined) {
            edges.push({
              type: 'DependsEdge',
              from: earlier.id,
              to: later.id,
              label: shared,
              relation: 'depends_on',
            });
            break; // one dependency edge per pair is enough signal
          }
        }
      }

      // verifies: world-sim's shadow verdict, matched to the mutating tool
      // event it preceded (verify -> snapshot -> tool_call is the kernel's
      // fixed pipeline order, so the match is deterministic).
      let pendingVerify: AetherEvent | undefined;
      let nodeCursor = 0;
      for (const event of history) {
        if (event.kind === 'verify_pass' || event.kind === 'verify_fail') {
          pendingVerify = event;
          continue;
        }
        if (event.kind === 'tool_call' || event.kind === 'tool_blocked') {
          if (!MUTATING_TOOLS.includes(event.toolName ?? '')) continue;
          const node = nodes[nodeCursor];
          nodeCursor += 1;
          if (node && pendingVerify && pendingVerify.toolName === event.toolName) {
            edges.push({
              type: 'VerifyEdge',
              from: `verify:${pendingVerify.eventId}`,
              to: node.id,
              label: pendingVerify.kind === 'verify_pass' ? 'verified in overlay' : 'overlay verification failed',
              relation: 'verifies',
            });
          }
          pendingVerify = undefined;
        }
      }

      // rolls_back: every rewind event rolls its reverted nodes back.
      for (const event of history) {
        if (event.kind !== 'rewind') continue;
        const payload = parseJsonRecord(event.payloadJson);
        const reverted = Array.isArray(payload.revertedNodes)
          ? payload.revertedNodes.filter((entry): entry is string => typeof entry === 'string')
          : [];
        for (const nodeId of reverted) {
          edges.push({ type: 'RewindEdge', from: `rewind:${event.eventId}`, to: nodeId, label: 'reverted', relation: 'rolls_back' });
        }
      }

      if (enrichment === 'local' && nodes.length > 0) {
        await enrichNarratives(nodes, session.goal, models, config);
      }

      const graph: WHGraph = {
        '@context': { '@vocab': 'https://aether.local/ns/wh/', aether: 'https://aether.local/ns/' },
        '@type': 'WHOntologyGraph',
        sessionId,
        goal: session.goal,
        ...(session.forkedFromNodeId ? { forkedFromNodeId: session.forkedFromNodeId } : {}),
        nodes,
        edges,
      };
      return graph;
    },

    async rewind(sessionId, nodeRef) {
      const nodes = ledger.listProvenanceNodes(sessionId);
      const node = resolveNodeRef(nodes, sessionId, nodeRef);
      const target = node.when.completed ?? node.when.began;
      if (target.length === 0) {
        throw new Error(
          `rewind target ${node.nodeId} recorded no snapshot (it was blocked or failed before any effect) — ` +
            'rewind to a step that actually mutated the workspace',
        );
      }
      const startedAt = performance.now();
      const restored = snapshots.restore(target);
      const elapsedMs = performance.now() - startedAt;
      // The workspace restore is the ground truth and lands FIRST; every
      // ledger mutation afterwards is recorded in an order that keeps the
      // provenance record complete even when a later step fails: the rewind
      // EVENT (the graph's rolls_back source) is appended BEFORE the session
      // relabel, and any failure is rethrown with a loud, precise divergence
      // report — never a silent half-reverted state.
      try {
        // Always revert through the RESOLVED node's own step label — the raw
        // nodeRef may be a prefix or another session's id, which would leave
        // downstream nodes marked `committed` while the workspace was rolled
        // back (state/UI drift).
        const revertedNodes = ledger.markReverted(sessionId, node.stepLabel);
        ledger.appendEvent({
          sessionId,
          kind: 'rewind',
          snapshotSha: target,
          payload: {
            nodeId: node.nodeId,
            restoredToSha: target,
            removedFiles: restored.removedFiles,
            revertedNodes,
          },
        });
        // Session/ledger consistency: a rewound session is no longer
        // `completed` in the sessions list — its downstream steps are
        // reverted. Only relabel when something actually reverted, so a
        // no-op rewind (same node twice, or the last step) keeps the
        // session's original status.
        if (revertedNodes.length > 0) {
          ledger.setSessionStatus(sessionId, 'reverted');
        }
        return {
          sessionId,
          nodeId: node.nodeId,
          restoredToSha: target,
          removedFiles: restored.removedFiles,
          revertedNodes,
          elapsedMs,
        };
      } catch (error) {
        log.error(
          `rewind of ${node.nodeId} restored the workspace to ${target.slice(0, 12)}, but a ledger update failed — ` +
            `node statuses, the rewind event or the session label may lag the restored state: ${errorMessage(error)}`,
        );
        throw error;
      }
    },
  };
}

function toWHNode(record: ProvenanceNodeRecord): WHNode {
  return {
    id: record.nodeId,
    label: record.stepLabel,
    status: record.status,
    what: record.what,
    which: {
      tool: record.which.tool,
      ...(record.which.target !== undefined ? { target: record.which.target } : {}),
      artifacts: record.which.artifacts ?? [],
    },
    how: {
      diff: record.how.diff,
      exitCode: record.how.exitCode,
      symbols: extractChangedSymbols(record.how.diff),
    },
    why: {
      ...(record.why.parentGoalId !== undefined ? { parentGoalId: record.why.parentGoalId } : {}),
      ...(record.why.intentEdge !== undefined ? { intentEdge: record.why.intentEdge } : {}),
      ...(record.why.triggerErrorId !== undefined ? { triggerErrorId: record.why.triggerErrorId } : {}),
      ...(record.why.note !== undefined ? { note: record.why.note } : {}),
      ...(record.why.sources !== undefined && record.why.sources.length > 0
        ? { sources: record.why.sources }
        : {}),
      ...(record.why.trustBoundary !== undefined && record.why.trustBoundary.length > 0
        ? { trustBoundary: record.why.trustBoundary }
        : {}),
    },
    when: {
      began: record.when.began,
      ...(record.when.completed !== undefined ? { completed: record.when.completed } : {}),
    },
    createdAtMs: record.createdAtMs,
  };
}

/**
 * Resolves a node ref EXACTLY: a full nodeId (`sess#step_02`), the same
 * session's bare step label (`step_02`), or `sessionId#<ref>`. Prefix and
 * cross-session matches are rejected — a time-travel target must be exact.
 */
function resolveNodeRef(nodes: ProvenanceNodeRecord[], sessionId: string, nodeRef: string): ProvenanceNodeRecord {
  const matchers: Array<(node: ProvenanceNodeRecord) => boolean> = [
    (node) => node.nodeId === nodeRef,
    (node) => node.nodeId === `${sessionId}#${nodeRef}`,
    (node) => node.stepLabel === nodeRef,
  ];
  for (const matches of matchers) {
    const node = nodes.find(matches);
    if (node) return node;
  }
  throw new Error(`rewind target not found in session ${sessionId}: ${nodeRef}`);
}

/**
 * Attaches one-sentence WHY narratives with a single utility-tier call.
 * Best-effort by contract: any failure compiles the graph without narratives.
 */
async function enrichNarratives(
  nodes: WHNode[],
  goal: string,
  models: ModelRouterService,
  config: AetherConfig,
): Promise<void> {
  try {
    const client = models.route('utility');
    const steps = nodes.map((node) => ({ label: node.label, what: node.what, target: node.which.target ?? '' }));
    const response = await withTimeout(
      client.complete({
        messages: [
          {
            role: 'system',
            content:
              'For each step, write one sentence explaining WHY it was taken, given the goal. Respond ONLY with a JSON object mapping node labels to narrative strings.',
          },
          { role: 'user', content: `Goal: ${goal}\n\nSteps:\n${JSON.stringify(steps)}` },
        ],
      }),
      Math.min(config.engine.requestTimeoutMs, MODEL_CALL_TIMEOUT_MS),
    );
    const narratives = parseJsonObject(response.message.content);
    if (!narratives) return;
    for (const node of nodes) {
      const narrative = narratives[node.label];
      if (typeof narrative === 'string' && narrative.trim().length > 0) {
        node.why.narrative = narrative.trim();
      }
    }
  } catch (error) {
    // Enrichment is best-effort: endpoint or parsing failures never break a
    // compile (the graph ships without narratives) — but the failure is
    // reported so a dead utility tier is visible, not silent.
    log.warn(`narrative enrichment failed, compiling without narratives: ${error instanceof Error ? error.message : String(error)}`);
  }
}
