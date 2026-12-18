/**
 * @aether/kernel — stable boundary-violation error codes (A4 taxonomy):
 * every containment/file-guard/run-lock refusal carries an exact, contractual
 * `AETHER_*` code (thrown as `KernelBoundaryError`, or carried additively on
 * run-lock handles), AND the code lands in the persisted `error` event
 * payload plus the failed tool outcome (`meta.code`) when the kernel
 * pipeline converts the throw — the machine-readable surface enterprise
 * consumers branch on. Historical message texts are asserted alongside the
 * codes (backward compatibility is part of the contract).
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { Kernel } from "../src/kernel";
import { acquireRunLock } from "../src/run-lock";
import { KernelBoundaryError, boundaryCodeOf } from "../src/errors";
import { AETHER_FILE_TOO_LARGE, AETHER_NOT_A_FILE, AETHER_PATH_ESCAPE } from "../src/errors";
import { FILE_READ_MAX_BYTES, resolveToolPath } from "../src/tools";
import { defaultConfig } from "@aether/plugin-sdk";

function makeKernel(): { kernel: Kernel; root: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-codes-"));
  const kernel = new Kernel({ workspaceRoot: root, config: defaultConfig(root) });
  return { kernel, root };
}

/** Reads the last `error` event of a session and parses its payload. */
function lastErrorEvent(kernel: Kernel, sessionId: string): { scope: string; message: string; code?: string } {
  const event = kernel.ledger.listEvents({ sessionId, kinds: ["error"] }).pop();
  assert.ok(event, "an error event was persisted");
  return JSON.parse(event.payloadJson ?? "{}") as { scope: string; message: string; code?: string };
}

