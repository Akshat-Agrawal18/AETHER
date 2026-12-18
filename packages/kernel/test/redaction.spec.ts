/**
 * @aether/kernel — secret redaction at ledger ingest (A3 enterprise pass).
 *
 * Credential material that flows through tool results, tool errors or gate
 * denials must NEVER be persisted by the ledger — not in the events, not in
 * the raw SQLite database bytes, not in the operator stderr logs. Redaction
 * happens BEFORE the event is hashed and appended to the chain, so the
 * tamper-evidence chain is computed over the already-redacted bytes and
 * verification stays intact. Benign content (sha256 digests, git SHAs,
 * base64 blobs) must never be mangled — the false-positive guard is pinned
 * here too.
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Kernel } from "../src/kernel";
import { REDACT_MAX_MATCHES, redactMetaSecrets, redactSecrets, redactTreeSecrets } from "../src/redact";
import { defaultConfig } from "@aether/plugin-sdk";

function makeKernel(prefix = "aether-redact-"): { kernel: Kernel; root: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const kernel = new Kernel({ workspaceRoot: root, config: defaultConfig(root) });
  return { kernel, root };
}

const BEARER_TOKEN = "abcdefghijklmnopqrstuvwxyz012345"; // 32 chars, bearer-grade
const SK_KEY = "sk-proj-abcdefghijklmnop1234";
const API_KEY_VALUE = "supersecret12345678";
const ENV_VALUE = "topsecret-hmac-key-material-42";

function toolCallPayloads(kernel: Kernel, sessionId: string): Array<Record<string, unknown>> {
  return kernel.ledger
    .listEvents({ sessionId, kinds: ["tool_call"] })
    .map((event) => JSON.parse(event.payloadJson ?? "{}") as Record<string, unknown>);
}

test("LEDGER: a tool result output containing Bearer/sk-/api_key secrets is stored REDACTED (read events back)", async () => {
  const { kernel, root } = makeKernel();
  const session = kernel.ledger.beginSession("goal");
  try {
    fs.writeFileSync(
      path.join(root, "leaked.txt"),
      [
        `Authorization: Bearer ${BEARER_TOKEN}`,
        `uses ${SK_KEY} in env`,
        `curl https://api.example.com/v1?api_key=${API_KEY_VALUE}&token=tok-9876543210abc`,
        `AETHER_LEDGER_HMAC_KEY=${ENV_VALUE}`,
      ].join("\n"),
      "utf8",
    );
    const result = await kernel.execute({
      tool: "file_read",
      args: { path: "leaked.txt" },
      sessionId: session.sessionId,
    });
    assert.equal(result.ok, true);

    const events = kernel.ledger.listEvents({ sessionId: session.sessionId });
    const rendered = events.map((event) => `${event.payloadJson ?? ""}${event.argsJson ?? ""}`).join("\n");
    assert.ok(!rendered.includes(BEARER_TOKEN), "the bearer token never appears in the stored events");
    assert.ok(!rendered.includes(SK_KEY), "the sk- key never appears in the stored events");
    assert.ok(!rendered.includes(API_KEY_VALUE), "the api_key query value never appears in the stored events");
    assert.ok(!rendered.includes(ENV_VALUE), "the env value never appears in the stored events");
    assert.ok(rendered.includes("[REDACTED:bearer]"), "the bearer marker is present");
    assert.ok(rendered.includes("[REDACTED:api_key]"), "the api_key marker is present");
    assert.ok(rendered.includes("[REDACTED:env]"), "the env marker is present");

    // The RESULT handed to the caller is the same redacted string — the
    // caller, the result hash and the ledger all see one consistent value.
    assert.ok(!result.output.includes(BEARER_TOKEN));
    assert.ok(result.output.includes("[REDACTED:bearer]"));
  } finally {
    kernel.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("AT REST: the raw SQLite database and WAL bytes contain no secret (the ledger never persists it)", async () => {
  const { kernel, root } = makeKernel();
  const session = kernel.ledger.beginSession("goal");
  try {
    fs.writeFileSync(
      path.join(root, "leaked.txt"),
      `Bearer ${BEARER_TOKEN}\napi_key=${API_KEY_VALUE}\n${SK_KEY}\nAETHER_API_KEY=${ENV_VALUE}\n`,
      "utf8",
    );
    await kernel.execute({ tool: "file_read", args: { path: "leaked.txt" }, sessionId: session.sessionId });

    // The db file AND its WAL sidecar (fresh commits live there until a
    // checkpoint): neither may contain the secret bytes at rest.
    const dbPath = kernel.ledger.databasePath;
    const dbBytes = fs.readFileSync(dbPath).toString("latin1");
    const walPath = `${dbPath}-wal`;
    const walBytes = fs.existsSync(walPath) ? fs.readFileSync(walPath).toString("latin1") : "";
    const atRest = dbBytes + walBytes;
    assert.ok(!atRest.includes(BEARER_TOKEN), "bearer token absent from the raw db bytes");
    assert.ok(!atRest.includes(API_KEY_VALUE), "api_key value absent from the raw db bytes");
    assert.ok(!atRest.includes(SK_KEY), "sk- key absent from the raw db bytes");
    assert.ok(!atRest.includes(ENV_VALUE), "env value absent from the raw db bytes");
    assert.ok(atRest.includes("[REDACTED:bearer]"), "the marker IS persisted — honest redaction, not truncation");
    assert.ok(atRest.includes("[REDACTED:api_key]"));
  } finally {
    kernel.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CHAIN: ledger verification still passes on redacted events (tamper evidence intact)", async () => {
  const { kernel, root } = makeKernel();
  const session = kernel.ledger.beginSession("goal");
  try {
    fs.writeFileSync(
      path.join(root, "leaked.txt"),
      `Authorization: Bearer ${BEARER_TOKEN}\npassword=hunter2secret\n`,
      "utf8",
    );
    const read = await kernel.execute({ tool: "file_read", args: { path: "leaked.txt" }, sessionId: session.sessionId });
    assert.equal(read.ok, true);
    // A mutating effect too (snapshot + tool_call event with redacted payload).
    const write = await kernel.execute({
      tool: "file_write",
      args: { path: "copy.txt", content: `token=${API_KEY_VALUE}\n` },
      sessionId: session.sessionId,
    });
    assert.equal(write.ok, true);
    const report = kernel.ledger.verify();
    assert.equal(report.ok, true, `chain verifies over the redacted bytes: ${JSON.stringify(report.errors)}`);
    assert.equal(report.chainLength, report.eventCount, "every event (redacted or not) carries its chain link");
    assert.equal(kernel.health().ledgerIntegrity.ok, true, "health verification agrees");
  } finally {
    kernel.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("FALSE POSITIVES: benign sha256 digests, git SHAs and base64 blobs in tool output are NOT mangled", async () => {
  const { kernel, root } = makeKernel();
  const session = kernel.ledger.beginSession("goal");
  try {
    const sha256 = "3f7a9c1e5b2d8f0a6c4e9d1b7a3f5e2d8c0b6a4f2e9d1c7b3a5f2e8d0c4b6a2f";
    const gitSha = "a1b2c3d4e5f60718293a4b5c6d7e8f901234567";
    const base64 = "SGVsbG8gd29ybGQgdGhpcyBpcyBhIGxvbmcgYmFzZTY0IGJsb2I=";
    const benign = [
      `sha256: ${sha256}`,
      `commit ${gitSha} merged`,
      `payload: ${base64}`,
      `digest ${sha256}`,
      `hash ${gitSha}`,
    ].join("\n");
    fs.writeFileSync(path.join(root, "benign.txt"), benign, "utf8");
    const result = await kernel.execute({
      tool: "file_read",
      args: { path: "benign.txt" },
      sessionId: session.sessionId,
    });
    assert.equal(result.ok, true);
    assert.equal(result.output, benign, "benign content passes through byte-identically");
    const payloads = toolCallPayloads(kernel, session.sessionId);
    assert.ok(payloads.some((payload) => String(payload.output).includes(sha256)), "the digest is stored verbatim");
    assert.ok(payloads.some((payload) => String(payload.output).includes(gitSha)), "the git sha is stored verbatim");
    assert.ok(payloads.some((payload) => String(payload.output).includes(base64)), "the base64 blob is stored verbatim");
  } finally {
    kernel.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ERROR CHANNEL: a tool error whose message embeds a secret-shaped value is redacted in the persisted error event", async () => {
  const { kernel, root } = makeKernel();
  const session = kernel.ledger.beginSession("goal");
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "aether-outside-"));
  try {
    // A thrown tool error whose MESSAGE embeds attacker-shaped text: the
    // symlink-escape error echoes the raw path, which here carries an api_key
    // query parameter. The error event must persist the REDACTED message.
    fs.symlinkSync(outside, path.join(root, "link"));
    const result = await kernel.execute({
      tool: "file_read",
      args: { path: `link/x?api_key=${API_KEY_VALUE}` },
      sessionId: session.sessionId,
    });
    assert.equal(result.ok, false);
    assert.ok(!result.output.includes(API_KEY_VALUE), "the returned message is redacted");
    assert.ok(result.output.includes("[REDACTED:api_key]"), "the returned message carries the marker");

    const errorEvents = kernel.ledger.listEvents({ sessionId: session.sessionId, kinds: ["error"] });
    const rendered = errorEvents.map((event) => event.payloadJson ?? "").join("\n");
    assert.ok(rendered.includes("[REDACTED:api_key]"), "the error event payload carries the marker");
    assert.ok(!rendered.includes(API_KEY_VALUE), "the error event payload never carries the secret");

    // ... and the raw db bytes for the error channel are clean too.
    const dbBytes = fs.readFileSync(kernel.ledger.databasePath).toString("latin1");
    assert.ok(!dbBytes.includes(API_KEY_VALUE), "the error-channel secret is absent at rest");
    // The code taxonomy rides along on the same event (additive).
    const payload = JSON.parse(errorEvents[errorEvents.length - 1].payloadJson ?? "{}") as {
      code?: string;
    };
    assert.equal(payload.code, "AETHER_PATH_ESCAPE");
  } finally {
    kernel.close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("META: shell_exec metadata that echoes argv tokens carrying secrets is redacted on the returned outcome", async () => {
  const { kernel, root } = makeKernel();
  const session = kernel.ledger.beginSession("goal");
  try {
    const result = await kernel.execute({
      tool: "shell_exec",
      args: {
        command: ["node", "-e", `console.log('ok'); console.error('api_key=${API_KEY_VALUE}')`],
      },
      sessionId: session.sessionId,
    });
    assert.equal(result.ok, true);
    const commandMeta = String(result.meta?.command ?? "");
    assert.ok(!commandMeta.includes(API_KEY_VALUE), "meta.command carries no secret");
    assert.ok(commandMeta.includes("[REDACTED:api_key]"), "meta.command carries the marker");
    // The persisted tool_call payload output (captured stdout/stderr) is
    // redacted too, because the outcome output is the ingest point.
    const payloads = toolCallPayloads(kernel, session.sessionId);
    const output = String(payloads[payloads.length - 1]?.output ?? "");
    assert.ok(!output.includes(API_KEY_VALUE), "the persisted output is redacted");
    assert.ok(output.includes("[REDACTED:api_key]"), "the persisted output carries the marker");
    void root;
  } finally {
    kernel.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("DETERMINISM: the same input yields byte-identical redacted output (and redaction is idempotent)", () => {
  const rich = [
    `Authorization: Bearer ${BEARER_TOKEN}`,
    `bare Bearer ${BEARER_TOKEN}`,
    `key ${SK_KEY}`,
    `{"api_key": "${API_KEY_VALUE}", "token": "tok-1234567890"}`,
    `?api_key=${API_KEY_VALUE}&token=tok-9876543210`,
    `password=hunter2secret`,
    `AETHER_LOCAL_API_KEY=${ENV_VALUE}`,
    `hmac_key=3f7a9c1e5b2d8f0a6c4e9d1b7a3f5e2d8c0b6a4f2e9d1c7b3a5f2e8d0c4b6a2f`,
    `sha256 3f7a9c1e5b2d8f0a6c4e9d1b7a3f5e2d8c0b6a4f2e9d1c7b3a5f2e8d0c4b6a2f`,
    "plain prose with no secrets at all",
  ].join("\n");
  const first = redactSecrets(rich);
  const second = redactSecrets(rich);
  assert.equal(first, second, "deterministic: identical bytes for identical input");
  assert.equal(redactSecrets(first), first, "idempotent: markers are inert against re-entry");
  // Sanity: the rich input actually exercised multiple kinds.
  for (const kind of ["bearer", "api_key", "token", "password", "env", "secret"]) {
    assert.ok(first.includes(`[REDACTED:${kind}]`), `the ${kind} kind is exercised`);
  }
  // Benign lines survive untouched.
  assert.ok(first.includes("plain prose with no secrets at all"));
  assert.ok(first.includes("sha256 3f7a9c1e5b2d8f0a6c4e9d1b7a3f5e2d8c0b6a4f2e9d1c7b3a5f2e8d0c4b6a2f"));
});

test("PATTERN SET: the documented forms all redact with their kind (bearer, sk-, env, key-value, long tokens)", () => {
  const cases: Array<[string, string]> = [
    ["Authorization: Bearer abcdefghijklmnopqrstuvwxyz12", "Authorization: Bearer [REDACTED:bearer]"],
    ["Bearer abcdefghijklmnopqrstuvwxyz12", "Bearer [REDACTED:bearer]"],
    ["token is sk-abcdefghijklmnop1234567890123456", "token is [REDACTED:api_key]"],
    ["AETHER_LEDGER_HMAC_KEY=aether-crash-integrity-key", "AETHER_LEDGER_HMAC_KEY=[REDACTED:env]"],
    ["AETHER_API_KEY=ghp_abcdefghijklmnop12", "AETHER_API_KEY=[REDACTED:env]"],
    ['{"api_key": "v"}', '{"api_key": "[REDACTED:api_key]"}'],
    ["apikey=abc", "apikey=[REDACTED:api_key]"],
    ["?api_key=abc&token=xyz", "?api_key=[REDACTED:api_key]&token=[REDACTED:token]"],
    ["password: hunter2", "password: [REDACTED:password]"],
    ["'secret': 'v'", "'secret': '[REDACTED:secret]'"],
    [
      "hmac_key=3f7a9c1e5b2d8f0a6c4e9d1b7a3f5e2d8c0b6a4f2e9d1c7b3a5f2e8d0c4b6a2f",
      "hmac_key=[REDACTED:secret]",
    ],
  ];
  for (const [input, expected] of cases) {
    assert.equal(redactSecrets(input), expected, `pattern set: ${input}`);
  }
  // The task-123... adjacency guard: sk- never matches inside a longer word.
  assert.equal(redactSecrets("task-1234567890abcdef1234567890"), "task-1234567890abcdef1234567890");
  // key-adjacent long hex redacts; bare long hex (sha256 in prose) does not.
  const hex64 = "3f7a9c1e5b2d8f0a6c4e9d1b7a3f5e2d8c0b6a4f2e9d1c7b3a5f2e8d0c4b6a2f";
  assert.equal(redactSecrets(`token: ${hex64}`), `token: [REDACTED:token]`);
  assert.equal(redactSecrets(`checksum ${hex64}`), `checksum ${hex64}`);
  assert.equal(redactSecrets(`sha256: ${hex64}`), `sha256: ${hex64}`);
});

test("BOUNDS: a pathological flood of tiny matches never amplifies beyond the documented cap", () => {
  const flood = "token=a&".repeat(60_000); // 60k matches >> REDACT_MAX_MATCHES
  const out = redactSecrets(flood);
  assert.ok(
    out.length <= flood.length + REDACT_MAX_MATCHES * 17 + 1,
    `bounded growth: input ${flood.length}, output ${out.length}`,
  );
  // The cap applies per call, deterministically (same flood, same bytes).
  assert.equal(out, redactSecrets(flood));
  // redactMetaSecrets walks bounded objects and leaves shape intact.
  const meta = { command: `run --token=${API_KEY_VALUE}`, nested: { auth: `Bearer ${BEARER_TOKEN}` }, count: 3 };
  const redacted = redactMetaSecrets(meta) as typeof meta;
  assert.equal(redacted.count, 3);
  assert.ok(String(redacted.command).includes("[REDACTED:token]"));
  assert.ok(!String(redacted.command).includes(API_KEY_VALUE));
  assert.ok(String((redacted.nested as { auth: string }).auth).includes("[REDACTED:bearer]"));
  assert.ok(!String((redacted.nested as { auth: string }).auth).includes(BEARER_TOKEN));
});

// ---------------------------------------------------------------------------
// The ARGS channel (A3 hardening): a shell argv or a file content embedding
// credential material must never enter the ledger's argsJson audit record —
// the arguments are redacted at ingest, BEFORE the argsJson serialization and
// the chain-entry hash, on BOTH the tool_call and the tool_blocked paths.
// ---------------------------------------------------------------------------

test("ARGS CHANNEL: a shell command carrying secrets is stored redacted in the ledger's argsJson (absent at rest, chain intact)", async () => {
  const { kernel, root } = makeKernel();
  const session = kernel.ledger.beginSession("goal");
  try {
    // `node` is allow-listed; the SCRIPT argv token embeds bearer/sk-/api_key
    // material — the most realistic place credentials appear in a tool call.
    const result = await kernel.execute({
      tool: "shell_exec",
      args: {
        command: [
          "node",
          "-e",
          `console.log('Authorization: Bearer ${BEARER_TOKEN}'); ` +
            `console.error('${SK_KEY} ?api_key=${API_KEY_VALUE}')`,
        ],
      },
      sessionId: session.sessionId,
    });
    assert.equal(result.ok, true, "the command itself ran (only the AUDIT is redacted)");

    const toolCall = kernel.ledger
      .listEvents({ sessionId: session.sessionId, kinds: ["tool_call"] })
      .pop();
    assert.ok(toolCall?.argsJson, "the tool_call event carries argsJson");
    assert.ok(!toolCall.argsJson.includes(BEARER_TOKEN), "no bearer token in argsJson");
    assert.ok(!toolCall.argsJson.includes(SK_KEY), "no sk- key in argsJson");
    assert.ok(!toolCall.argsJson.includes(API_KEY_VALUE), "no api_key value in argsJson");
    assert.ok(toolCall.argsJson.includes("[REDACTED:bearer]"), "the bearer marker rides argsJson");
    assert.ok(toolCall.argsJson.includes("[REDACTED:api_key]"), "the api_key marker rides argsJson");
    // The argsJson stays VALID JSON (the walk redacts values, never structure).
    const parsed = JSON.parse(toolCall.argsJson) as { command: string[] };
    assert.equal(Array.isArray(parsed.command), true);
    assert.equal(typeof parsed.command[0], "string");

    // AT REST: the db bytes AND the WAL sidecar never carry the secrets.
    const dbPath = kernel.ledger.databasePath;
    const atRest =
      fs.readFileSync(dbPath).toString("latin1") +
      (fs.existsSync(`${dbPath}-wal`) ? fs.readFileSync(`${dbPath}-wal`).toString("latin1") : "");
    for (const secret of [BEARER_TOKEN, SK_KEY, API_KEY_VALUE]) {
      assert.ok(!atRest.includes(secret), `secret absent from raw db+WAL bytes: ${secret.slice(0, 6)}...`);
    }
    // Tamper evidence intact: the chain was hashed over the redacted bytes.
    assert.equal(kernel.ledger.verify().ok, true, "chain verification passes on redacted args");
    assert.equal(kernel.health().ledgerIntegrity.ok, true);
  } finally {
    kernel.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ARGS CHANNEL (blocked): a denied call's arguments are redacted in the tool_blocked event's argsJson", async () => {
  const { kernel, root } = makeKernel();
  const session = kernel.ledger.beginSession("goal");
  try {
    const blocked = await kernel.execute({
      tool: "file_read",
      args: { path: `../outside.txt?api_key=${API_KEY_VALUE}` },
      sessionId: session.sessionId,
    });
    assert.equal(blocked.ok, false, "the lexical escape is denied");
    const toolBlocked = kernel.ledger
      .listEvents({ sessionId: session.sessionId, kinds: ["tool_blocked"] })
      .pop();
    assert.ok(toolBlocked?.argsJson, "the tool_blocked event carries argsJson");
    assert.ok(!toolBlocked.argsJson.includes(API_KEY_VALUE), "the denied call's args store no secret");
    assert.ok(toolBlocked.argsJson.includes("[REDACTED:api_key]"), "the marker rides the blocked argsJson");
    assert.equal(JSON.parse(toolBlocked.argsJson).path, `../outside.txt?api_key=[REDACTED:api_key]`);
    // The denial REASON (which echoes the path) is redacted too, and the raw
    // db bytes stay clean for both surfaces.
    const dbBytes = fs.readFileSync(kernel.ledger.databasePath).toString("latin1");
    assert.ok(!dbBytes.includes(API_KEY_VALUE), "at-rest clean for the blocked args channel");
    assert.equal(kernel.ledger.verify().ok, true, "the ledger stays verifiable");
  } finally {
    kernel.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ARGS CHANNEL (benign): paths, commands, numbers and structure serialize byte-identically (no false positives)", async () => {
  const { kernel, root } = makeKernel();
  const session = kernel.ledger.beginSession("goal");
  try {
    await kernel.execute({
      tool: "file_write",
      args: { path: "notes.txt", content: "plain prose, sha256 3f7a9c1e5b2d8f0a6c4e9d1b7a3f5e2d8c0b6a4f2e9d1c7b3a5f2e8d0c4b6a2f" },
      sessionId: session.sessionId,
    });
    const toolCall = kernel.ledger
      .listEvents({ sessionId: session.sessionId, kinds: ["tool_call"] })
      .pop();
    // The whole args tree (path, content, and every structural field) passes
    // through the ingest redaction byte-identically.
    assert.equal(
      toolCall?.argsJson,
      JSON.stringify({ path: "notes.txt", content: "plain prose, sha256 3f7a9c1e5b2d8f0a6c4e9d1b7a3f5e2d8c0b6a4f2e9d1c7b3a5f2e8d0c4b6a2f" }),
      "benign args are stored byte-identically",
    );
  } finally {
    kernel.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("PAYLOAD INGEST (ledger choke point): every appendEvent payload and the session goal are redacted before the chain hash", async () => {
  const { kernel, root } = makeKernel();
  try {
    // The goal is operator/user free text stored in the sessions table AND
    // the session_start payload — both get the redacted spelling.
    const session = kernel.ledger.beginSession(`deploy with api_key=${API_KEY_VALUE} and Bearer ${BEARER_TOKEN}`);
    assert.equal(session.goal, `deploy with api_key=[REDACTED:api_key] and Bearer [REDACTED:bearer]`, "the returned record carries the redacted goal");

    // A DIRECT appendEvent payload (the surface other layers use) is redacted
    // at the ledger's append choke point — string payloads included.
    kernel.ledger.appendEvent({
      sessionId: session.sessionId,
      kind: "error",
      payload: { message: `connect failed for ${SK_KEY}` },
    });
    kernel.ledger.appendEvent({
      sessionId: session.sessionId,
      kind: "error",
      payload: `raw string payload with password=hunter2secret`,
    });

    const events = kernel.ledger.listEvents({ sessionId: session.sessionId });
    const rendered = events.map((event) => `${event.payloadJson ?? ""}`).join("\n");
    assert.ok(!rendered.includes(API_KEY_VALUE), "no api_key value in any payload");
    assert.ok(!rendered.includes(BEARER_TOKEN), "no bearer token in any payload");
    assert.ok(!rendered.includes(SK_KEY), "no sk- key in any payload");
    assert.ok(!rendered.includes("hunter2secret"), "no password in the string payload");
    assert.ok(rendered.includes("[REDACTED:api_key]"));
    assert.ok(rendered.includes("[REDACTED:bearer]"));
    assert.ok(rendered.includes("[REDACTED:api_key]") && rendered.includes("[REDACTED:password]"));

    // The sessions TABLE row (the mirror column) is clean at rest too, and
    // the whole chain verifies over the redacted bytes.
    const dbBytes = fs.readFileSync(kernel.ledger.databasePath).toString("latin1");
    assert.ok(!dbBytes.includes(API_KEY_VALUE), "the sessions table carries no secret");
    assert.ok(!dbBytes.includes(BEARER_TOKEN), "the sessions table carries no bearer");
    assert.equal(kernel.ledger.verify().ok, true, "the keyed chain verifies over redacted payloads");
    // And a snapshot label (the other mirror column) is redacted as well.
    kernel.ledger.recordSnapshot({ sha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678", label: `api_key=${API_KEY_VALUE}`, filesChanged: 0 });
    const listed = kernel.ledger.listSnapshots();
    assert.equal(listed[listed.length - 1]?.label, "api_key=[REDACTED:api_key]", "the snapshot label column is redacted");
  } finally {
    kernel.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("TREE WALK: cycles, exotic values and diamonds are handled without leaking or corrupting the audit JSON", () => {
  // Diamond reference: the same sub-object under two keys is redacted in BOTH.
  const shared = { token: `tok-${"x".repeat(40)}` };
  const tree = { a: shared, b: shared, n: 3, s: "plain" };
  const redacted = redactTreeSecrets(tree) as typeof tree;
  assert.ok(String((redacted.a as { token: string }).token).includes("[REDACTED:token]"));
  assert.ok(String((redacted.b as { token: string }).token).includes("[REDACTED:token]"));
  assert.equal(redacted.n, 3);
  assert.equal(redacted.s, "plain");
  assert.notEqual(redacted.a, shared, "a fresh copy is returned; the caller's args are never mutated");

  // A true cycle is cut, and the outer audit serializer falls back to its own
  // no-secret placeholder (never a hang, never a leak) — exactly like the raw
  // tree, JSON.stringify of the walked cycle throws (placeholder semantics).
  const cyclic: Record<string, unknown> = { secret: `sk-${"y".repeat(40)}` };
  cyclic.self = cyclic;
  assert.throws(() => JSON.stringify(redactTreeSecrets(cyclic)), /circular/i, "the walked cycle still fails stringification (the no-secret placeholder path)");

  // Exotic objects (Date) keep their serialized shape untouched.
  const withDate = { when: new Date(0), path: "f.txt" };
  const redactedDate = redactTreeSecrets(withDate) as typeof withDate;
  assert.ok(redactedDate.when instanceof Date, "exotic shapes pass through as-is");
  assert.equal(redactedDate.path, "f.txt");

  // Deep trees are walked to their leaves (no depth cutoff on plain shapes).
  const deep = { a: { b: { c: { d: { e: { f: { g: { h: { i: { j: { token: `tok-${"z".repeat(40)}` } } } } } } } } } } };
  const redactedDeep = JSON.stringify(redactTreeSecrets(deep));
  assert.ok(!redactedDeep.includes("zzzz"), "the deep leaf is redacted");
  assert.ok(redactedDeep.includes("[REDACTED:token]"));
});

// ---------------------------------------------------------------------------
// NON-EVENT AT-REST SURFACES (integration close-out): the provenance_nodes,
// skill_mutations and evolution_candidates tables persist content OUTSIDE the
// hashed event chain. Credential material that rode along a model-authored
// narrative (what/which/why), a skill summary, a candidate payload or an
// evaluation must be redacted at these choke points too — the same
// never-at-rest guarantee the event chain carries, proven on the RAW db
// bytes (sqlite file + WAL).
// ---------------------------------------------------------------------------

test("PROVENANCE NODES: what/which/how/why narratives with secrets are redacted at rest (raw db + WAL bytes)", () => {
  const { kernel, root } = makeKernel("aether-redact-prov-");
  try {
    const session = kernel.ledger.beginSession("provenance redaction probe");
    kernel.ledger.upsertProvenanceNode({
      nodeId: `${session.sessionId}#step_01`,
      sessionId: session.sessionId,
      stepLabel: "step_01",
      stepIndex: 1,
      what: `called provider with Authorization: Bearer ${BEARER_TOKEN} and ${SK_KEY}`,
      which: { tool: "model_call", target: "https://api.example.com/v1?api_key=" + API_KEY_VALUE, artifacts: [`tok-${"q".repeat(40)}`] },
      how: { diff: `+ api_key: ${API_KEY_VALUE}\n+ uses ${SK_KEY}`, exitCode: 0, symbols: [] },
      why: { note: `echoed ${SK_KEY} in the reasoning trace`, sources: [], trustBoundary: `Bearer ${BEARER_TOKEN}` },
      when: { began: "0".repeat(64) },
      status: "committed",
      createdAtMs: Date.now(),
    });
    const nodes = kernel.ledger.listProvenanceNodes(session.sessionId);
    assert.equal(nodes.length, 1);
    for (const field of [nodes[0].what, JSON.stringify(nodes[0].which), JSON.stringify(nodes[0].how), JSON.stringify(nodes[0].why)]) {
      assert.ok(!field.includes(BEARER_TOKEN), "bearer token absent in read-back node");
      assert.ok(!field.includes(SK_KEY), "sk- key absent in read-back node");
      assert.ok(!field.includes(API_KEY_VALUE), "api_key value absent in read-back node");
      assert.ok(field.includes("[REDACTED:"), "a redaction marker is present");
    }
    // AT REST: raw sqlite file + WAL bytes carry none of the secrets.
    const dbBytes = fs.readFileSync(path.join(root, ".aether", "ledger.db"));
    const walPath = path.join(root, ".aether", "ledger.db-wal");
    const walBytes = fs.existsSync(walPath) ? fs.readFileSync(walPath) : Buffer.alloc(0);
    for (const secret of [BEARER_TOKEN, SK_KEY, API_KEY_VALUE]) {
      assert.ok(!dbBytes.includes(secret), `secret absent from raw provenance db bytes: ${secret.slice(0, 6)}…`);
      assert.ok(!walBytes.includes(secret), `secret absent from raw provenance WAL bytes: ${secret.slice(0, 6)}…`);
    }
  } finally {
    kernel.ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("SKILL MUTATIONS: a summary carrying a secret is redacted in the skill_mutations column at rest", () => {
  const { kernel, root } = makeKernel("aether-redact-skill-");
  try {
    kernel.ledger.recordSkillMutation({
      createdMs: Date.now(),
      source: "bio-memory:sleep",
      path: "/skills/AGENTS.md",
      summary: `distilled rule from run quoting api_key=${API_KEY_VALUE} and ${SK_KEY}`,
    });
    const mutations = kernel.ledger.listSkillMutations();
    assert.equal(mutations.length, 1);
    assert.ok(!mutations[0].summary.includes(API_KEY_VALUE), "api_key value absent in read-back summary");
    assert.ok(!mutations[0].summary.includes(SK_KEY), "sk- key absent in read-back summary");
    assert.ok(mutations[0].summary.includes("[REDACTED:"), "redaction marker present in summary");
    const dbBytes = fs.readFileSync(path.join(root, ".aether", "ledger.db"));
    assert.ok(!dbBytes.includes(API_KEY_VALUE), "secret absent from raw skill_mutations db bytes");
    assert.ok(!dbBytes.includes(SK_KEY), "sk- key absent from raw skill_mutations db bytes");
  } finally {
    kernel.ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("EVOLUTION REGISTRY: candidate payload and evaluation JSON with secrets are redacted at rest", () => {
  const { kernel, root } = makeKernel("aether-redact-evo-");
  try {
    const record = kernel.ledger.recordCandidate({
      target: "compaction-heuristic",
      key: "bio-memory:compaction",
      version: 1,
      payload: {
        rationale: `observed calls using Bearer ${BEARER_TOKEN}`,
        api_key: API_KEY_VALUE,
        nested: { access_token: `tok-${"w".repeat(40)}`, keep: "benign-rule-body" },
      },
    });
    assert.ok(!record.payloadJson.includes(BEARER_TOKEN), "bearer token absent in payloadJson");
    assert.ok(!record.payloadJson.includes(API_KEY_VALUE), "api_key value absent in payloadJson");
    assert.ok(record.payloadJson.includes("[REDACTED:api_key]"), "key-named redaction marker present");
    assert.ok(record.payloadJson.includes("benign-rule-body"), "benign content survives untouched");

    const decided = kernel.ledger.setCandidateStatus(record.candidateId, "evaluating");
    assert.equal(decided.status, "evaluating", "evaluating transition recorded");
    const promoted = kernel.ledger.setCandidateStatus(record.candidateId, "promoted", {
      verdict: "pass",
      checks: [{ name: "determinism", pass: true, detail: `replayed with ${SK_KEY} in fixture` }],
      replay: { fixtures: 2, passed: 2, elapsedMs: 5 },
      tokenDelta: 0,
      regressionRatio: 1,
    });
    assert.ok(!JSON.stringify(promoted.evaluation ?? {}).includes(SK_KEY), "sk- key absent from read-back evaluation");

    const dbBytes = fs.readFileSync(path.join(root, ".aether", "ledger.db"));
    for (const secret of [BEARER_TOKEN, SK_KEY, API_KEY_VALUE]) {
      assert.ok(!dbBytes.includes(secret), `secret absent from raw evolution db bytes: ${secret.slice(0, 6)}…`);
    }
    // The registry remains the revert authority: round-tripped records still parse.
    assert.equal(kernel.ledger.getCandidate(record.candidateId)?.status, "promoted");
  } finally {
    kernel.ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
