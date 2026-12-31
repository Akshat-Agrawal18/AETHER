/**
 * @aether/kernel — the deterministic execution pipeline: gate denials fail
 * closed, effect hooks fail closed, pre-effect snapshots are recorded, unknown
 * tools surface as error events, and observation hooks never break execution.
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Kernel } from "../src/kernel";
import { defaultConfig } from "@aether/plugin-sdk";
import type { AetherEvent, EffectDecision, KernelHooks } from "@aether/plugin-sdk";

function makeKernel(hooks?: KernelHooks): { kernel: Kernel; root: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-kernel-"));
  const config = defaultConfig(root);
  const kernel = new Kernel({ workspaceRoot: root, config, hooks });
  return { kernel, root };
}

test("a mutating tool run records gate-approved snapshot + tool_call events", async () => {
  const { kernel, root } = makeKernel();
  const session = kernel.ledger.beginSession("goal");
  try {
    const result = await kernel.execute({
      tool: "file_write",
      args: { path: "index.html", content: "<!DOCTYPE html><html></html>" },
      sessionId: session.sessionId,
      parentTaskId: "task_01",
    });
    assert.equal(result.ok, true);
    assert.match(result.snapshotSha ?? "", /^[0-9a-f]{40}$/);
    assert.ok(fs.existsSync(path.join(root, "index.html")));

    const events = kernel.ledger.listEvents({ sessionId: session.sessionId });
    const kinds = events.map((event) => event.kind);
    assert.ok(kinds.includes("snapshot"));
    assert.ok(kinds.includes("tool_call"));
    const toolEvent = events.find((event) => event.kind === "tool_call");
    assert.equal(toolEvent?.toolName, "file_write");
    assert.equal(toolEvent?.snapshotSha, result.snapshotSha);
    assert.equal(toolEvent?.parentTaskId, "task_01");
    assert.match(toolEvent?.resultHash ?? "", /^[0-9a-f]{64}$/);
  } finally {
    kernel.ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("gate denials become tool_blocked events and never mutate the workspace", async () => {
  const { kernel, root } = makeKernel();
  const session = kernel.ledger.beginSession("goal");
  try {
    const result = await kernel.execute({
      tool: "file_write",
      args: { path: "../escape.txt", content: "nope" },
      sessionId: session.sessionId,
    });
    assert.equal(result.ok, false);
    assert.equal(result.blocked?.reason.includes("escapes workspace root"), true);

    const events = kernel.ledger.listEvents({ sessionId: session.sessionId });
    const blocked = events.find((event) => event.kind === "tool_blocked");
    assert.ok(blocked, "tool_blocked event recorded");
    const eventsWithWrites = events.filter((event) => event.kind === "snapshot");
    assert.equal(eventsWithWrites.length, 0, "no snapshot for a blocked effect");
    assert.equal(fs.existsSync(path.resolve(root, "../escape.txt")), false);
  } finally {
    kernel.ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an onEffect hook denial fails closed and a throwing hook denies", async () => {
  const denyAll: KernelHooks = {
    onEffect: async (): Promise<EffectDecision> => ({ allow: false, reason: "not on my watch" }),
  };
  const thrower: KernelHooks = {
    onEffect: async () => {
      throw new Error("hook crashed");
    },
  };

  for (const hooks of [denyAll, thrower]) {
    const { kernel, root } = makeKernel(hooks);
    const session = kernel.ledger.beginSession("goal");
    try {
      const result = await kernel.execute({
        tool: "file_write",
        args: { path: "x.txt", content: "x" },
        sessionId: session.sessionId,
      });
      assert.equal(result.ok, false);
      assert.equal(fs.existsSync(path.join(root, "x.txt")), false);
      const blocked = kernel.ledger
        .listEvents({ sessionId: session.sessionId })
        .find((event) => event.kind === "tool_blocked");
      assert.ok(blocked);
    } finally {
      kernel.ledger.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

test("non-mutating tools run without pre-effect snapshots", async () => {
  const { kernel, root } = makeKernel();
  const session = kernel.ledger.beginSession("goal");
  try {
    fs.writeFileSync(path.join(root, "a.txt"), "hi", "utf8");
    const result = await kernel.execute({
      tool: "file_read",
      args: { path: "a.txt" },
      sessionId: session.sessionId,
    });
    assert.equal(result.ok, true);
    assert.equal(result.snapshotSha, undefined);
    assert.equal(
      kernel.ledger.listEvents({ sessionId: session.sessionId }).some((event) => event.kind === "snapshot"),
      false,
    );
  } finally {
    kernel.ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("unknown tools surface as failed results plus error events", async () => {
  const { kernel, root } = makeKernel();
  const session = kernel.ledger.beginSession("goal");
  try {
    const result = await kernel.execute({
      tool: "teleport_file",
      args: {},
      sessionId: session.sessionId,
    });
    assert.equal(result.ok, false);
    assert.match(result.output, /unknown tool: teleport_file/);
    const events = kernel.ledger.listEvents({ sessionId: session.sessionId });
    assert.ok(events.some((event) => event.kind === "error"));
    assert.ok(events.some((event) => event.kind === "tool_call" && event.toolName === "teleport_file"));
  } finally {
    kernel.ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("onEvent observation failures never break the pipeline", async () => {
  const explosive: KernelHooks = {
    onEvent: () => {
      throw new Error("observer exploded");
    },
  };
  const { kernel, root } = makeKernel(explosive);
  const session = kernel.ledger.beginSession("goal");
  try {
    const result = await kernel.execute({
      tool: "file_write",
      args: { path: "ok.txt", content: "still works" },
      sessionId: session.sessionId,
    });
    assert.equal(result.ok, true);
    assert.ok(fs.existsSync(path.join(root, "ok.txt")));
  } finally {
    kernel.ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("setHooks takes effect for the next execution", async () => {
  const { kernel, root } = makeKernel();
  const session = kernel.ledger.beginSession("goal");
  try {
    const seen: string[] = [];
    kernel.setHooks({
      onEvent: (event: AetherEvent) => {
        seen.push(event.kind);
      },
    });
    await kernel.execute({
      tool: "file_write",
      args: { path: "a.txt", content: "a" },
      sessionId: session.sessionId,
    });
    assert.ok(seen.includes("snapshot"));
    assert.ok(seen.includes("tool_call"));

    kernel.setHooks(undefined);
    seen.length = 0;
    await kernel.execute({
      tool: "file_write",
      args: { path: "b.txt", content: "b" },
      sessionId: session.sessionId,
    });
    assert.deepEqual(seen, []);
  } finally {
    kernel.ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("health reports kernel counters", async () => {
  const { kernel, root } = makeKernel();
  const session = kernel.ledger.beginSession("goal");
  try {
    await kernel.execute({
      tool: "file_write",
      args: { path: "c.txt", content: "c" },
      sessionId: session.sessionId,
    });
    const health = kernel.health();
    assert.equal(health.workspaceRoot, root);
    assert.ok(health.ledgerEvents > 0);
    assert.equal(health.sessions, 1);
    assert.match(health.lastSnapshotSha ?? "", /^[0-9a-f]{40}$/);
  } finally {
    kernel.ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("tool_call events persist the intent line and argument-source lineage", async () => {
  const { kernel, root } = makeKernel();
  const session = kernel.ledger.beginSession("goal");
  try {
    await kernel.execute({
      tool: "file_write",
      args: { path: "index.html", content: "<!DOCTYPE html><html></html>" },
      sessionId: session.sessionId,
      parentTaskId: "task_01",
      reason: "write the landing page shell",
      sources: ["user_prompt", "tool_output", "not_a_source"],
    });
    const event = kernel.ledger
      .listEvents({ sessionId: session.sessionId, kinds: ["tool_call"] })
      .find((entry) => entry.toolName === "file_write");
    assert.ok(event);
    const payload = JSON.parse(event.payloadJson ?? "{}") as {
      ok?: boolean;
      output?: string;
      reason?: string;
      sources?: string[];
    };
    assert.equal(payload.ok, true);
    assert.equal(payload.reason, "write the landing page shell");
    assert.deepEqual(payload.sources, ["user_prompt", "tool_output"], "unknown source labels are dropped");
    // The v2 default policy flags (not denies) untrusted-to-high-impact flows:
    // tool_output is untrusted and file_write is a mutation, so the crossing
    // is recorded in the payload for the provenance WHY channel.
    assert.match(payload.trustBoundary ?? "", /untrusted:tool_output -> file_write/);
  } finally {
    kernel.ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("tool_call events without reason/sources keep a minimal payload", async () => {
  const { kernel, root } = makeKernel();
  const session = kernel.ledger.beginSession("goal");
  try {
    await kernel.execute({
      tool: "file_read",
      args: { path: "missing.txt" },
      sessionId: session.sessionId,
    });
    const event = kernel.ledger
      .listEvents({ sessionId: session.sessionId, kinds: ["tool_call"] })
      .find((entry) => entry.toolName === "file_read");
    assert.ok(event);
    const payload = JSON.parse(event.payloadJson ?? "{}") as { reason?: string; sources?: string[] };
    assert.equal(payload.reason, undefined);
    assert.equal(payload.sources, undefined);
  } finally {
    kernel.ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// v2 hardening: reserved-area symlink escapes and fail-closed snapshots
// ---------------------------------------------------------------------------

test("REGRESSION: a symlink into .aether is caught by the physical containment layer and audited", async () => {
  const { kernel, root } = makeKernel();
  const session = kernel.ledger.beginSession("reserved symlink probe");
  try {
    fs.symlinkSync(path.join(root, ".aether"), path.join(root, "a-link"));

    const write = await kernel.execute({
      tool: "file_write",
      args: { path: "a-link/evil.db", content: "pwn the runtime state" },
      sessionId: session.sessionId,
    });
    assert.equal(write.ok, false);
    assert.match(write.output, /reserved path rejected/);
    assert.equal(fs.existsSync(path.join(root, ".aether", "evil.db")), false, "the ledger area is untouched");

    const read = await kernel.execute({
      tool: "file_read",
      args: { path: "a-link/ledger.db" },
      sessionId: session.sessionId,
    });
    assert.equal(read.ok, false);
    assert.match(read.output, /reserved path rejected/);

    // Physical containment failures surface as error events (the documented
    // pipeline contract: gate denials -> tool_blocked, tool failures -> error).
    const events = kernel.ledger.listEvents({ sessionId: session.sessionId });
    assert.ok(events.some((event) => event.kind === "error" && /reserved path rejected/.test(event.payloadJson ?? "")));
  } finally {
    kernel.ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a failing pre-effect snapshot fails closed and is recorded as tool_blocked", async () => {
  const { kernel, root } = makeKernel();
  const session = kernel.ledger.beginSession("snapshot failure probe");
  try {
    // Test-only stub: the hidden git store exploding (disk full, git missing...).
    (kernel.snapshots as unknown as { snapshot: () => never }).snapshot = () => {
      throw new Error("git exploded");
    };
    const result = await kernel.execute({
      tool: "file_write",
      args: { path: "victim.txt", content: "never written" },
      sessionId: session.sessionId,
    });
    assert.equal(result.ok, false);
    assert.match(result.blocked?.reason ?? "", /pre-effect snapshot failed \(fail closed\): git exploded/);

    const events = kernel.ledger.listEvents({ sessionId: session.sessionId });
    const blocked = events.find((event) => event.kind === "tool_blocked");
    assert.ok(blocked, "the fail-closed denial is audited");
    assert.match(blocked?.payloadJson ?? "", /pre-effect snapshot failed/);
    assert.equal(events.some((event) => event.kind === "tool_call"), false, "the effect never ran");
    assert.equal(fs.existsSync(path.join(root, "victim.txt")), false, "nothing was mutated");
  } finally {
    kernel.ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// v3 hardening: lifecycle release and invariant-aware health reporting
// ---------------------------------------------------------------------------

test("close() releases the ledger; later executions fail closed deterministically", async () => {
  const { kernel, root } = makeKernel();
  const session = kernel.ledger.beginSession("goal");
  try {
    kernel.close();
    assert.doesNotThrow(() => kernel.close(), "close is idempotent");

    const result = await kernel.execute({
      tool: "file_write",
      args: { path: "after-close.txt", content: "must never run" },
      sessionId: session.sessionId,
    });
    assert.equal(result.ok, false);
    assert.match(result.output, /kernel is closed/);
    assert.match(result.resultHash, /^[0-9a-f]{64}$/, "the denial is content-addressed");
    assert.equal(fs.existsSync(path.join(root, "after-close.txt")), false, "no effect after close");
    // The closed state is visible in health.
    assert.equal(kernel.health().closed, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("health() reflects ledger integrity, snapshot readiness and gate statistics", async () => {
  const { kernel, root } = makeKernel();
  const session = kernel.ledger.beginSession("goal");
  try {
    await kernel.execute({
      tool: "file_write",
      args: { path: "allowed.txt", content: "x" },
      sessionId: session.sessionId,
    });
    const denied = await kernel.execute({
      tool: "file_write",
      args: { path: "../escape.txt", content: "x" },
      sessionId: session.sessionId,
    });
    assert.equal(denied.ok, false);

    const health = kernel.health();
    assert.equal(health.closed, false);
    assert.equal(health.ledgerIntegrity.ok, true);
    assert.deepEqual(health.ledgerIntegrity.errors, []);
    assert.equal(health.ledgerIntegrity.eventCount, health.ledgerEvents);
    assert.match(health.ledgerIntegrity.headHash ?? "", /^[0-9a-f]{64}$/);
    assert.equal(health.snapshotsReady, true);
    assert.equal(health.gate.allowed, 1);
    assert.equal(health.gate.denied, 1);
    assert.equal(health.gate.hookDenied, 0);
    assert.equal(health.gate.snapshotFailed, 0);
  } finally {
    kernel.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("health() FAILS CLOSED when the ledger has been tampered with", async () => {
  const { kernel, root } = makeKernel();
  const session = kernel.ledger.beginSession("goal");
  try {
    await kernel.execute({
      tool: "file_write",
      args: { path: "a.txt", content: "a" },
      sessionId: session.sessionId,
    });
    // Tamper: rewrite a committed row behind the database's back.
    const db = (kernel.ledger as unknown as { db: { exec: (sql: string) => void } }).db;
    db.exec("DROP TRIGGER IF EXISTS events_append_only_no_update");
    db.exec(`UPDATE events SET payload_json = '{"tampered":true}' WHERE kind = 'session_start'`);

    const health = kernel.health();
    assert.equal(health.ledgerIntegrity.ok, false, "tampering must surface in health");
    assert.ok(health.ledgerIntegrity.errors.length > 0);
    assert.match(health.ledgerIntegrity.errors.join("; "), /hash mismatch/i);
  } finally {
    kernel.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("health() surfaces ledgerIntegrity.chainFormat on both the healthy and the closed kernel (additive)", async () => {
  const { kernel, root } = makeKernel();
  const session = kernel.ledger.beginSession("goal");
  try {
    await kernel.execute({
      tool: "file_write",
      args: { path: "a.txt", content: "a" },
      sessionId: session.sessionId,
    });
    const healthy = kernel.health();
    assert.equal(healthy.ledgerIntegrity.chainFormat, "v1", "the default (unkeyed) ledger reports the v1 chain format");
    assert.equal(healthy.ledgerIntegrity.ok, true);

    // A closed ledger can no longer read its marker: the additive field must
    // degrade to the honest 'unknown' instead of silently vanishing.
    kernel.close();
    const closed = kernel.health();
    assert.equal(closed.closed, true);
    assert.equal(closed.ledgerIntegrity.ok, false);
    // PRE-FIX: the closed-kernel health report built its own literal and the
    // chainFormat field was absent.
    assert.equal(closed.ledgerIntegrity.chainFormat, "unknown", "a closed ledger honestly reports an unknown format");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("REGRESSION: health() reports snapshotsReady=false when the tracking ref dangles (head object missing)", async () => {
  const { kernel, root } = makeKernel();
  const session = kernel.ledger.beginSession("goal");
  try {
    await kernel.execute({
      tool: "file_write",
      args: { path: "a.txt", content: "a" },
      sessionId: session.sessionId,
    });
    assert.equal(kernel.health().snapshotsReady, true, "a healthy store reads as ready");

    // Corrupt the store behind the kernel's back: `git rev-parse` happily
    // resolves a ref whose object was pruned, so readiness must ALSO verify
    // that the head commit object actually exists.
    const refPath = path.join(root, ".aether", "snapshots.git", "refs", "aether", "snapshots");
    fs.mkdirSync(path.dirname(refPath), { recursive: true });
    const dangling = "d".repeat(40);
    fs.writeFileSync(refPath, `${dangling}\n`, "utf8");

    const health = kernel.health();
    assert.equal(health.snapshotsReady, false, "a dangling ref must not read as ready");
    assert.equal(health.lastSnapshotSha, dangling, "the sha is still reported honestly");
  } finally {
    kernel.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a shell command with no recorded result is not re-run until reconciled", async () => {
  const { kernel, root } = makeKernel();
  const session = kernel.ledger.beginSession("goal");
  const req = { tool: "shell_exec" as const, args: { command: ["echo", "hi"] }, sessionId: session.sessionId };
  try {
    assert.equal((await kernel.execute(req)).ok, true);
    assert.equal((await kernel.execute(req)).ok, true, "a finished command can repeat");

    // What a crash leaves behind: the intent, with no tool_call after it.
    const [intent] = kernel.ledger.listEvents({ sessionId: session.sessionId, kinds: ["snapshot"] });
    kernel.ledger.appendEvent({
      sessionId: session.sessionId,
      kind: "snapshot",
      payload: JSON.parse(intent.payloadJson ?? "{}"),
    });
    assert.match((await kernel.execute(req)).blocked?.reason ?? "", /outcome unknown/);
    assert.equal((await kernel.execute({ ...req, reconciled: true })).ok, true);
  } finally {
    kernel.ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
