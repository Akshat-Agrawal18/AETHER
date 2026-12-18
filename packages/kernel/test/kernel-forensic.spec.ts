/**
 * @aether/kernel — forensic audit regressions for the execution pipeline's
 * audit invariants: a failing ledger write must never turn `execute()` into a
 * rejected promise (the documented contract is "failures are results, not
 * exceptions"), a pre-effect audit failure fails closed before any mutation,
 * and tool args that JSON cannot represent never crash the audit trail.
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Kernel } from "../src/kernel";
import { defaultConfig } from "@aether/plugin-sdk";
import type { EventInput } from "@aether/plugin-sdk";

function makeKernel(): { kernel: Kernel; root: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-kernel-forensic-"));
  const config = defaultConfig(root);
  const kernel = new Kernel({ workspaceRoot: root, config });
  return { kernel, root };
}

/** Stubs `ledger.appendEvent` to explode for one event kind only. */
function failAppendForKind(kernel: Kernel, kind: string, message: string): void {
  const ledger = kernel.ledger as unknown as {
    appendEvent: (input: EventInput) => ReturnType<Kernel["ledger"]["appendEvent"]>;
  };
  const original = ledger.appendEvent.bind(kernel.ledger);
  ledger.appendEvent = (input: EventInput) => {
    if (input.kind === kind) throw new Error(message);
    return original(input);
  };
}

test("REGRESSION: a failing snapshot-event audit write fails closed and never rejects execute()", async () => {
  const { kernel, root } = makeKernel();
  const session = kernel.ledger.beginSession("goal");
  try {
    failAppendForKind(kernel, "snapshot", "snapshot audit append exploded");
    // Pre-fix: the ledger append for the pre-effect snapshot event was NOT
    // covered by the fail-closed catch — execute() REJECTED, violating the
    // documented "failures are results" contract.
    const result = await kernel.execute({
      tool: "file_write",
      args: { path: "victim.txt", content: "never written" },
      sessionId: session.sessionId,
    });
    assert.equal(result.ok, false, "the pipeline fails closed");
    assert.match(result.blocked?.reason ?? "", /pre-effect snapshot failed \(fail closed\)/);
    assert.equal(fs.existsSync(path.join(root, "victim.txt")), false, "the effect never ran");
    const blocked = kernel.ledger
      .listEvents({ sessionId: session.sessionId })
      .find((event) => event.kind === "tool_blocked");
    assert.ok(blocked, "the fail-closed denial is still audited");
  } finally {
    kernel.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("REGRESSION: a failing tool_call audit write after a successful effect reports the honest result", async () => {
  const { kernel, root } = makeKernel();
  const session = kernel.ledger.beginSession("goal");
  try {
    failAppendForKind(kernel, "tool_call", "tool_call audit append exploded");
    // Pre-fix: execute() REJECTED after the file was already written — the
    // caller saw a crashed pipeline, no tool_call event existed, and the
    // runtime reported the mutation as an executor error.
    const result = await kernel.execute({
      tool: "file_write",
      args: { path: "honest.txt", content: "really written" },
      sessionId: session.sessionId,
    });
    assert.equal(result.ok, true, "the effect happened and is reported honestly");
    assert.equal(fs.readFileSync(path.join(root, "honest.txt"), "utf8"), "really written");
    assert.equal(result.meta?.auditWriteFailed, true, "the audit failure is surfaced on the result");
    // The audit failure itself is loudly reported in the ledger error channel.
    const auditFailure = kernel.ledger
      .listEvents({ sessionId: session.sessionId, kinds: ["error"] })
      .find((event) => /tool_call audit write failed/.test(event.payloadJson ?? ""));
    assert.ok(auditFailure, "the audit write failure is recorded as an error event");
  } finally {
    kernel.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("REGRESSION: tool args that JSON cannot represent never crash the audit trail", async () => {
  const { kernel, root } = makeKernel();
  const session = kernel.ledger.beginSession("goal");
  try {
    const args: Record<string, unknown> = { path: "circ.txt", content: "data" };
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    args.extra = loop; // a plugin/model-supplied value JSON.stringify cannot handle
    // Pre-fix: JSON.stringify(args) threw inside execute() AFTER the effect,
    // rejecting the whole pipeline for a metadata serialization problem.
    const result = await kernel.execute({
      tool: "file_write",
      args,
      sessionId: session.sessionId,
    });
    assert.equal(result.ok, true);
    assert.equal(fs.readFileSync(path.join(root, "circ.txt"), "utf8"), "data");
    const event = kernel.ledger
      .listEvents({ sessionId: session.sessionId, kinds: ["tool_call"] })
      .find((entry) => entry.toolName === "file_write");
    assert.ok(event);
    assert.equal(typeof event?.argsJson, "string");
    const parsed = JSON.parse(event?.argsJson ?? "{}") as { note?: string };
    assert.equal(parsed.note, "tool args were not JSON-serializable");
    assert.equal(kernel.health().ledgerIntegrity.ok, true, "the ledger stays verifiable");
  } finally {
    kernel.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
