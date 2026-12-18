/**
 * @aether/kernel — ledger tamper-evidence tests: hash chain over appended
 * events, on-demand integrity verification, precise fail-closed errors on
 * content tampering / row deletion / file-level corruption, append atomicity,
 * legacy-database migration and query result caps.
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import Database from "better-sqlite3";
import { SqliteLedger } from "../src/ledger";

function makeLedger(): { ledger: SqliteLedger; root: string; dbPath: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-ledger-int-"));
  const dbPath = path.join(root, ".aether", "ledger.db");
  const ledger = new SqliteLedger({ dbPath, workspaceRoot: root });
  return { ledger, root, dbPath };
}

interface RawDb {
  exec: (sql: string) => void;
  prepare: (sql: string) => { run: (...args: unknown[]) => void; get: (...args: unknown[]) => unknown };
  pragma: (source: string) => unknown;
}

function rawDb(ledger: SqliteLedger): RawDb {
  return (ledger as unknown as { db: RawDb }).db;
}

function appendThreeEvents(ledger: SqliteLedger, sessionId: string): string[] {
  const ids: string[] = [];
  for (const index of [1, 2, 3]) {
    const event = ledger.appendEvent({
      sessionId,
      kind: "tool_call",
      toolName: "file_write",
      argsJson: JSON.stringify({ path: `f${index}.txt` }),
      payload: { ok: true, index },
    });
    ids.push(event.eventId);
  }
  return ids;
}

test("a clean ledger verifies ok: chain statistics and head hash reported", () => {
  const { ledger, root } = makeLedger();
  try {
    const session = ledger.beginSession("goal");
    appendThreeEvents(ledger, session.sessionId);
    const report = ledger.verify();
    assert.equal(report.ok, true);
    assert.deepEqual(report.errors, []);
    assert.equal(report.eventCount, ledger.countEvents());
    assert.equal(report.chainLength, ledger.countEvents());
    assert.match(report.headHash ?? "", /^[0-9a-f]{64}$/);
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("TAMPER CONTENT: rewriting a committed event row is detected with a precise error", () => {
  const { ledger, root } = makeLedger();
  try {
    const session = ledger.beginSession("goal");
    const [first] = appendThreeEvents(ledger, session.sessionId);
    const db = rawDb(ledger);
    // A tamperer with direct DB access: drop the guard trigger, rewrite history.
    db.exec("DROP TRIGGER IF EXISTS events_append_only_no_update");
    db.prepare("UPDATE events SET payload_json = ? WHERE event_id = ?").run(
      JSON.stringify({ ok: true, index: 999, tampered: true }),
      first,
    );
    const report = ledger.verify();
    assert.equal(report.ok, false, "content tampering must fail closed");
    assert.ok(
      report.errors.some((error) => error.includes(first) && /hash mismatch/i.test(error)),
      `precise error naming the event: ${JSON.stringify(report.errors)}`,
    );
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("TAMPER DELETE: removing a committed event row is detected (count mismatch)", () => {
  const { ledger, root } = makeLedger();
  try {
    const session = ledger.beginSession("goal");
    const ids = appendThreeEvents(ledger, session.sessionId);
    const db = rawDb(ledger);
    db.exec("DROP TRIGGER IF EXISTS events_append_only_no_delete");
    db.prepare("DELETE FROM events WHERE event_id = ?").run(ids[1]);
    const report = ledger.verify();
    assert.equal(report.ok, false);
    assert.ok(report.errors.some((error) => /count mismatch/i.test(error)));
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("TAMPER WIPE: deleting EVERY event and chain row is still detected (sequence anchor)", () => {
  const { ledger, root } = makeLedger();
  try {
    const session = ledger.beginSession("goal");
    appendThreeEvents(ledger, session.sessionId);
    const db = rawDb(ledger);
    // The maximally hostile tamperer: drop the guards and wipe the whole
    // audit trail. The AUTOINCREMENT high-water mark in sqlite_sequence
    // survives the DELETEs — a healthy ledger NEVER removes chain rows, so
    // a nonzero anchor next to zero rows is proof of removal.
    db.exec("DROP TRIGGER IF EXISTS events_append_only_no_delete");
    db.exec("DROP TRIGGER IF EXISTS event_chain_append_only_no_delete");
    db.exec("DELETE FROM events");
    db.exec("DELETE FROM event_chain");
    const report = ledger.verify();
    assert.equal(report.ok, false, "a fully wiped audit trail must not verify as healthy");
    assert.ok(
      report.errors.some((error) => /sequence anchor|truncated|removed/i.test(error)),
      `anchor error surfaced: ${JSON.stringify(report.errors)}`,
    );
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("TAMPER DELETE: truncating the chain tail is detected against the sequence anchor", () => {
  const { ledger, root } = makeLedger();
  try {
    const session = ledger.beginSession("goal");
    appendThreeEvents(ledger, session.sessionId);
    const db = rawDb(ledger);
    // Belt-and-braces tamperer: removes the last event AND its chain link.
    db.exec("DROP TRIGGER IF EXISTS events_append_only_no_delete");
    db.exec("DROP TRIGGER IF EXISTS event_chain_append_only_no_delete");
    db.exec("DELETE FROM events WHERE rowid = (SELECT MAX(rowid) FROM events)");
    db.exec("DELETE FROM event_chain WHERE seq = (SELECT MAX(seq) FROM event_chain)");
    const report = ledger.verify();
    assert.equal(report.ok, false, "tail truncation must be detected");
    assert.ok(
      report.errors.some((error) => /truncated|sequence/i.test(error)),
      `anchor error surfaced: ${JSON.stringify(report.errors)}`,
    );
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("TAMPER FILE: byte-level corruption of the database file is detected", () => {
  const { ledger, root, dbPath } = makeLedger();
  const marker = "tamper-evidence-probe-payload";
  try {
    ledger.appendEvent({ sessionId: "sess_probe", kind: "error", payload: marker });
    ledger.close();
    // Flip one byte inside the stored marker text in the main database file.
    const bytes = fs.readFileSync(dbPath);
    const offset = bytes.indexOf(Buffer.from(marker, "utf8"));
    assert.ok(offset > 0, "marker present in the db file (WAL checkpointed on close)");
    bytes[offset] = bytes[offset] ^ 0x20;
    fs.writeFileSync(dbPath, bytes);
    const reopened = new SqliteLedger({ dbPath, workspaceRoot: root });
    try {
      const report = reopened.verify();
      assert.equal(report.ok, false, "file-level corruption must fail closed");
      assert.ok(report.errors.length > 0, "with at least one precise error");
    } finally {
      reopened.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ATOMICITY: a failed chain append rolls back the event row (no half-appended events)", () => {
  const { ledger, root } = makeLedger();
  try {
    const session = ledger.beginSession("goal");
    appendThreeEvents(ledger, session.sessionId);
    const before = ledger.countEvents();
    // Hostile condition: the chain insert fails from now on (disk full stand-in).
    rawDb(ledger).exec(
      "CREATE TRIGGER chain_boom BEFORE INSERT ON event_chain BEGIN SELECT RAISE(ABORT, 'chain write failed'); END",
    );
    assert.throws(
      () => ledger.appendEvent({ sessionId: session.sessionId, kind: "error", payload: "boom" }),
      /chain write failed/,
    );
    assert.equal(ledger.countEvents(), before, "the event row was rolled back with the chain row");
    assert.equal(ledger.verify().ok, true, "the chain stays consistent after the aborted append");
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("MIGRATION: a legacy database without a chain is backfilled on open and stays verifiable", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-ledger-legacy-"));
  const dbPath = path.join(root, "legacy.db");
  try {
    // A pre-chain database: events table WITHOUT the event_chain table.
    const legacy = new Database(dbPath);
    legacy.exec(`
      CREATE TABLE events (
        event_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        parent_task_id TEXT,
        timestamp_ms INTEGER NOT NULL,
        kind TEXT NOT NULL,
        tool_name TEXT,
        args_json TEXT,
        result_hash TEXT,
        exit_code INTEGER,
        snapshot_sha TEXT,
        payload_json TEXT
      );
      CREATE TRIGGER events_append_only_no_update BEFORE UPDATE ON events
      BEGIN SELECT RAISE(ABORT, 'events is append-only: UPDATE is forbidden'); END;
      CREATE TRIGGER events_append_only_no_delete BEFORE DELETE ON events
      BEGIN SELECT RAISE(ABORT, 'events is append-only: DELETE is forbidden'); END;
    `);
    legacy
      .prepare(
        `INSERT INTO events (event_id, session_id, parent_task_id, timestamp_ms, kind, tool_name, args_json, result_hash, exit_code, snapshot_sha, payload_json)
         VALUES (?, ?, NULL, ?, 'tool_call', 'file_write', NULL, NULL, 0, NULL, ?)`,
      )
      .run("evt_legacy01", "sess_legacy", 1000, JSON.stringify({ legacy: true }));
    legacy.close();

    const ledger = new SqliteLedger({ dbPath, workspaceRoot: root });
    try {
      const report = ledger.verify();
      assert.equal(report.ok, true, "the legacy row was backfilled into the chain");
      assert.equal(report.chainLength, 1);
      assert.equal(report.eventCount, 1);
      // New events chain onto the backfilled chain, not a fresh genesis.
      ledger.appendEvent({ sessionId: "sess_legacy", kind: "error", payload: "post-migration" });
      const after = ledger.verify();
      assert.equal(after.ok, true);
      assert.equal(after.chainLength, 2);
    } finally {
      ledger.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("verify() on a closed ledger fails closed with a precise error instead of throwing", () => {
  const { ledger, root } = makeLedger();
  try {
    ledger.beginSession("goal");
    ledger.close();
    const report = ledger.verify();
    assert.equal(report.ok, false);
    assert.ok(report.errors.some((error) => /closed/i.test(error)));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("close() is idempotent", () => {
  const { ledger, root } = makeLedger();
  try {
    ledger.beginSession("goal");
    ledger.close();
    assert.doesNotThrow(() => ledger.close());
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("listEvents honors an explicit limit and rejects invalid limits loudly", () => {
  const { ledger, root } = makeLedger();
  try {
    const session = ledger.beginSession("goal");
    appendThreeEvents(ledger, session.sessionId);
    const limited = ledger.listEvents({ sessionId: session.sessionId, limit: 2 });
    assert.equal(limited.length, 2, "oldest-first order preserved under the cap");
    assert.equal(limited[0].kind, "session_start");
    for (const invalid of [0, -1, 1.5, Number.NaN]) {
      assert.throws(
        () => ledger.listEvents({ limit: invalid }),
        /limit must be a positive integer/,
        `limit ${invalid} must be rejected`,
      );
    }
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
