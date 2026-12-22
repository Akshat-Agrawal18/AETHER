/**
 * @aether/cli — program structure and pure output formatting tests. The
 * command actions themselves are exercised end-to-end against the built
 * binary by the root integration suite (test/integration.spec.ts).
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { Command } from "commander";
import { CLI_VERSION_OUTPUT, createProgram } from "../src/bin/aether";
import * as cli from "../src/index";
import { color, colorEnabled, fmtClock, fmtTokens, fmtUsd, printEventLine, renderEventLine, shortSha, toneForStatus, truncate } from "../src/output";
import {
  LOCKED_EXIT_CODE,
  lockConflictMessage,
  runUnderWorkspaceLock,
  workspaceAetherDir,
} from "../src/lock";
import {
  MAX_GOAL_CHARS,
  MAX_MAX_STEPS,
  MAX_NODE_REF_CHARS,
  MAX_OVERRIDE_CHARS,
  MAX_SESSION_ID_CHARS,
  validateGoal,
  validateMaxSteps,
  validateNodeRef,
  validateOverridePrompt,
  validateSessionId,
} from "../src/validate";
import {
  LEDGER_FAILED_HELP_NOTE,
  LEDGER_VERIFY_FAILED_EXIT_CODE,
  ledgerKeyProvisioning,
  renderLedgerLine,
} from "../src/commands/status";
import { AETHER_LEDGER_HMAC_KEY_ENV, LEDGER_KEYFILE_NAME } from "@aether/kernel";

test("the program exposes every documented command", () => {
  const program = createProgram();
  const names = program.commands.map((command) => command.name());
  for (const expected of ["run", "sleep", "sessions", "status", "rewind", "fork"]) {
    assert.ok(names.includes(expected), `missing command: ${expected}`);
  }
  const dev = program.commands.find((command: Command) => command.name() === "dev");
  assert.deepEqual(
    dev?.commands.map((command) => command.name()),
    ["inspect"],
    "aether dev inspect exists",
  );
  assert.equal(program.name(), "aether");
  assert.equal(CLI_VERSION_OUTPUT, "aether 0.1.0 // AETHER RUNTIME");
});

test("the package entry point re-exports the public surface (package.json main is truthful)", () => {
  // REGRESSION: package.json declared main/types as dist/index.js while no
  // src/index.ts existed — `import "@aether/cli"` would have 404'd.
  for (const member of [
    "CLI_NAME",
    "CLI_VERSION_OUTPUT",
    "createProgram",
    "main",
    "runRun",
    "runSleep",
    "runSessions",
    "runInspect",
    "runRewind",
    "runFork",
    "runStatus",
    "withRuntime",
  ]) {
    assert.ok(member in cli, `missing export: ${member}`);
  }
});

test("run/fork validate --max-steps eagerly", () => {
  const program = createProgram();
  const run = program.commands.find((command: Command) => command.name() === "run");
  assert.throws(
    () => run?.parse(["some goal", "--max-steps", "0"], { from: "user" }),
    /invalid --max-steps value: 0/,
  );
  assert.throws(
    () => run?.parse(["some goal", "--max-steps", "abc"], { from: "user" }),
    /invalid --max-steps value: abc/,
  );
});

test("run/fork --max-steps enforces the studio's 1..1000 integer bound (parity)", () => {
  const program = createProgram();
  const run = program.commands.find((command: Command) => command.name() === "run");
  const fork = program.commands.find((command: Command) => command.name() === "fork");
  // Neuter the actions: the LEGAL parses below must not boot a runtime.
  run?.action(async () => {});
  fork?.action(async () => {});

  // REGRESSION: the CLI used to accept any positive integer (and silently
  // floored fractions via parseInt) while POST /api/run 400s maxSteps > 1000
  // or non-integers. Both surfaces must reject the same values.
  assert.throws(
    () => run?.parse(["some goal", "--max-steps", "1001"], { from: "user" }),
    /invalid --max-steps value: 1001 \(maxSteps must be <= 1000\)/,
  );
  assert.throws(
    () => run?.parse(["some goal", "--max-steps", "999999"], { from: "user" }),
    /maxSteps must be <= 1000/,
  );
  // Fractional and scientific forms are integers on neither surface.
  assert.throws(
    () => run?.parse(["some goal", "--max-steps", "3.5"], { from: "user" }),
    /invalid --max-steps value: 3\.5 \(maxSteps must be an integer\)/,
  );
  assert.throws(
    () => fork?.parse(["s", "step_01", "p", "--max-steps", "1e3"], { from: "user" }),
    /invalid --max-steps value: 1e3 \(maxSteps must be an integer\)/,
  );
  // The boundary itself parses: 1 and 1000 are both legal.
  run?.parse(["some goal", "--max-steps", "1000"], { from: "user" });
  assert.equal(run?.opts<{ maxSteps?: number }>().maxSteps, 1000);
  run?.parse(["some goal", "--max-steps", "1"], { from: "user" });
  assert.equal(run?.opts<{ maxSteps?: number }>().maxSteps, 1);
});

test("argument validators mirror the studio's zod bounds and message phrasing", () => {
  // Non-empty bounds.
  assert.equal(validateGoal(""), "goal must be a non-empty string");
  assert.equal(validateSessionId(""), "sessionId must be a non-empty string");
  assert.equal(validateNodeRef(""), "nodeRef must be a non-empty string");
  assert.equal(validateOverridePrompt(""), "overridePrompt must be a non-empty string");

  // Length ceilings — the exact numbers the studio routes enforce.
  assert.equal(validateGoal("x".repeat(MAX_GOAL_CHARS + 1)), `goal must be at most ${MAX_GOAL_CHARS} characters`);
  assert.equal(
    validateSessionId("x".repeat(MAX_SESSION_ID_CHARS + 1)),
    `sessionId must be at most ${MAX_SESSION_ID_CHARS} characters`,
  );
  assert.equal(
    validateNodeRef("x".repeat(MAX_NODE_REF_CHARS + 1)),
    `nodeRef must be at most ${MAX_NODE_REF_CHARS} characters`,
  );
  assert.equal(
    validateOverridePrompt("x".repeat(MAX_OVERRIDE_CHARS + 1)),
    `overridePrompt must be at most ${MAX_OVERRIDE_CHARS} characters`,
  );

  // Valid values pass every validator.
  assert.equal(validateGoal("build a landing page"), null);
  assert.equal(validateSessionId("sess_0f3ac21b9d7e"), null);
  assert.equal(validateNodeRef("sess_0f3ac21b9d7e#step_02"), null);
  assert.equal(validateOverridePrompt("make the headline say FORKED"), null);

  // maxSteps — same phrasing as the studio's zod schema.
  assert.equal(validateMaxSteps(1), null);
  assert.equal(validateMaxSteps(MAX_MAX_STEPS), null);
  assert.equal(validateMaxSteps(0), "maxSteps must be >= 1");
  assert.equal(validateMaxSteps(-3), "maxSteps must be >= 1");
  assert.equal(validateMaxSteps(MAX_MAX_STEPS + 1), `maxSteps must be <= ${MAX_MAX_STEPS}`);
  assert.equal(validateMaxSteps(3.5), "maxSteps must be an integer");
  assert.equal(validateMaxSteps(Number.NaN), "maxSteps must be an integer");
});

test("--workspace is accepted before AND after the subcommand", () => {
  const program = createProgram();
  const sessions = program.commands.find((command: Command) => command.name() === "sessions");
  // Neuter the action: this verifies FLAG WIRING only.
  sessions?.action(async () => {});

  // Global form: aether --workspace /tmp/w sessions
  program.parse(["--workspace", "/tmp/global-w", "sessions"], { from: "user" });
  assert.equal(program.opts<{ workspace?: string }>().workspace, "/tmp/global-w");

  // Per-command form: aether sessions --workspace /tmp/w
  sessions?.parse(["--workspace", "/tmp/cmd-w"], { from: "user" });
  assert.equal(sessions?.opts<{ workspace?: string }>().workspace, "/tmp/cmd-w");
});

test("commands parse their expected options", () => {
  const program = createProgram();
  const fork = program.commands.find((command: Command) => command.name() === "fork");
  const inspect = program.commands
    .find((command: Command) => command.name() === "dev")
    ?.commands.find((command) => command.name() === "inspect");
  // Neuter the actions: this test verifies OPTION WIRING only (the real
  // commands run end-to-end in the root integration suite).
  fork?.action(async () => {});
  inspect?.action(async () => {});

  fork?.parse(
    ["sess_x", "step_02", "make it blue", "--max-steps", "3", "--workspace", "/tmp/w"],
    { from: "user" },
  );
  const options = fork?.opts<{ maxSteps?: number; workspace?: string }>();
  assert.equal(options?.maxSteps, 3);
  assert.equal(options?.workspace, "/tmp/w");

  inspect?.parse(["sess_x", "--enrich", "local", "--pretty"], { from: "user" });
  const inspectOptions = inspect?.opts<{ enrich: string; pretty: boolean }>();
  assert.equal(inspectOptions?.enrich, "local");
  assert.equal(inspectOptions?.pretty, true);
});

test("color honors NO_COLOR per call", () => {
  const previous = process.env.NO_COLOR;
  try {
    delete process.env.NO_COLOR;
    assert.equal(colorEnabled(), true);
    const colored = color("emerald", "ok");
    assert.ok(colored.includes("\u001b[38;2;16;185;129m"));
    assert.ok(colored.endsWith("\u001b[0m"));

    process.env.NO_COLOR = "1";
    assert.equal(colorEnabled(), false);
    assert.equal(color("emerald", "ok"), "ok");
  } finally {
    if (previous === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = previous;
  }
});

test("pure formatters behave", () => {
  assert.equal(shortSha("0123456789abcdef"), "01234567");
  assert.equal(shortSha(null), "-");
  assert.equal(fmtTokens(1204), "1,204");
  assert.equal(truncate("hello world", 8), "hello w…");
  assert.equal(truncate("already-short", 40), "already-short");
  const clock = fmtClock(0);
  assert.match(clock, /^\d{2}:\d{2}:\d{2}$/);
});

test("toneForStatus maps the studio palette", () => {
  assert.equal(toneForStatus("completed"), "emerald");
  assert.equal(toneForStatus("committed"), "emerald");
  assert.equal(toneForStatus("simulated"), "amber");
  assert.equal(toneForStatus("active"), "amber");
  assert.equal(toneForStatus("reverted"), "rose");
  assert.equal(toneForStatus("blocked"), "rose");
  assert.equal(toneForStatus("forked"), "sky");
  assert.equal(toneForStatus("anything-else"), "zinc");
});

test("renderEventLine renders one compact line per engine event", () => {
  const done = renderEventLine({
    type: "run_done",
    ts: Date.now(),
    sessionId: "s",
    data: { status: "completed", steps: 3 },
  });
  assert.equal(done.tone, "emerald");
  assert.match(done.text, /^done · completed · 3 steps$/);

  const failed = renderEventLine({
    type: "run_failed",
    ts: Date.now(),
    sessionId: "s",
    message: "endpoint down",
  });
  assert.equal(failed.tone, "rose");
  assert.match(failed.text, /^fail · endpoint down$/);

  const tool = renderEventLine({
    type: "worker_tool",
    ts: Date.now(),
    sessionId: "s",
    taskId: "task_01",
    data: { tool: "file_write", target: "index.html", ok: true, exitCode: 0 },
  });
  assert.equal(tool.tone, "emerald");
  assert.match(tool.text, /^task_01 · file_write index.html · ok \(exit 0\)$/);

  const tokens = renderEventLine({
    type: "token_usage",
    ts: Date.now(),
    sessionId: "s",
    data: { purpose: "router", promptTokens: 120, completionTokens: 8 },
  });
  assert.equal(tokens.tone, "zinc");
  assert.match(tokens.text, /^tokens · router · 120\+8$/);

  const unknown = renderEventLine({ type: "future_event" as never, ts: Date.now(), sessionId: "s" });
  assert.equal(unknown.tone, "zinc");
  assert.match(unknown.text, /^future_event/);
});

test("renderEventLine surfaces the per-call latency on token_usage events (cost parity with the studio)", () => {
  // The engine's token_usage events carry elapsedMs since the session latency
  // budget landed; the CLI cost line and the studio's stream render it the
  // same way (` · <ms>ms` appended, never a second line).
  const withElapsed = renderEventLine({
    type: "token_usage",
    ts: Date.now(),
    sessionId: "s",
    data: { purpose: "router", promptTokens: 120, completionTokens: 8, elapsedMs: 412.6 },
  });
  assert.match(withElapsed.text, /^tokens · router · 120\+8 · 413ms$/);

  // Fractional milliseconds round; 0 still shows (an honest 0ms call).
  const zero = renderEventLine({
    type: "token_usage",
    ts: Date.now(),
    sessionId: "s",
    data: { purpose: "worker", promptTokens: 1, completionTokens: 1, elapsedMs: 0 },
  });
  assert.match(zero.text, /· 0ms$/);

  // Absent or negative elapsedMs adds nothing (zero bloat, old shapes safe).
  const without = renderEventLine({
    type: "token_usage",
    ts: Date.now(),
    sessionId: "s",
    data: { purpose: "worker", promptTokens: 3, completionTokens: 4 },
  });
  assert.match(without.text, /^tokens · worker · 3\+4$/);
  const negative = renderEventLine({
    type: "token_usage",
    ts: Date.now(),
    sessionId: "s",
    data: { purpose: "worker", promptTokens: 3, completionTokens: 4, elapsedMs: -1 },
  });
  assert.equal(negative.text, without.text);
});

test("renderEventLine never renders an explicit ok:false tool event as success", () => {
  // REGRESSION: the old precedence treated { ok: false } without an exitCode
  // as success ("exitCode undefined ⇒ ok"); an explicit denial must stay rose.
  const denied = renderEventLine({
    type: "worker_tool",
    ts: Date.now(),
    sessionId: "s",
    taskId: "task_01",
    data: { tool: "shell_exec", ok: false },
  });
  assert.equal(denied.tone, "rose");
  assert.match(denied.text, /^task_01 · shell_exec · fail$/);

  // The engine's real paired shape stays honest in both directions.
  const failed = renderEventLine({
    type: "worker_tool",
    ts: Date.now(),
    sessionId: "s",
    taskId: "task_01",
    data: { tool: "file_patch", target: "ghost.txt", ok: false, exitCode: 1 },
  });
  assert.equal(failed.tone, "rose");
  assert.match(failed.text, /^task_01 · file_patch ghost\.txt · fail \(exit 1\)$/);
});


test("renderEventLine digs the engine's real terminal-event shape (data.result)", () => {
  // Exact shape emitted by RouterWorkerEngine.run(): message = summary,
  // data = { result: RunResult }. REGRESSION: the status used to render as the
  // summary text in zinc; it must render the status + step count in emerald.
  const engineShape = renderEventLine({
    type: "run_done",
    ts: Date.now(),
    sessionId: "s",
    message: "landing page built",
    data: {
      result: {
        sessionId: "s",
        status: "completed",
        summary: "landing page built",
        steps: [{}, {}, {}],
        tokens: { prompt: 30, completion: 12 },
        previewFile: "index.html",
      },
    },
  });
  assert.equal(engineShape.tone, "emerald");
  assert.match(engineShape.text, /^done · completed · 3 steps · landing page built$/);

  // Failed runs keep the rose tone and surface the error message.
  const engineFailed = renderEventLine({
    type: "run_failed",
    ts: Date.now(),
    sessionId: "s",
    message: "all 2 subtask steps failed",
    data: { error: "all 2 subtask steps failed", result: { status: "failed" } },
  });
  assert.equal(engineFailed.tone, "rose");
  assert.match(engineFailed.text, /^fail · all 2 subtask steps failed$/);
});

test("renderEventLine renders the worker context-budget ping, never a literal 'status'", () => {
  // Exact shape emitted before every worker model call: no `status` field, only
  // tokensUsed/budget. REGRESSION: this used to print `task_01 · status`.
  const budgetPing = renderEventLine({
    type: "worker_status",
    ts: Date.now(),
    sessionId: "s",
    taskId: "task_01",
    workerId: "worker_a",
    data: { tokensUsed: 501, budget: 12000 },
  });
  assert.equal(budgetPing.tone, "zinc");
  assert.match(budgetPing.text, /^task_01 · 501\/12,000 tok$/);

  // A real status field still renders as a status line.
  const statusLine = renderEventLine({
    type: "worker_status",
    ts: Date.now(),
    sessionId: "s",
    taskId: "task_01",
    data: { status: "completed" },
  });
  assert.equal(statusLine.tone, "emerald");
  assert.match(statusLine.text, /^task_01 · completed$/);
});

test("renderEventLine counts the router plan's subtasks array", () => {
  const plan = renderEventLine({
    type: "router_plan",
    ts: Date.now(),
    sessionId: "s",
    data: { subtasks: [{ id: "task_01" }, { id: "task_02" }] },
  });
  assert.equal(plan.tone, "zinc");
  assert.match(plan.text, /^router · plan \(2 steps\)$/);
});

// ---------------------------------------------------------------------------
// Cross-process workspace run lock
// ---------------------------------------------------------------------------

/** Captures stderr lines written while `fn` runs (the CLI's error channel). */
async function captureStderr(fn: () => Promise<number>): Promise<{ code: number; stderr: string }> {
  const chunks: string[] = [];
  const original = process.stderr.write.bind(process.stderr);
  (process.stderr as { write: unknown }).write = ((chunk: string) => {
    chunks.push(String(chunk));
    return true;
  }) as unknown;
  try {
    const code = await fn();
    return { code, stderr: chunks.join("") };
  } finally {
    (process.stderr as { write: unknown }).write = original;
  }
}

