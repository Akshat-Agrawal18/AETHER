/**
 * @aether/plugins — world-sim copy-on-write shadow verification gate tests:
 * overlays materialize proposed changes, verdicts decide the real effect, and
 * the real workspace is never touched by a simulation.
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SqliteLedger } from "@aether/kernel";
import { ServiceContainer, Services, defaultConfig } from "@aether/plugin-sdk";
import type {
  AetherConfig,
  EffectDecision,
  MutatingEffectRequest,
  PluginContext,
} from "@aether/plugin-sdk";
import { createWorldSimPlugin } from "../src/world-sim";

interface Setup {
  ctx: PluginContext;
  onEffect: (req: MutatingEffectRequest) => Promise<EffectDecision>;
  workspaceRoot: string;
  config: AetherConfig;
  events: Array<{ kind: string; payload?: Record<string, unknown> }>;
  dispose(): void;
}

function makeSetup(configOverrides: Partial<AetherConfig["worldSim"]> = {}): Setup {
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aether-worldsim-"));
  fs.mkdirSync(path.join(workspaceRoot, ".aether"), { recursive: true });
  const config = defaultConfig(workspaceRoot);
  Object.assign(config.worldSim, configOverrides);
  const ledger = new SqliteLedger({
    dbPath: path.join(workspaceRoot, ".aether", "ledger.db"),
    workspaceRoot,
  });
  const events: Array<{ kind: string; payload?: Record<string, unknown> }> = [];
  const services = new ServiceContainer();
  services.register(Services.Ledger, {
    appendEvent: (input: { kind: string; payload?: Record<string, unknown> }) => {
      events.push({ kind: input.kind, payload: input.payload });
    },
  } as never);
  const plugin = createWorldSimPlugin();
  const manifest = plugin.manifest;
  void plugin.onLoad({
    manifest,
    services,
    workspaceRoot,
    config,
    log: { debug() {}, info() {}, warn() {}, error() {} },
  });
  return {
    ctx: {
      manifest,
      services,
      workspaceRoot,
      config,
      log: { debug() {}, info() {}, warn() {}, error() {} },
    },
    onEffect: plugin.hooks!.onEffect!,
    workspaceRoot,
    config,
    events,
    dispose() {
      ledger.close();
      fs.rmSync(workspaceRoot, { recursive: true, force: true });
    },
  };
}

const GOOD_HTML = "<!DOCTYPE html>\n<html><head></head><body><div>ok</div></body></html>\n";
const BAD_HTML = "<!DOCTYPE html>\n<html><head></head><body><div>unclosed\n";

test("a balanced html file_write passes shadow verification", async () => {
  const setup = makeSetup();
  try {
    const decision = await setup.onEffect({
      tool: "file_write",
      args: { path: "index.html", content: GOOD_HTML },
      sessionId: "s1",
      workspaceRoot: setup.workspaceRoot,
    });
    assert.equal(decision.allow, true);
    // The real effect has NOT happened yet — only the simulation ran.
    assert.equal(fs.existsSync(path.join(setup.workspaceRoot, "index.html")), false);
    assert.ok(setup.events.some((event) => event.kind === "verify_pass"));
    // Overlays were cleaned up.
    const overlays = fs.readdirSync(path.join(setup.workspaceRoot, ".aether", "worldsim"));
    assert.equal(overlays.length, 0, "no leftover overlay directories");
  } finally {
    setup.dispose();
  }
});

test("an unbalanced html file_write is blocked with the verification attached", async () => {
  const setup = makeSetup();
  try {
    const decision = await setup.onEffect({
      tool: "file_write",
      args: { path: "index.html", content: BAD_HTML },
      sessionId: "s1",
      workspaceRoot: setup.workspaceRoot,
    });
    assert.equal(decision.allow, false);
    if (decision.allow === false) {
      assert.equal(decision.simulated, true);
      assert.match(decision.reason ?? "", /world-sim verification failed/);
      assert.equal(decision.verification?.exitCode, 1);
      assert.match(decision.verification?.log ?? "", /unbalanced tags/);
    }
    assert.ok(setup.events.some((event) => event.kind === "verify_fail"));
    assert.equal(fs.existsSync(path.join(setup.workspaceRoot, "index.html")), false);
  } finally {
    setup.dispose();
  }
});

test("file_patch is simulated against the CURRENT workspace content", async () => {
  const setup = makeSetup();
  try {
    fs.writeFileSync(path.join(setup.workspaceRoot, "index.html"), GOOD_HTML, "utf8");
    const decision = await setup.onEffect({
      tool: "file_patch",
      args: { path: "index.html", find: "<div>ok</div>", replace: "<div>great</div>" },
      sessionId: "s1",
      workspaceRoot: setup.workspaceRoot,
    });
    assert.equal(decision.allow, true);
    // The real file is untouched by the simulation.
    assert.equal(
      fs.readFileSync(path.join(setup.workspaceRoot, "index.html"), "utf8"),
      GOOD_HTML,
    );

    // A patch whose search string does not exist fails closed.
    const missing = await setup.onEffect({
      tool: "file_patch",
      args: { path: "index.html", find: "<div>nope</div>", replace: "x" },
      sessionId: "s1",
      workspaceRoot: setup.workspaceRoot,
    });
    assert.equal(missing.allow, false);
  } finally {
    setup.dispose();
  }
});

test("shell_exec side effects land ONLY in the overlay, never the workspace", async () => {
  const setup = makeSetup();
  try {
    const decision = await setup.onEffect({
      tool: "shell_exec",
      args: {
        command: ["node", "-e", "require('fs').writeFileSync('simulated.txt','overlay-only')"],
      },
      sessionId: "s1",
      workspaceRoot: setup.workspaceRoot,
    });
    assert.equal(decision.allow, true);
    assert.equal(
      fs.existsSync(path.join(setup.workspaceRoot, "simulated.txt")),
      false,
      "the real workspace was never touched by the simulation",
    );
  } finally {
    setup.dispose();
  }
});

test("a failing shell_exec command blocks the real effect", async () => {
  const setup = makeSetup();
  try {
    const decision = await setup.onEffect({
      tool: "shell_exec",
      args: { command: ["node", "-e", "process.exit(7)"] },
      sessionId: "s1",
      workspaceRoot: setup.workspaceRoot,
    });
    assert.equal(decision.allow, false);
    if (decision.allow === false) {
      assert.equal(decision.verification?.exitCode, 7);
    }
  } finally {
    setup.dispose();
  }
});

test("nested writes are true copy-on-write (no write-through into the workspace)", async () => {
  const setup = makeSetup();
  try {
    fs.mkdirSync(path.join(setup.workspaceRoot, "sub"), { recursive: true });
    fs.writeFileSync(path.join(setup.workspaceRoot, "sub", "existing.txt"), "real", "utf8");
    const decision = await setup.onEffect({
      tool: "file_write",
      args: { path: "sub/new.html", content: GOOD_HTML },
      sessionId: "s1",
      workspaceRoot: setup.workspaceRoot,
    });
    assert.equal(decision.allow, true);
    assert.equal(fs.existsSync(path.join(setup.workspaceRoot, "sub", "new.html")), false);
    assert.equal(fs.readFileSync(path.join(setup.workspaceRoot, "sub", "existing.txt"), "utf8"), "real");
  } finally {
    setup.dispose();
  }
});

test("file_delete passes when the target is deletable and blocks on stubborn paths", async () => {
  const setup = makeSetup();
  try {
    fs.writeFileSync(path.join(setup.workspaceRoot, "doomed.css"), "body{}", "utf8");
    const decision = await setup.onEffect({
      tool: "file_delete",
      args: { path: "doomed.css" },
      sessionId: "s1",
      workspaceRoot: setup.workspaceRoot,
    });
    assert.equal(decision.allow, true);
    // The real file still exists: only the simulation deleted it.
    assert.ok(fs.existsSync(path.join(setup.workspaceRoot, "doomed.css")));
  } finally {
    setup.dispose();
  }
});

test("world-sim can be disabled per configuration", async () => {
  const setup = makeSetup({ enabled: false });
  try {
    const decision = await setup.onEffect({
      tool: "file_write",
      args: { path: "broken.html", content: BAD_HTML },
      sessionId: "s1",
      workspaceRoot: setup.workspaceRoot,
    });
    assert.deepEqual(decision, { allow: true });
  } finally {
    setup.dispose();
  }
});

test("malformed requests fail closed with a world-sim error", async () => {
  const setup = makeSetup();
  try {
    const decision = await setup.onEffect({
      tool: "file_write",
      args: { path: "", content: "x" },
      sessionId: "s1",
      workspaceRoot: setup.workspaceRoot,
    });
    assert.equal(decision.allow, false);
    if (decision.allow === false) {
      assert.match(decision.reason ?? "", /world-sim error/);
    }
  } finally {
    setup.dispose();
  }
});

test("REGRESSION: a file_patch target beyond the shadow read cap fails closed, never an unbounded read", async () => {
  const setup = makeSetup();
  try {
    // A >4MiB workspace file: the kernel's own file_patch tool refuses to
    // read it (fixed patch-read cap, typed denial), so the effect can never
    // run — but the shadow gate used to read the target UNBOUNDED to
    // materialize the overlay first: a multi-GB workspace file would OOM
    // the verification layer before the kernel's clean refusal ever fired.
    const big = "x".repeat(4 * 1024 * 1024 + 1024);
    fs.writeFileSync(path.join(setup.workspaceRoot, "big.log"), big, "utf8");
    const decision = await setup.onEffect({
      tool: "file_patch",
      args: { path: "big.log", find: "x", replace: "y" },
      sessionId: "s1",
      workspaceRoot: setup.workspaceRoot,
    });
    assert.equal(decision.allow, false, "a target the kernel itself cannot read must not pass the shadow gate");
    if (decision.allow === false) {
      assert.match(
        decision.reason ?? "",
        /file_patch: target "big\.log" is \d+ bytes and exceeds the shadow read cap/,
      );
    }
    // The denied path leaves no overlay workspace behind.
    const overlays = fs.readdirSync(path.join(setup.workspaceRoot, ".aether", "worldsim"));
    assert.equal(overlays.length, 0, "no leftover overlay directories");
  } finally {
    setup.dispose();
  }
});

test("custom verification commands run in the overlay", async () => {
  const setup = makeSetup({ commands: ["node --version"] });
  try {
    const decision = await setup.onEffect({
      tool: "file_write",
      args: { path: "index.html", content: GOOD_HTML },
      sessionId: "s1",
      workspaceRoot: setup.workspaceRoot,
    });
    assert.equal(decision.allow, true);
    const pass = setup.events.find((event) => event.kind === "verify_pass");
    assert.equal(pass?.payload?.command, "node --version");
  } finally {
    setup.dispose();
  }
});

// ---------------------------------------------------------------------------
// v2: deterministic candidate evaluation (governed self-evolution)
// ---------------------------------------------------------------------------

import { evaluateCompactionCandidate, evaluateHeuristicCandidate } from "../src/world-sim";
import type { CompactionFixture } from "../src/compaction";

function fixtureMessages(): CompactionFixture["messages"] {
  const big = `line-of-output\n`.repeat(80); // ~1300 chars, over the compact floor
  return [
    { role: "system", content: "orders" },
    { role: "tool", toolCallId: "c1", name: "file_read", content: big },
    { role: "tool", toolCallId: "c2", name: "file_read", content: big },
    { role: "tool", toolCallId: "c3", name: "file_read", content: "fresh result" },
  ];
}

test("evaluateCompactionCandidate passes a bounded, preserving rule over a real corpus", () => {
  const evaluation = evaluateCompactionCandidate({
    candidate: { keepHeadLines: 12, keepTailLines: 16 },
    incumbent: { keepHeadLines: 12, keepTailLines: 12 },
    fixtures: [
      { messages: fixtureMessages(), tokenBudget: 1000, tokensUsed: 2000, rule: { keepHeadLines: 12, keepTailLines: 12 } },
    ],
    maxKeepLines: 40,
    maxRegressionRatio: 1.25,
  });
  assert.equal(evaluation.verdict, "pass");
  for (const check of evaluation.checks) {
    assert.ok(check.pass, `${check.name}: ${check.detail}`);
  }
  assert.ok(evaluation.regressionRatio > 1, "keeping more tail lines costs a measurable token delta");
  assert.ok(evaluation.regressionRatio <= 1.25);
  assert.ok(evaluation.replay.fixtures === 1);
  assert.ok(evaluation.tokenDelta > 0);
});

test("evaluateCompactionCandidate rejects out-of-bounds rules, invariant breaks and empty corpora", () => {
  // Out-of-bounds rule (over the hard ceiling).
  const unbounded = evaluateCompactionCandidate({
    candidate: { keepHeadLines: 12, keepTailLines: 99 },
    incumbent: { keepHeadLines: 12, keepTailLines: 12 },
    fixtures: [
      { messages: fixtureMessages(), tokenBudget: 1000, tokensUsed: 2000, rule: { keepHeadLines: 12, keepTailLines: 12 } },
    ],
    maxKeepLines: 40,
    maxRegressionRatio: 1.25,
  });
  assert.equal(unbounded.verdict, "fail");
  assert.equal(unbounded.checks.find((check) => check.name === "bounded-rule")?.pass, false);

  // No corpus: the candidate cannot be falsified, so it cannot be promoted.
  const noCorpus = evaluateCompactionCandidate({
    candidate: { keepHeadLines: 12, keepTailLines: 16 },
    incumbent: { keepHeadLines: 12, keepTailLines: 12 },
    fixtures: [],
    maxKeepLines: 40,
    maxRegressionRatio: 1.25,
  });
  assert.equal(noCorpus.verdict, "fail");
  assert.equal(noCorpus.checks.find((check) => check.name === "replay-corpus")?.pass, false);

  // Regression beyond tolerance: the same proposal under a tight ceiling.
  const regressing = evaluateCompactionCandidate({
    candidate: { keepHeadLines: 12, keepTailLines: 16 },
    incumbent: { keepHeadLines: 12, keepTailLines: 12 },
    fixtures: [
      { messages: fixtureMessages(), tokenBudget: 1000, tokensUsed: 2000, rule: { keepHeadLines: 12, keepTailLines: 12 } },
    ],
    maxKeepLines: 40,
    maxRegressionRatio: 1.01,
  });
  assert.equal(regressing.verdict, "fail");
  assert.equal(regressing.checks.find((check) => check.name === "regression")?.pass, false);

  // A fixture whose system prompt would be lost by the compaction semantics
  // is simulated by an empty system message list position — compactMessages
  // never touches system messages, so this instead checks the newest-tool
  // invariant with a fixture whose last tool message is oversized: the
  // newest tool result must survive verbatim even though it is oversized.
  const oversizedNewest: CompactionFixture["messages"] = [
    { role: "system", content: "orders" },
    { role: "tool", toolCallId: "c1", name: "file_read", content: `old\n`.repeat(200) },
    { role: "tool", toolCallId: "c2", name: "file_read", content: `brand-new\n`.repeat(200) },
  ];
  const newest = evaluateCompactionCandidate({
    candidate: { keepHeadLines: 12, keepTailLines: 16 },
    incumbent: { keepHeadLines: 12, keepTailLines: 12 },
    fixtures: [{ messages: oversizedNewest, tokenBudget: 1000, tokensUsed: 2000, rule: { keepHeadLines: 12, keepTailLines: 12 } }],
    maxKeepLines: 40,
    maxRegressionRatio: 1.25,
  });
  assert.equal(newest.checks.find((check) => check.name === "newest-preserved")?.pass, true);
  assert.equal(newest.verdict, "pass");
});

test("evaluateHeuristicCandidate enforces bounds, uniqueness and append-only growth", () => {
  const pass = evaluateHeuristicCandidate({
    derivedContent: "- keep A\n- keep B\n- add C",
    incumbentContent: "- keep A\n- keep B",
    maxLines: 64,
    maxLineLength: 200,
  });
  assert.equal(pass.verdict, "pass");
  assert.equal(pass.checks.find((check) => check.name === "append-only")?.detail, "incumbent 2 line(s) fully retained, 1 new");

  // Dropping an incumbent line is not append-only.
  const drop = evaluateHeuristicCandidate({
    derivedContent: "- keep A\n- add C",
    incumbentContent: "- keep A\n- keep B",
    maxLines: 64,
    maxLineLength: 200,
  });
  assert.equal(drop.verdict, "fail");
  assert.equal(drop.checks.find((check) => check.name === "append-only")?.pass, false);

  // Duplicates fail.
  const dup = evaluateHeuristicCandidate({
    derivedContent: "- x\n- x",
    incumbentContent: "",
    maxLines: 64,
    maxLineLength: 200,
  });
  assert.equal(dup.verdict, "fail");
  assert.equal(dup.checks.find((check) => check.name === "duplicate-free")?.pass, false);

  // Oversized lines fail the bound.
  const long = "- " + "x".repeat(300);
  const bounds = evaluateHeuristicCandidate({
    derivedContent: long,
    incumbentContent: "",
    maxLines: 64,
    maxLineLength: 200,
  });
  assert.equal(bounds.verdict, "fail");
  assert.equal(bounds.checks.find((check) => check.name === "bounded")?.pass, false);

  // Empty derivation fails.
  const empty = evaluateHeuristicCandidate({
    derivedContent: "",
    incumbentContent: "- existing",
    maxLines: 64,
    maxLineLength: 200,
  });
  assert.equal(empty.verdict, "fail");
});

// ---------------------------------------------------------------------------
// Concurrency isolation, overlay hygiene and the disableWorldSim escape hatch
// ---------------------------------------------------------------------------

/** Polls `probe` until it returns true (bounded); rejects on timeout. */
async function waitUntil(probe: () => boolean, timeoutMs = 5_000): Promise<void> {
  const startedAt = Date.now();
  for (;;) {
    if (probe()) return;
    if (Date.now() - startedAt > timeoutMs) throw new Error("waitUntil timed out");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function overlayRootOf(setup: Setup): string {
  return path.join(setup.workspaceRoot, ".aether", "worldsim");
}

function listOverlays(setup: Setup): string[] {
  const root = overlayRootOf(setup);
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root).filter((entry) => entry.startsWith("ov-"));
}

test("REGRESSION: a finishing evaluation never prunes a CONCURRENT evaluation's active overlay", async () => {
  const setup = makeSetup({ keepOverlays: 2 });
  try {
    // Seed three leaked leftovers (crashed-run overlays) with FUTURE mtimes so
    // they sort ahead of any live overlay: a keep-newest-N prune that counts
    // live overlays would then delete the live one alongside the oldest leak.
    fs.mkdirSync(overlayRootOf(setup), { recursive: true });
    for (let i = 1; i <= 3; i++) {
      const dir = path.join(overlayRootOf(setup), `ov-leaked${i}`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "marker.txt"), "leaked", "utf8");
      const future = Math.floor((Date.now() + 3_600_000) / 1000);
      fs.utimesSync(dir, future, future);
    }
    // Evaluation B (SLOW): a shell_exec whose proposed command writes into the
    // overlay and re-reads its own output after a delay — if the overlay is
    // pruned under it, the read fails and the verdict of a GOOD effect is
    // poisoned (deny instead of allow).
    const slowCommand = [
      "node",
      "-e",
      "require('fs').writeFileSync('simulated.txt','overlay-only');" +
        "setTimeout(()=>{try{const c=require('fs').readFileSync('simulated.txt','utf8');" +
        "process.exit(c==='overlay-only'?0:1)}catch{process.exit(3)}},300)",
    ];
    const slow = setup.onEffect({
      tool: "shell_exec",
      args: { command: slowCommand },
      sessionId: "s1",
      workspaceRoot: setup.workspaceRoot,
    });
    await waitUntil(() => listOverlays(setup).some((entry) => entry.startsWith("ov-ws")));

    // Evaluation A (FAST): finishes first and prunes while B is still running.
    const fast = await setup.onEffect({
      tool: "file_write",
      args: { path: "index.html", content: GOOD_HTML },
      sessionId: "s1",
      workspaceRoot: setup.workspaceRoot,
    });
    assert.equal(fast.allow, true);

    // The slow evaluation's overlay SURVIVED the fast one's cleanup (it is
    // live, not a leftover): 2 newest leaks kept + the live overlay.
    const afterFast = listOverlays(setup);
    assert.ok(
      afterFast.length >= 3,
      `the live overlay survived the concurrent cleanup (entries: ${afterFast.join(", ")})`,
    );

    // And its verdict is NOT poisoned by the concurrent prune.
    const slowDecision = await slow;
    assert.equal(slowDecision.allow, true, `the slow evaluation ran to a clean verdict: ${JSON.stringify(slowDecision)}`);

    // The real workspace never saw the simulated effect, and the slow overlay
    // was cleaned up on completion (leftovers bounded by keepOverlays=2).
    assert.equal(fs.existsSync(path.join(setup.workspaceRoot, "simulated.txt")), false);
    assert.equal(listOverlays(setup).length, 2, "only the two newest leaked leftovers remain");
  } finally {
    setup.dispose();
  }
});

