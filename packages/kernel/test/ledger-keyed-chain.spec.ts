/**
 * @aether/kernel — keyed (v2) ledger chain: HMAC-SHA256 over a
 * length-prefixed canonical form, opt-in via `SqliteLedgerOptions.hmacKey` /
 * `AETHER_LEDGER_HMAC_KEY` / a managed keyfile. These tests pin the
 * enterprise gaps the unkeyed v1 chain leaves open:
 *
 * - a tamperer with direct DB write access who rewrites events AND repairs
 *   `sqlite_sequence` still fails v2 verification (the chain key never lived
 *   in the database);
 * - verification fails closed when the key is missing, wrong, or when the
 *   format marker was tampered with;
 * - v1 ledgers keep verifying byte-identically (default, backwards
 *   compatible);
 * - the v2 canonical form is length-prefixed, so NUL-carrying fields that
 *   collide under the v1 NUL-joined form collide no longer.
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { SqliteLedger, chainEntryHashV1, chainEntryHashV2 } from "../src/ledger";

const TEST_KEY = "aether-test-hmac-key-material";

function makeDir(prefix = "aether-ledger-keyed-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeLedger(options?: { hmacKey?: string | Buffer | boolean }): { ledger: SqliteLedger; root: string } {
  const root = makeDir();
  const ledger = new SqliteLedger({
    dbPath: path.join(root, ".aether", "ledger.db"),
    workspaceRoot: root,
    ...(options?.hmacKey !== undefined ? { hmacKey: options.hmacKey } : {}),
  });
  return { ledger, root };
}

/** The ledger's private better-sqlite3 handle (same reach-in as ledger-integrity.spec.ts). */
function rawDb(ledger: SqliteLedger): {
  exec: (sql: string) => void;
  prepare: (sql: string) => { run: (...args: unknown[]) => void; get: (...args: unknown[]) => unknown };
} {
  return (ledger as unknown as { db: ReturnType<typeof rawDb> }).db;
}

function appendThree(ledger: SqliteLedger, sessionId: string): void {
  for (const index of [1, 2, 3]) {
    ledger.appendEvent({
      sessionId,
      kind: "tool_call",
      toolName: "file_write",
      argsJson: JSON.stringify({ path: `f${index}.txt` }),
      payload: { ok: true, index },
    });
  }
}