/** A live foreign process (its pid blocks the lock; it is not THIS process). */
function spawnLiveForeignPid(): { pid: number; stop(): void } {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], {
    stdio: "ignore",
  });
  return {
    pid: child.pid ?? -1,
    stop() {
      child.kill("SIGKILL");
    },
  };
}

test("lockConflictMessage renders the uniform message (pid named when known)", () => {
  assert.equal(
    lockConflictMessage(4242),
    "workspace is locked by another aether process (pid 4242)",
  );
  // No readable holder (a corrupt lock file): the message omits the parens.
  assert.equal(
    lockConflictMessage(undefined),
    "workspace is locked by another aether process",
  );
  assert.equal(LOCKED_EXIT_CODE, 3);
});

test("the program documents the lock exit code on every mutating command", () => {
  const program = createProgram();
  const mutating = new Set(["run", "sleep", "rewind", "fork"]);
  for (const command of program.commands) {
    if (!mutating.has(command.name())) continue;
    const description = command.description();
    assert.match(
      description,
      /exits 3 when the workspace is locked by another aether process/,
      `${command.name()} documents the lock exit code`,
    );
  }
});

// ---------------------------------------------------------------------------
// Failed-verdict exit semantics + keyed-chain provisioning surface
// ---------------------------------------------------------------------------

