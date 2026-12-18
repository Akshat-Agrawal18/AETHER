/**
 * @aether/kernel — ledger crash-integrity pins: transactional event+chain
 * appends in BOTH failure directions (a simulated failing statement AND a
 * REAL SIGKILL mid-append), keyed-chain edges around the keyfile (swap after
 * v2 rows exist), and the rule that a WIPED chain is tampering, never a
 * legacy migration the kernel may silently re-chain on reopen.
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import Database from "better-sqlite3";
import { SqliteLedger } from "../src/ledger";

const TEST_KEY = "aether-crash-integrity-key";

interface RawDb {
  exec: (sql: string) => void;
  prepare: (sql: string) => { run: (...args: unknown[]) => void; get: (...args: unknown[]) => unknown };
  close: () => void;
}

function rawDb(ledger: SqliteLedger): RawDb {
  return (ledger as unknown as { db: RawDb }).db;
}

function makeRoot(prefix = "aether-ledger-crash-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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

test("ATOMICITY (event side): a failing EVENT insert rolls back its chain row too", () => {
  const root = makeRoot();
  const dbPath = path.join(root, ".aether", "ledger.db");
  const ledger = new SqliteLedger({ dbPath, workspaceRoot: root });
  try {
    const session = ledger.beginSession("goal");
    appendThree(ledger, session.sessionId);
    const eventsBefore = ledger.countEvents();
    const chainBefore = rawDb(ledger)
      .prepare("SELECT COUNT(*) AS total FROM event_chain")
      .get() as { total: number };
    // Hostile condition: the EVENTS insert fails from now on (disk full
    // stand-in on the event side — the chain side was already pinned).
    rawDb(ledger).exec(
      "CREATE TRIGGER event_boom BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'event write failed'); END",
    );
    assert.throws(
      () => ledger.appendEvent({ sessionId: session.sessionId, kind: "error", payload: "boom" }),
      /event write failed/,
    );
    assert.equal(ledger.countEvents(), eventsBefore, "no event row was written");
    assert.equal(
      (rawDb(ledger).prepare("SELECT COUNT(*) AS total FROM event_chain").get() as { total: number }).total,
      chainBefore.total,
      "the chain row was rolled back together with the event row",
    );
    assert.equal(ledger.verify().ok, true, "the ledger stays consistent after the aborted append");
    // STRENGTHENED: consistency alone was the historical pin — the ledger
    // must also stay APPENDABLE afterwards (a rolled-back append leaves no
    // torn transaction state that poisons later writers).
    rawDb(ledger).exec("DROP TRIGGER event_boom");
    ledger.appendEvent({ sessionId: session.sessionId, kind: "error", payload: "recovered-after-abort" });
    assert.equal(ledger.countEvents(), eventsBefore + 1, "appends continue cleanly after the aborted append");
    assert.equal(ledger.verify().ok, true, "the recovered chain still verifies end to end");
  } finally {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("KEYFILE SWAP: replacing the managed keyfile after v2 rows exist fails verification closed", () => {
  const root = makeRoot();
  const dbPath = path.join(root, ".aether", "ledger.db");
  const keyPath = path.join(root, ".aether", "ledger.key");
  try {
    const original = new SqliteLedger({ dbPath, workspaceRoot: root, hmacKey: true });
    const session = original.beginSession("goal");
    appendThree(original, session.sessionId);
    original.close();

    // The attacker (or an operator rotation gone wrong) swaps the keyfile
    // after v2 rows exist: every stored HMAC is under the OLD key.
    fs.writeFileSync(keyPath, "swapped-attacker-material\n", { mode: 0o600 });
    const swapped = new SqliteLedger({ dbPath, workspaceRoot: root, hmacKey: true });
    try {
      const report = swapped.verify();
      assert.equal(report.ok, false, "a swapped keyfile must fail verification closed");
      assert.equal(report.chainFormat, "v2", "the format is still reported honestly");
      assert.ok(
        report.errors.some((error) => /hash mismatch/i.test(error)),
        `the mismatch is surfaced: ${JSON.stringify(report.errors)}`,
      );
    } finally {
      swapped.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("WIPED CHAIN (keyed v2): a deleted event_chain is NEVER silently re-chained on reopen", () => {
  const root = makeRoot();
  const dbPath = path.join(root, ".aether", "ledger.db");
  let keyed: SqliteLedger | undefined;
  try {
    keyed = new SqliteLedger({ dbPath, workspaceRoot: root, hmacKey: TEST_KEY });
    const session = keyed.beginSession("goal");
    appendThree(keyed, session.sessionId);
    keyed.close();
    keyed = undefined;

    // Hostile wipe: drop the guards, delete every chain row, and repair the
    // AUTOINCREMENT anchor — the exact state a chain-wipe tamperer leaves.
    const db = new Database(dbPath) as unknown as RawDb;
    db.exec("DROP TRIGGER IF EXISTS event_chain_append_only_no_delete");
    db.exec("DELETE FROM event_chain");
    db.exec("UPDATE sqlite_sequence SET seq = 0 WHERE name = 'event_chain'");
    db.close();

    const reopened = new SqliteLedger({ dbPath, workspaceRoot: root, hmacKey: TEST_KEY });
    try {
      const chainRows = reopened.verify().chainLength;
      // PRE-FIX: the legacy backfill "helpfully" rebuilt a fresh chain over
      // the wiped audit tables (chainLength == eventCount), erasing the
      // deletion evidence. The kernel must REFUSE to re-sign history.
      assert.equal(
        chainRows,
        0,
        "a keyed (v2) ledger with a wiped chain is tampering: the kernel never re-chains it",
      );
      const report = reopened.verify();
      assert.equal(report.ok, false, "verification fails closed on the wiped chain");
      assert.ok(
        report.errors.some((error) => /count mismatch/i.test(error)),
        `the count mismatch is surfaced: ${JSON.stringify(report.errors)}`,
      );
    } finally {
      reopened.close();
    }
  } finally {
    keyed?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("WIPED CHAIN (v1 marker): a post-format v1 ledger with a wiped chain is tampering, not a legacy migration", () => {
  const root = makeRoot();
  const dbPath = path.join(root, ".aether", "ledger.db");
  let ledger: SqliteLedger | undefined;
  try {
    ledger = new SqliteLedger({ dbPath, workspaceRoot: root });
    const session = ledger.beginSession("goal");
    appendThree(ledger, session.sessionId);
    ledger.close();
    ledger = undefined;

    // Hostile wipe WITH an explicit v1 marker (a post-format database) and a
    // repaired anchor. PRE-FIX: reopen ran the legacy backfill over it and
    // verification came back ok:true — the wipe was silently healed.
    const db = new Database(dbPath) as unknown as RawDb;
    db.exec("DROP TRIGGER IF EXISTS event_chain_append_only_no_delete");
    db.exec("DELETE FROM event_chain");
    db.exec("UPDATE sqlite_sequence SET seq = 0 WHERE name = 'event_chain'");
    db.prepare("INSERT OR REPLACE INTO ledger_metadata (key, value) VALUES ('chain_format', 'v1')").run();
    db.close();

    const reopened = new SqliteLedger({ dbPath, workspaceRoot: root });
    try {
      const report = reopened.verify();
      assert.equal(
        report.chainLength,
        0,
        "a post-format marker with a wiped chain is never backfilled on reopen",
      );
      assert.equal(report.ok, false, "the wiped chain fails closed");
      assert.ok(
        report.errors.some((error) => /count mismatch/i.test(error)),
        `the count mismatch is surfaced: ${JSON.stringify(report.errors)}`,
      );
    } finally {
      reopened.close();
    }
  } finally {
    ledger?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("LEGACY MIGRATION still heals: a marker-LESS pre-chain database is backfilled and verifiable", () => {
  // The counterweight to the two wipe tests: the genuine upgrade path (no
  // marker, events without chain rows) keeps working exactly as before.
  const root = makeRoot();
  const dbPath = path.join(root, ".aether", "legacy.db");
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  try {
    const legacy = new Database(dbPath) as unknown as RawDb;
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
    `);
    legacy
      .prepare(
        `INSERT INTO events (event_id, session_id, parent_task_id, timestamp_ms, kind, tool_name, args_json, result_hash, exit_code, snapshot_sha, payload_json)
         VALUES ('evt_legacy01', 'sess_legacy', NULL, 1000, 'tool_call', 'file_write', NULL, NULL, 0, NULL, ?)`,
      )
      .run(JSON.stringify({ legacy: true }));
    legacy.close();

    const ledger = new SqliteLedger({ dbPath, workspaceRoot: root });
    try {
      const report = ledger.verify();
      assert.equal(report.ok, true, "the legacy row was backfilled into the chain");
      assert.equal(report.chainLength, 1);
      assert.equal(report.chainFormat, "v1");
    } finally {
      ledger.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/**
 * A REAL torn crash (not a simulated failing statement): a live writer
 * process appends events in a tight loop and is SIGKILLed at an arbitrary
 * point — exactly the mid-write power-cut equivalent the single-transaction
 * design must survive. Reopening runs WAL recovery; whatever transaction was
 * in flight rolls back WHOLE, so the invariant "no event without its chain
 * row" holds on the committed prefix.
 */
