/**
 * @aether/plugins — bio-memory tests: in-place worker context compaction and
 * offline sleep consolidation (deterministic heuristics, idempotent skills,
 * unreachable utility endpoints never block sleep).
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SqliteLedger } from "@aether/kernel";
import { defaultConfig } from "@aether/plugin-sdk";
import type { AetherConfig, ChatMessage, ModelRouterService } from "@aether/plugin-sdk";
import { createBioMemoryPlugin, runSleepConsolidation } from "../src/bio-memory";

function makeConfig(
  root: string,
  overrides: Record<string, unknown> = {},
  evolutionOverrides: Record<string, unknown> = {},
): AetherConfig {
  const config = defaultConfig(root);
  Object.assign(config.bioMemory, overrides);
  Object.assign(config.evolution, evolutionOverrides);
  return config;
}

function messages(...items: ChatMessage[]): ChatMessage[] {
  return items;
}

function bigToolResult(size = 1000): ChatMessage {
  return {
    role: "tool",
    toolCallId: "c",
    name: "file_read",
    content: `line-of-output\n`.repeat(Math.ceil(size / 16)),
  };
}

/** A model router stub: utility calls succeed or fail per configuration. */
function stubRouter(mode: "dead" | "json" | "empty"): ModelRouterService {
  return {
    route: () => ({
      id: "stub",
      complete: async () => {
        if (mode === "dead") throw new Error("connection refused");
        if (mode === "empty") return {
          message: { role: "assistant", content: "no json" },
          usage: { promptTokens: 1, completionTokens: 1 },
          profileId: "stub",
          model: "stub",
          elapsedMs: 1,
        };
        return {
          message: {
            role: "assistant",
            content: JSON.stringify([
              { title: "T1", heuristic: "H1", trigger: "TR1" },
              { title: "T2", heuristic: "H2", trigger: "TR2" },
            ]),
          },
          usage: { promptTokens: 1, completionTokens: 1 },
          profileId: "stub",
          model: "stub",
          elapsedMs: 1,
        };
      },
    }),
    listProfiles: () => [],
  };
}

