/**
 * @aether/kernel — TOCTOU regressions for the physical containment choke
 * point. The containment check resolves the target's real path; these tests
 * simulate an attacker who swaps the just-resolved file for a symlink to
 * OUTSIDE the workspace in the window between the check and the open. The
 * open must refuse a symlink at the final path component (O_NOFOLLOW) —
 * fail closed with ELOOP instead of writing/reading through the swapped link.
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { KERNEL_TOOLS } from "../src/tools";
import type { KernelToolContext } from "../src/tools";

function makeContext(): { ctx: KernelToolContext; root: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-toctou-"));
  return {
    ctx: { workspaceRoot: root, env: { PATH: process.env.PATH ?? "/usr/bin" } },
    root,
  };
}

/**
 * Runs `body` while `fs.realpathSync` (the REAL node:fs module object, which
 * is what the kernel source reads) swaps `target` for a symlink to `victim`
 * right after the `swapOnCall`-th resolution of `target` — i.e. AFTER the
 * containment check has already cleared the path.
 */
function withSwapAfterResolve(target: string, victim: string, swapOnCall: number, body: () => void): void {
  const realFs = createRequire(import.meta.url)("node:fs") as typeof fs;
  const realRealpath = realFs.realpathSync;
  let targetCalls = 0;
  const swapping = (probe: fs.PathLike) => {
    const result = realRealpath(probe);
    if (path.resolve(String(probe)) === target) {
      targetCalls += 1;
      if (targetCalls === swapOnCall) {
        fs.rmSync(target, { force: true });
        fs.symlinkSync(victim, target);
      }
    }
    return result;
  };
  realFs.realpathSync = Object.assign(swapping, { native: realRealpath.native }) as typeof fs.realpathSync;
  try {
    body();
  } finally {
    realFs.realpathSync = realRealpath;
  }
}