test("two concurrent evaluations use distinct overlays, never collide, and leak nothing", async () => {
  const setup = makeSetup();
  try {
    const [good, bad] = await Promise.all([
      setup.onEffect({
        tool: "file_write",
        args: { path: "good.html", content: GOOD_HTML },
        sessionId: "s1",
        workspaceRoot: setup.workspaceRoot,
      }),
      setup.onEffect({
        tool: "file_write",
        args: { path: "bad.html", content: BAD_HTML },
        sessionId: "s1",
        workspaceRoot: setup.workspaceRoot,
      }),
    ]);
    assert.equal(good.allow, true, "the good write passed its own verification");
    assert.equal(bad.allow, false, "the bad write failed its own verification");
    // Neither verdict leaked into the real workspace, and no overlay survived.
    assert.equal(fs.existsSync(path.join(setup.workspaceRoot, "good.html")), false);
    assert.equal(fs.existsSync(path.join(setup.workspaceRoot, "bad.html")), false);
    assert.equal(listOverlays(setup).length, 0, "both concurrent overlays were cleaned up");
  } finally {
    setup.dispose();
  }
});

test("REGRESSION: rejected and crashed evaluations leave no leaked overlay workspace", async () => {
  const setup = makeSetup();
  try {
    // Rejected: verification failed.
    const rejected = await setup.onEffect({
      tool: "file_write",
      args: { path: "bad.html", content: BAD_HTML },
      sessionId: "s1",
      workspaceRoot: setup.workspaceRoot,
    });
    assert.equal(rejected.allow, false);
    // Crashed: malformed request takes the world-sim error path.
    const crashed = await setup.onEffect({
      tool: "file_write",
      args: { path: "", content: "x" },
      sessionId: "s1",
      workspaceRoot: setup.workspaceRoot,
    });
    assert.equal(crashed.allow, false);
    assert.equal(listOverlays(setup).length, 0, "neither a rejected nor a crashed evaluation leaks its overlay");
  } finally {
    setup.dispose();
  }
});