test("CODES (choke point): resolveToolPath throws KernelBoundaryError with the exact code per violation class", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-codes-resolve-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "aether-outside-"));
  try {
    fs.writeFileSync(path.join(root, "real.txt"), "x", "utf8");
    fs.symlinkSync(outside, path.join(root, "link"));
    fs.mkdirSync(path.join(root, ".aether"), { recursive: true });
    fs.symlinkSync(path.join(root, ".aether"), path.join(root, "a-link"));

    const expects: Array<[string, string, RegExp]> = [
      // lexical `..` escape
      ["../escape.txt", "AETHER_PATH_ESCAPE", /path escapes workspace root/],
      // absolute-path escape
      [path.join(outside, "secret.txt"), "AETHER_PATH_ESCAPE", /path escapes workspace root/],
      // symlink escape out of the workspace
      ["link/secret.txt", "AETHER_PATH_ESCAPE", /path escapes workspace root via symlink/],
      // reserved target via a symlink INSIDE the workspace (resolves into .aether)
      ["a-link/ledger.db", "AETHER_PATH_RESERVED", /reserved path rejected/],
      // reserved target spelt directly in a not-yet-existing tail
      ["newdir/.aether/evil.txt", "AETHER_PATH_RESERVED", /reserved path rejected/],
      // non-string path argument
      ["", "AETHER_PATH_INVALID", /path must be a non-empty string/],
      // unresolvable component (NUL byte makes realpath fail, not ENOENT)
      ["a\0b.txt", "AETHER_PATH_UNRESOLVABLE", /not resolvable inside the workspace/],
      // resolution guard exhaustion
      ["a/".repeat(400) + "f.txt", "AETHER_PATH_TOO_DEEP", /too deep to resolve/],
    ];
    for (const [badPath, expectedCode, messageShape] of expects) {
      let caught: unknown;
      try {
        resolveToolPath(root, badPath);
      } catch (error) {
        caught = error;
      }
      assert.ok(caught instanceof Error, `resolveToolPath throws for ${JSON.stringify(badPath)}`);
      assert.ok(caught instanceof KernelBoundaryError, `the throw is a KernelBoundaryError for ${JSON.stringify(badPath)}`);
      assert.equal((caught as KernelBoundaryError).code, expectedCode, `code for ${JSON.stringify(badPath)}`);
      assert.match(caught.message, messageShape, `historical message text preserved for ${JSON.stringify(badPath)}`);
      assert.equal(boundaryCodeOf(caught), expectedCode, "boundaryCodeOf extracts the same code");
    }
    // The typed error remains a plain Error for every legacy consumer.
    assert.equal(Object.prototype.toString.call(new KernelBoundaryError("X", "m")), "[object Error]");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("CODES (pipeline): lexical .. escape lands AETHER_PATH_ESCAPE in the persisted tool_blocked event AND the blocked outcome", async () => {
  const { kernel, root } = makeKernel();
  const session = kernel.ledger.beginSession("goal");
  try {
    // Lexical escapes are intercepted by the lexical effect gate BEFORE the
    // tool layer runs; the denial carries the same stable code the tool
    // layer's choke point throws.
    const result = await kernel.execute({
      tool: "file_read",
      args: { path: "../outside.txt" },
      sessionId: session.sessionId,
    });
    assert.equal(result.ok, false);
    assert.match(result.output, /path escapes workspace root: \.\.\/outside\.txt/, "historical message text preserved");
    assert.equal(result.meta?.code, AETHER_PATH_ESCAPE, "the blocked outcome carries meta.code");
    const blockedEvent = kernel.ledger
      .listEvents({ sessionId: session.sessionId, kinds: ["tool_blocked"] })
      .pop();
    assert.ok(blockedEvent, "the denial is persisted as tool_blocked");
    const payload = JSON.parse(blockedEvent.payloadJson ?? "{}") as { reason: string; code?: string };
    assert.equal(payload.code, AETHER_PATH_ESCAPE, "the persisted tool_blocked event carries payload.code");
    assert.match(payload.reason, /path escapes workspace root/);
    assert.equal(
      kernel.ledger.listEvents({ sessionId: session.sessionId, kinds: ["error"] }).length,
      0,
      "a gate denial is a tool_blocked event, not an error event",
    );
    assert.equal(kernel.ledger.verify().ok, true, "the ledger stays verifiable");
    void root;
  } finally {
    kernel.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CODES (pipeline): absolute-path escape lands AETHER_PATH_ESCAPE in the persisted tool_blocked event AND the blocked outcome", async () => {
  const { kernel, root } = makeKernel();
  const session = kernel.ledger.beginSession("goal");
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "aether-outside-"));
  try {
    const result = await kernel.execute({
      tool: "file_read",
      args: { path: path.join(outside, "classified.txt") },
      sessionId: session.sessionId,
    });
    assert.equal(result.ok, false);
    assert.equal(result.meta?.code, "AETHER_PATH_ESCAPE", "the blocked outcome carries meta.code");
    const blockedEvent = kernel.ledger
      .listEvents({ sessionId: session.sessionId, kinds: ["tool_blocked"] })
      .pop();
    const payload = JSON.parse(blockedEvent?.payloadJson ?? "{}") as { reason: string; code?: string };
    assert.equal(payload.code, "AETHER_PATH_ESCAPE", "the persisted tool_blocked event carries payload.code");
    assert.match(payload.reason, /path escapes workspace root/);
  } finally {
    kernel.close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("CODES (pipeline): symlink escape and reserved-target escape land their exact codes in the event and the outcome", async () => {
  const { kernel, root } = makeKernel();
  const session = kernel.ledger.beginSession("goal");
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "aether-outside-"));
  try {
    fs.writeFileSync(path.join(outside, "secret.txt"), "classified", "utf8");
    fs.symlinkSync(outside, path.join(root, "link"));
    fs.mkdirSync(path.join(root, ".aether"), { recursive: true });
    fs.symlinkSync(path.join(root, ".aether"), path.join(root, "a-link"));

    const viaSymlink = await kernel.execute({
      tool: "file_read",
      args: { path: "link/secret.txt" },
      sessionId: session.sessionId,
    });
    assert.equal(viaSymlink.ok, false);
    assert.equal(viaSymlink.meta?.code, "AETHER_PATH_ESCAPE");
    assert.match(viaSymlink.output, /path escapes workspace root via symlink/);
    assert.equal(lastErrorEvent(kernel, session.sessionId).code, "AETHER_PATH_ESCAPE");

    // A fresh session label keeps the error-event lookups unambiguous.
    const session2 = kernel.ledger.beginSession("goal2");
    const viaReserved = await kernel.execute({
      tool: "file_write",
      args: { path: "a-link/evil.db", content: "pwn" },
      sessionId: session2.sessionId,
    });
    assert.equal(viaReserved.ok, false);
    assert.equal(viaReserved.meta?.code, "AETHER_PATH_RESERVED");
    assert.match(viaReserved.output, /reserved path rejected/);
    assert.equal(lastErrorEvent(kernel, session2.sessionId).code, "AETHER_PATH_RESERVED");
    assert.equal(fs.existsSync(path.join(root, ".aether", "evil.db")), false, "nothing was written into the reserved area");
  } finally {
    kernel.close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("CODES (pipeline): non-regular file lands AETHER_NOT_A_FILE on the failed outcome (a result, not an exception)", async () => {
  const { kernel, root } = makeKernel();
  const session = kernel.ledger.beginSession("goal");
  try {
    fs.mkdirSync(path.join(root, "adir"), { recursive: true });
    const result = await kernel.execute({
      tool: "file_read",
      args: { path: "adir" },
      sessionId: session.sessionId,
    });
    assert.equal(result.ok, false);
    assert.match(result.output, /not a readable file: adir/);
    assert.equal(result.meta?.code, AETHER_NOT_A_FILE, "the failed tool outcome carries the exact code");
    assert.equal(
      kernel.ledger.listEvents({ sessionId: session.sessionId, kinds: ["error"] }).length,
      0,
      "a guard-level refusal is a failed RESULT, not an error event",
    );
  } finally {
    kernel.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CODES (pipeline): file-too-large lands AETHER_FILE_TOO_LARGE on the failed outcome", async () => {
  const { kernel, root } = makeKernel();
  const session = kernel.ledger.beginSession("goal");
  try {
    fs.writeFileSync(path.join(root, "big.bin"), Buffer.alloc(FILE_READ_MAX_BYTES + 1, 0x61));
    const result = await kernel.execute({
      tool: "file_read",
      args: { path: "big.bin" },
      sessionId: session.sessionId,
    });
    assert.equal(result.ok, false);
    assert.match(result.output, new RegExp(`exceeds the ${FILE_READ_MAX_BYTES}-byte read cap`));
    assert.equal(result.meta?.code, AETHER_FILE_TOO_LARGE, "the failed tool outcome carries the exact code");
  } finally {
    kernel.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CODES (run lock): a live foreign holder reports AETHER_LOCK_HELD; fresh corrupt content reports AETHER_LOCK_CORRUPT", async () => {
  const aetherDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "aether-codes-lock-")), ".aether");
  fs.mkdirSync(aetherDir, { recursive: true });
  const liveHolder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { stdio: "ignore" });
  liveHolder.unref();
  await new Promise((resolve) => setTimeout(resolve, 150));
  try {
    // A live foreign holder: the acquire fails fast and names the class.
    fs.writeFileSync(
      path.join(aetherDir, "run.lock"),
      `${JSON.stringify({ pid: liveHolder.pid, startedAt: Date.now() })}\n`,
    );
    const blocked = acquireRunLock(aetherDir, { waitTimeoutMs: 40, pollMs: 10 });
    assert.equal(blocked.held, false);
    assert.equal(blocked.code, "AETHER_LOCK_HELD", "a live holder is a HELD failure");
    assert.equal(blocked.holderPid, liveHolder.pid, "the holder pid stays honest");

    // Fresh corrupt content inside its grace window: CORRUPT, not a holder.
    fs.rmSync(path.join(aetherDir, "run.lock"));
    fs.writeFileSync(path.join(aetherDir, "run.lock"), "not-json-at-all");
    const corrupt = acquireRunLock(aetherDir);
    assert.equal(corrupt.held, false);
    assert.equal(corrupt.code, "AETHER_LOCK_CORRUPT", "unreadable fresh content is a CORRUPT failure");
    corrupt.release();
  } finally {
    try {
      process.kill(liveHolder.pid!, "SIGKILL");
    } catch {
      // already gone
    }
    fs.rmSync(path.dirname(aetherDir), { recursive: true, force: true });
  }
});

test("CODES (run lock): steal-budget exhaustion with no live holder reports AETHER_LOCK_STALE", () => {
  const require = createRequire(import.meta.url) as NodeRequire;
  const fsModule = require("node:fs") as typeof fs;
  const aetherDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "aether-codes-stale-")), ".aether");
  fs.mkdirSync(aetherDir, { recursive: true });
  fs.writeFileSync(path.join(aetherDir, "run.lock"), `${JSON.stringify({ pid: process.pid, startedAt: Date.now() })}\n`);
  // Our own pid with no in-process record is the pid-reuse signature: the
  // acquire tries to steal it, but every steal rename "loses" (simulated
  // pathological churn) until the budget is exhausted — a STALE failure with
  // no live holder.
  const originalRename = fsModule.renameSync;
  fsModule.renameSync = ((...args: Parameters<typeof fsModule.renameSync>) => {
    const [from, to] = args as [string, string];
    if (String(from) === path.join(aetherDir, "run.lock") && String(to).includes(".stale-")) {
      const error = new Error("simulated churn") as NodeJS.ErrnoException;
      error.code = "ENOENT"; // "someone else stole it first"
      throw error;
    }
    return originalRename(...args);
  }) as typeof fsModule.renameSync;
  try {
    const handle = acquireRunLock(aetherDir);
    assert.equal(handle.held, false, "the churn exhausted the steal budget");
    assert.equal(handle.code, "AETHER_LOCK_STALE", "budget exhaustion with no live holder is a STALE failure");
    handle.release();
  } finally {
    fsModule.renameSync = originalRename;
    fs.rmSync(path.dirname(aetherDir), { recursive: true, force: true });
  }
});