test("REGRESSION (TOCTOU): file_write refuses a symlink swapped in after the containment check", () => {
  const { ctx, root } = makeContext();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "aether-outside-"));
  try {
    const victim = path.join(outside, "victim.txt");
    fs.writeFileSync(victim, "classified", "utf8");
    fs.writeFileSync(path.join(root, "swap.txt"), "old content", "utf8");
    const realRoot = fs.realpathSync(root);
    const target = path.join(realRoot, "swap.txt");

    // file_write resolves twice (before and after parent creation); the
    // second resolution is immediately before the open — swap there.
    withSwapAfterResolve(target, victim, 2, () => {
      assert.throws(
        () => KERNEL_TOOLS.file_write({ path: "swap.txt", content: "escaped" }, ctx),
        /ELOOP/,
        "the open must refuse the swapped-in symlink instead of following it",
      );
    });
    assert.equal(fs.readFileSync(victim, "utf8"), "classified", "nothing escaped the workspace");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("REGRESSION (TOCTOU): file_read refuses a symlink swapped in after the containment check (no exfiltration)", () => {
  const { ctx, root } = makeContext();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "aether-outside-"));
  try {
    const victim = path.join(outside, "victim.txt");
    fs.writeFileSync(victim, "classified", "utf8");
    fs.writeFileSync(path.join(root, "swap.txt"), "old content", "utf8");
    const target = path.join(fs.realpathSync(root), "swap.txt");

    // file_read resolves once, then stats and opens — swap at that resolution.
    withSwapAfterResolve(target, victim, 1, () => {
      assert.throws(
        () => KERNEL_TOOLS.file_read({ path: "swap.txt" }, ctx),
        /ELOOP/,
        "the read must refuse the swapped-in symlink instead of leaking the target",
      );
    });
    assert.equal(fs.readFileSync(victim, "utf8"), "classified", "the outside file was never read");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("REGRESSION (TOCTOU): file_patch refuses a symlink swapped in before its write", () => {
  const { ctx, root } = makeContext();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "aether-outside-"));
  try {
    const victim = path.join(outside, "victim.txt");
    fs.writeFileSync(victim, "classified", "utf8");
    fs.writeFileSync(path.join(root, "swap.txt"), "old content", "utf8");
    const target = path.join(fs.realpathSync(root), "swap.txt");

    // file_patch resolves for the read (call 1) and again for the write
    // (call 2) — swap at the write resolution.
    withSwapAfterResolve(target, victim, 2, () => {
      assert.throws(
        () => KERNEL_TOOLS.file_patch({ path: "swap.txt", find: "old", replace: "new" }, ctx),
        /ELOOP/,
        "the patch write must refuse the swapped-in symlink",
      );
    });
    assert.equal(fs.readFileSync(victim, "utf8"), "classified", "nothing escaped the workspace");
    // swap.txt is now the attacker's symlink (that is the attack, not our
    // doing); the patched content must NOT have been written through it.
    assert.equal(fs.lstatSync(target).isSymbolicLink(), true, "the attacker's link is intact (we did not overwrite it)");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("writing through an in-workspace symlink still targets the resolved destination (no behavior change)", () => {
  const { ctx, root } = makeContext();
  try {
    fs.writeFileSync(path.join(root, "real.txt"), "before\n", "utf8");
    fs.symlinkSync(path.join(root, "real.txt"), path.join(root, "alias.txt"));
    // The containment layer resolves alias.txt -> real.txt BEFORE the open,
    // so the open lands on the real file, never on a final symlink component.
    const outcome = KERNEL_TOOLS.file_write({ path: "alias.txt", content: "after\n" }, ctx);
    assert.equal(outcome.ok, true);
    assert.equal(fs.readFileSync(path.join(root, "real.txt"), "utf8"), "after\n");
    assert.equal(fs.lstatSync(path.join(root, "alias.txt")).isSymbolicLink(), true, "the link itself is intact");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("REGRESSION (TOCTOU): file_write refuses a FIFO swapped in between the lstat guard and the open (never writes through, never hangs)", { skip: process.platform === "win32" && "Windows has no FIFOs" }, () => {
  const { ctx, root } = makeContext();
  const realFs = createRequire(import.meta.url)("node:fs") as typeof fs;
  const realLstat = realFs.lstatSync;
  let reader: number | undefined;
  try {
    fs.writeFileSync(path.join(root, "swap.txt"), "old content", "utf8");
    const target = path.join(fs.realpathSync(root), "swap.txt");

    // A reader keeps the FIFO's read end open, so the writer-side open would
    // SUCCEED on the swapped-in FIFO: pre-fix the write went THROUGH it
    // (content vanishes into the pipe) and the tool reported ok:true — a
    // fake success for a write that landed nowhere.
    let swapped = false;
    realFs.lstatSync = ((...args: Parameters<typeof realFs.lstatSync>) => {
      const stats = realLstat(...args);
      if (path.resolve(String(args[0])) === target && !swapped) {
        swapped = true;
        fs.rmSync(target, { force: true });
        execFileSync("mkfifo", [target]);
        reader = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
      }
      return stats;
    }) as typeof realFs.lstatSync;

    const outcome = KERNEL_TOOLS.file_write({ path: "swap.txt", content: "escaped" }, ctx);
    assert.equal(outcome.ok, false, "a swapped-in FIFO is refused, never written through");
    assert.match(outcome.output, /not a writable regular file/);

    // Same attack WITHOUT a reader: pre-fix the O_WRONLY open BLOCKED
    // FOREVER (kernel hang); with O_NONBLOCK the open fails immediately
    // (ENXIO) and is converted to the same typed refusal.
    fs.closeSync(reader);
    reader = undefined;
    fs.rmSync(target, { force: true });
    fs.writeFileSync(target, "regular again", "utf8");
    swapped = false;
    const outcome2 = KERNEL_TOOLS.file_write({ path: "swap.txt", content: "x" }, ctx);
    assert.equal(outcome2.ok, false, "a FIFO with no reader fails typed instead of hanging the kernel");
    assert.match(outcome2.output, /not a writable regular file/);
  } finally {
    realFs.lstatSync = realLstat;
    if (reader !== undefined) {
      try {
        fs.closeSync(reader);
      } catch {
        // already closed
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("REGRESSION (TOCTOU): file_read refuses a FIFO swapped in between the guard and the open (no hang)", { skip: process.platform === "win32" && "Windows has no FIFOs" }, () => {
  const { ctx, root } = makeContext();
  const realFs = createRequire(import.meta.url)("node:fs") as typeof fs;
  const realLstat = realFs.lstatSync;
  let reader: number | undefined;
  let writer: number | undefined;
  try {
    fs.writeFileSync(path.join(root, "swap.txt"), "old content", "utf8");
    const target = path.join(fs.realpathSync(root), "swap.txt");

    // O_RDONLY on a FIFO without O_NONBLOCK blocks until a writer appears:
    // swapped in between the guard and the open, the read side would hang the
    // kernel pre-fix. Both ends are held open here so the OPEN itself always
    // completes — the pinned invariant is that the read is refused by the
    // fd-level regular-file check instead of ever reading through the pipe.
    let swapped = false;
    realFs.lstatSync = ((...args: Parameters<typeof realFs.lstatSync>) => {
      const stats = realLstat(...args);
      if (path.resolve(String(args[0])) === target && !swapped) {
        swapped = true;
        fs.rmSync(target, { force: true });
        execFileSync("mkfifo", [target]);
        reader = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
        writer = fs.openSync(target, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
      }
      return stats;
    }) as typeof realFs.lstatSync;

    const outcome = KERNEL_TOOLS.file_read({ path: "swap.txt" }, ctx);
    assert.equal(outcome.ok, false, "a swapped-in FIFO is refused instead of reading through it");
    assert.match(outcome.output, /not a readable file/);
  } finally {
    realFs.lstatSync = realLstat;
    for (const fd of [reader, writer]) {
      if (fd === undefined) continue;
      try {
        fs.closeSync(fd);
      } catch {
        // already closed
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});