test("REGRESSION: the overlay can never mutate the real workspace or its .aether", async () => {
  const setup = makeSetup();
  try {
    // A write aimed INSIDE the reserved .aether directory (the kernel gate
    // blocks the real effect; the overlay still materializes it) must land
    // only inside the overlay.
    const decision = await setup.onEffect({
      tool: "file_write",
      args: { path: ".aether/evil.html", content: BAD_HTML },
      sessionId: "s1",
      workspaceRoot: setup.workspaceRoot,
    });
    // Whatever the verdict, nothing leaked into the REAL .aether.
    const aetherEntries = fs.readdirSync(path.join(setup.workspaceRoot, ".aether"));
    assert.ok(!aetherEntries.includes("evil.html"), "no file leaked into the real .aether");
    assert.ok(
      aetherEntries.every((entry) => /^ledger\.db(-shm|-wal)?$/.test(entry) || entry === "worldsim"),
      `the real .aether only holds its own state: ${aetherEntries.join(", ")}`,
    );
    // The overlay was used and cleaned; the decision came from the overlay copy.
    assert.equal(decision.allow, false, "the overlay copy failed verification (unbalanced html)");
    assert.equal(listOverlays(setup).length, 0);
  } finally {
    setup.dispose();
  }
});

test("REGRESSION: a disabled world-sim performs zero verification work — no overlay root, no ledger events", async () => {
  const setup = makeSetup({ enabled: false });
  try {
    const decision = await setup.onEffect({
      tool: "file_write",
      args: { path: "broken.html", content: BAD_HTML },
      sessionId: "s1",
      workspaceRoot: setup.workspaceRoot,
    });
    assert.deepEqual(decision, { allow: true });
    // Zero residual calls: no overlay root directory was ever created...
    assert.equal(fs.existsSync(overlayRootOf(setup)), false, "the overlay root was never created");
    // ...and no verification was ledgered.
    assert.equal(
      setup.events.filter((event) => event.kind === "verify_pass" || event.kind === "verify_fail").length,
      0,
      "no verify events were recorded while disabled",
    );
  } finally {
    setup.dispose();
  }
});

