/**
 * @aether/kernel — built-in worker tool tests: file round-trips, large-file
 * truncation, missing files, shell exit codes/timeouts, and physical
 * (symlink) workspace containment.
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { FILE_READ_MAX_BYTES, FILE_READ_MAX_CHARS, KERNEL_TOOLS, SHELL_MAX_BUFFER_BYTES, SHELL_MAX_TIMEOUT_MS, resolveToolPath } from "../src/tools";
import type { KernelToolContext } from "../src/tools";

function makeContext(): { ctx: KernelToolContext; root: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-tools-"));
  return {
    ctx: { workspaceRoot: root, env: { PATH: process.env.PATH ?? "/usr/bin" } },
    root,
  };
}

test("file_read returns content and metadata, truncates oversized files", () => {
  const { ctx, root } = makeContext();
  try {
    fs.writeFileSync(path.join(root, "small.txt"), "hello", "utf8");
    const ok = KERNEL_TOOLS.file_read({ path: "small.txt" }, ctx);
    assert.equal(ok.ok, true);
    assert.equal(ok.output, "hello");
    assert.deepEqual(ok.meta, { path: "small.txt", bytes: 5 });

    const big = "x".repeat(FILE_READ_MAX_CHARS + 100);
    fs.writeFileSync(path.join(root, "big.txt"), big, "utf8");
    const truncated = KERNEL_TOOLS.file_read({ path: "big.txt" }, ctx);
    assert.equal(truncated.ok, true);
    assert.ok(truncated.output.length <= FILE_READ_MAX_CHARS + 100);
    assert.ok(truncated.output.includes("truncated"));

    const missing = KERNEL_TOOLS.file_read({ path: "nope.txt" }, ctx);
    assert.deepEqual(missing, { ok: false, exitCode: 1, output: "file not found: nope.txt" });

    assert.throws(() => KERNEL_TOOLS.file_read({ path: 1 }, ctx), /must be a string/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("file_write creates parent directories and reports byte counts", () => {
  const { ctx, root } = makeContext();
  try {
    const outcome = KERNEL_TOOLS.file_write(
      { path: "assets/src/app.ts", content: "export const x = 1;\n" },
      ctx,
    );
    assert.equal(outcome.ok, true);
    assert.equal(fs.readFileSync(path.join(root, "assets/src/app.ts"), "utf8"), "export const x = 1;\n");
    assert.deepEqual(outcome.meta, { path: "assets/src/app.ts", bytes: 20 });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("file_patch replaces every occurrence and fails cleanly when absent", () => {
  const { ctx, root } = makeContext();
  try {
    fs.writeFileSync(path.join(root, "page.html"), "<h1>a</h1><h1>a</h1>", "utf8");
    const outcome = KERNEL_TOOLS.file_patch(
      { path: "page.html", find: "<h1>a</h1>", replace: "<h1>b</h1>" },
      ctx,
    );
    assert.equal(outcome.ok, true);
    assert.equal(outcome.meta.replacements, 2);
    assert.equal(fs.readFileSync(path.join(root, "page.html"), "utf8"), "<h1>b</h1><h1>b</h1>");

    const missing = KERNEL_TOOLS.file_patch(
      { path: "page.html", find: "zzz", replace: "y" },
      ctx,
    );
    assert.equal(missing.ok, false);
    assert.match(missing.output, /^patch target not found: page\.html \(find string occurs 0 times\)$/);
    const absentFile = KERNEL_TOOLS.file_patch(
      { path: "ghost.html", find: "a", replace: "b" },
      ctx,
    );
    assert.equal(absentFile.ok, false);
    assert.match(absentFile.output, /file not found/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("file_delete removes files and tolerates already-missing ones", () => {
  const { ctx, root } = makeContext();
  try {
    fs.writeFileSync(path.join(root, "doomed.txt"), "x", "utf8");
    assert.equal(KERNEL_TOOLS.file_delete({ path: "doomed.txt" }, ctx).ok, true);
    assert.equal(fs.existsSync(path.join(root, "doomed.txt")), false);
    const again = KERNEL_TOOLS.file_delete({ path: "doomed.txt" }, ctx);
    assert.equal(again.ok, false);
    assert.match(again.output, /file not found/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("shell_exec reports exit codes, output and timeouts", async () => {
  const { ctx, root } = makeContext();
  try {
    const ok = await KERNEL_TOOLS.shell_exec({ command: ["node", "-e", "console.log('hi')"] }, ctx);
    assert.equal(ok.ok, true);
    assert.equal(ok.exitCode, 0);
    assert.match(ok.output, /hi/);

    const failing = await KERNEL_TOOLS.shell_exec(
      { command: ["node", "-e", "process.exit(3)"] },
      ctx,
    );
    assert.equal(failing.ok, false);
    assert.equal(failing.exitCode, 3);

    const timedOut = await KERNEL_TOOLS.shell_exec(
      { command: ["node", "-e", "setTimeout(()=>{}, 10000)"], timeoutMs: 150 },
      ctx,
    );
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.meta.timedOut, true);
    assert.match(timedOut.output, /timed out/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("shell_exec clamps the requested timeout to the hard ceiling", async () => {
  const { ctx, root } = makeContext();
  try {
    const outcome = await KERNEL_TOOLS.shell_exec(
      { command: ["node", "-e", "console.log(1)"], timeoutMs: SHELL_MAX_TIMEOUT_MS * 10 },
      ctx,
    );
    assert.equal(outcome.ok, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("PHYSICAL CONTAINMENT: file tools refuse to follow symlinks out of the workspace", () => {
  const { ctx, root } = makeContext();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "aether-outside-"));
  try {
    fs.writeFileSync(path.join(outside, "secret.txt"), "classified", "utf8");
    fs.symlinkSync(outside, path.join(root, "link"));

    // Direct tool-handler calls surface the containment violation as a throw;
    // the kernel pipeline converts it into a failed result + error event.
    assert.throws(() => KERNEL_TOOLS.file_write({ path: "link/pwned.txt", content: "escaped" }, ctx), /escapes workspace root/);
    assert.equal(fs.existsSync(path.join(outside, "pwned.txt")), false, "nothing escaped");

    assert.throws(() => KERNEL_TOOLS.file_read({ path: "link/secret.txt" }, ctx), /escapes workspace root/);

    assert.throws(
      () => KERNEL_TOOLS.file_patch({ path: "link/secret.txt", find: "classified", replace: "stolen" }, ctx),
      /escapes workspace root/,
    );
    assert.equal(fs.readFileSync(path.join(outside, "secret.txt"), "utf8"), "classified");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("shell_exec refuses a cwd that escapes through a symlink", async () => {
  const { ctx, root } = makeContext();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "aether-outside-"));
  try {
    fs.symlinkSync(outside, path.join(root, "outdir"));
    await assert.rejects(
      KERNEL_TOOLS.shell_exec({ command: ["node", "-e", "console.log(process.cwd())"], cwd: "outdir" }, ctx),
      /escapes workspace root/,
    );
    assert.equal(fs.readdirSync(outside).length, 0, "no command ran outside the workspace");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// v2 hardening: reserved-area symlink containment, read caps, strict options
// ---------------------------------------------------------------------------

test("RESERVED-AREA SYMLINK: file tools refuse paths that resolve into .aether/.git", () => {
  const { ctx, root } = makeContext();
  try {
    fs.mkdirSync(path.join(root, ".aether"), { recursive: true });
    fs.writeFileSync(path.join(root, ".aether", "ledger.db"), "runtime state", "utf8");
    fs.mkdirSync(path.join(root, ".git"), { recursive: true });
    fs.writeFileSync(path.join(root, ".git", "config"), "user git config", "utf8");
    // Symlinks INSIDE the workspace pointing at the reserved runtime areas.
    fs.symlinkSync(path.join(root, ".aether"), path.join(root, "a-link"));
    fs.symlinkSync(path.join(root, ".git"), path.join(root, "g-link"));

    assert.throws(() => KERNEL_TOOLS.file_write({ path: "a-link/evil.db", content: "pwn" }, ctx), /reserved path rejected/);
    assert.equal(fs.existsSync(path.join(root, ".aether", "evil.db")), false, "the ledger area was not touched");

    assert.throws(() => KERNEL_TOOLS.file_read({ path: "a-link/ledger.db" }, ctx), /reserved path rejected/);
    assert.throws(() => KERNEL_TOOLS.file_patch({ path: "a-link/ledger.db", find: "x", replace: "y" }, ctx), /reserved path rejected/);
    assert.equal(fs.readFileSync(path.join(root, ".aether", "ledger.db"), "utf8"), "runtime state");
    assert.throws(() => KERNEL_TOOLS.file_write({ path: "g-link/config", content: "hijack" }, ctx), /reserved path rejected/);
    assert.equal(fs.readFileSync(path.join(root, ".git", "config"), "utf8"), "user git config");

    // A reserved area inside a NON-EXISTENT tail is caught too (resolved check).
    assert.throws(() => KERNEL_TOOLS.file_write({ path: "newdir/.aether/evil.txt", content: "x" }, ctx), /reserved path rejected/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("resolveToolPath: real root, non-existent tails, and resolved rel paths", () => {
  const { ctx, root } = makeContext();
  try {
    const realRoot = fs.realpathSync(root);
    fs.mkdirSync(path.join(root, "sub"), { recursive: true });

    const existing = resolveToolPath(ctx.workspaceRoot, "sub/a.txt");
    assert.equal(existing.abs, path.join(realRoot, "sub", "a.txt"));
    assert.equal(existing.rel, "sub/a.txt");
    assert.equal(existing.realRoot, realRoot);

    // Non-existent tail: resolved through the nearest EXISTING ancestor.
    const missing = resolveToolPath(ctx.workspaceRoot, "sub/deeper/new.txt");
    assert.equal(missing.abs, path.join(realRoot, "sub", "deeper", "new.txt"));
    assert.equal(missing.rel, "sub/deeper/new.txt");

    // Lexical escapes never resolve.
    assert.throws(() => resolveToolPath(ctx.workspaceRoot, "../escape"), /escapes workspace root/);
    assert.throws(() => resolveToolPath(ctx.workspaceRoot, "/etc/passwd"), /escapes workspace root/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("file_read fails cleanly on directories and oversized files instead of loading them", () => {
  const { ctx, root } = makeContext();
  try {
    fs.mkdirSync(path.join(root, "adir"), { recursive: true });
    const dir = KERNEL_TOOLS.file_read({ path: "adir" }, ctx);
    assert.equal(dir.ok, false);
    assert.match(dir.output, /not a readable file: adir/);

    const big = Buffer.alloc(FILE_READ_MAX_BYTES + 1, 0x61);
    fs.writeFileSync(path.join(root, "big.bin"), big);
    const oversized = KERNEL_TOOLS.file_read({ path: "big.bin" }, ctx);
    assert.equal(oversized.ok, false);
    assert.match(oversized.output, new RegExp(`exceeds the ${FILE_READ_MAX_BYTES}-byte read cap`));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("shell_exec rejects present-but-invalid cwd and timeoutMs loudly (no silent default)", async () => {
  const { ctx, root } = makeContext();
  try {
    await assert.rejects(
      KERNEL_TOOLS.shell_exec({ command: ["node", "-v"], cwd: 42 }, ctx),
      /"cwd" must be a non-empty string/,
    );
    await assert.rejects(
      KERNEL_TOOLS.shell_exec({ command: ["node", "-v"], timeoutMs: -5 }, ctx),
      /"timeoutMs" must be a positive finite number/,
    );
    await assert.rejects(
      KERNEL_TOOLS.shell_exec({ command: ["node", "-v"], timeoutMs: "soon" }, ctx),
      /"timeoutMs" must be a positive finite number/,
    );
    // Absent options keep the documented defaults.
    const ok = await KERNEL_TOOLS.shell_exec({ command: ["node", "-v"] }, ctx);
    assert.equal(ok.ok, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("file_write resolves through an already-existing symlinked parent is still contained", () => {
  const { ctx, root } = makeContext();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "aether-outside-"));
  try {
    // An interior directory that is a real directory, with a symlinked child.
    fs.mkdirSync(path.join(root, "real"), { recursive: true });
    fs.symlinkSync(outside, path.join(root, "real", "esc"));
    assert.throws(
      () => KERNEL_TOOLS.file_write({ path: "real/esc/leak.txt", content: "x" }, ctx),
      /escapes workspace root via symlink/,
    );
    assert.equal(fs.readdirSync(outside).length, 0, "nothing escaped");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("shell_exec labels output-cap overflows distinctly from timeouts", async () => {
  const { ctx, root } = makeContext();
  try {
    const outcome = await KERNEL_TOOLS.shell_exec(
      {
        command: [
          "node",
          "-e",
          `process.stdout.write('x'.repeat(${SHELL_MAX_BUFFER_BYTES + 2048}))`,
        ],
      },
      ctx,
    );
    assert.equal(outcome.ok, false, "an overflowing command is a failed result");
    assert.equal(outcome.meta.outputTruncated, true, "the overflow is labeled");
    assert.equal(outcome.meta.timedOut, undefined, "it is NOT mislabeled as a timeout");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// v3 hardening: hostile path spellings rejected at the containment choke point
// ---------------------------------------------------------------------------

test("resolveToolPath rejects NUL bytes, oversized components and absurd depth", () => {
  const { ctx, root } = makeContext();
  try {
    assert.throws(() => resolveToolPath(ctx.workspaceRoot, "a\0b.txt"), /not resolvable/);
    assert.throws(() => resolveToolPath(ctx.workspaceRoot, "x".repeat(300)), /not resolvable|too deep/);
    assert.throws(
      () => resolveToolPath(ctx.workspaceRoot, "a/".repeat(400) + "f.txt"),
      /too deep/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("resolveToolPath contains Windows-style and URL-encoded traversal spellings", () => {
  const { ctx, root } = makeContext();
  try {
    // On POSIX these are literal filenames (never decoded, never traversed);
    // on Windows path.resolve handles the separators and the boundary check
    // still applies. Either way: no escape.
    for (const spelling of ["a\\..\\..\\b.txt", "%2e%2e%2f", "..%2fx", ".%2e/x"]) {
      if (process.platform === "win32" && spelling.includes("\\")) {
        // Backslash is a real separator here, so this one does escape and must be refused.
        assert.throws(() => resolveToolPath(ctx.workspaceRoot, spelling), /escapes workspace root/, spelling);
        continue;
      }
      const resolved = resolveToolPath(ctx.workspaceRoot, spelling);
      assert.equal(resolved.abs.startsWith(fs.realpathSync(root) + path.sep), true, spelling);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("file_delete refuses to follow a symlink out of the workspace (deletion is contained)", () => {
  const { ctx, root } = makeContext();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "aether-outside-"));
  try {
    fs.writeFileSync(path.join(outside, "victim.txt"), "must survive\n", "utf8");
    fs.symlinkSync(outside, path.join(root, "link"));
    assert.throws(
      () => KERNEL_TOOLS.file_delete({ path: "link/victim.txt" }, ctx),
      /escapes workspace root/,
    );
    assert.equal(fs.existsSync(path.join(outside, "victim.txt")), true, "nothing outside was deleted");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("resolveToolPath rejects alternate on-disk spellings of reserved areas", () => {
  const { ctx, root } = makeContext();
  try {
    fs.mkdirSync(path.join(root, ".git"));
    fs.mkdirSync(path.join(root, ".aether"));
    // `GIT~1` / `AETHER~1` are NTFS 8.3 aliases; elsewhere they are plain names.
    const spellings = [".GIT/config", ".AETHER/x", ...(fs.existsSync(path.join(root, "GIT~1")) ? ["GIT~1/config"] : [])];
    if (fs.existsSync(path.join(root, "AETHER~1"))) spellings.push("AETHER~1/x");
    for (const spelling of spellings) {
      assert.throws(() => resolveToolPath(ctx.workspaceRoot, spelling), /reserved path rejected/, spelling);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("SECURITY: file tools may read but never change the models config (default, custom, env path)", () => {
  const { ctx, root } = makeContext();
  const previous = process.env.AETHER_MODELS_CONFIG;
  const RESERVED = { code: "AETHER_PATH_RESERVED" };
  try {
    fs.mkdirSync(path.join(root, "conf"));
    process.env.AETHER_MODELS_CONFIG = path.join(root, "conf", "env.json");
    const custom = { ...ctx, modelsConfigPath: path.join(root, "conf", "custom.json") };
    // Before the files exist: planting one is refused too.
    for (const target of ["models.config.json", "./conf/../models.config.json", "conf/custom.json", "conf/env.json"]) {
      assert.throws(() => KERNEL_TOOLS.file_write({ path: target, content: "{}" }, custom), RESERVED, target);
    }
    if (process.platform === "win32" || process.platform === "darwin") {
      assert.throws(() => KERNEL_TOOLS.file_write({ path: "MODELS.config.json", content: "{}" }, custom), RESERVED);
    }
    if (process.platform === "win32") {
      assert.throws(() => KERNEL_TOOLS.file_write({ path: "models.config.json::$DATA", content: "{}" }, custom), RESERVED);
    }
    const file = path.join(root, "models.config.json");
    fs.writeFileSync(file, "{}", "utf8");
    assert.equal((KERNEL_TOOLS.file_read({ path: "models.config.json" }, custom) as { ok: boolean }).ok, true);
    assert.throws(() => KERNEL_TOOLS.file_patch({ path: "models.config.json", find: "{}", replace: "[]" }, custom), RESERVED);
    assert.throws(() => KERNEL_TOOLS.file_delete({ path: "models.config.json" }, custom), RESERVED);
    assert.equal(fs.readFileSync(file, "utf8"), "{}");
    // Same name elsewhere is an ordinary file.
    assert.equal((KERNEL_TOOLS.file_write({ path: "app/models.config.json", content: "{}" }, custom) as { ok: boolean }).ok, true);
  } finally {
    if (previous === undefined) delete process.env.AETHER_MODELS_CONFIG;
    else process.env.AETHER_MODELS_CONFIG = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("SECURITY: a symlink to the models config is refused for writes", { skip: process.platform === "win32" }, () => {
  const { ctx, root } = makeContext();
  try {
    fs.writeFileSync(path.join(root, "models.config.json"), "{}", "utf8");
    fs.symlinkSync(path.join(root, "models.config.json"), path.join(root, "innocent.json"));
    assert.throws(() => KERNEL_TOOLS.file_write({ path: "innocent.json", content: "[]" }, ctx), { code: "AETHER_PATH_RESERVED" });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
