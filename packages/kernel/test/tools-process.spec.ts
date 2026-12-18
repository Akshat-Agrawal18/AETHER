/**
 * @aether/kernel — shell_exec execution-limit tests: process-tree kills on
 * timeout, a capture cap enforced on the COMBINED stdout+stderr total, and
 * honest reporting of spawn failures.
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { KERNEL_TOOLS, SHELL_MAX_BUFFER_BYTES } from "../src/tools";
import type { KernelToolContext } from "../src/tools";

function makeContext(): { ctx: KernelToolContext; root: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-tools-proc-"));
  return {
    ctx: { workspaceRoot: root, env: { PATH: process.env.PATH ?? "/usr/bin" } },
    root,
  };
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("REGRESSION: shell_exec timeout kills the entire process tree (grandchildren die too)", async () => {
  const { ctx, root } = makeContext();
  try {
    const script =
      "const cp=require('node:child_process');" +
      "const s=cp.spawn('sleep',['30']);" +
      "console.log('GPID='+s.pid);" +
      "setInterval(()=>{},500);";
    const outcome = await KERNEL_TOOLS.shell_exec(
      { command: ["node", "-e", script], timeoutMs: 600 },
      ctx,
    );
    assert.equal(outcome.ok, false);
    assert.equal(outcome.meta.timedOut, true);
    const gpid = Number(/GPID=(\d+)/.exec(outcome.output)?.[1] ?? 0);
    assert.ok(gpid > 0, "the grandchild pid was captured on stdout");
    // The grandchild (spawned by the timed-out command) must die with the
    // process group. Pre-fix only the direct child was SIGTERM'd and the
    // grandchild survived as an orphan.
    const deadline = Date.now() + 2000;
    while (processAlive(gpid) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(processAlive(gpid), false, `grandchild ${gpid} must be killed with the group`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("REGRESSION: the capture cap applies to the COMBINED stdout+stderr total", async () => {
  const { ctx, root } = makeContext();
  try {
    const half = Math.floor(SHELL_MAX_BUFFER_BYTES / 2) + 2048;
    const outcome = await KERNEL_TOOLS.shell_exec(
      {
        command: [
          "node",
          "-e",
          `process.stdout.write('a'.repeat(${half}));` +
            `process.stderr.write('b'.repeat(${half}));` +
            `setTimeout(()=>{},30000);`,
        ],
      },
      ctx,
    );
    // Each stream is below a per-stream cap, but the total exceeds the
    // documented stdout+stderr capture cap: the command must be killed and
    // labeled as an overflow, not returned as a 12MB success.
    assert.equal(outcome.ok, false);
    assert.equal(outcome.meta.outputTruncated, true);
    assert.equal(outcome.meta.timedOut, undefined, "an overflow is not a timeout");
    assert.ok(outcome.output.length <= SHELL_MAX_BUFFER_BYTES, "captured output respects the cap");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("REGRESSION: spawn failures are reported honestly instead of 'exit code 1'", async () => {
  const { ctx, root } = makeContext();
  try {
    const missing = await KERNEL_TOOLS.shell_exec(
      { command: ["definitely-not-installed-xyz", "--flag"] },
      ctx,
    );
    assert.equal(missing.ok, false);
    assert.equal(missing.meta.spawnError, "ENOENT");
    assert.match(missing.output, /could not be started \(ENOENT\)/);
    assert.equal(missing.exitCode, 127, "127 = command-not-found convention, never a fake exit code");

    const badCwd = await KERNEL_TOOLS.shell_exec(
      { command: ["node", "-e", "console.log('never runs')"], cwd: "missing-directory" },
      ctx,
    );
    assert.equal(badCwd.ok, false);
    assert.equal(badCwd.meta.spawnError, "ENOENT", "an unresolvable cwd is a spawn failure");
    assert.match(badCwd.output, /could not be started/);
    assert.equal(fs.existsSync(path.join(root, "missing-directory")), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