test("the program documents the ledger-FAILED exit code on status", () => {
  const program = createProgram();
  const status = program.commands.find((command: Command) => command.name() === "status");
  assert.match(
    status?.description() ?? "",
    /exits 4 when the ledger verify verdict is FAILED/,
    "status documents exit 4",
  );
  assert.equal(LEDGER_VERIFY_FAILED_EXIT_CODE, 4, "distinct from exit 3 (lock) and exit 1 (failure)");
  assert.equal(LEDGER_FAILED_HELP_NOTE, "exits 4 when the ledger verify verdict is FAILED");
});

test("renderLedgerLine keeps the verdict phrasing and appends the key provisioning", () => {
  // The v1 default line — byte-identical verdict phrasing, plus the unkeyed
  // indicator that names WHY v1 chains are weaker tamper-evidence.
  assert.equal(renderLedgerLine("v1", true, 0, "unkeyed"), "v1 · ok · unkeyed");
  // FAILED: count pluralization, exit-code condition is the same ok === false.
  assert.equal(renderLedgerLine("v1", false, 3, "unkeyed"), "v1 · FAILED (3 errors) · unkeyed");
  assert.equal(renderLedgerLine("v1", false, 1, "unkeyed"), "v1 · FAILED (1 error) · unkeyed");
  // v2 keyed chains name their provisioning source.
  assert.equal(renderLedgerLine("v2", true, 0, "keyfile"), "v2 · ok · keyfile");
  assert.equal(renderLedgerLine("v2", true, 0, "env key"), "v2 · ok · env key");
  // A v2 ledger with no key material anywhere: the verdict fails closed and
  // the indicator tells the operator exactly what to restore.
  assert.equal(renderLedgerLine("v2", false, 1, "key missing"), "v2 · FAILED (1 error) · key missing");
  // An invalid (unknown) marker renders NO provisioning guess — the FAILED
  // verdict dominates and no honest statement about keying can be made.
  assert.equal(renderLedgerLine("unknown", false, 2, null), "unknown · FAILED (2 errors)");
  assert.equal(renderLedgerLine("unknown", true, 0, null), "unknown · ok");
});

