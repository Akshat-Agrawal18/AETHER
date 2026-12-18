/**
 * @aether/orchestrator — worker prompt assembly tests: distilled-memory
 * injection is bounded (per skill AND in total), so a long-lived workspace
 * cannot quietly inflate every worker's token bill.
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { normalizePlan } from "../src/router-tools";
import {
  AGENTS_MD_MAX_CHARS,
  SKILL_TOTAL_MAX_CHARS,
  buildWorkerSystemPrompt,
  hasDistilledMemory,
} from "../src/prompts";

function tempWorkspace(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-prompts-"));
  fs.mkdirSync(path.join(root, ".aether"), { recursive: true });
  return root;
}

function subtask(goal: string) {
  return normalizePlan([{ goal }])[0];
}

test("worker system prompt injects heuristics and small skills verbatim", () => {
  const root = tempWorkspace();
  try {
    fs.writeFileSync(path.join(root, ".aether", "AGENTS.md"), "# AETHER distilled heuristics\n\n- always close tags\n", "utf8");
    fs.mkdirSync(path.join(root, ".aether", "skills"), { recursive: true });
    fs.writeFileSync(path.join(root, ".aether", "skills", "alpha.md"), "# Alpha\nbe careful", "utf8");
    fs.writeFileSync(path.join(root, ".aether", "skills", "beta.md"), "# Beta\nbe quick", "utf8");

    const prompt = buildWorkerSystemPrompt(subtask("do the thing"), root);
    assert.match(prompt, /Distilled heuristics:/);
    assert.match(prompt, /- always close tags/);
    assert.match(prompt, /### Alpha/);
    assert.match(prompt, /### Beta/);
    assert.equal(hasDistilledMemory(root), true);
    // Deterministic assembly: same workspace, byte-identical prompt.
    assert.equal(buildWorkerSystemPrompt(subtask("do the thing"), root), prompt);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("REGRESSION: total skill injection is capped by a token budget", () => {
  const root = tempWorkspace();
  try {
    fs.writeFileSync(path.join(root, ".aether", "AGENTS.md"), "# AETHER distilled heuristics\n", "utf8");
    const skillsDir = path.join(root, ".aether", "skills");
    fs.mkdirSync(skillsDir, { recursive: true });
    // Ten "skills" of ~2000 chars each: ~20k chars total, far beyond the
    // 8k budget. Without the total cap every one of them would ride along in
    // EVERY worker system prompt.
    for (let i = 0; i < 10; i += 1) {
      const name = `skill-${String(i).padStart(2, "0")}.md`;
      fs.writeFileSync(path.join(skillsDir, name), `# Skill ${i}\n${"x".repeat(1900)}`, "utf8");
    }

    const prompt = buildWorkerSystemPrompt(subtask("do the thing"), root);
    const skillBudget = prompt.length;
    assert.ok(
      skillBudget < AGENTS_MD_MAX_CHARS + SKILL_TOTAL_MAX_CHARS + 1200,
      `prompt bounded: ${skillBudget} chars (heuristics ${AGENTS_MD_MAX_CHARS} + skills ${SKILL_TOTAL_MAX_CHARS} + base)`,
    );
    // The overflow is reported, not silent, and deterministic. Four ~1.9k-char
    // skills fit the 8k budget; the remaining six are dropped with a marker.
    assert.match(prompt, /\[6 more distilled skill\(s\) not injected/);
    assert.equal(buildWorkerSystemPrompt(subtask("do the thing"), root), prompt);
    // The earliest (name-sorted) skills are the ones that survive.
    assert.match(prompt, /### Skill 0/);
    assert.equal(prompt.includes("### Skill 4"), false, "skills beyond the budget are dropped");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a fresh workspace has no distilled memory", () => {
  const root = tempWorkspace();
  try {
    assert.equal(hasDistilledMemory(root), false);
    const prompt = buildWorkerSystemPrompt(subtask("do the thing"), root);
    assert.doesNotMatch(prompt, /Distilled heuristics:/);
    assert.doesNotMatch(prompt, /Skills:/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
