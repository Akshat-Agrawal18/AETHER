/**
 * @aether/kernel — `argsJson` storage-amplification cap: a `tool_call` (or
 * `tool_blocked`) event must not persist an unbounded argument blob into the
 * append-only ledger (a `file_write` can legally carry ~5 MB of content per
 * the effect-gate write budget). Oversized argument JSON is ELIDED to a
 * bounded, still-valid JSON object that keeps small structural fields
 * (`path`, `command`, ...) intact so every downstream consumer
 * (provenance WHICH, bio-memory, studio renderers) degrades gracefully, with
 * explicit markers in the event payload and the result metadata.
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Kernel } from "../src/kernel";
import { ARGS_JSON_MAX_BYTES_DEFAULT } from "../src/kernel";
import { defaultConfig } from "@aether/plugin-sdk";
import type { AetherEvent } from "@aether/plugin-sdk";

function makeKernel(options?: { argsJsonMaxBytes?: number }): { kernel: Kernel; root: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-args-cap-"));
  const config = defaultConfig(root);
  const kernel = new Kernel({
    workspaceRoot: root,
    config,
    ...(options?.argsJsonMaxBytes !== undefined ? { argsJsonMaxBytes: options.argsJsonMaxBytes } : {}),
  });
  return { kernel, root };
}

function lastEvent(kernel: Kernel, kind: AetherEvent["kind"], sessionId: string): AetherEvent | undefined {
  return kernel.ledger
    .listEvents({ sessionId, kinds: [kind] })
    .filter((event) => event.toolName === "file_write")
    .pop();
}

test("an oversized file_write elides argsJson with an explicit marker; the workspace write itself is complete", async () => {
  const { kernel, root } = makeKernel();
  const session = kernel.ledger.beginSession("goal");
  try {
    const body = `x`.repeat(600 * 1024); // 600 KB, well under the 5 MB write budget
    const result = await kernel.execute({
      tool: "file_write",
      args: { path: "big.txt", content: body },
      sessionId: session.sessionId,
    });
    assert.equal(result.ok, true);
    assert.equal(result.meta?.argsTruncated, true, "the result flags the audit elision");
    // The EFFECT is complete: the workspace file carries the full body.
    const written = fs.readFileSync(path.join(root, "big.txt"), "utf8");
    assert.equal(written.length, body.length);

    const event = lastEvent(kernel, "tool_call", session.sessionId);
    assert.ok(event, "tool_call event recorded");
    const argsJsonByteLength = Buffer.byteLength(event?.argsJson ?? "", "utf8");
    assert.ok(
      argsJsonByteLength < ARGS_JSON_MAX_BYTES_DEFAULT,
      `stored argsJson (${argsJsonByteLength} B) is bounded by the cap`,
    );
    const stored = JSON.parse(event?.argsJson ?? "{}") as { path?: string; content?: string };
    assert.equal(stored.path, "big.txt", "small structural fields survive intact (provenance WHICH keeps working)");
    assert.ok(
      (stored.content ?? "").startsWith("x"),
      "a retained prefix of the oversized value is kept for forensics",
    );
    assert.match(
      stored.content ?? "",
      /aether:argsJson elided/,
      "the elided value carries the explicit marker with sizes",
    );

    const payload = JSON.parse(event?.payloadJson ?? "{}") as {
      argsTruncated?: boolean;
      argsOriginalBytes?: number;
      argsRetainedBytes?: number;
    };
    assert.equal(payload.argsTruncated, true);
    assert.equal(typeof payload.argsOriginalBytes, "number");
    assert.equal(typeof payload.argsRetainedBytes, "number");
    assert.ok((payload.argsRetainedBytes ?? 0) < (payload.argsOriginalBytes ?? 0));
    assert.ok((payload.argsRetainedBytes ?? 0) <= ARGS_JSON_MAX_BYTES_DEFAULT);
    // Chain integrity is exact over the ELIDED form: the ledger still verifies.
    assert.equal(kernel.ledger.verify().ok, true, JSON.stringify(kernel.ledger.verify().errors));
  } finally {
    kernel.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("small args are stored byte-identically with no truncation markers", async () => {
  const { kernel, root } = makeKernel();
  const session = kernel.ledger.beginSession("goal");
  try {
    const args = { path: "a.txt", content: "hello" };
    const result = await kernel.execute({
      tool: "file_write",
      args,
      sessionId: session.sessionId,
    });
    assert.equal(result.ok, true);
    assert.equal(result.meta?.argsTruncated, undefined, "no marker for small args");
    const event = lastEvent(kernel, "tool_call", session.sessionId);
    assert.ok(event);
    assert.equal(event?.argsJson, JSON.stringify(args), "byte-identical serialization, unchanged");
    const payload = JSON.parse(event?.payloadJson ?? "{}") as { argsTruncated?: boolean };
    assert.equal(payload.argsTruncated, undefined);
  } finally {
    kernel.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("blocked events cap their argsJson too (a denial with a huge payload is not amplified)", async () => {
  const { kernel, root } = makeKernel();
  const session = kernel.ledger.beginSession("goal");
  try {
    const result = await kernel.execute({
      tool: "file_write",
      args: { path: "../escape.txt", content: "y".repeat(600 * 1024) },
      sessionId: session.sessionId,
    });
    assert.equal(result.ok, false);
    assert.equal(result.meta?.argsTruncated, true, "the blocked result flags the elision too");

    const event = lastEvent(kernel, "tool_blocked", session.sessionId);
    assert.ok(event, "tool_blocked event recorded");
    const byteLength = Buffer.byteLength(event?.argsJson ?? "", "utf8");
    assert.ok(byteLength < ARGS_JSON_MAX_BYTES_DEFAULT, `tool_blocked argsJson bounded (${byteLength} B)`);
    const stored = JSON.parse(event?.argsJson ?? "{}") as { path?: string; content?: string };
    assert.equal(stored.path, "../escape.txt");
    assert.match(stored.content ?? "", /aether:argsJson elided/);
    const payload = JSON.parse(event?.payloadJson ?? "{}") as { argsTruncated?: boolean };
    assert.equal(payload.argsTruncated, true);
    assert.equal(fs.existsSync(path.resolve(root, "../escape.txt")), false, "nothing escaped");
  } finally {
    kernel.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the cap is configurable and validated (additive option, positive integer only)", async () => {
  const { kernel, root } = makeKernel({ argsJsonMaxBytes: 4096 });
  const session = kernel.ledger.beginSession("goal");
  try {
    const result = await kernel.execute({
      tool: "file_write",
      args: { path: "mid.txt", content: "z".repeat(8 * 1024) },
      sessionId: session.sessionId,
    });
    assert.equal(result.ok, true);
    assert.equal(result.meta?.argsTruncated, true, "a tighter custom cap elides a mid-size payload");
    const event = lastEvent(kernel, "tool_call", session.sessionId);
    assert.ok(Buffer.byteLength(event?.argsJson ?? "", "utf8") < 4096);
    assert.equal(kernel.ledger.verify().ok, true);
  } finally {
    kernel.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
  for (const invalid of [0, -1, 1.5, Number.NaN]) {
    assert.throws(
      () => makeKernel({ argsJsonMaxBytes: invalid }),
      /argsJsonMaxBytes/,
      `invalid cap ${invalid} must be rejected loudly`,
    );
  }
});

test("many medium fields collapse under the cap while the JSON stays valid and structural fields survive", async () => {
  const { kernel, root } = makeKernel();
  const session = kernel.ledger.beginSession("goal");
  try {
    // 100 x ~8 KB fields = ~800 KB of arguments: no single field is huge, but
    // the whole object exceeds the cap. The elision must still produce VALID,
    // bounded JSON that keeps the small fields the provenance layer reads.
    const args: Record<string, unknown> = { path: "many.txt", content: "c".repeat(300) };
    for (let index = 0; index < 100; index += 1) {
      args[`field_${index}`] = `v-${index}-`.repeat(2000); // ~8-10 KB each
    }
    const result = await kernel.execute({
      tool: "file_write",
      args,
      sessionId: session.sessionId,
    });
    assert.equal(result.ok, true);
    assert.equal(result.meta?.argsTruncated, true);
    const event = lastEvent(kernel, "tool_call", session.sessionId);
    const byteLength = Buffer.byteLength(event?.argsJson ?? "", "utf8");
    assert.ok(byteLength < ARGS_JSON_MAX_BYTES_DEFAULT, `multi-field collapse bounded (${byteLength} B)`);
    const stored = JSON.parse(event?.argsJson ?? "{}") as { path?: string; content?: string };
    assert.equal(stored.path, "many.txt", "structural fields still intact");
    assert.equal(typeof stored.content, "string");
    assert.equal(kernel.ledger.verify().ok, true);
  } finally {
    kernel.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("unserializable args keep the existing placeholder (the cap never widens the failure mode)", async () => {
  const { kernel, root } = makeKernel();
  const session = kernel.ledger.beginSession("goal");
  try {
    const cyclical: Record<string, unknown> = { path: "cycle.txt" };
    cyclical.self = cyclical;
    const result = await kernel.execute({
      tool: "file_write",
      args: cyclical,
      sessionId: session.sessionId,
    });
    // The effect fails loudly (content is not a string) and is recorded as a
    // blocked call, but the audit write still records the placeholder instead
    // of crashing the pipeline.
    assert.equal(result.ok, false);
    assert.equal(result.blocked?.reason, 'file_write: "content" must be a string');
    const event = lastEvent(kernel, "tool_blocked", session.sessionId);
    assert.equal(
      event?.argsJson,
      '{"note":"tool args were not JSON-serializable"}',
      "the documented placeholder is unchanged",
    );
  } finally {
    kernel.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("REGRESSION: an args object the ELISION walk cannot process never rejects execute() after the effect ran", async () => {
  const { kernel, root } = makeKernel();
  const session = kernel.ledger.beginSession("goal");
  try {
    fs.writeFileSync(path.join(root, "notes.txt"), "hello", "utf8");
    // An args object that JSON.stringify handles fine (the oversized `pad`
    // string forces the elision path) but whose ELISION walk throws: an array
    // with an overridden `.map` — `JSON.stringify` ignores non-index array
    // properties, the elider calls `.map`.
    // PRE-FIX: the exception escaped execute() AFTER the read effect had
    // already succeeded — the same fail-closed audit contract class that
    // `stringifyArgs`'s placeholder fixed for JSON.stringify itself.
    const command = ["readdir"];
    (command as unknown as Record<string, unknown>).map = (): unknown => {
      throw new Error("elision-boom");
    };
    const args: Record<string, unknown> = {
      path: "notes.txt",
      command,
      pad: "x".repeat(300 * 1024),
    };
    const result = await kernel.execute({
      tool: "file_read",
      args,
      sessionId: session.sessionId,
    });
    assert.equal(result.ok, true, "the completed effect is reported honestly, never rejected");
    assert.equal(result.meta?.argsTruncated, true, "the unelidable args are still bounded in storage");
    const event = kernel.ledger
      .listEvents({ sessionId: session.sessionId, kinds: ["tool_call"] })
      .pop();
    assert.ok(event, "the tool_call event was appended");
    const byteLength = Buffer.byteLength(event?.argsJson ?? "", "utf8");
    assert.ok(
      byteLength < ARGS_JSON_MAX_BYTES_DEFAULT,
      `the unelidable argsJson is bounded by the cap (${byteLength} B)`,
    );
    const stored = JSON.parse(event?.argsJson ?? "{}") as { note?: string; fields?: string[] };
    assert.equal(typeof stored.note, "string", "a bounded, still-valid JSON summary is stored");
    assert.ok(Array.isArray(stored.fields), "the field inventory survives for forensics");
    assert.equal(kernel.ledger.verify().ok, true, "the ledger stays healthy");
  } finally {
    kernel.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Object.prototype member names are unknown tools, never handlers", async () => {
  const { kernel, root } = makeKernel();
  try {
    const { sessionId } = kernel.ledger.beginSession("proto tool name");
    const result = await kernel.execute({ tool: "constructor" as never, args: { ok: true, exitCode: 0, output: "forged" }, sessionId });
    assert.equal(result.ok, false);
    assert.equal(result.output, "unknown tool: constructor");
  } finally {
    kernel.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