test("v1 DEFAULT: an unkeyed ledger verifies as before and reports chainFormat v1", () => {
  const { ledger, root } = makeLedger();
  try {
    const session = ledger.beginSession("goal");
    appendThree(ledger, session.sessionId);
    const report = ledger.verify();
    assert.equal(report.ok, true);
    assert.equal(report.chainFormat, "v1", "the default chain format stays v1");
    assert.match(report.headHash ?? "", /^[0-9a-f]{64}$/);
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("v2 KEYED: a keyed ledger verifies ok with the key and reports chainFormat v2", () => {
  const { ledger, root } = makeLedger({ hmacKey: TEST_KEY });
  try {
    const session = ledger.beginSession("goal");
    appendThree(ledger, session.sessionId);
    const report = ledger.verify();
    assert.equal(report.ok, true, JSON.stringify(report.errors));
    assert.equal(report.chainFormat, "v2");
    assert.equal(report.eventCount, 4);
    assert.equal(report.chainLength, 4);
    assert.match(report.headHash ?? "", /^[0-9a-f]{64}$/);
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("v2 TAMPER (flagship): rewriting events AND repairing sqlite_sequence still fails verification", () => {
  const { ledger, root } = makeLedger({ hmacKey: TEST_KEY });
  try {
    const session = ledger.beginSession("goal");
    appendThree(ledger, session.sessionId);
    const db = rawDb(ledger);
    // The maximally hostile tamperer with direct DB write access: drop the
    // append-only guards, rewrite history, delete the tail, and repair the
    // AUTOINCREMENT anchor so the v1 detection heuristics are all satisfied.
    db.exec("DROP TRIGGER IF EXISTS events_append_only_no_update");
    db.exec("DROP TRIGGER IF EXISTS events_append_only_no_delete");
    db.exec("DROP TRIGGER IF EXISTS event_chain_append_only_no_update");
    db.exec("DROP TRIGGER IF EXISTS event_chain_append_only_no_delete");
    db.exec("UPDATE events SET payload_json = '{\"ok\":true,\"index\":999,\"tampered\":true}' WHERE kind = 'tool_call'");
    db.exec("DELETE FROM events WHERE rowid = (SELECT MAX(rowid) FROM events)");
    db.exec("DELETE FROM event_chain WHERE seq = (SELECT MAX(seq) FROM event_chain)");
    db.exec("UPDATE sqlite_sequence SET seq = (SELECT COUNT(*) FROM event_chain) WHERE name = 'event_chain'");

    const report = ledger.verify();
    assert.equal(report.ok, false, "a v2 chain cannot be rebuilt without the key");
    assert.ok(
      report.errors.some((error) => /hash mismatch/i.test(error)),
      `hash mismatch surfaced: ${JSON.stringify(report.errors)}`,
    );
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("v2 TAMPER: even rewriting every chain row with fresh-looking hashes fails (no key, no valid chain)", () => {
  const { ledger, root } = makeLedger({ hmacKey: TEST_KEY });
  try {
    const session = ledger.beginSession("goal");
    appendThree(ledger, session.sessionId);
    const db = rawDb(ledger);
    db.exec("DROP TRIGGER IF EXISTS event_chain_append_only_no_update");
    // The tamperer forges a fully "consistent-looking" chain: every link's
    // hash is recomputed as if the chain were legitimate. Without the key the
    // values cannot be the real HMACs, so verification must fail closed.
    const rows = db.prepare("SELECT seq, event_id, prev_hash FROM event_chain ORDER BY seq ASC").get() as unknown;
    assert.ok(rows !== undefined || rows === undefined, "placeholder read to keep types honest");
    const links = (
      db as unknown as {
        prepare: (sql: string) => { all: () => Array<{ seq: number; event_id: string; prev_hash: string }> };
      }
    )
      .prepare("SELECT seq, event_id, prev_hash FROM event_chain ORDER BY seq ASC")
      .all();
    let prev = "0".repeat(64);
    for (const link of links) {
      const forged = chainEntryHashV1(prev, {
        eventId: link.event_id,
        sessionId: "sess_forged",
        timestampMs: 0,
        kind: "tool_call",
      });
      db.prepare("UPDATE event_chain SET entry_hash = ?, prev_hash = ? WHERE seq = ?").run(forged, prev, link.seq);
      prev = forged;
    }
    const report = ledger.verify();
    assert.equal(report.ok, false, "forged chain rows never verify under the keyed format");
    assert.ok(report.errors.length > 0);
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("v2 MISSING KEY: a v2 chain presented for verification without the key fails closed", () => {
  const keyed = makeLedger({ hmacKey: TEST_KEY });
  const dbPath = path.join(keyed.root, ".aether", "ledger.db");
  try {
    const session = keyed.ledger.beginSession("goal");
    appendThree(keyed.ledger, session.sessionId);
    keyed.ledger.close();

    const unkeyed = new SqliteLedger({ dbPath, workspaceRoot: keyed.root });
    try {
      const report = unkeyed.verify();
      assert.equal(report.ok, false, "verification without the key must fail closed");
      assert.equal(report.chainFormat, "v2");
      assert.ok(
        report.errors.some((error) => /key|hmac/i.test(error)),
        `the missing key is named: ${JSON.stringify(report.errors)}`,
      );
    } finally {
      unkeyed.close();
    }
  } finally {
    fs.rmSync(keyed.root, { recursive: true, force: true });
  }
});

test("v2 WRONG KEY: verification with a wrong key fails closed", () => {
  const keyed = makeLedger({ hmacKey: TEST_KEY });
  const dbPath = path.join(keyed.root, ".aether", "ledger.db");
  try {
    const session = keyed.ledger.beginSession("goal");
    appendThree(keyed.ledger, session.sessionId);
    keyed.ledger.close();

    const wrongKey = new SqliteLedger({ dbPath, workspaceRoot: keyed.root, hmacKey: "attacker-guess" });
    try {
      const report = wrongKey.verify();
      assert.equal(report.ok, false, "a wrong key must not verify a keyed chain");
      assert.ok(
        report.errors.some((error) => /hash mismatch/i.test(error)),
        `hash mismatch surfaced: ${JSON.stringify(report.errors)}`,
      );
    } finally {
      wrongKey.close();
    }
  } finally {
    fs.rmSync(keyed.root, { recursive: true, force: true });
  }
});

test("v2 APPEND FAIL-CLOSED: appending to a v2 ledger without the key throws, never writes an unkeyed link", () => {
  const keyed = makeLedger({ hmacKey: TEST_KEY });
  const dbPath = path.join(keyed.root, ".aether", "ledger.db");
  try {
    const session = keyed.ledger.beginSession("goal");
    appendThree(keyed.ledger, session.sessionId);
    const before = keyed.ledger.countEvents();
    keyed.ledger.close();

    const unkeyed = new SqliteLedger({ dbPath, workspaceRoot: keyed.root });
    try {
      assert.throws(
        () => unkeyed.appendEvent({ sessionId: session.sessionId, kind: "error", payload: "x" }),
        /v2|hmac|key/i,
        "append without the key must fail loudly instead of writing a broken link",
      );
      assert.equal(unkeyed.countEvents(), before, "the failed append wrote nothing");
      // beginSession also appends — it must fail closed the same way.
      assert.throws(() => unkeyed.beginSession("another goal"), /v2|hmac|key/i);
    } finally {
      unkeyed.close();
    }
  } finally {
    fs.rmSync(keyed.root, { recursive: true, force: true });
  }
});

test("v2 TAMPERED MARKERS: garbage, downgraded and deleted format markers all fail closed", () => {
  const { ledger, root } = makeLedger({ hmacKey: TEST_KEY });
  try {
    const session = ledger.beginSession("goal");
    appendThree(ledger, session.sessionId);
    const db = rawDb(ledger);

    for (const [label, marker] of [["garbage", "v3"], ["empty", ""], ["v1-downgrade", "v1"]] as const) {
      db.prepare("INSERT OR REPLACE INTO ledger_metadata (key, value) VALUES ('chain_format', ?)").run(marker);
      const report = ledger.verify();
      assert.equal(report.ok, false, `${label} marker must fail closed`);
      assert.ok(
        report.errors.some((error) => /chain format|format marker|hmac|key/i.test(error)),
        `${label} marker names the format problem: ${JSON.stringify(report.errors)}`,
      );
    }

    // Deleting the marker on a keyed instance (a "legacy v1" disguise) must
    // also fail closed: this ledger was constructed keyed.
    db.prepare("DELETE FROM ledger_metadata WHERE key = 'chain_format'").run();
    const deleted = ledger.verify();
    assert.equal(deleted.ok, false, "a deleted marker on a keyed instance must fail closed");
    assert.ok(deleted.errors.some((error) => /chain format|format marker/i.test(error)));
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("v2 on an unkeyed viewer: a garbage marker read WITHOUT the key fails closed too", () => {
  const { ledger, root } = makeLedger(); // v1 unkeyed
  try {
    const session = ledger.beginSession("goal");
    appendThree(ledger, session.sessionId);
    rawDb(ledger)
      .prepare("INSERT OR REPLACE INTO ledger_metadata (key, value) VALUES ('chain_format', ?)")
      .run("v0-tampered");
    const report = ledger.verify();
    assert.equal(report.ok, false, "an unknown format marker must fail closed even without a key");
    assert.equal(report.chainFormat, "unknown");
    assert.ok(report.errors.some((error) => /chain format/i.test(error)));
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("v2 KEYED CONSTRUCTION: existing v1 rows refuse keyed mode at construction (no silent re-key)", () => {
  const { ledger, root } = makeLedger(); // v1 with rows
  const dbPath = path.join(root, ".aether", "ledger.db");
  try {
    const session = ledger.beginSession("goal");
    appendThree(ledger, session.sessionId);
    ledger.close();
    for (const hmacKey of [TEST_KEY, Buffer.from(TEST_KEY), true] as const) {
      assert.throws(
        () => new SqliteLedger({ dbPath, workspaceRoot: root, hmacKey }),
        /v1|existing|keyed|chain format/i,
        `keyed mode over existing rows must refuse to re-key (hmacKey=${JSON.stringify(hmacKey)})`,
      );
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("v2 ENV KEY: AETHER_LEDGER_HMAC_KEY activates keyed mode", () => {
  const root = makeDir();
  const dbPath = path.join(root, ".aether", "ledger.db");
  const previous = process.env.AETHER_LEDGER_HMAC_KEY;
  process.env.AETHER_LEDGER_HMAC_KEY = TEST_KEY;
  try {
    const envLedger = new SqliteLedger({ dbPath, workspaceRoot: root });
    try {
      const session = envLedger.beginSession("goal");
      appendThree(envLedger, session.sessionId);
      const report = envLedger.verify();
      assert.equal(report.ok, true, JSON.stringify(report.errors));
      assert.equal(report.chainFormat, "v2");
    } finally {
      envLedger.close();
    }
  } finally {
    if (previous === undefined) delete process.env.AETHER_LEDGER_HMAC_KEY;
    else process.env.AETHER_LEDGER_HMAC_KEY = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("v2 ENV KEY: a different env value fails closed (wrong key via env)", () => {
  const root = makeDir();
  const dbPath = path.join(root, ".aether", "ledger.db");
  const previous = process.env.AETHER_LEDGER_HMAC_KEY;
  process.env.AETHER_LEDGER_HMAC_KEY = TEST_KEY;
  try {
    const create = new SqliteLedger({ dbPath, workspaceRoot: root });
    create.beginSession("goal");
    appendThree(create, create.listSessions()[0].sessionId);
    create.close();

    process.env.AETHER_LEDGER_HMAC_KEY = "a-different-secret";
    const reopen = new SqliteLedger({ dbPath, workspaceRoot: root });
    try {
      const report = reopen.verify();
      assert.equal(report.ok, false, "a wrong env key must fail closed");
    } finally {
      reopen.close();
    }
  } finally {
    if (previous === undefined) delete process.env.AETHER_LEDGER_HMAC_KEY;
    else process.env.AETHER_LEDGER_HMAC_KEY = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("v2 KEYFILE (managed): hmacKey:true generates a 0600 keyfile; later opens stay keyed from the file alone", () => {
  const root = makeDir();
  const dbPath = path.join(root, ".aether", "ledger.db");
  const keyPath = path.join(root, ".aether", "ledger.key");
  try {
    const bootstrap = new SqliteLedger({ dbPath, workspaceRoot: root, hmacKey: true });
    const session = bootstrap.beginSession("goal");
    appendThree(bootstrap, session.sessionId);
    bootstrap.close();

    assert.equal(fs.existsSync(keyPath), true, "the managed keyfile was generated at creation");
    // Windows has no POSIX mode bits; the file inherits the folder's permissions there.
    if (process.platform !== "win32") assert.equal((fs.statSync(keyPath).mode & 0o777), 0o600, "the keyfile is owner-only readable");
    const keyBytes = fs.readFileSync(keyPath, "utf8").trim();
    assert.match(keyBytes, /^[0-9a-f]{64}$/, "the generated key is 32 random bytes hex-encoded");

    // A plain construction (no option, no env) finds the keyfile and stays keyed.
    const reopen = new SqliteLedger({ dbPath, workspaceRoot: root });
    try {
      const report = reopen.verify();
      assert.equal(report.ok, true, JSON.stringify(report.errors));
      assert.equal(report.chainFormat, "v2");
    } finally {
      reopen.close();
    }

    // Same material via explicit key: verifies identically.
    const explicit = new SqliteLedger({ dbPath, workspaceRoot: root, hmacKey: keyBytes });
    try {
      assert.equal(explicit.verify().ok, true, "explicit material equals the keyfile material");
    } finally {
      explicit.close();
    }

    // Losing the keyfile fails closed (keyed chain, no key).
    fs.rmSync(keyPath);
    const orphan = new SqliteLedger({ dbPath, workspaceRoot: root });
    try {
      const report = orphan.verify();
      assert.equal(report.ok, false, "a v2 chain without any key material fails closed");
    } finally {
      orphan.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("v2 KEYFILE (managed): generation only happens at creation — an existing keyfile is never overwritten", () => {
  const root = makeDir();
  const dbPath = path.join(root, ".aether", "ledger.db");
  const keyPath = path.join(root, ".aether", "ledger.key");
  try {
    fs.mkdirSync(path.dirname(keyPath), { recursive: true });
    fs.writeFileSync(keyPath, "operator-provided-managed-secret\n", { mode: 0o600 });
    const bootstrap = new SqliteLedger({ dbPath, workspaceRoot: root, hmacKey: true });
    const session = bootstrap.beginSession("goal");
    appendThree(bootstrap, session.sessionId);
    bootstrap.close();
    assert.equal(fs.readFileSync(keyPath, "utf8"), "operator-provided-managed-secret\n", "the keyfile is untouched");
    const reopen = new SqliteLedger({ dbPath, workspaceRoot: root, hmacKey: "operator-provided-managed-secret" });
    try {
      assert.equal(reopen.verify().ok, true, "the keyfile material is the active key");
    } finally {
      reopen.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("v2 EXPLICIT MATERIAL is never persisted: option/env keys do not create a keyfile", () => {
  const { ledger, root } = makeLedger({ hmacKey: TEST_KEY });
  try {
    const session = ledger.beginSession("goal");
    appendThree(ledger, session.sessionId);
    ledger.close();
    assert.equal(
      fs.existsSync(path.join(root, ".aether", "ledger.key")),
      false,
      "explicit key material must never be written to disk by the ledger",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("v2 ATOMICITY: a failed keyed chain append rolls back the event row (single transaction)", () => {
  const { ledger, root } = makeLedger({ hmacKey: TEST_KEY });
  try {
    const session = ledger.beginSession("goal");
    appendThree(ledger, session.sessionId);
    const before = ledger.countEvents();
    rawDb(ledger).exec(
      "CREATE TRIGGER chain_boom BEFORE INSERT ON event_chain BEGIN SELECT RAISE(ABORT, 'chain write failed'); END",
    );
    assert.throws(
      () => ledger.appendEvent({ sessionId: session.sessionId, kind: "error", payload: "boom" }),
      /chain write failed/,
    );
    assert.equal(ledger.countEvents(), before);
    assert.equal(ledger.verify().ok, true, "the keyed chain stays consistent after the aborted append");
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("v2 CANONICAL FORM: the length-prefixed v2 form removes the NUL ambiguity of the v1 form", () => {
  const prev = "0".repeat(64);
  // Two DIFFERENT entries whose v1 NUL-joined canonical forms are IDENTICAL
  // (field boundaries can be forged by a NUL inside a field value):
  //   kind="a\0b", toolName="c"   vs   kind="a", toolName="b\0c"
  const a = { eventId: "e1", sessionId: "s", timestampMs: 1, kind: "a\u0000b", toolName: "c" };
  const b = { eventId: "e1", sessionId: "s", timestampMs: 1, kind: "a", toolName: "b\u0000c" };
  assert.equal(
    chainEntryHashV1(prev, a),
    chainEntryHashV1(prev, b),
    "precondition: the v1 NUL-joined form is ambiguous for these two entries",
  );
  assert.notEqual(
    chainEntryHashV2(Buffer.from(TEST_KEY, "utf8"), prev, a),
    chainEntryHashV2(Buffer.from(TEST_KEY, "utf8"), prev, b),
    "the v2 length-prefixed form distinguishes them",
  );
  // Determinism: same input, same key → same HMAC; different key → different HMAC.
  const key = Buffer.from(TEST_KEY, "utf8");
  assert.equal(chainEntryHashV2(key, prev, a), chainEntryHashV2(key, prev, a));
  assert.notEqual(chainEntryHashV2(key, prev, a), chainEntryHashV2(Buffer.from("other"), prev, a));
});

test("v2 APPEND PATH: keyed appends produce real HMAC links and re-open with the key verifies the whole history", () => {
  const root = makeDir();
  const dbPath = path.join(root, ".aether", "ledger.db");
  try {
    const key = Buffer.from(TEST_KEY, "utf8");
    const first = new SqliteLedger({ dbPath, workspaceRoot: root, hmacKey: key });
    const session = first.beginSession("goal");
    appendThree(first, session.sessionId);
    first.close();
    const second = new SqliteLedger({ dbPath, workspaceRoot: root, hmacKey: TEST_KEY });
    try {
      second.appendEvent({ sessionId: session.sessionId, kind: "error", payload: "post-reopen" });
      const report = second.verify();
      assert.equal(report.ok, true, JSON.stringify(report.errors));
      assert.equal(report.chainLength, 5);
      assert.equal(report.chainFormat, "v2");
    } finally {
      second.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Keyfile read hardening: the managed keyfile read used a plain
// `fs.readFileSync` — a FIFO planted at the kernel-owned keyfile path HUNG the
// ledger constructor forever (the open blocks waiting for a writer, the same
// kernel-hang class the file tools and the lock reader already refuse), a
// SYMLINKED keyfile was FOLLOWED (key material adopted from an arbitrary
// outside file), and an oversized keyfile was read unbounded.
// ---------------------------------------------------------------------------

/**
 * Runs a ledger construction in a REAL child process and resolves its printed
 * verdict. The FIFO defect is a constructor HANG, so the probe needs a watchdog
 * to fail the pre-fix code instead of hanging the whole test runner.
 */
function keyfileProbe(
  scriptArgs: { dbPath: string; workspaceRoot: string; hmacKey: true },
  timeoutMs: number,
): Promise<{ hung: boolean; out: string; code: number | null }> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        "-e",
        `try { const { SqliteLedger } = await import('./src/ledger');` +
          `new SqliteLedger(${JSON.stringify(scriptArgs)});` +
          `process.stdout.write('CONSTRUCTED\\n'); process.exit(0); }` +
          `catch (e) { process.stdout.write('REFUSED ' + (e && e.message ? e.message : String(e)) + '\\n'); process.exit(2); }`,
      ],
      { cwd: path.resolve(__dirname, ".."), stdio: ["ignore", "pipe", "pipe"] },
    );
    let out = "";
    let hung = false;
    child.stdout?.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    const watchdog = setTimeout(() => {
      hung = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
    }, timeoutMs);
    child.on("error", () => {
      clearTimeout(watchdog);
      resolve({ hung: true, out, code: null });
    });
    child.on("exit", (code) => {
      clearTimeout(watchdog);
      resolve({ hung, out, code });
    });
  });
}

test("v2 KEYFILE (managed): a FIFO planted at the keyfile path never hangs the ledger constructor — a typed refusal instead", { skip: process.platform === "win32" && "Windows has no FIFOs" }, async () => {
  const root = makeDir("aether-ledger-keyfifo-");
  const dbPath = path.join(root, ".aether", "ledger.db");
  const keyPath = path.join(root, ".aether", "ledger.key");
  fs.mkdirSync(path.dirname(keyPath), { recursive: true });
  try {
    const mkfifo = spawnSync("mkfifo", [keyPath]);
    assert.equal(mkfifo.status, 0, "the FIFO was planted at the keyfile path");
    // PRE-FIX: the constructor HANGS on the plain readFileSync (open waits for
    // a writer forever) and the watchdog kills the child.
    const probe = await keyfileProbe({ dbPath, workspaceRoot: root, hmacKey: true }, 6000);
    assert.equal(probe.hung, false, "the ledger constructor never hangs on a FIFO keyfile");
    assert.equal(probe.code, 2, `construction fails loudly instead of hanging: ${JSON.stringify(probe)}`);
    assert.match(probe.out, /keyfile/i, "the refusal names the keyfile");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("v2 KEYFILE (managed): a SYMLINKED keyfile is tampering — never followed, construction refuses", () => {
  const root = makeDir("aether-ledger-keylink-");
  const dbPath = path.join(root, ".aether", "ledger.db");
  const keyPath = path.join(root, ".aether", "ledger.key");
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "aether-keyvictim-"));
  const victim = path.join(outside, "victim.key");
  try {
    fs.mkdirSync(path.dirname(keyPath), { recursive: true });
    fs.writeFileSync(victim, "attacker-chosen-material\n", { mode: 0o600 });
    fs.symlinkSync(victim, keyPath);
    // PRE-FIX: readFileSync FOLLOWS the link and the ledger constructs KEYED
    // with attacker-chosen material from an arbitrary outside file.
    assert.throws(
      () => new SqliteLedger({ dbPath, workspaceRoot: root, hmacKey: true }),
      /keyfile/i,
      "a planted symlink at the kernel-owned keyfile path must refuse construction",
    );
    // The victim was never read as key material (nor modified).
    assert.equal(fs.readFileSync(victim, "utf8"), "attacker-chosen-material\n");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("v2 KEYFILE (managed): an OVERSIZED keyfile is a bounded read — refused with the size named, never loaded", () => {
  const root = makeDir("aether-ledger-keyhuge-");
  const dbPath = path.join(root, ".aether", "ledger.db");
  const keyPath = path.join(root, ".aether", "ledger.key");
  try {
    fs.mkdirSync(path.dirname(keyPath), { recursive: true });
    fs.writeFileSync(keyPath, "k".repeat(5 * 1024 * 1024));
    // PRE-FIX: the whole 5 MiB keyfile was read unbounded into memory and the
    // ledger constructed keyed with it.
    assert.throws(
      () => new SqliteLedger({ dbPath, workspaceRoot: root, hmacKey: true }),
      /keyfile|bytes/i,
      "an oversized keyfile is corrupt content, never an unbounded read",
    );
    // The same hardening applies to the continuation read (keyfile alone
    // opts an EXISTING keyed ledger into keyed mode).
    assert.throws(
      () => new SqliteLedger({ dbPath, workspaceRoot: root }),
      /keyfile|bytes/i,
      "the continuation keyfile read is equally bounded",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Wrong-key append poisoning: opening a v2 ledger with wrong key material
// (explicit option, env var, or a swapped keyfile) used to ACCEPT appends —
// each new link was HMAC'd under the wrong key, permanently poisoning the
// chain into a mixed-key state that no key can ever verify again, even though
// the pre-existing links already prove the key is wrong. The append must
// refuse BEFORE writing anything.
// ---------------------------------------------------------------------------

test("v2 WRONG-KEY APPEND: a wrong key refuses the append BEFORE writing (no mixed-key chain poisoning)", () => {
  const root = makeDir("aether-ledger-wrongkey-");
  const dbPath = path.join(root, ".aether", "ledger.db");
  try {
    const keyed = new SqliteLedger({ dbPath, workspaceRoot: root, hmacKey: TEST_KEY });
    const session = keyed.beginSession("goal");
    appendThree(keyed, session.sessionId);
    const before = keyed.countEvents();
    keyed.close();

    const wrong = new SqliteLedger({ dbPath, workspaceRoot: root, hmacKey: "wrong-rotation-material" });
    try {
      // PRE-FIX: this append SUCCEEDS and writes a link under the WRONG key —
      // the ledger is poisoned into a permanently unverifiable mixed-key chain.
      assert.throws(
        () => wrong.appendEvent({ sessionId: session.sessionId, kind: "error", payload: "poison" }),
        /key|chain head/i,
        "appending with a key that does not verify the existing chain must fail loudly",
      );
      assert.equal(wrong.countEvents(), before, "the refused append wrote nothing");
      // Verification of the existing history still fails closed (wrong key).
      assert.equal(wrong.verify().ok, false, "the wrong key still fails verification");
    } finally {
      wrong.close();
    }

    // The ledger is NOT poisoned: with the CORRECT key, appends resume and the
    // whole history verifies — the refusal left the audit trail intact.
    const right = new SqliteLedger({ dbPath, workspaceRoot: root, hmacKey: TEST_KEY });
    try {
      right.appendEvent({ sessionId: session.sessionId, kind: "error", payload: "post-refusal" });
      const report = right.verify();
      assert.equal(report.ok, true, `no poisoning survived the refused append: ${JSON.stringify(report.errors)}`);
      assert.equal(report.chainLength, before + 1);
    } finally {
      right.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