test("REAL CRASH: SIGKILL mid-append never leaves an event without its chain row (torn-crash transactional pin)", async () => {
  const root = makeRoot();
  const dbPath = path.join(root, ".aether", "ledger.db");
  const ready = path.join(root, "ready.marker");
  // Unbounded append loop: the kill lands somewhere in the middle of it.
  const childScript =
    `const { SqliteLedger } = await import('./src/ledger');` +
    `const fs = await import('node:fs');` +
    `const ledger = new SqliteLedger({ dbPath: ${JSON.stringify(dbPath)}, workspaceRoot: ${JSON.stringify(root)} });` +
    `const session = ledger.beginSession('crash-loop');` +
    `for (let i = 0; ; i += 1) {` +
    `  ledger.appendEvent({ sessionId: session.sessionId, kind: 'tool_call', toolName: 'file_write', argsJson: JSON.stringify({ i }), payload: { i } });` +
    `  if (i === 0) fs.writeFileSync(${JSON.stringify(ready)}, 'go');` +
    `}`;
  const child = spawn(process.execPath, ["--import", "tsx", "-e", childScript], {
    cwd: path.resolve(__dirname, ".."),
    stdio: ["ignore", "ignore", "inherit"],
  });
  try {
    const deadline = Date.now() + 10_000;
    while (!fs.existsSync(ready) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(fs.existsSync(ready), true, "the writer started appending");
    // Let a few thousand transactions commit, then tear the process down
    // mid-flight — the kill lands wherever the loop happens to be.
    await new Promise((resolve) => setTimeout(resolve, 250));
    process.kill(child.pid!, "SIGKILL");
    await new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
      setTimeout(resolve, 5000);
    });

    const reopened = new SqliteLedger({ dbPath, workspaceRoot: root });
    try {
      const report = reopened.verify();
      assert.equal(
        report.ok,
        true,
        `WAL recovery lands on a fully consistent chain: ${JSON.stringify(report.errors)}`,
      );
      assert.equal(report.eventCount, report.chainLength, "every committed event carries its chain row");
      assert.ok(report.eventCount >= 2, `the crash preserved the committed prefix (got ${report.eventCount})`);
      // The audit trail keeps APPENDING after recovery: the system is not
      // merely readable, it is writable.
      const before = report.eventCount;
      reopened.appendEvent({ sessionId: "aether:crash-recovery", kind: "error", payload: "post-crash append" });
      const after = reopened.verify();
      assert.equal(after.ok, true, "appends continue cleanly after the torn crash");
      assert.equal(after.eventCount, before + 1);
    } finally {
      reopened.close();
    }
  } finally {
    try {
      child.kill("SIGKILL");
    } catch {
      // already gone
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/**
 * PIN (extends the v1 torn-crash pin above to the KEYED chain): a live KEYED
 * (v2) writer process is SIGKILLed mid-append; reopening with the key runs WAL
 * recovery, `verify()` comes back ok, and appends continue under the same key.
 * The v2 chain link is computed in the SAME transaction as the event insert,
 * so the committed prefix stays a fully verifiable HMAC chain.
 */
test("REAL CRASH (keyed v2): SIGKILL mid-append never breaks the keyed chain — recovery verifies and appends continue", async () => {
  const root = makeRoot("aether-ledger-v2crash-");
  const dbPath = path.join(root, ".aether", "ledger.db");
  const ready = path.join(root, "ready.marker");
  const childScript =
    `const { SqliteLedger } = await import('./src/ledger');` +
    `const fs = await import('node:fs');` +
    `const ledger = new SqliteLedger({ dbPath: ${JSON.stringify(dbPath)}, workspaceRoot: ${JSON.stringify(root)}, hmacKey: ${JSON.stringify(TEST_KEY)} });` +
    `const session = ledger.beginSession('crash-loop-v2');` +
    `for (let i = 0; ; i += 1) {` +
    `  ledger.appendEvent({ sessionId: session.sessionId, kind: 'tool_call', toolName: 'file_write', argsJson: JSON.stringify({ i }), payload: { i } });` +
    `  if (i === 0) fs.writeFileSync(${JSON.stringify(ready)}, 'go');` +
    `}`;
  const child = spawn(process.execPath, ["--import", "tsx", "-e", childScript], {
    cwd: path.resolve(__dirname, ".."),
    stdio: ["ignore", "ignore", "inherit"],
  });
  try {
    const deadline = Date.now() + 10_000;
    while (!fs.existsSync(ready) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(fs.existsSync(ready), true, "the keyed writer started appending");
    await new Promise((resolve) => setTimeout(resolve, 250));
    process.kill(child.pid!, "SIGKILL");
    await new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
      setTimeout(resolve, 5000);
    });

    const reopened = new SqliteLedger({ dbPath, workspaceRoot: root, hmacKey: TEST_KEY });
    try {
      const report = reopened.verify();
      assert.equal(
        report.ok,
        true,
        `WAL recovery lands on a fully verifiable KEYED chain: ${JSON.stringify(report.errors)}`,
      );
      assert.equal(report.chainFormat, "v2");
      assert.ok(report.eventCount >= 2, `the crash preserved the committed prefix (got ${report.eventCount})`);
      // Keyed appends continue after recovery under the SAME key.
      const before = report.eventCount;
      reopened.appendEvent({ sessionId: "aether:crash-recovery", kind: "error", payload: "post-crash keyed append" });
      const after = reopened.verify();
      assert.equal(after.ok, true, "keyed appends continue cleanly after the torn crash");
      assert.equal(after.eventCount, before + 1);
    } finally {
      reopened.close();
    }
  } finally {
    try {
      child.kill("SIGKILL");
    } catch {
      // already gone
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/**
 * PIN (concurrent open of ONE ledger by two REAL writer processes): SQLite
 * WAL + busy_timeout serialize the interleaved keyed appends; afterwards the
 * chain is a strict, verifiable HMAC linked list with every event paired to
 * exactly one link, and no writer starves or corrupts the other.
 */
test("CONCURRENT WRITERS: two processes appending to ONE keyed ledger interleave safely (WAL + busy timeout)", async () => {
  const root = makeRoot("aether-ledger-conc-");
  const dbPath = path.join(root, ".aether", "ledger.db");
  const childScript = (label: string) =>
    `const { SqliteLedger } = await import('./src/ledger');` +
    `const ledger = new SqliteLedger({ dbPath: ${JSON.stringify(dbPath)}, workspaceRoot: ${JSON.stringify(root)}, hmacKey: ${JSON.stringify(TEST_KEY)} });` +
    `const session = ledger.beginSession('conc-${label}');` +
    `for (let i = 0; i < 150; i += 1) {` +
    `  ledger.appendEvent({ sessionId: session.sessionId, kind: 'tool_call', toolName: 'file_write', argsJson: JSON.stringify({ i }), payload: { i } });` +
    `}` +
    `process.stdout.write('DONE ${label}\\n'); process.exit(0);`;
  const children = ["A", "B"].map((label) =>
    spawn(process.execPath, ["--import", "tsx", "-e", childScript(label)], {
      cwd: path.resolve(__dirname, ".."),
      stdio: ["ignore", "pipe", "ignore"],
    }),
  );
  try {
    const codes = await Promise.all(
      children.map(
        (child) =>
          new Promise<number | null>((resolve) => {
            child.on("exit", (code) => resolve(code));
          }),
      ),
    );
    assert.deepEqual(codes, [0, 0], "both concurrent writers completed every append");

    const auditor = new SqliteLedger({ dbPath, workspaceRoot: root, hmacKey: TEST_KEY });
    try {
      const report = auditor.verify();
      assert.equal(
        report.ok,
        true,
        `the interleaved keyed chain verifies end to end: ${JSON.stringify(report.errors)}`,
      );
      assert.equal(report.eventCount, 302, "2 session_start events + 2x150 tool_call events");
      assert.equal(report.chainLength, report.eventCount, "every interleaved event carries exactly one chain link");
      assert.equal(report.chainFormat, "v2");
    } finally {
      auditor.close();
    }
  } finally {
    for (const child of children) {
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});