test("CODES (contract): the taxonomy is closed and stable — every exported code is a distinct AETHER_* constant", async () => {
  const { AETHER_PATH_INVALID, AETHER_PATH_UNRESOLVABLE, AETHER_PATH_RESERVED, AETHER_PATH_TOO_DEEP, AETHER_LOCK_HELD, AETHER_LOCK_STALE, AETHER_LOCK_CORRUPT } =
    await import("../src/errors");
  const codes = [
    AETHER_PATH_INVALID,
    AETHER_PATH_ESCAPE,
    AETHER_PATH_UNRESOLVABLE,
    AETHER_PATH_RESERVED,
    AETHER_PATH_TOO_DEEP,
    AETHER_NOT_A_FILE,
    AETHER_FILE_TOO_LARGE,
    AETHER_LOCK_HELD,
    AETHER_LOCK_STALE,
    AETHER_LOCK_CORRUPT,
  ];
  assert.equal(new Set(codes).size, codes.length, "every code is distinct");
  for (const code of codes) {
    assert.match(code, /^AETHER_[A-Z_]+$/, `stable spelling: ${code}`);
  }
  // boundaryCodeOf ignores non-coded errors (a plain tool failure stays text-only).
  assert.equal(boundaryCodeOf(new Error("plain")), undefined);
  assert.equal(boundaryCodeOf(null), undefined);
});