test("ledgerKeyProvisioning is read-only and never reads key material", () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "aether-cli-key-"));
  const keyfilePath = path.join(workspace, ".aether", LEDGER_KEYFILE_NAME);
  const previousEnv = process.env[AETHER_LEDGER_HMAC_KEY_ENV];
  try {
    // v1 is unkeyed by construction — the indicator never consults the fs/env.
    assert.equal(ledgerKeyProvisioning(workspace, "v1"), "unkeyed");

    // v2 with no key material anywhere: the honest "key missing".
    assert.equal(ledgerKeyProvisioning(workspace, "v2"), "key missing");

    // v2 with the kernel-managed keyfile present: "keyfile" (existence only).
    fs.mkdirSync(path.join(workspace, ".aether"), { recursive: true });
    fs.writeFileSync(keyfilePath, "never-read-material\n", "utf8");
    assert.equal(ledgerKeyProvisioning(workspace, "v2"), "keyfile");

    // v2 with the env var present: "env key" takes precedence (the kernel's
    // own resolution order) even while the keyfile also exists.
    process.env[AETHER_LEDGER_HMAC_KEY_ENV] = "also-never-read";
    assert.equal(ledgerKeyProvisioning(workspace, "v2"), "env key");

    // An EMPTY env value is no key at all (the kernel ignores it too).
    process.env[AETHER_LEDGER_HMAC_KEY_ENV] = "";
    assert.equal(ledgerKeyProvisioning(workspace, "v2"), "keyfile");
  } finally {
    if (previousEnv === undefined) delete process.env[AETHER_LEDGER_HMAC_KEY_ENV];
    else process.env[AETHER_LEDGER_HMAC_KEY_ENV] = previousEnv;
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("runUnderWorkspaceLock runs the operation and releases the lock", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "aether-cli-lock-"));
  try {
    const { code, stderr } = await captureStderr(() =>
      runUnderWorkspaceLock(workspace, async () => 0),
    );
    assert.equal(code, 0);
    assert.equal(stderr, "", "a clean run writes nothing to stderr");
    assert.equal(
      fs.existsSync(path.join(workspaceAetherDir(workspace), "run.lock")),
      false,
      "the lock file is gone after the operation settles",
    );
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("runUnderWorkspaceLock exits 3 with the uniform message when a live foreign holder holds the lock", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "aether-cli-lock-"));
  const holder = spawnLiveForeignPid();
  try {
    // A live foreign holder's lock file: exactly what acquireRunLock would
    // have written from another aether process.
    fs.mkdirSync(path.join(workspace, ".aether"), { recursive: true });
    fs.writeFileSync(
      path.join(workspace, ".aether", "run.lock"),
      `${JSON.stringify({ pid: holder.pid, startedAt: Date.now() })}\n`,
    );
    let operationRan = false;
    const { code, stderr } = await captureStderr(() =>
      runUnderWorkspaceLock(workspace, async () => {
        operationRan = true;
        return 0;
      }),
    );
    assert.equal(code, LOCKED_EXIT_CODE, "lock conflicts exit 3, not 1");
    assert.equal(operationRan, false, "the operation never runs while locked");
    assert.match(
      stderr,
      new RegExp(`workspace is locked by another aether process \\(pid ${holder.pid}\\)`),
    );
    assert.ok(!stderr.includes(workspace), "the error carries no host paths");
  } finally {
    holder.stop();
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("runUnderWorkspaceLock releases the lock when the operation throws", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "aether-cli-lock-"));
  try {
    await assert.rejects(
      () =>
        runUnderWorkspaceLock(workspace, async () => {
          throw new Error("engine exploded");
        }),
      /engine exploded/,
    );
    assert.equal(
      fs.existsSync(path.join(workspaceAetherDir(workspace), "run.lock")),
      false,
      "a thrown operation never leaves a stale lock for the next process",
    );
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("workspaceAetherDir resolves <workspace>/.aether and honors an aetherDir override", () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "aether-cli-lock-"));
  try {
    assert.equal(
      workspaceAetherDir(workspace),
      path.join(path.resolve(workspace), ".aether"),
    );
    // The lock must guard the SAME directory the runtime boots its ledger in:
    // an aether.config.json `aetherDir` override relocates both.
    fs.mkdirSync(path.join(workspace, ".aether"), { recursive: true });
    fs.writeFileSync(
      path.join(workspace, ".aether", "aether.config.json"),
      JSON.stringify({ aetherDir: "state/aether" }),
      "utf8",
    );
    assert.equal(
      workspaceAetherDir(workspace),
      path.join(path.resolve(workspace), "state", "aether"),
    );
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("fmtUsd trims trailing zeros but keeps at least two decimals (studio parity)", () => {
  assert.equal(fmtUsd(0.0042), "0.0042");
  assert.equal(fmtUsd(0.5), "0.50");
  assert.equal(fmtUsd(0.1234), "0.1234");
  assert.equal(fmtUsd(0.12), "0.12");
  assert.equal(fmtUsd(0.1200), "0.12");
  assert.equal(fmtUsd(1.2), "1.20");
  assert.equal(fmtUsd(2), "2.00");
  assert.equal(fmtUsd(0.0009), "0.0009");
});

test("renderEventLine appends the engine budget fields on run_done (defensive, present-only)", () => {
  // The engine's additive run_done fields (latencyMs/latencyBudgetMs/
  // costUsd/costBudgetUsd), both nested under data.result and flat under
  // data; the fixture literals simulate the payload — the fields are read
  // defensively so this tree renders them before the engine ships them.
  const nested = renderEventLine({
    type: "run_done",
    ts: Date.now(),
    sessionId: "s",
    message: "landing page built",
    data: {
      result: {
        status: "completed",
        summary: "landing page built",
        steps: [{}, {}, {}],
        latencyMs: 412.6,
        latencyBudgetMs: 900000,
        costUsd: 0.0042,
        costBudgetUsd: 0.5,
      },
    },
  });
  assert.equal(
    nested.text,
    "done · completed · 3 steps · landing page built · 413ms/900000ms · $0.0042/$0.50",
  );

  // The flat defensive-tail shape (fields directly under data) renders the same.
  const flat = renderEventLine({
    type: "run_done",
    ts: Date.now(),
    sessionId: "s",
    data: { status: "completed", steps: 2, latencyMs: 61.4, latencyBudgetMs: 900000 },
  });
  assert.match(flat.text, / · 61ms\/900000ms$/);

  // Latency without its budget, cost without its budget.
  const latencyOnly = renderEventLine({
    type: "run_done",
    ts: Date.now(),
    sessionId: "s",
    data: { result: { status: "completed", latencyMs: 413 } },
  });
  assert.match(latencyOnly.text, / · 413ms$/);
  assert.ok(!latencyOnly.text.includes("$"));
  const costOnly = renderEventLine({
    type: "run_done",
    ts: Date.now(),
    sessionId: "s",
    data: { result: { status: "completed", costUsd: 0.0042 } },
  });
  assert.match(costOnly.text, / · \$0\.0042$/);

  // Legacy payloads (fields absent) render exactly as before — zero new noise.
  const legacy = renderEventLine({
    type: "run_done",
    ts: Date.now(),
    sessionId: "s",
    data: { result: { status: "completed", summary: "landing page built", steps: [{}, {}, {}] } },
  });
  assert.equal(legacy.text, "done · completed · 3 steps · landing page built");

  // Non-finite and negative fields never render (no NaN garbage).
  const invalid = renderEventLine({
    type: "run_done",
    ts: Date.now(),
    sessionId: "s",
    data: { result: { status: "completed", latencyMs: Number.NaN, costUsd: -1 } },
  });
  assert.equal(invalid.text, "done · completed");
});

test("event lines and table cells never carry terminal control sequences", () => {
  const lines: string[] = [];
  printEventLine({ type: "run_failed", ts: 0, sessionId: "s", message: "a\u001b]52;c;eA==\u0007b" }, (line) => lines.push(line));
  assert.ok(!lines[0].includes("\u001b]") && !lines[0].includes("\u0007"));
  assert.equal(truncate("x\u001b[2Jy", 20), "x[2Jy");
});