test("compaction triggers above the threshold and preserves the freshest tool result", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-bio-"));
  const ledger = new SqliteLedger({
    dbPath: path.join(root, ".aether", "ledger.db"),
    workspaceRoot: root,
  });
  try {
    const config = makeConfig(root, { compactionThreshold: 0.75, contextBudgetTokens: 1000 });
    const plugin = createBioMemoryPlugin();
    const { ServiceContainer, Services } = await import("@aether/plugin-sdk");
    const services = new ServiceContainer();
    services.register(Services.Ledger, ledger);
    await plugin.onLoad({
      manifest: plugin.manifest,
      services,
      workspaceRoot: root,
      config,
      log: { debug() {}, info() {}, warn() {}, error() {} },
    });
    const compact = plugin.hooks!.onWorkerContext!;
    const fresh = bigToolResult(500);
    const snapshot = await compact({
      sessionId: "s1",
      workerId: "w1",
      goal: "g",
      messages: messages(
        { role: "system", content: "orders" },
        bigToolResult(3000),
        bigToolResult(3000),
        fresh,
      ),
      tokenBudget: 1000,
      tokensUsed: 2000,
    });
    const toolMessages = snapshot.messages.filter((message) => message.role === "tool");
    // Old oversized results compacted; the newest survives verbatim.
    assert.match(toolMessages[0].content, /<<aether:compacted tool_result/);
    assert.equal(toolMessages[toolMessages.length - 1].content, fresh.content);
    assert.ok(snapshot.tokensUsed < 2000, `tokens reduced: ${snapshot.tokensUsed}`);
    // The system prompt survives.
    assert.equal(snapshot.messages[0].role, "system");
    // A compaction event was recorded with before/after accounting, the rule
    // that governed it, and a bounded replay fixture for the evaluator.
    const compaction = ledger
      .listEvents({ kinds: ["compaction"] })
      .find((event) => JSON.parse(event.payloadJson ?? "{}").workerId === "w1");
    assert.ok(compaction, "compaction recorded in the ledger");
    const payload = JSON.parse(compaction!.payloadJson ?? "{}") as {
      rule?: { keepHeadLines: number; keepTailLines: number };
      fixture?: { messages: Array<{ role: string; content: string }>; tokenBudget: number };
    };
    assert.deepEqual(payload.rule, { keepHeadLines: 12, keepTailLines: 12 }, "the active rule is recorded");
    assert.ok(payload.fixture, "the first compaction per worker records a replay fixture");
    assert.ok((payload.fixture?.messages.length ?? 0) >= 3, "the fixture carries the pre-compaction shape");
    assert.equal(payload.fixture?.messages[0].role, "system");
    // A second compaction of the same worker does not record another fixture.
    await compact({
      sessionId: "s1",
      workerId: "w1",
      goal: "g",
      messages: messages(
        { role: "system", content: "orders" },
        bigToolResult(3000),
        bigToolResult(3000),
        fresh,
      ),
      tokenBudget: 1000,
      tokensUsed: 1800,
    });
    const withWorker = ledger
      .listEvents({ kinds: ["compaction"] })
      .filter((event) => JSON.parse(event.payloadJson ?? "{}").workerId === "w1");
    assert.equal(withWorker.length, 2, "both compactions are ledgered");
    assert.equal(
      withWorker.filter((event) => JSON.parse(event.payloadJson ?? "{}").fixture !== undefined).length,
      1,
      "exactly one bounded fixture per worker",
    );
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("compaction is a no-op below the threshold", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-bio-"));
  try {
    const config = makeConfig(root, { compactionThreshold: 0.75, contextBudgetTokens: 100_000 });
    const plugin = createBioMemoryPlugin();
    await plugin.onLoad({
      manifest: plugin.manifest,
      services: new (await import("@aether/plugin-sdk")).ServiceContainer(),
      workspaceRoot: root,
      config,
      log: { debug() {}, info() {}, warn() {}, error() {} },
    });
    const original = messages(
      { role: "system", content: "orders" },
      bigToolResult(3000),
    );
    const snapshot = await plugin.hooks!.onWorkerContext!({
      sessionId: "s1",
      workerId: "w1",
      goal: "g",
      messages: original,
      tokenBudget: 100_000,
      tokensUsed: 800,
    });
    assert.deepEqual(snapshot.messages, original, "nothing compacted below the threshold");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("PIN: compaction fires BEFORE the context is over budget (the threshold band, not a 100% rescue)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-bio-band-"));
  try {
    // tokensUsed 900 of a 1000-token budget: UNDER budget (75% < 900/1000
    // <= 100%) but ABOVE the 0.75 threshold. The hook must compact NOW — the
    // threshold is the documented trigger (B4), and compaction that only fired
    // at >=100% of the budget would be a last-ditch rescue, not the
    // progressive mechanism the config promises.
    const config = makeConfig(root, { compactionThreshold: 0.75, contextBudgetTokens: 1000 });
    const plugin = createBioMemoryPlugin();
    const { ServiceContainer, Services } = await import("@aether/plugin-sdk");
    const ledger = new (await import("@aether/kernel")).SqliteLedger({
      dbPath: path.join(root, ".aether", "ledger.db"),
      workspaceRoot: root,
    });
    try {
      const services = new ServiceContainer();
      services.register(Services.Ledger, ledger);
      await plugin.onLoad({
        manifest: plugin.manifest,
        services,
        workspaceRoot: root,
        config,
        log: { debug() {}, info() {}, warn() {}, error() {} },
      });
      const snapshot = await plugin.hooks!.onWorkerContext!({
        sessionId: "s1",
        workerId: "w1",
        goal: "g",
        messages: messages(
          { role: "system", content: "orders" },
          bigToolResult(3000),
          bigToolResult(3000),
        ),
        tokenBudget: 1000,
        tokensUsed: 900,
      });
      const compacted = snapshot.messages.filter(
        (message) => message.role === "tool" && message.content.includes("aether:compacted"),
      );
      assert.ok(
        compacted.length > 0,
        "oversized results were compacted while the context was still UNDER budget (0.75 < 900/1000)",
      );
      assert.ok(snapshot.tokensUsed < 900, `tokens reduced before the budget was exhausted: ${snapshot.tokensUsed}`);
      assert.ok(
        snapshot.tokensUsed <= 1000,
        "the compacted context fits the budget without any 100%-only hard stop",
      );
      // And the compaction was ledgered while still under budget.
      const events = ledger.listEvents({ kinds: ["compaction"] });
      assert.equal(events.length, 1, "the threshold-band compaction is recorded");
      const payload = JSON.parse(events[0].payloadJson ?? "{}") as { beforeTokens?: number; budget?: number };
      assert.equal(payload.beforeTokens, 900, "the ledger records the true under-budget pre-compaction size");
      assert.equal(payload.budget, 1000);
    } finally {
      ledger.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("sleep consolidation distills failures into AGENTS.md and skill files idempotently", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-bio-"));
  const ledger = new SqliteLedger({
    dbPath: path.join(root, ".aether", "ledger.db"),
    workspaceRoot: root,
  });
  try {
    const session = ledger.beginSession("goal");
    // Two occurrences of one failure, one of another.
    for (const [tool, output, exit] of [
      ["file_patch", "patch target not found", 1],
      ["file_patch", "patch target not found", 1],
      ["shell_exec", "command failed with exit code 2", 2],
    ] as Array<[string, string, number]>) {
      ledger.appendEvent({
        sessionId: session.sessionId,
        kind: "tool_call",
        toolName: tool,
        argsJson: "{}",
        resultHash: "r",
        exitCode: exit,
        payload: { ok: false, output },
      });
    }

    const first = await runSleepConsolidation({
      ledger,
      models: stubRouter("dead"),
      workspaceRoot: root,
      config: makeConfig(root),
    });
    assert.equal(first.consideredEvents, 3);
    assert.equal(first.heuristics.length, 2, "failures clustered by tool+signature");
    // The most frequent cluster comes first.
    assert.match(first.heuristics[0], /file_patch/);
    assert.ok(fs.existsSync(first.agentsMdPath));
    const skillsDir = path.join(root, ".aether", "skills");
    assert.equal(fs.readdirSync(skillsDir).length, 2);
    assert.ok(fs.readFileSync(first.agentsMdPath, "utf8").includes("# AETHER distilled heuristics"));

    // Second run with the same failures: idempotent, nothing rewritten.
    const second = await runSleepConsolidation({
      ledger,
      models: stubRouter("dead"),
      workspaceRoot: root,
      config: makeConfig(root),
    });
    assert.equal(second.skillsWritten.length, 0, "unchanged skill files are not rewritten");
    assert.equal(second.heuristics.length, 2);

    // A reachable utility endpoint refines the wording.
    const refined = await runSleepConsolidation({
      ledger,
      models: stubRouter("json"),
      workspaceRoot: root,
      config: makeConfig(root),
    });
    assert.ok(refined.heuristics.includes("H1") && refined.heuristics.includes("H2"));
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("sleep consolidation with no failures writes nothing", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-bio-"));
  const ledger = new SqliteLedger({
    dbPath: path.join(root, ".aether", "ledger.db"),
    workspaceRoot: root,
  });
  try {
    const session = ledger.beginSession("goal");
    ledger.appendEvent({
      sessionId: session.sessionId,
      kind: "tool_call",
      toolName: "file_write",
      argsJson: "{}",
      resultHash: "r",
      exitCode: 0,
      payload: { ok: true, output: "wrote" },
    });
    const result = await runSleepConsolidation({
      ledger,
      models: stubRouter("dead"),
      workspaceRoot: root,
      config: makeConfig(root),
    });
    assert.equal(result.consideredEvents, 0);
    assert.deepEqual(result.heuristics, []);
    assert.equal(fs.existsSync(path.join(root, ".aether", "AGENTS.md")), false);
    assert.equal(fs.existsSync(path.join(root, ".aether", "skills")), false);
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// v2: governed self-evolution
// ---------------------------------------------------------------------------

/** A replay fixture shaped like a real over-budget worker context. */
function recordedFixture(): Record<string, unknown> {
  const big = `line-of-output\n`.repeat(60); // ~1000 chars, over the compact floor
  return {
    messages: [
      { role: "system", content: "orders" },
      { role: "tool", toolCallId: "c1", name: "file_read", content: big },
      { role: "assistant", content: "noting" },
      { role: "tool", toolCallId: "c2", name: "file_read", content: big },
      { role: "user", content: "goal" },
      { role: "tool", toolCallId: "c3", name: "file_read", content: "fresh small result" },
    ],
    tokenBudget: 1000,
    tokensUsed: 2000,
    rule: { keepHeadLines: 12, keepTailLines: 12 },
  };
}

/** Ledger seeded with an over-compaction failure signature. */
function seedOverCompactionFailure(ledger: SqliteLedger, fixture: boolean): string {
  const session = ledger.beginSession("patch after compaction");
  if (fixture) {
    ledger.appendEvent({
      sessionId: session.sessionId,
      kind: "compaction",
      payload: { workerId: "w1", beforeTokens: 2000, afterTokens: 800, budget: 1000, fixture: recordedFixture() },
    });
  }
  ledger.appendEvent({
    sessionId: session.sessionId,
    kind: "tool_call",
    toolName: "file_patch",
    argsJson: "{}",
    resultHash: "r",
    exitCode: 1,
    payload: { ok: false, output: "patch target not found" },
  });
  return session.sessionId;
}

test("sleep promotes a compaction-rule candidate only with a replay corpus", async () => {
  // (a) WITH fixtures: the numeric rule candidate passes replay + regression
  //     gating and is promoted; rules.json becomes the active mechanism.
  const withRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aether-bio-evo-"));
  const withLedger = new SqliteLedger({
    dbPath: path.join(withRoot, ".aether", "ledger.db"),
    workspaceRoot: withRoot,
  });
  // (b) WITHOUT fixtures: the same proposal cannot be falsified and must be
  //     rejected — no evidence, no promotion.
  const withoutRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aether-bio-evo2-"));
  const withoutLedger = new SqliteLedger({
    dbPath: path.join(withoutRoot, ".aether", "ledger.db"),
    workspaceRoot: withoutRoot,
  });
  try {
    seedOverCompactionFailure(withLedger, true);
    const withResult = await runSleepConsolidation({
      ledger: withLedger,
      models: stubRouter("dead"),
      workspaceRoot: withRoot,
      config: makeConfig(withRoot),
    });
    const ruleCandidate = withResult.candidates.find((candidate) => candidate.key === "bio-memory:compaction");
    assert.ok(ruleCandidate, `candidates: ${JSON.stringify(withResult.candidates.map((c) => c.key))}`);
    assert.equal(ruleCandidate.status, "promoted");
    assert.match(ruleCandidate.reason, /keepTailLines 12 -> 16/);
    // The registry recorded the full lifecycle with evaluation.
    const record = withLedger.getCandidate(ruleCandidate.candidateId);
    assert.equal(record?.status, "promoted");
    assert.equal(record?.evaluation?.verdict, "pass");
    assert.ok((record?.evaluation?.replay.fixtures ?? 0) >= 1, "replayed the recorded fixture");
    // rules.json is the active mechanism, exactly versioned.
    const rulesFile = path.join(withRoot, ".aether", "evolution", "rules.json");
    assert.ok(fs.existsSync(rulesFile), "promoted rule materialized as rules.json");
    const rules = JSON.parse(fs.readFileSync(rulesFile, "utf8")) as {
      key: string;
      version: number;
      rule: { keepTailLines: number };
    };
    assert.equal(rules.key, "bio-memory:compaction");
    assert.equal(rules.version, 1);
    assert.equal(rules.rule.keepTailLines, 16);
    // The text mechanism also promoted (append-only AGENTS.md heuristics).
    const textCandidate = withResult.candidates.find((candidate) => candidate.key === "bio-memory:agents-md");
    assert.equal(textCandidate?.status, "promoted");
    assert.ok(fs.existsSync(path.join(withRoot, ".aether", "AGENTS.md")));
    // The active versions are reported.
    assert.ok(withResult.activeVersions.some((entry) => entry.key === "bio-memory:compaction" && entry.version === 1));

    // (b) no corpus: rejected with the falsifiability reason; NO rules.json;
    //     the text mechanism is unaffected (mechanism/state separation).
    seedOverCompactionFailure(withoutLedger, false);
    const withoutResult = await runSleepConsolidation({
      ledger: withoutLedger,
      models: stubRouter("dead"),
      workspaceRoot: withoutRoot,
      config: makeConfig(withoutRoot),
    });
    const rejected = withoutResult.candidates.find((candidate) => candidate.key === "bio-memory:compaction");
    assert.ok(rejected, "the rule candidate was still proposed and evaluated");
    assert.equal(rejected.status, "rejected");
    assert.match(rejected.reason, /replay-corpus/);
    assert.equal(
      fs.existsSync(path.join(withoutRoot, ".aether", "evolution", "rules.json")),
      false,
      "a rejected rule never materializes",
    );
    const rejectedText = withoutResult.candidates.find((candidate) => candidate.key === "bio-memory:agents-md");
    assert.equal(rejectedText?.status, "promoted", "text heuristics promote on their own checks");
  } finally {
    withLedger.close();
    withoutLedger.close();
    fs.rmSync(withRoot, { recursive: true, force: true });
    fs.rmSync(withoutRoot, { recursive: true, force: true });
  }
});

test("a promoted compaction rule auto-reverts when re-evaluation regresses", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-bio-revert-"));
  const ledger = new SqliteLedger({
    dbPath: path.join(root, ".aether", "ledger.db"),
    workspaceRoot: root,
  });
  try {
    seedOverCompactionFailure(ledger, true);
    // Promote v1 under the default tolerance (1.25).
    const first = await runSleepConsolidation({
      ledger,
      models: stubRouter("dead"),
      workspaceRoot: root,
      config: makeConfig(root),
    });
    assert.equal(first.candidates.find((c) => c.key === "bio-memory:compaction")?.status, "promoted");
    assert.ok(fs.existsSync(path.join(root, ".aether", "evolution", "rules.json")));

    // Re-sleep with a tightened tolerance: the same corpus now shows the
    // promoted rule as a regression (keeping more tail lines costs tokens),
    // so the mechanism auto-reverts to the config baseline.
    const second = await runSleepConsolidation({
      ledger,
      models: stubRouter("dead"),
      workspaceRoot: root,
      config: makeConfig(root, {}, { maxRegressionRatio: 1.01 }),
    });
    const reverted = second.candidates.find((candidate) => candidate.key === "bio-memory:compaction" && candidate.status === "reverted");
    assert.ok(reverted, `candidates: ${JSON.stringify(second.candidates.map((c) => `${c.key}:${c.status}`))}`);
    assert.match(reverted.reason, /regression on re-evaluation/);
    assert.match(reverted.reason, /config baseline/);
    // rules.json is gone: the baseline governs again.
    assert.equal(fs.existsSync(path.join(root, ".aether", "evolution", "rules.json")), false);
    // The registry keeps the failed re-evaluation with the reverted status.
    const record = ledger.getCandidate(reverted.candidateId);
    assert.equal(record?.status, "reverted");
    assert.equal(record?.evaluation?.verdict, "fail");
    // The reverted version is no longer active.
    assert.equal(ledger.getActiveCandidate("compaction-heuristic", "bio-memory:compaction"), null);
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the compaction hook honors a promoted rule over the config baseline", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-bio-rule-"));
  const ledger = new SqliteLedger({
    dbPath: path.join(root, ".aether", "ledger.db"),
    workspaceRoot: root,
  });
  try {
    // Materialize a promoted rule by hand: rules.json is the durable
    // mechanism the sleep cycle writes on promotion.
    fs.mkdirSync(path.join(root, ".aether", "evolution"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".aether", "evolution", "rules.json"),
      JSON.stringify({
        target: "compaction-heuristic",
        key: "bio-memory:compaction",
        version: 3,
        candidateId: "cand_test",
        rule: { keepHeadLines: 6, keepTailLines: 20 },
      }),
      "utf8",
    );
    const config = makeConfig(root, { compactionThreshold: 0.75, contextBudgetTokens: 1000 });
    const plugin = createBioMemoryPlugin();
    const { ServiceContainer, Services } = await import("@aether/plugin-sdk");
    const services = new ServiceContainer();
    services.register(Services.Ledger, ledger);
    await plugin.onLoad({
      manifest: plugin.manifest,
      services,
      workspaceRoot: root,
      config,
      log: { debug() {}, info() {}, warn() {}, error() {} },
    });
    const compacted = await plugin.hooks!.onWorkerContext!({
      sessionId: "s1",
      workerId: "w1",
      goal: "g",
      messages: messages(
        { role: "system", content: "orders" },
        bigToolResult(3000),
        { role: "tool", toolCallId: "c2", name: "file_read", content: "fresh" },
      ),
      tokenBudget: 1000,
      tokensUsed: 2000,
    });
    const oldTool = compacted.messages.find((message) => message.role === "tool" && message.content.includes("aether:compacted"))!;
    // keepTailLines=20 keeps twenty tail lines of the oversized result (the
    // content ends with a newline, so the tail slice includes one empty line).
    const tailKept = oldTool.content.split("\n").filter((line) => line === "line-of-output").length;
    assert.equal(tailKept, 25, "keepHead(6) + keepTail(20) - 1 (trailing empty) lines survive");
    const event = ledger.listEvents({ kinds: ["compaction"] })[0];
    const payload = JSON.parse(event.payloadJson ?? "{}") as { rule?: { keepTailLines: number } };
    assert.equal(payload.rule?.keepTailLines, 20, "the governing rule is the promoted one, not the config baseline");
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/** Seeds N occurrences of one failure signature into a session. */
function seedFailures(
  ledger: SqliteLedger,
  entries: Array<[string, string, number]>,
): string {
  const session = ledger.beginSession("failure seed");
  for (const [tool, output, exit] of entries) {
    ledger.appendEvent({
      sessionId: session.sessionId,
      kind: "tool_call",
      toolName: tool,
      argsJson: "{}",
      resultHash: "r",
      exitCode: exit,
      payload: { ok: false, output },
    });
  }
  return session.sessionId;
}

test("REGRESSION: later sleeps keep promoting new heuristics (append-only evaluates the merged mechanism)", async () => {
  // The text candidate's payload carries only the DELTA (fresh lines). The
  // evaluator must assess the MERGED mechanism (incumbent + delta): with the
  // delta alone, the append-only check demanded incumbent lines inside the
  // delta — impossible by construction — so every text candidate after the
  // first promotion was rejected and AGENTS.md froze forever.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-bio-append-"));
  const ledger = new SqliteLedger({
    dbPath: path.join(root, ".aether", "ledger.db"),
    workspaceRoot: root,
  });
  try {
    seedFailures(ledger, [
      ["file_patch", "patch target not found", 1],
      ["file_patch", "patch target not found", 1],
    ]);
    const first = await runSleepConsolidation({
      ledger,
      models: stubRouter("dead"),
      workspaceRoot: root,
      config: makeConfig(root),
    });
    const firstText = first.candidates.find((candidate) => candidate.key === "bio-memory:agents-md");
    assert.equal(firstText?.status, "promoted");
    const agentsMd = path.join(root, ".aether", "AGENTS.md");
    assert.ok(fs.readFileSync(agentsMd, "utf8").includes("patch target not found"));

    // NEW failure signal in a LATER sleep: the second text candidate must
    // promote again (append-only growth of the durable mechanism).
    seedFailures(ledger, [
      ["shell_exec", "command failed with exit code 9", 9],
      ["shell_exec", "command failed with exit code 9", 9],
    ]);
    const second = await runSleepConsolidation({
      ledger,
      models: stubRouter("dead"),
      workspaceRoot: root,
      config: makeConfig(root),
    });
    const secondText = second.candidates.find((candidate) => candidate.key === "bio-memory:agents-md");
    assert.ok(secondText, "a text candidate was proposed for the new failures");
    assert.equal(
      secondText?.status,
      "promoted",
      `the merged mechanism passed: ${secondText?.reason ?? "(no reason)"}`,
    );
    const after = fs.readFileSync(agentsMd, "utf8");
    assert.ok(after.includes("patch target not found"), "the incumbent heuristic survives (append-only)");
    assert.ok(after.includes("command failed with exit code 9"), "the new heuristic landed");

    // The registry versions the mechanism: two promoted versions, newest active.
    const promotedText = ledger
      .listCandidates("compaction-heuristic")
      .filter((record) => record.key === "bio-memory:agents-md" && record.status === "promoted");
    assert.equal(promotedText.length, 2, "both cycles produced versioned candidates");
    assert.equal(ledger.getActiveCandidate("compaction-heuristic", "bio-memory:agents-md")?.version, 2);
    // The version-2 payload carries the FULL mechanism content (the exact
    // re-materialization source for a rollback).
    const v2 = promotedText.find((record) => record.version === 2);
    const payload = JSON.parse(v2?.payloadJson ?? "{}") as { content?: string };
    assert.ok(payload.content?.includes("- When using file_patch"), "full merged content is versioned");
    assert.ok(payload.content?.includes("- When using shell_exec"), "full merged content is versioned");
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the cumulative heuristic bound caps AGENTS.md growth (bounded evolution)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-bio-cap-"));
  const ledger = new SqliteLedger({
    dbPath: path.join(root, ".aether", "ledger.db"),
    workspaceRoot: root,
  });
  try {
    // An AGENTS.md already at the 64-line heuristic cap.
    const agentsMd = path.join(root, ".aether", "AGENTS.md");
    fs.mkdirSync(path.dirname(agentsMd), { recursive: true });
    const capped = ["# AETHER distilled heuristics", "", ...Array.from({ length: 64 }, (_, i) => `- incumbent-${i}`)].join("\n");
    fs.writeFileSync(agentsMd, capped, "utf8");

    seedFailures(ledger, [
      ["file_write", "write failed somewhere", 1],
      ["file_write", "write failed somewhere", 1],
    ]);
    const result = await runSleepConsolidation({
      ledger,
      models: stubRouter("dead"),
      workspaceRoot: root,
      config: makeConfig(root),
    });
    const text = result.candidates.find((candidate) => candidate.key === "bio-memory:agents-md");
    assert.ok(text, "a candidate was proposed");
    assert.equal(text?.status, "rejected", "growth past the cumulative cap is rejected");
    assert.match(text?.reason ?? "", /bounded/);
    // The durable mechanism is untouched: nothing was appended, no skills.
    assert.equal(fs.readFileSync(agentsMd, "utf8"), capped);
    assert.deepEqual(result.skillsWritten, []);
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// REGRESSION: mid-write materialization failures roll the candidate back
// ---------------------------------------------------------------------------

test("REGRESSION: an AGENTS.md write failure after promotion reverts the candidate (no promoted-but-unmaterialized state)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-bio-midwrite-"));
  const ledger = new SqliteLedger({
    dbPath: path.join(root, ".aether", "ledger.db"),
    workspaceRoot: root,
  });
  try {
    // The failure lands BETWEEN the registry promotion and the file write:
    // .aether/AGENTS.md exists as a DIRECTORY, so the append must fail.
    fs.mkdirSync(path.join(root, ".aether", "AGENTS.md"), { recursive: true });
    seedFailures(ledger, [
      ["file_patch", "patch target not found", 1],
      ["file_patch", "patch target not found", 1],
    ]);

    // Sleep must RESOLVE (a broken workspace must never crash the cycle)...
    const result = await runSleepConsolidation({
      ledger,
      models: stubRouter("dead"),
      workspaceRoot: root,
      config: makeConfig(root),
    });
    // ...with the candidate REVERTED, not promoted-but-unmaterialized.
    const text = result.candidates.find((candidate) => candidate.key === "bio-memory:agents-md");
    assert.ok(text, "a text candidate was proposed");
    assert.equal(text?.status, "reverted", `status: ${text?.status}`);
    assert.match(text?.reason ?? "", /materialization failed/);
    // The registry agrees: the candidate is reverted, not active.
    assert.equal(ledger.getCandidate(text!.candidateId)?.status, "reverted");
    assert.equal(ledger.getActiveCandidate("compaction-heuristic", "bio-memory:agents-md"), null);
    // Nothing durable changed: no skills, and AGENTS.md is still a directory
    // (the pre-existing workspace state, untouched).
    assert.equal(fs.existsSync(path.join(root, ".aether", "skills")), false);
    assert.equal(fs.statSync(path.join(root, ".aether", "AGENTS.md")).isDirectory(), true);
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("REGRESSION: a rules.json write failure after promotion reverts the candidate (baseline keeps governing)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-bio-midrule-"));
  const ledger = new SqliteLedger({
    dbPath: path.join(root, ".aether", "ledger.db"),
    workspaceRoot: root,
  });
  try {
    seedOverCompactionFailure(ledger, true);
    // The failure lands between promotion and materialization: the evolution
    // directory path is occupied by a regular FILE, so rules.json cannot be
    // written (mkdir of the parent chain fails).
    fs.writeFileSync(path.join(root, ".aether", "evolution"), "not a directory", "utf8");

    const result = await runSleepConsolidation({
      ledger,
      models: stubRouter("dead"),
      workspaceRoot: root,
      config: makeConfig(root),
    });
    const rule = result.candidates.find((candidate) => candidate.key === "bio-memory:compaction");
    assert.ok(rule, "a rule candidate was proposed");
    assert.equal(rule?.status, "reverted", `status: ${rule?.status}`);
    assert.match(rule?.reason ?? "", /materialization failed/);
    // The registry agrees and the config baseline is the active mechanism.
    assert.equal(ledger.getCandidate(rule!.candidateId)?.status, "reverted");
    assert.equal(ledger.getActiveCandidate("compaction-heuristic", "bio-memory:compaction"), null);
    // No rules.json ever appeared.
    assert.equal(fs.existsSync(path.join(root, ".aether", "evolution", "rules.json")), false);
    // The compaction hook keeps running under the config baseline (12/12).
    const config = makeConfig(root, { compactionThreshold: 0.75, contextBudgetTokens: 1000 });
    const plugin = createBioMemoryPlugin();
    const { ServiceContainer, Services } = await import("@aether/plugin-sdk");
    const services = new ServiceContainer();
    services.register(Services.Ledger, ledger);
    await plugin.onLoad({
      manifest: plugin.manifest,
      services,
      workspaceRoot: root,
      config,
      log: { debug() {}, info() {}, warn() {}, error() {} },
    });
    const compacted = await plugin.hooks!.onWorkerContext!({
      sessionId: "s1",
      workerId: "w1",
      goal: "g",
      messages: messages({ role: "system", content: "orders" }, bigToolResult(3000), {
        role: "tool",
        toolCallId: "c2",
        name: "file_read",
        content: "fresh",
      }),
      tokenBudget: 1000,
      tokensUsed: 2000,
    });
    const oldTool = compacted.messages.find(
      (message) => message.role === "tool" && message.content.includes("aether:compacted"),
    )!;
    const kept = oldTool.content.split("\n").filter((line) => line === "line-of-output").length;
    assert.equal(kept, 23, "baseline keepHead(12)+keepTail(12)-1 lines — the unmaterialized rule never governed");
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("REGRESSION: a skill-write failure after a promoted text candidate does not crash sleep", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-bio-midskill-"));
  const ledger = new SqliteLedger({
    dbPath: path.join(root, ".aether", "ledger.db"),
    workspaceRoot: root,
  });
  try {
    seedFailures(ledger, [
      ["file_patch", "patch target not found", 1],
      ["file_patch", "patch target not found", 1],
    ]);
    // The skills directory path is occupied by a regular FILE: the AGENTS.md
    // append succeeds, the skill materialization fails afterwards.
    fs.mkdirSync(path.join(root, ".aether"), { recursive: true });
    fs.writeFileSync(path.join(root, ".aether", "skills"), "not a directory", "utf8");

    const result = await runSleepConsolidation({
      ledger,
      models: stubRouter("dead"),
      workspaceRoot: root,
      config: makeConfig(root),
    });
    // The text mechanism promoted and AGENTS.md carries the heuristics...
    const text = result.candidates.find((candidate) => candidate.key === "bio-memory:agents-md");
    assert.equal(text?.status, "promoted");
    assert.ok(fs.readFileSync(path.join(root, ".aether", "AGENTS.md"), "utf8").includes("patch target not found"));
    // ...and sleep survived the skill failure (skills retry idempotently).
    assert.deepEqual(result.skillsWritten, []);
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("REGRESSION: model-refined heuristics stay aligned to their failure clusters", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-bio-align-"));
  const ledger = new SqliteLedger({
    dbPath: path.join(root, ".aether", "ledger.db"),
    workspaceRoot: root,
  });
  try {
    // Three distinct failure clusters; the utility model answers with an
    // INVALID first item (no title) followed by two valid ones. The valid
    // items must map to clusters 2 and 3 — an index-shifted mapping would
    // attach H2 to the file_patch cluster and leave shell_exec unrefined.
    seedFailures(ledger, [
      ["file_patch", "patch target not found", 1],
      ["file_write", "disk quota exceeded", 1],
      ["shell_exec", "command failed with exit code 7", 1],
    ]);
    const aligned: ModelRouterService = {
      route: () => ({
        id: "stub",
        complete: async () => ({
          message: {
            role: "assistant",
            content: JSON.stringify([
              { title: "", heuristic: "" },
              { title: "T2", heuristic: "H2", trigger: "TR2" },
              { title: "T3", heuristic: "H3", trigger: "TR3" },
            ]),
          },
          usage: { promptTokens: 1, completionTokens: 1 },
          profileId: "stub",
          model: "stub",
          elapsedMs: 1,
        }),
      }),
      listProfiles: () => [],
    };
    const result = await runSleepConsolidation({
      ledger,
      models: aligned,
      workspaceRoot: root,
      config: makeConfig(root),
    });
    assert.equal(result.heuristics.length, 3);
    // Cluster 1 (file_patch) keeps its deterministic heuristic (invalid item).
    assert.match(result.heuristics[0], /When using file_patch/);
    // Clusters 2 and 3 get THEIR refined lines, not each other's.
    assert.equal(result.heuristics[1], "H2");
    assert.equal(result.heuristics[2], "H3");
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Utility-call accounting: bio-memory's own model calls during sleep must be
// ledgered honestly (llm_request events with token accounting), and a sleep
// with no failure signal must make ZERO model calls at all.
// ---------------------------------------------------------------------------

import { SYSTEM_LEDGER_SESSION_ID } from "@aether/plugin-sdk";

/** All llm_request events appended by sleep, parsed from the ledger. */
function sleepLlmEvents(ledger: SqliteLedger): Array<Record<string, unknown>> {
  return ledger
    .listEvents({ sessionId: SYSTEM_LEDGER_SESSION_ID, kinds: ["llm_request"] })
    .map((event) => JSON.parse(event.payloadJson ?? "{}") as Record<string, unknown>);
}

test("REGRESSION: bio-memory's utility model call during sleep is token-accounted and ledgered honestly", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-bio-llm-"));
  const ledger = new SqliteLedger({
    dbPath: path.join(root, ".aether", "ledger.db"),
    workspaceRoot: root,
  });
  try {
    seedFailures(ledger, [
      ["file_patch", "patch target not found", 1],
      ["file_patch", "patch target not found", 1],
    ]);
    // A reachable utility endpoint that reports usage.
    const result = await runSleepConsolidation({
      ledger,
      models: stubRouter("json"),
      workspaceRoot: root,
      config: makeConfig(root),
    });
    assert.ok(result.heuristics.length > 0);
    const events = sleepLlmEvents(ledger);
    assert.equal(events.length, 1, `exactly one utility call was made and ledgered: ${JSON.stringify(events)}`);
    const payload = events[0];
    assert.equal(payload.ok, true);
    assert.equal(payload.purpose, "utility");
    assert.equal(payload.profileId, "stub");
    // Token accounting from the REPORTED usage (the stub reports 1/1).
    assert.equal(payload.promptTokens, 1);
    assert.equal(payload.completionTokens, 1);
    assert.ok(typeof payload.elapsedMs === "number" && (payload.elapsedMs as number) >= 0);
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("REGRESSION: a dead utility endpoint ledgers the sleep call as an honest failure (deterministic heuristics survive)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-bio-llmdead-"));
  const ledger = new SqliteLedger({
    dbPath: path.join(root, ".aether", "ledger.db"),
    workspaceRoot: root,
  });
  try {
    seedFailures(ledger, [
      ["file_patch", "patch target not found", 1],
      ["file_patch", "patch target not found", 1],
    ]);
    const result = await runSleepConsolidation({
      ledger,
      models: stubRouter("dead"),
      workspaceRoot: root,
      config: makeConfig(root),
    });
    assert.ok(result.heuristics.length > 0, "deterministic heuristics survive the dead endpoint");
    const events = sleepLlmEvents(ledger);
    assert.equal(events.length, 1);
    assert.equal(events[0].ok, false, "the failed utility call is ledgered as failed, not dropped");
    assert.equal(events[0].promptTokens, 0);
    assert.equal(events[0].completionTokens, 0);
    assert.match(String(events[0].error ?? ""), /connection refused/);
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("REGRESSION: a sleep cycle with no failure signal makes ZERO model calls (zero-bloat)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-bio-llmzero-"));
  const ledger = new SqliteLedger({
    dbPath: path.join(root, ".aether", "ledger.db"),
    workspaceRoot: root,
  });
  try {
    const session = ledger.beginSession("quiet goal");
    ledger.appendEvent({
      sessionId: session.sessionId,
      kind: "tool_call",
      toolName: "file_write",
      argsJson: "{}",
      resultHash: "r",
      exitCode: 0,
      payload: { ok: true, output: "wrote" },
    });
    await runSleepConsolidation({
      ledger,
      models: stubRouter("json"),
      workspaceRoot: root,
      config: makeConfig(root),
    });
    // No clusters -> no utility refinement call -> zero llm_request events
    // from sleep under the reserved pseudo-session (or anywhere).
    assert.deepEqual(sleepLlmEvents(ledger), [], "a quiet sleep spends zero model calls");
    assert.equal(ledger.listEvents({ kinds: ["llm_request"] }).length, 0);
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Multi-version auto-revert exactness: after v2 regresses, v1 is restored
// BYTE-EXACTLY (no half-applied candidate), the regressing version never
// survives the gate, and candidate versions stay monotonic across cycles.
// ---------------------------------------------------------------------------

test("REGRESSION: auto-revert restores the PRIOR promoted version EXACTLY; versions stay monotonic", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-bio-multiv-"));
  const ledger = new SqliteLedger({
    dbPath: path.join(root, ".aether", "ledger.db"),
    workspaceRoot: root,
  });
  try {
    seedOverCompactionFailure(ledger, true);
    const rulesPath = path.join(root, ".aether", "evolution", "rules.json");

    // Cycle 1 (generous tolerance): v1 (keepTail 16) is promoted.
    const first = await runSleepConsolidation({
      ledger,
      models: stubRouter("dead"),
      workspaceRoot: root,
      config: makeConfig(root, {}, { maxRegressionRatio: 3 }),
    });
    assert.equal(first.candidates.find((c) => c.key === "bio-memory:compaction")?.status, "promoted");
    assert.ok(fs.existsSync(rulesPath));
    const v1Record = ledger
      .listCandidates("compaction-heuristic")
      .find((record) => record.key === "bio-memory:compaction" && record.version === 1);
    assert.ok(v1Record, "version 1 exists");
    // The byte-exact rules.json v1 wrote (the re-materialization source).
    const v1RulesBytes = fs.readFileSync(rulesPath, "utf8");

    // Cycle 2 (same tolerance): v2 (keepTail 20, previousVersion 1) promoted.
    const second = await runSleepConsolidation({
      ledger,
      models: stubRouter("dead"),
      workspaceRoot: root,
      config: makeConfig(root, {}, { maxRegressionRatio: 3 }),
    });
    const v2Candidate = second.candidates.find((c) => c.key === "bio-memory:compaction");
    assert.ok(v2Candidate, "a second rule candidate was proposed");
    assert.equal(v2Candidate.status, "promoted");
    assert.equal(v2Candidate.version, 2, "versions are monotonic across cycles");
    const v2RulesBytes = fs.readFileSync(rulesPath, "utf8");
    assert.notEqual(v2RulesBytes, v1RulesBytes, "v2 actually changed the mechanism");

    // Cycle 3 (tight tolerance): v2 regresses on re-evaluation and auto-reverts.
    const third = await runSleepConsolidation({
      ledger,
      models: stubRouter("dead"),
      workspaceRoot: root,
      config: makeConfig(root, {}, { maxRegressionRatio: 1.01 }),
    });
    const revert = third.candidates.find((c) => c.key === "bio-memory:compaction" && c.status === "reverted");
    assert.ok(revert, `candidates: ${JSON.stringify(third.candidates.map((c) => `${c.key}:${c.status}`))}`);
    assert.match(revert.reason, /restored version 1/);
    // v1 restored EXACTLY: byte-identical rules.json, including its version and candidate id.
    assert.equal(
      fs.readFileSync(rulesPath, "utf8"),
      v1RulesBytes,
      "the restored rules.json is byte-identical to what v1 originally materialized",
    );
    const active = ledger.getActiveCandidate("compaction-heuristic", "bio-memory:compaction");
    assert.equal(active?.version, 1, "the regressing v2 never survives the gate; v1 is active again");
    assert.equal(active?.candidateId, v1Record.candidateId, "the registry active record is v1's own candidate");

    // Versions stay monotonic and the registry never rewinds history.
    const versions = ledger
      .listCandidates("compaction-heuristic")
      .filter((record) => record.key === "bio-memory:compaction")
      .map((record) => record.version)
      .sort((a, b) => a - b);
    assert.deepEqual(versions, [1, 2, 3], "every recorded candidate keeps its own monotonic version");
    assert.equal(ledger.nextCandidateVersion("compaction-heuristic", "bio-memory:compaction"), 4);
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// B2 regression gate: a failed consolidation leaves the durable memory state
// byte-identical to the pre-failure state, records the failure without
// corrupting the ledger, and leaks no temp artifacts.
// ---------------------------------------------------------------------------

/** Serialized snapshot of a directory tree (sorted relPath + file contents). */
function serializeTree(rootDir: string, skip: (rel: string) => boolean): string {
  const entries: string[] = [];
  const walk = (dir: string, rel: string): void => {
    for (const entry of fs.readdirSync(dir).sort()) {
      const relEntry = rel === "" ? entry : `${rel}/${entry}`;
      if (skip(relEntry)) continue;
      const abs = path.join(dir, entry);
      const stat = fs.lstatSync(abs);
      entries.push(stat.isDirectory() ? `${relEntry}/DIR` : `${relEntry}/FILE:${fs.readFileSync(abs, "utf8")}`);
      if (stat.isDirectory()) walk(abs, relEntry);
    }
  };
  walk(rootDir, "");
  return entries.join("\n");
}

/** Files that are the ledger's own storage, not durable memory state. */
const isLedgerStorage = (rel: string): boolean => rel === "ledger.db" || rel.startsWith("ledger.db-");

test("PIN: a failed consolidation leaves the durable memory state byte-identical and the ledger consistent (failure recorded, nothing corrupted)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-bio-rollback-"));
  const ledger = new SqliteLedger({
    dbPath: path.join(root, ".aether", "ledger.db"),
    workspaceRoot: root,
  });
  try {
    // Pre-existing durable memory state: a prior skill file, a prior
    // materialized evolution rules file, and AGENTS.md occupied by a
    // DIRECTORY — so this cycle's heuristic append fails mid-materialization.
    fs.mkdirSync(path.join(root, ".aether", "AGENTS.md"), { recursive: true });
    fs.mkdirSync(path.join(root, ".aether", "skills"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".aether", "skills", "preexisting.md"),
      "---\nname: prior skill\n---\n\nan old durable heuristic\n",
      "utf8",
    );
    fs.mkdirSync(path.join(root, ".aether", "evolution"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".aether", "evolution", "rules.json"),
      `${JSON.stringify(
        { target: "compaction-heuristic", key: "bio-memory:compaction", version: 3, candidateId: "cand-old", rule: { keepHeadLines: 10, keepTailLines: 14 } },
        null,
        2,
      )}\n`,
      "utf8",
    );
    const before = serializeTree(path.join(root, ".aether"), isLedgerStorage);
    seedFailures(ledger, [
      ["file_patch", "patch target not found", 1],
      ["file_patch", "patch target not found", 1],
    ]);

    const result = await runSleepConsolidation({
      ledger,
      models: stubRouter("dead"),
      workspaceRoot: root,
      config: makeConfig(root),
    });

    // 1) The durable memory tree is BYTE-IDENTICAL to the pre-failure state:
    //    no half-appended AGENTS.md, no partial rules.json rewrite, no skills
    //    materialization, and no temp artifacts from the failure path (any
    //    leaked temp file would appear as a new tree entry).
    const after = serializeTree(path.join(root, ".aether"), isLedgerStorage);
    assert.equal(after, before, "the failed consolidation left the durable memory state byte-identical");

    // 2) The failure is recorded: the text candidate was proposed, promoted
    //    in the registry, and REVERTED when the materialization failed —
    //    never left promoted-but-unmaterialized.
    const text = result.candidates.find((candidate) => candidate.key === "bio-memory:agents-md");
    assert.ok(text, "a text candidate was proposed");
    assert.equal(text?.status, "reverted", `status: ${text?.status}`);
    assert.match(text?.reason ?? "", /materialization failed/);
    assert.equal(ledger.getCandidate(text!.candidateId)?.status, "reverted");
    assert.equal(ledger.getActiveCandidate("compaction-heuristic", "bio-memory:agents-md"), null);

    // 3) The ledger is not corrupted by the failure: the hash chain verifies,
    //    and it keeps accepting and serving events afterwards.
    const integrity = ledger.verify();
    assert.ok(integrity.ok, `ledger chain intact after the failed cycle: ${integrity.errors.join("; ")}`);
    const sanity = ledger.beginSession("post-failure sanity");
    ledger.appendEvent({
      sessionId: sanity.sessionId,
      kind: "error",
      payload: { scope: "test", message: "post-failure ledger sanity" },
    });
    assert.equal(
      ledger.listEvents({ sessionId: sanity.sessionId, kinds: ["error"] }).length,
      1,
      "the ledger still records and serves events",
    );
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