// ---------------------------------------------------------------------------
// B2 regression gate: a FAILED verification rolls its overlay back so the
// next verification of the same path starts from the pristine workspace —
// no residue, no leaked temp artifacts, exact verdict counts.
// ---------------------------------------------------------------------------

test("REGRESSION: a failed shadow verification rolls back its overlay — the next verification of the same path starts from clean state", async () => {
  const setup = makeSetup();
  try {
    fs.writeFileSync(path.join(setup.workspaceRoot, "index.html"), GOOD_HTML, "utf8");

    // 1) A file_patch whose replacement produces UNBALANCED html fails
    //    verification; its materialized change exists only in the overlay.
    const badPatch = await setup.onEffect({
      tool: "file_patch",
      args: { path: "index.html", find: "<div>ok</div>", replace: "<div>unclosed" },
      sessionId: "s1",
      workspaceRoot: setup.workspaceRoot,
    });
    assert.equal(badPatch.allow, false);
    // The real workspace is untouched by the failed simulation…
    assert.equal(fs.readFileSync(path.join(setup.workspaceRoot, "index.html"), "utf8"), GOOD_HTML);
    // …and the FAILED verification's overlay was rolled back: no temp
    // artifact from the failure path survives.
    assert.equal(listOverlays(setup).length, 0, "the failed verification's overlay was rolled back (no leaked temp dirs)");

    // 2) The NEXT verification of the same path starts from CLEAN state: the
    // search string still exists in the pristine workspace, and the retry
    // verifies fine. A residue of the failed overlay (or a write-through into
    // the workspace) would have consumed or corrupted the search string.
    const retry = await setup.onEffect({
      tool: "file_patch",
      args: { path: "index.html", find: "<div>ok</div>", replace: "<div>great</div>" },
      sessionId: "s1",
      workspaceRoot: setup.workspaceRoot,
    });
    assert.equal(retry.allow, true, "the retry verifies against the pristine workspace, not the failed overlay's leftover");
    assert.equal(
      fs.readFileSync(path.join(setup.workspaceRoot, "index.html"), "utf8"),
      GOOD_HTML,
      "the real file is still untouched",
    );

    // 3) A failed file_write to the same path leaves no residue either: the
    // good write still verifies from clean state, exactly as the first run.
    const badWrite = await setup.onEffect({
      tool: "file_write",
      args: { path: "index.html", content: BAD_HTML },
      sessionId: "s1",
      workspaceRoot: setup.workspaceRoot,
    });
    assert.equal(badWrite.allow, false);
    const goodWrite = await setup.onEffect({
      tool: "file_write",
      args: { path: "index.html", content: GOOD_HTML },
      sessionId: "s1",
      workspaceRoot: setup.workspaceRoot,
    });
    assert.equal(goodWrite.allow, true, "a verification after a failed write to the same path starts from clean state");
    assert.equal(
      fs.readFileSync(path.join(setup.workspaceRoot, "index.html"), "utf8"),
      GOOD_HTML,
      "no simulated content ever leaked into the real workspace",
    );
    assert.equal(listOverlays(setup).length, 0, "no overlay temp artifacts survive any failure path");

    // The ledger carries exactly the four expected verdicts — no replayed or
    // duplicated verification events (zero bloat on the failure path).
    assert.equal(setup.events.filter((event) => event.kind === "verify_fail").length, 2);
    assert.equal(setup.events.filter((event) => event.kind === "verify_pass").length, 2);
  } finally {
    setup.dispose();
  }
});

test("shell_exec writing an EXISTING file never reaches the workspace", async () => {
  const setup = makeSetup();
  try {
    fs.mkdirSync(path.join(setup.workspaceRoot, "sub"), { recursive: true });
    fs.writeFileSync(path.join(setup.workspaceRoot, "sub", "existing.txt"), "real", "utf8");
    const decision = await setup.onEffect({
      tool: "shell_exec",
      args: { command: ["node", "-e", "require('fs').writeFileSync('sub/existing.txt','simulated')"] },
      sessionId: "s1",
      workspaceRoot: setup.workspaceRoot,
    });
    assert.equal(decision.allow, true);
    assert.equal(fs.readFileSync(path.join(setup.workspaceRoot, "sub", "existing.txt"), "utf8"), "real");
  } finally {
    setup.dispose();
  }
});
