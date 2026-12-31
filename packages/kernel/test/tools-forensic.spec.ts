/**
 * @aether/kernel — forensic audit regressions for the built-in tools:
 * bounded file_patch reads, special-file (FIFO) write refusal instead of a
 * kernel hang, and no orphaned grandchildren after a command's normal exit.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { FILE_READ_MAX_BYTES, KERNEL_TOOLS } from "../src/tools";
import type { KernelToolContext } from "../src/tools";

function makeContext(): { ctx: KernelToolContext; root: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-tools-forensic-"));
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

test("REGRESSION: file_patch fails cleanly on files over the read cap instead of loading them", () => {
  const { ctx, root } = makeContext();
  try {
    // Pre-fix: file_patch had NO read cap — the whole (oversized) file was
    // loaded into memory and patched, an unbounded read path file_read never
    // had (file_read enforces FILE_READ_MAX_BYTES before reading).
    const big = Buffer.alloc(FILE_READ_MAX_BYTES + 1, 0x61);
    fs.writeFileSync(path.join(root, "big.bin"), big);
    const outcome = KERNEL_TOOLS.file_patch({ path: "big.bin", find: "a", replace: "b" }, ctx);
    assert.equal(outcome.ok, false, "an oversized patch target must fail cleanly");
    assert.match(outcome.output, new RegExp(`exceeds the ${FILE_READ_MAX_BYTES}-byte`));
    assert.equal(outcome.output.includes("big.bin"), true, "the offending path is named");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("REGRESSION: file_write refuses a FIFO target instead of hanging the kernel", { skip: process.platform === "win32" && "Windows has no FIFOs" }, () => {
  const { ctx, root } = makeContext();
  try {
    // Pre-fix: the O_WRONLY open on the FIFO would block FOREVER (waiting for
    // a reader that never comes), deadlocking the deterministic kernel.
    execFileSync("mkfifo", [path.join(root, "pipe")]);
    const outcome = KERNEL_TOOLS.file_write({ path: "pipe", content: "x" }, ctx);
    assert.equal(outcome.ok, false, "special files are refused, never opened");
    assert.match(outcome.output, /not a writable regular file: pipe/);

    // The read side stays fail-closed too (a FIFO read would block as well).
    const read = KERNEL_TOOLS.file_read({ path: "pipe" }, ctx);
    assert.equal(read.ok, false);
    assert.match(read.output, /not a readable file: pipe/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("REGRESSION: a command that backgrounds a child leaves no orphan behind after it exits", async () => {
  const { ctx, root } = makeContext();
  try {
    // Pre-fix: only a TIMEOUT killed the process group. A command that spawns
    // a long-lived helper and exits normally left the helper running forever
    // inside the kernel's own process group — an unbounded resource leak per
    // tool call.
    const script =
      "const cp=require('node:child_process');" +
      "const s=cp.spawn('sleep',['30']);" +
      "process.stdout.write('GPID='+s.pid+'\\n');" +
      "setTimeout(()=>process.exit(0),300);";
    const outcome = await KERNEL_TOOLS.shell_exec({ command: ["node", "-e", script] }, ctx);
    assert.equal(outcome.ok, true, "the command itself succeeds");
    const gpid = Number(/GPID=(\d+)/.exec(outcome.output)?.[1] ?? 0);
    assert.ok(gpid > 0, "the backgrounded pid was captured on stdout");
    const deadline = Date.now() + 3000;
    while (processAlive(gpid) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(processAlive(gpid), false, `orphan ${gpid} must be killed with the process group`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
