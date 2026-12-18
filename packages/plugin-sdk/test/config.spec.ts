/**
 * @aether/plugin-sdk — configuration loading, deep merging and validation, and
 * the worker tool schema surface.
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { defaultConfig, loadConfig, mergeConfig } from "../src/config";
import { MUTATING_TOOLS } from "../src/types";
import { WORKER_TOOL_SCHEMAS } from "../src/tool-schemas";

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "aether-config-"));
}

test("defaultConfig anchors every artifact under the workspace .aether directory", () => {
  const root = tempDir();
  try {
    const config = defaultConfig(root);
    assert.equal(config.workspaceRoot, path.resolve(root));
    assert.equal(config.aetherDir, path.join(root, ".aether"));
    assert.equal(config.ledgerPath, path.join(root, ".aether", "ledger.db"));
    assert.equal(config.snapshotsGitDir, path.join(root, ".aether", "snapshots.git"));
    assert.equal(config.snapshotsRef, "refs/aether/snapshots");
    assert.ok(config.effect.allowedCommands.includes("node"));
    assert.ok(!config.effect.envPassthrough.includes("DATABASE_URL"), "no credential-ish defaults");
    assert.equal(config.provenance.enrichment, "off");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("mergeConfig merges objects per key and replaces arrays wholesale", () => {
  const base = defaultConfig("/tmp/w");
  const merged = mergeConfig(base, {
    effect: { allowedCommands: ["only-node"] },
    bioMemory: { compactionThreshold: 0.5 },
  });
  assert.deepEqual(merged.effect.allowedCommands, ["only-node"]);
  assert.equal(merged.bioMemory.compactionThreshold, 0.5);
  assert.equal(merged.bioMemory.contextBudgetTokens, base.bioMemory.contextBudgetTokens);
  assert.equal(merged.effect.maxFileWriteBytes, base.effect.maxFileWriteBytes);
  // Scalars and undefined overrides.
  assert.equal(mergeConfig({ a: 1 }, { a: 2 }).a, 2);
  assert.equal(mergeConfig({ a: 1 }, { a: undefined }).a, 1);
  assert.deepEqual(mergeConfig({ a: 1 }, 42), { a: 1 }, "non-object override ignored");
});

test("loadConfig reads .aether/aether.config.json and resolves paths", () => {
  const root = tempDir();
  try {
    fs.mkdirSync(path.join(root, ".aether"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".aether", "aether.config.json"),
      JSON.stringify({
        effect: { allowedDomains: ["api.example.com"], allowedCommands: ["node"] },
        engine: { maxRouterSteps: 3 },
      }),
      "utf8",
    );
    const config = loadConfig(root);
    assert.deepEqual(config.effect.allowedDomains, ["api.example.com"]);
    assert.deepEqual(config.effect.allowedCommands, ["node"]);
    assert.equal(config.engine.maxRouterSteps, 3);
    assert.equal(config.engine.maxWorkerTurns, defaultConfig(root).engine.maxWorkerTurns);
    assert.ok(path.isAbsolute(config.ledgerPath));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("loadConfig rejects malformed config files descriptively", () => {
  const root = tempDir();
  try {
    fs.mkdirSync(path.join(root, ".aether"), { recursive: true });
    const file = path.join(root, ".aether", "aether.config.json");

    fs.writeFileSync(file, "{ not json", "utf8");
    assert.throws(() => loadConfig(root), /not valid JSON/);

    fs.writeFileSync(file, "[1,2]", "utf8");
    assert.throws(() => loadConfig(root), /must contain a JSON object/);

    fs.writeFileSync(
      file,
      JSON.stringify({ effect: { allowedCommands: "node" } }),
      "utf8",
    );
    assert.throws(() => loadConfig(root), /allowedCommands.*array of strings/);

    fs.writeFileSync(
      file,
      JSON.stringify({ bioMemory: { compactionThreshold: 2 } }),
      "utf8",
    );
    assert.throws(() => loadConfig(root), /compactionThreshold/);

    fs.writeFileSync(
      file,
      JSON.stringify({ provenance: { enrichment: "gpt4" } }),
      "utf8",
    );
    assert.throws(() => loadConfig(root), /enrichment/);

    fs.writeFileSync(file, JSON.stringify({ engine: { maxRouterSteps: -1 } }), "utf8");
    assert.throws(() => loadConfig(root), /engine\.maxRouterSteps/);

    // REGRESSION: the compaction line-keeping parameters feed slicing and are
    // the incumbent baseline evolution candidates are compared against —
    // zero, negative and fractional values must fail closed at load time.
    fs.writeFileSync(file, JSON.stringify({ bioMemory: { keepHeadLines: 0 } }), "utf8");
    assert.throws(() => loadConfig(root), /bioMemory\.keepHeadLines.*positive integer/);

    fs.writeFileSync(file, JSON.stringify({ bioMemory: { keepTailLines: 2.5 } }), "utf8");
    assert.throws(() => loadConfig(root), /bioMemory\.keepTailLines.*positive integer/);

    fs.writeFileSync(file, JSON.stringify({ bioMemory: { keepTailLines: -4 } }), "utf8");
    assert.throws(() => loadConfig(root), /bioMemory\.keepTailLines.*positive integer/);

    // The session token budget is validated like every other engine bound.
    fs.writeFileSync(file, JSON.stringify({ engine: { sessionTokenBudget: 0 } }), "utf8");
    assert.throws(() => loadConfig(root), /engine\.sessionTokenBudget/);

    // REGRESSION: the wall-clock and cost budget ceilings are optional additive
    // engine fields — present-but-non-positive values must fail closed at load
    // time instead of silently zeroing a budget that would block every call.
    fs.writeFileSync(file, JSON.stringify({ engine: { sessionWallClockBudgetMs: 0 } }), "utf8");
    assert.throws(() => loadConfig(root), /engine\.sessionWallClockBudgetMs.*positive/);

    fs.writeFileSync(file, JSON.stringify({ engine: { sessionWallClockBudgetMs: -5 } }), "utf8");
    assert.throws(() => loadConfig(root), /engine\.sessionWallClockBudgetMs.*positive/);

    fs.writeFileSync(file, JSON.stringify({ engine: { sessionCostBudgetUsd: 0 } }), "utf8");
    assert.throws(() => loadConfig(root), /engine\.sessionCostBudgetUsd.*positive/);

    fs.writeFileSync(file, JSON.stringify({ engine: { sessionCostBudgetUsd: "free" } }), "utf8");
    assert.throws(() => loadConfig(root), /engine\.sessionCostBudgetUsd.*positive/);

    // Valid overrides pass.
    fs.writeFileSync(file, JSON.stringify({ bioMemory: { keepHeadLines: 8, keepTailLines: 20 } }), "utf8");
    const valid = loadConfig(root);
    assert.equal(valid.bioMemory.keepHeadLines, 8);
    assert.equal(valid.bioMemory.keepTailLines, 20);
    assert.ok(valid.engine.sessionTokenBudget > 0, "a sane session budget default is anchored");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("REGRESSION: engine budget defaults anchor latency (15 min), wall clock (30 min) and no cost stop", () => {
  const root = tempDir();
  try {
    const config = defaultConfig(root);
    assert.equal(config.engine.sessionLatencyBudgetMs, 900_000);
    assert.equal(config.engine.sessionWallClockBudgetMs, 1_800_000);
    // The cost budget is disabled by default: unconfigured means no cost stop
    // and cost reporting stays costUsd-only.
    assert.equal(config.engine.sessionCostBudgetUsd, undefined);

    // Explicit overrides survive a load.
    fs.mkdirSync(path.join(root, ".aether"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".aether", "aether.config.json"),
      JSON.stringify({ engine: { sessionWallClockBudgetMs: 60_000, sessionCostBudgetUsd: 2.5 } }),
      "utf8",
    );
    const loaded = loadConfig(root);
    assert.equal(loaded.engine.sessionWallClockBudgetMs, 60_000);
    assert.equal(loaded.engine.sessionCostBudgetUsd, 2.5);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("worker tool schemas cover exactly the kernel tools", () => {
  assert.deepEqual(
    WORKER_TOOL_SCHEMAS.map((schema) => schema.function.name).sort(),
    ["file_delete", "file_patch", "file_read", "file_write", "shell_exec"],
  );
  for (const schema of WORKER_TOOL_SCHEMAS) {
    assert.equal(schema.type, "function");
    assert.equal(typeof schema.function.description, "string");
    assert.equal((schema.function.parameters as { type: string }).type, "object");
  }
  assert.deepEqual([...MUTATING_TOOLS].sort(), [
    "file_delete",
    "file_patch",
    "file_write",
    "shell_exec",
  ]);
});
