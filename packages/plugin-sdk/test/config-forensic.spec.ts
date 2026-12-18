/**
 * @aether/plugin-sdk — config forensic probes: malformed SECTION overrides must
 * fail closed with descriptive errors, never opaque TypeErrors.
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { loadConfig } from "../src/config";

function tempWorkspace(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "aether-config-forensic-"));
}

function writeOverride(workspace: string, override: unknown): string {
  const file = path.join(workspace, ".aether", "aether.config.json");
  fs.mkdirSync(path.join(workspace, ".aether"), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(override), "utf8");
  return file;
}

for (const [section, value] of [
  ["engine", null],
  ["engine", 42],
  ["engine", "fast"],
  ["engine", [1, 2, 3]],
  ["bioMemory", null],
  ["effect", null],
  ["worldSim", 0],
  ["evolution", "1"],
  ["provenance", null],
  ["plugins", 3],
] as Array<[string, unknown]>) {
  test(`REGRESSION: a non-object "${section}" section override fails with a descriptive error (was: TypeError)`, () => {
    const workspace = tempWorkspace();
    try {
      writeOverride(workspace, { [section]: value });
      assert.throws(
        () => loadConfig(workspace),
        (error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          // Fail closed WITH a message that names the offending section — an
          // opaque "Cannot read properties of null (reading 'x')" TypeError
          // is not an actionable validation error.
          return message.includes(`section "${section}"`) && message.includes("object");
        },
      );
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });
}

for (const field of ["workspaceRoot", "aetherDir", "ledgerPath", "snapshotsGitDir", "modelsConfigPath"] as const) {
  test(`REGRESSION: a non-string top-level "${field}" override fails with a descriptive error`, () => {
    const workspace = tempWorkspace();
    try {
      writeOverride(workspace, { [field]: 123 });
      assert.throws(
        () => loadConfig(workspace),
        (error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          return message.includes(field) && message.includes("string");
        },
      );
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });
}

for (const [section, field] of [
  ["plugins", "directory"],
  ["worldSim", "overlayRoot"],
] as Array<[string, string]>) {
  test(`REGRESSION: a non-string "${section}.${field}" override fails with a descriptive error`, () => {
    const workspace = tempWorkspace();
    try {
      writeOverride(workspace, { [section]: { [field]: null } });
      assert.throws(
        () => loadConfig(workspace),
        (error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          return message.includes(`${section}.${field}`) && message.includes("string");
        },
      );
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });
}

// ---------------------------------------------------------------------------
// worldSim scalar fields (overlay hygiene knobs) must be validated: a
// malformed keepOverlays/maxLogChars used to be silently accepted and turned
// into runtime misbehavior (pruning EVERY overlay, truncating every log to "").
// ---------------------------------------------------------------------------

for (const [field, value, expectation] of [
  ["keepOverlays", -1, "non-negative integer"],
  ["keepOverlays", 1.5, "non-negative integer"],
  ["keepOverlays", "2", "non-negative integer"],
  ["maxLogChars", 0, "positive integer"],
  ["maxLogChars", -8000, "positive integer"],
  ["maxLogChars", 8_000.5, "positive integer"],
  ["maxLogChars", "big", "positive integer"],
  ["enabled", "false", "boolean"],
  ["enabled", 1, "boolean"],
  ["enabled", null, "boolean"],
] as Array<[string, unknown, string]>) {
  test(`REGRESSION: a malformed worldSim.${field} override (${JSON.stringify(value)}) fails closed with a descriptive error`, () => {
    const workspace = tempWorkspace();
    try {
      writeOverride(workspace, { worldSim: { [field]: value } });
      assert.throws(
        () => loadConfig(workspace),
        (error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          return message.includes(`worldSim.${field}`) && message.includes(expectation);
        },
        `worldSim.${field} = ${JSON.stringify(value)} must fail closed`,
      );
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });
}

test("a well-formed worldSim keepOverlays override of 0 is legitimate (keep no leftovers)", () => {
  const workspace = tempWorkspace();
  try {
    writeOverride(workspace, { worldSim: { keepOverlays: 0 } });
    const config = loadConfig(workspace);
    assert.equal(config.worldSim.keepOverlays, 0);
    assert.equal(config.worldSim.maxLogChars, 8_000, "untouched worldSim defaults survive");
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("a well-formed section override still deep-merges over the defaults", () => {
  const workspace = tempWorkspace();
  try {
    writeOverride(workspace, { engine: { maxRouterSteps: 3 } });
    const config = loadConfig(workspace);
    assert.equal(config.engine.maxRouterSteps, 3);
    assert.equal(config.engine.maxWorkerTurns, 12, "untouched engine defaults survive");
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Duplicate JSON object keys in aether.config.json: JSON.parse silently keeps
// only the LAST entry of a duplicated key, so an author who writes two "engine"
// sections (or two "sessionTokenBudget" fields) loses the FIRST one's settings
// without any signal. Same fail-closed discipline as the models config.
// ---------------------------------------------------------------------------

/** Writes RAW config text (bypasses JSON.stringify — keeps duplicate keys). */
function writeRawOverride(workspace: string, text: string): void {
  const file = path.join(workspace, ".aether", "aether.config.json");
  fs.mkdirSync(path.join(workspace, ".aether"), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
}

test("REGRESSION: a duplicate section key in aether.config.json fails closed naming the duplicate", () => {
  const workspace = tempWorkspace();
  try {
    // Two "engine" sections: the first one's sessionTokenBudget (and everything
    // else in it) is silently DROPPED by JSON.parse's last-wins — the merged
    // config then runs with the default budget and the author never learns.
    writeRawOverride(
      workspace,
      '{"engine":{"sessionTokenBudget":1000},"engine":{"maxRouterSteps":3}}',
    );
    assert.throws(
      () => loadConfig(workspace),
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        return message.includes("duplicate") && message.includes("engine");
      },
      "the duplicated section must be rejected with its name",
    );
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("REGRESSION: a duplicate field key inside a section fails closed too", () => {
  const workspace = tempWorkspace();
  try {
    writeRawOverride(
      workspace,
      '{"bioMemory":{"keepHeadLines":5,"keepHeadLines":8}}',
    );
    assert.throws(() => loadConfig(workspace), /duplicate.*"keepHeadLines"/);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("REGRESSION: escape-spelled duplicate keys (\\uXXXX) in aether.config.json fail closed too", () => {
  const workspace = tempWorkspace();
  try {
    // `"wor\\u006cdSim"` and `"worldSim"` decode to the same object key: the
    // first section (enabled=false) is silently overwritten by the second —
    // a disabled world-sim instruction that never took effect.
    writeRawOverride(
      workspace,
      '{"wor\\u006cdSim":{"enabled":false},"worldSim":{"keepOverlays":0}}',
    );
    assert.throws(() => loadConfig(workspace), /duplicate.*"worldSim"/);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("a config without duplicate keys still loads (no false positives from the scanner)", () => {
  const workspace = tempWorkspace();
  try {
    // Nested sections with repeated FIELD names in DIFFERENT objects are legal;
    // a string VALUE containing an escaped quote must not trip the scanner.
    writeRawOverride(
      workspace,
      '{"effect":{"allowedCommands":["node"]},"engine":{"maxRouterSteps":3},' +
        '"worldSim":{"commands":["echo \\"ok\\""]}}',
    );
    const config = loadConfig(workspace);
    assert.equal(config.engine.maxRouterSteps, 3);
    assert.deepEqual(config.worldSim.commands, ['echo "ok"']);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});
