/**
 * @aether/kernel — streaming `verify()`: verification iterates the events and
 * chain tables with cursors (better-sqlite3 `.iterate()`) instead of
 * materializing every row, so a long-lived ledger verifies with O(1) memory.
 * The bounded-memory proof is deterministic: a probe installed on the
 * database handle makes any `.all()` on the verify statements a hard failure
 * — verify() only passes if it never materialized the row set.
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SqliteLedger, chainEntryHashV1 } from "../src/ledger";

interface RawStatement {
  run: (...args: unknown[]) => unknown;
  get: (...args: unknown[]) => unknown;
  all: (...args: unknown[]) => unknown[];
  iterate: () => IterableIterator<unknown>;
}

interface RawDb {
  exec: (sql: string) => void;
  prepare: (sql: string) => RawStatement;
  transaction: (fn: () => void) => () => void;
}

function rawDb(ledger: SqliteLedger): RawDb {
  return (ledger as unknown as { db: RawDb }).db;
}

test("STREAMING: verify() never materializes rows, even on a 20 000-event ledger", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-ledger-stream-"));
  const dbPath = path.join(root, ".aether", "ledger.db");
  const ledger = new SqliteLedger({ dbPath, workspaceRoot: root });
  try {
    const EVENT_COUNT = 20_000;
    // Bulk-load events + chain links in ONE transaction (same shape the
    // append path produces; hashes via the exported v1 chain function).
    const db = rawDb(ledger);
    const bulk = db.transaction(() => {
      const insertEvent = db.prepare(
        `INSERT INTO events (event_id, session_id, parent_task_id, timestamp_ms, kind, tool_name, args_json, result_hash, exit_code, snapshot_sha, payload_json)
         VALUES (?, ?, NULL, ?, 'tool_call', 'file_write', ?, NULL, 0, NULL, ?)`,
      );
      const insertLink = db.prepare(
        "INSERT INTO event_chain (event_id, entry_hash, prev_hash) VALUES (?, ?, ?)",
      );
      let prev = "0".repeat(64);
      for (let index = 0; index < EVENT_COUNT; index += 1) {
        const eventId = `evt_bulk_${String(index).padStart(6, "0")}`;
        const argsJson = JSON.stringify({ path: `f${index}.txt`, index });
        const payloadJson = JSON.stringify({ ok: true, index });
        insertEvent.run(eventId, "sess_bulk", 1_700_000_000_000 + index, argsJson, payloadJson);
        const entryHash = chainEntryHashV1(prev, {
          eventId,
          sessionId: "sess_bulk",
          timestampMs: 1_700_000_000_000 + index,
          kind: "tool_call",
          toolName: "file_write",
          argsJson,
          exitCode: 0,
          payloadJson,
        });
        insertLink.run(eventId, entryHash, prev);
        prev = entryHash;
      }
    });
    bulk();

    // Install the streaming probe on the database handle: any `.all()` call
    // on the events/event_chain verify statements is a materialization and
    // must make the test fail loudly.
    const originalPrepare = db.prepare.bind(db);
    const materializations: string[] = [];
    db.prepare = (sql: string): RawStatement => {
      const statement = originalPrepare(sql);
      if (/FROM events ORDER BY rowid ASC/i.test(sql) || /FROM event_chain ORDER BY seq ASC/i.test(sql)) {
        return {
          run: statement.run.bind(statement),
          get: statement.get.bind(statement),
          iterate: statement.iterate.bind(statement),
          all: () => {
            materializations.push(sql);
            throw new Error(`verify() materialized rows instead of iterating: ${sql}`);
          },
        };
      }
      return statement;
    };
    try {
      const report = ledger.verify();
      assert.equal(
        report.ok,
        true,
        `a cursor-verified ledger is healthy: ${JSON.stringify(report.errors)}`,
      );
      assert.equal(report.eventCount, EVENT_COUNT);
      assert.equal(report.chainLength, EVENT_COUNT);
      assert.match(report.headHash ?? "", /^[0-9a-f]{64}$/);
      assert.deepEqual(materializations, [], "verify() must iterate, never load all rows");
    } finally {
      db.prepare = originalPrepare;
    }

    // Sanity: the probe did not merely break verification — the unpatched
    // path still verifies the same ledger (and iterates it twice more).
    const again = ledger.verify();
    assert.equal(again.ok, true, JSON.stringify(again.errors));
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("STREAMING: streaming verify keeps every integrity check (content rewrite, delete, tail truncation, wipe)", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-ledger-stream2-"));
  const dbPath = path.join(root, ".aether", "ledger.db");
  const ledger = new SqliteLedger({ dbPath, workspaceRoot: root });
  try {
    const session = ledger.beginSession("goal");
    for (const index of [1, 2, 3]) {
      ledger.appendEvent({
        sessionId: session.sessionId,
        kind: "tool_call",
        toolName: "file_write",
        argsJson: JSON.stringify({ path: `f${index}.txt` }),
        payload: { ok: true, index },
      });
    }
    assert.equal(ledger.verify().ok, true);

    const db = rawDb(ledger);
    // Content rewrite.
    db.exec("DROP TRIGGER IF EXISTS events_append_only_no_update");
    db.exec("UPDATE events SET payload_json = '{\"tampered\":true}' WHERE kind = 'tool_call'");
    let report = ledger.verify();
    assert.equal(report.ok, false, "content rewrite detected while streaming");
    assert.ok(report.errors.some((error) => /hash mismatch/i.test(error)));

    // Row deletion (count mismatch + missing event).
    db.exec("DROP TRIGGER IF EXISTS events_append_only_no_delete");
    db.prepare("DELETE FROM events WHERE event_id = (SELECT event_id FROM events LIMIT 1)").run();
    report = ledger.verify();
    assert.equal(report.ok, false, "row deletion detected while streaming");
    assert.ok(report.errors.some((error) => /count mismatch/i.test(error)));

    // Chain-only drift: a chain link whose event row is gone entirely.
    db.exec("DELETE FROM events");
    report = ledger.verify();
    assert.equal(report.ok, false, "eventless chain detected while streaming");
    assert.ok(
      report.errors.some((error) => /count mismatch/i.test(error) || /missing event/i.test(error)),
    );

    // Full wipe with repaired anchor is still detected (sequence anchor).
    db.exec("DROP TRIGGER IF EXISTS event_chain_append_only_no_delete");
    db.exec("DELETE FROM event_chain");
    db.exec("UPDATE sqlite_sequence SET seq = 1 WHERE name = 'event_chain'");
    report = ledger.verify();
    assert.equal(report.ok, false, "wipe detected while streaming");
    assert.ok(report.errors.some((error) => /sequence anchor|truncated|removed/i.test(error)));
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("STREAMING: an unchained event (link removed) is detected without materializing the event set", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-ledger-stream3-"));
  const dbPath = path.join(root, ".aether", "ledger.db");
  const ledger = new SqliteLedger({ dbPath, workspaceRoot: root });
  try {
    const session = ledger.beginSession("goal");
    for (const index of [1, 2, 3]) {
      ledger.appendEvent({
        sessionId: session.sessionId,
        kind: "tool_call",
        toolName: "file_write",
        argsJson: JSON.stringify({ path: `f${index}.txt` }),
        payload: { ok: true, index },
      });
    }
    const db = rawDb(ledger);
    db.exec("DROP TRIGGER IF EXISTS event_chain_append_only_no_delete");
    db.prepare("DELETE FROM event_chain WHERE seq = 2").run();
    const report = ledger.verify();
    assert.equal(report.ok, false, "a removed middle link breaks prev_hash continuity");
    assert.ok(report.errors.some((error) => /prev_hash mismatch/i.test(error)));

    // Tail link removal (with anchor repaired) leaves an unchained event.
    db.exec("DELETE FROM event_chain WHERE seq = 3");
    db.exec("UPDATE sqlite_sequence SET seq = 2 WHERE name = 'event_chain'");
    const tail = ledger.verify();
    assert.equal(tail.ok, false, "a trailing unchained event fails closed");
    assert.ok(
      tail.errors.some((error) => /no chain row/i.test(error) || /count mismatch/i.test(error)),
    );
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
