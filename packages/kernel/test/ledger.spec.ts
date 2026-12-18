/**
 * @aether/kernel — append-only SQLite WAL ledger tests: sessions, events,
 * provenance nodes, markReverted strictness, snapshots and skill mutations.
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SqliteLedger } from "../src/ledger";
import type { ProvenanceNodeRecord } from "@aether/plugin-sdk";

function makeLedger(): { ledger: SqliteLedger; root: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-ledger-"));
  const ledger = new SqliteLedger({
    dbPath: path.join(root, ".aether", "ledger.db"),
    workspaceRoot: root,
  });
  return { ledger, root };
}

function node(sessionId: string, stepIndex: number, overrides: Partial<ProvenanceNodeRecord> = {}): ProvenanceNodeRecord {
  return {
    nodeId: `${sessionId}#step_${String(stepIndex).padStart(2, "0")}`,
    sessionId,
    stepLabel: `step_${String(stepIndex).padStart(2, "0")}`,
    stepIndex,
    what: "file_write index.html",
    which: { tool: "file_write", target: "index.html", artifacts: ["index.html"] },
    how: { diff: "+x", exitCode: 0 },
    why: { parentGoalId: "task_01", intentEdge: "goal→step_01" },
    when: { began: "b".repeat(40), completed: "c".repeat(40) },
    status: "committed",
    createdAtMs: Date.now(),
    ...overrides,
  };
}

test("session lifecycle round-trips", () => {
  const { ledger, root } = makeLedger();
  try {
    const session = ledger.beginSession("build a landing page");
    assert.match(session.sessionId, /^sess_/);
    assert.equal(session.status, "active");
    ledger.endSession(session.sessionId, "completed");
    const reloaded = ledger.getSession(session.sessionId);
    assert.equal(reloaded?.status, "completed");
    assert.ok(reloaded?.endedAtMs);

    const fork = ledger.beginSession("forked goal", {
      parentSessionId: session.sessionId,
      forkedFromNodeId: `${session.sessionId}#step_02`,
    });
    assert.equal(fork.parentSessionId, session.sessionId);
    assert.equal(fork.forkedFromNodeId, `${session.sessionId}#step_02`);
    assert.ok(ledger.getSession("sess_missing") === null);

    const sessions = ledger.listSessions();
    assert.equal(sessions.length, 2);
    assert.equal(sessions[0].sessionId, fork.sessionId, "newest first");
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("appendEvent stores and filters events immutably", () => {
  const { ledger, root } = makeLedger();
  try {
    const session = ledger.beginSession("goal");
    const event = ledger.appendEvent({
      sessionId: session.sessionId,
      kind: "tool_call",
      toolName: "file_write",
      argsJson: JSON.stringify({ path: "a.txt" }),
      resultHash: "r".repeat(64),
      exitCode: 0,
      snapshotSha: "s".repeat(40),
      payload: { ok: true, output: "wrote a.txt" },
    });
    assert.match(event.eventId, /^evt_/);
    assert.equal(event.payloadJson, JSON.stringify({ ok: true, output: "wrote a.txt" }));

    ledger.appendEvent({ sessionId: session.sessionId, kind: "snapshot", payload: "plain string" });

    const all = ledger.listEvents({ sessionId: session.sessionId });
    // session_start + tool_call + snapshot
    assert.equal(all.length, 3);
    assert.deepEqual(
      all.map((entry) => entry.kind),
      ["session_start", "tool_call", "snapshot"],
    );

    const onlyToolCalls = ledger.listEvents({ sessionId: session.sessionId, kinds: ["tool_call"] });
    assert.equal(onlyToolCalls.length, 1);
    assert.equal(onlyToolCalls[0].toolName, "file_write");

    const future = ledger.listEvents({ sessionId: session.sessionId, sinceMs: Date.now() + 60_000 });
    assert.equal(future.length, 0);

    // Payloads that cannot serialize degrade instead of throwing.
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const weird = ledger.appendEvent({ sessionId: session.sessionId, kind: "error", payload: circular });
    assert.equal(typeof weird.payloadJson, "string");
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("provenance nodes upsert, list ordered, and allocate step labels", () => {
  const { ledger, root } = makeLedger();
  try {
    const session = ledger.beginSession("goal");
    assert.equal(ledger.nextStepLabel(session.sessionId), "step_01");
    ledger.upsertProvenanceNode(node(session.sessionId, 1));
    ledger.upsertProvenanceNode(node(session.sessionId, 2));
    assert.equal(ledger.nextStepLabel(session.sessionId), "step_03");

    const listed = ledger.listProvenanceNodes(session.sessionId);
    assert.deepEqual(listed.map((entry) => entry.stepLabel), ["step_01", "step_02"]);
    assert.equal(listed[0].when.completed, "c".repeat(40));

    // Upserting the same node replaces it.
    ledger.upsertProvenanceNode(node(session.sessionId, 1, { status: "reverted" }));
    assert.equal(ledger.listProvenanceNodes(session.sessionId)[0].status, "reverted");
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("markReverted reverts strictly downstream nodes by step label or node id", () => {
  const { ledger, root } = makeLedger();
  try {
    const session = ledger.beginSession("goal");
    for (const index of [1, 2, 3]) ledger.upsertProvenanceNode(node(session.sessionId, index));

    const byLabel = ledger.markReverted(session.sessionId, "step_01");
    assert.deepEqual(byLabel, [`${session.sessionId}#step_02`, `${session.sessionId}#step_03`]);
    assert.equal(ledger.listProvenanceNodes(session.sessionId)[0].status, "committed");
    assert.equal(ledger.listProvenanceNodes(session.sessionId)[1].status, "reverted");

    // Idempotent: re-reverting reports only nodes that actually transition.
    const byNodeId = ledger.markReverted(session.sessionId, `${session.sessionId}#step_02`);
    assert.deepEqual(byNodeId, [], "step_03 was already reverted by the first call");

    // Rewinding the last node reverts nothing (it was never committed).
    assert.deepEqual(ledger.markReverted(session.sessionId, "step_03"), []);
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("markReverted throws on unknown refs and cross-session node ids", () => {
  const { ledger, root } = makeLedger();
  try {
    const sessionA = ledger.beginSession("a");
    const sessionB = ledger.beginSession("b");
    ledger.upsertProvenanceNode(node(sessionA.sessionId, 1));
    ledger.upsertProvenanceNode(node(sessionA.sessionId, 2));
    ledger.upsertProvenanceNode(node(sessionB.sessionId, 1));

    // Unknown label.
    assert.throws(() => ledger.markReverted(sessionA.sessionId, "step_99"), /unknown provenance node/);
    // A node id belonging to ANOTHER session must not resolve here.
    assert.throws(
      () => ledger.markReverted(sessionA.sessionId, `${sessionB.sessionId}#step_01`),
      /unknown provenance node/,
    );
    // A prefix of a real node id must not resolve (no fuzzy matching).
    assert.throws(
      () => ledger.markReverted(sessionA.sessionId, `${sessionA.sessionId}#step_0`),
      /unknown provenance node/,
    );
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("snapshot and skill mutation records round-trip", () => {
  const { ledger, root } = makeLedger();
  try {
    const session = ledger.beginSession("goal");
    ledger.recordSnapshot({ sha: "a".repeat(40), label: "pre:file_write", sessionId: session.sessionId, filesChanged: 3 });
    ledger.recordSnapshot({ sha: "b".repeat(40), label: "session:completed", filesChanged: 0 });
    const snapshots = ledger.listSnapshots();
    assert.equal(snapshots.length, 2);
    assert.equal(snapshots[0].sha, "b".repeat(40), "newest first");
    assert.equal(snapshots[1].filesChanged, 3);
    assert.deepEqual(ledger.listSnapshots(1).length, 1);

    ledger.recordSkillMutation({
      createdMs: 123,
      source: "bio-memory:sleep",
      path: "/x/skills/foo.md",
      summary: "check path first",
    });
    const mutations = ledger.listSkillMutations();
    assert.equal(mutations.length, 1);
    assert.equal(mutations[0].source, "bio-memory:sleep");

    assert.equal(ledger.countEvents() > 0, true);
    assert.equal(ledger.countSessions(), 1);
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("setSessionStatus relabels without touching ended_at_ms; unknown ids no-op", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-ledger-"));
  const ledger = new SqliteLedger({ dbPath: path.join(root, "ledger.db"), workspaceRoot: root });
  try {
    const session = ledger.beginSession("goal");
    ledger.endSession(session.sessionId, "completed");
    const endedAt = ledger.getSession(session.sessionId)?.endedAtMs;

    ledger.setSessionStatus(session.sessionId, "reverted");
    const relabeled = ledger.getSession(session.sessionId);
    assert.equal(relabeled?.status, "reverted");
    assert.equal(relabeled?.endedAtMs, endedAt, "the original end timestamp is preserved");

    ledger.setSessionStatus("sess_unknown", "forked");
    assert.equal(ledger.getSession("sess_unknown"), null, "unknown ids are a silent no-op");
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// v2: governed self-evolution candidate registry
// ---------------------------------------------------------------------------

const evaluation = {
  verdict: "pass" as const,
  checks: [{ name: "bounded-rule", pass: true, detail: "keepHead=12 keepTail=16" }],
  replay: { fixtures: 2, passed: 2, elapsedMs: 1 },
  tokenDelta: 12,
  regressionRatio: 1.05,
};

test("candidate registry records, versions, promotes and audits", () => {
  const { ledger, root } = makeLedger();
  try {
    assert.equal(ledger.nextCandidateVersion("compaction-heuristic", "bio-memory:compaction"), 1);
    const v1 = ledger.recordCandidate({
      target: "compaction-heuristic",
      key: "bio-memory:compaction",
      version: 1,
      payload: { rule: { keepHeadLines: 12, keepTailLines: 16 } },
    });
    assert.match(v1.candidateId, /^cand_/);
    assert.equal(v1.status, "proposed");
    assert.equal(v1.previousVersion, undefined);
    assert.equal(ledger.nextCandidateVersion("compaction-heuristic", "bio-memory:compaction"), 2);

    // The proposal landed an `evolution` audit event.
    const events = ledger.listEvents({ kinds: ["evolution"] });
    assert.equal(events.length, 1);
    const proposal = JSON.parse(events[0].payloadJson ?? "{}");
    assert.equal(proposal.phase, "proposed");
    assert.equal(proposal.key, "bio-memory:compaction");

    // Legal lifecycle: proposed -> evaluating -> promoted.
    ledger.setCandidateStatus(v1.candidateId, "evaluating");
    const promoted = ledger.setCandidateStatus(v1.candidateId, "promoted", evaluation);
    assert.equal(promoted.status, "promoted");
    assert.deepEqual(promoted.evaluation?.replay, { fixtures: 2, passed: 2, elapsedMs: 1 });
    assert.ok(promoted.decidedMs !== undefined);

    // getActiveCandidate returns the latest promoted version.
    assert.equal(ledger.getActiveCandidate("compaction-heuristic", "bio-memory:compaction")?.version, 1);
    assert.equal(ledger.getActiveCandidate("compaction-heuristic", "bio-memory:agents-md"), null);

    // A second proposal supersedes v1 and links its lineage.
    const v2 = ledger.recordCandidate({
      target: "compaction-heuristic",
      key: "bio-memory:compaction",
      version: 2,
      payload: { rule: { keepHeadLines: 12, keepTailLines: 20 } },
      previousVersion: 1,
    });
    ledger.setCandidateStatus(v2.candidateId, "evaluating");
    ledger.setCandidateStatus(v2.candidateId, "promoted", evaluation);
    assert.equal(ledger.getActiveCandidate("compaction-heuristic", "bio-memory:compaction")?.version, 2);

    // Auto-revert: v2 -> reverted; v1 becomes active again.
    ledger.setCandidateStatus(v2.candidateId, "reverted", { ...evaluation, verdict: "fail" });
    assert.equal(ledger.getActiveCandidate("compaction-heuristic", "bio-memory:compaction")?.version, 1);
    const reverted = ledger.getCandidate(v2.candidateId);
    assert.equal(reverted?.status, "reverted");
    assert.equal(reverted?.evaluation?.verdict, "fail", "the failing re-evaluation is kept");

    // listCandidates: newest first, filterable by target.
    const all = ledger.listCandidates();
    assert.deepEqual(all.map((record) => record.version), [2, 1]);
    assert.equal(all.length, ledger.listCandidates("compaction-heuristic").length);
    assert.equal(ledger.listCandidates("routing-rule").length, 0);

    // Every lifecycle transition appended an audit event
    // (v1: proposed/evaluating/promoted; v2: proposed/evaluating/promoted/reverted).
    assert.equal(ledger.listEvents({ kinds: ["evolution"] }).length, 7);
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("candidate lifecycle rejects illegal transitions", () => {
  const { ledger, root } = makeLedger();
  try {
    const candidate = ledger.recordCandidate({
      target: "routing-rule",
      key: "test:route",
      version: 1,
      payload: { from: "a", to: "b" },
    });
    // promoted cannot follow proposed directly.
    assert.throws(() => ledger.setCandidateStatus(candidate.candidateId, "promoted"), /illegal transition proposed -> promoted/);
    // reverted cannot follow proposed directly.
    assert.throws(() => ledger.setCandidateStatus(candidate.candidateId, "reverted"), /illegal transition proposed -> reverted/);
    // unknown candidate ids throw.
    assert.throws(() => ledger.setCandidateStatus("cand_missing", "evaluating"), /unknown candidate/);
    // rejected is terminal.
    ledger.setCandidateStatus(candidate.candidateId, "evaluating");
    ledger.setCandidateStatus(candidate.candidateId, "rejected", { ...evaluation, verdict: "fail" });
    assert.throws(() => ledger.setCandidateStatus(candidate.candidateId, "evaluating"), /illegal transition rejected -> evaluating/);
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// v2 hardening: append-only enforcement, atomicity, honest failures
// ---------------------------------------------------------------------------

test("events are append-only: UPDATE and DELETE are rejected by the database itself", () => {
  const { ledger, root } = makeLedger();
  try {
    const session = ledger.beginSession("goal");
    const before = ledger.countEvents();
    assert.ok(before > 0);

    const db = (ledger as unknown as { db: { exec: (sql: string) => void } }).db;
    assert.throws(() => db.exec("UPDATE events SET kind = 'tampered' WHERE session_id = '" + session.sessionId + "'"), /append-only/);
    assert.throws(() => db.exec("DELETE FROM events"), /append-only/);
    assert.equal(ledger.countEvents(), before, "no row was modified");
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("endSession throws on unknown session ids instead of auditing a ghost session", () => {
  const { ledger, root } = makeLedger();
  try {
    assert.throws(() => ledger.endSession("sess_missing", "failed"), /unknown session/);
    assert.equal(ledger.listEvents({ sessionId: "sess_missing" }).length, 0, "no session_end event for a ghost session");
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("recordSkillMutation appends a skill_mutation audit event (durable mechanisms are audited)", () => {
  const { ledger, root } = makeLedger();
  try {
    ledger.recordSkillMutation({
      createdMs: 456,
      source: "bio-memory:sleep",
      path: "/x/skills/bar.md",
      summary: "check path first",
    });
    const events = ledger.listEvents({ sessionId: "aether:skills", kinds: ["skill_mutation"] });
    assert.equal(events.length, 1);
    const payload = JSON.parse(events[0].payloadJson ?? "{}");
    assert.equal(payload.source, "bio-memory:sleep");
    assert.equal(payload.path, "/x/skills/bar.md");
    assert.equal(payload.summary, "check path first");
    assert.equal(ledger.listSkillMutations().length, 1);
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("corrupt JSON columns degrade to the fallback without crashing reads", () => {
  const { ledger, root } = makeLedger();
  try {
    const session = ledger.beginSession("goal");
    ledger.upsertProvenanceNode(node(session.sessionId, 1));
    const db = (ledger as unknown as { db: { exec: (sql: string) => void; prepare: (sql: string) => { run: (...args: unknown[]) => void } } }).db;
    db.prepare("UPDATE provenance_nodes SET which_json = ? WHERE node_id = ?").run("not-json{", `${session.sessionId}#step_01`);
    // The corrupted row is still readable, with the documented fallback.
    const listed = ledger.listProvenanceNodes(session.sessionId);
    assert.equal(listed.length, 1);
    assert.deepEqual(listed[0].which, { tool: "unknown" });
    assert.equal(listed[0].how.exitCode, 0);
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("beginSession rejects non-string goals loudly", () => {
  const { ledger, root } = makeLedger();
  try {
    assert.throws(() => ledger.beginSession(undefined as unknown as string), /goal must be a string/);
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// v4 hardening: listSnapshots limit validation consistent with listEvents
// ---------------------------------------------------------------------------

test("listSnapshots validates its limit like listEvents (no silent unlimited or negative caps)", () => {
  const { ledger, root } = makeLedger();
  try {
    ledger.recordSnapshot({ sha: "a".repeat(40), label: "one", filesChanged: 0 });
    ledger.recordSnapshot({ sha: "b".repeat(40), label: "two", filesChanged: 0 });
    // Pre-fix a negative limit became SQLite `LIMIT -1` = UNLIMITED and a
    // fractional/string limit surfaced as a raw SQLite datatype error.
    for (const invalid of [0, -1, 1.5, Number.NaN, "2"]) {
      assert.throws(
        () => ledger.listSnapshots(invalid as unknown as number),
        /limit must be a positive integer/,
        `limit ${String(invalid)} must be rejected`,
      );
    }
    assert.equal(ledger.listSnapshots(1).length, 1, "a valid limit still works");
    assert.equal(ledger.listSnapshots().length, 2, "no limit still lists everything");
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
