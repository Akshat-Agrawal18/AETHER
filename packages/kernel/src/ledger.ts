/**
 * AETHER Layer 1 - append-only SQLite WAL event ledger.
 *
 * Every observable action of the runtime is recorded here as an immutable
 * event row: session lifecycle, tool calls, snapshots, provenance nodes and
 * skill mutations. The ledger is the single source of truth for replay,
 * provenance compilation and time-travel (rewind/fork). It is fully
 * deterministic, costs zero model tokens, and deliberately never invokes
 * kernel hooks on its own - only the kernel execution pipeline fans out
 * `hooks.onEvent`.
 *
 * --- hash-chain formats (per-chain, recorded in `ledger_metadata`) ---------
 *
 * `v1` (default, legacy): unkeyed sha256 over the NUL-separated canonical
 * fields. Detects any in-database rewrite, but a tamperer with direct DB
 * write access who also repairs `sqlite_sequence` can rebuild a consistent
 * chain (the key material is effectively public - the algorithm).
 *
 * `v2` (opt-in): HMAC-SHA256 keyed chain over a LENGTH-PREFIXED canonical
 * byte form (no NUL ambiguity, no field-boundary forgery). The key never
 * lives in the database, so rewriting events AND repairing the sequence
 * anchor still fails verification without the secret. Key material
 * resolution order: the `hmacKey` option (string/Buffer = raw material,
 * `true` = kernel-managed keyfile) -> the `AETHER_LEDGER_HMAC_KEY` env var
 * -> `<ledger dir>/ledger.key` (auto-generated 0600 when a FRESH ledger is
 * created in managed mode). Verification fails closed when a v2 chain is
 * presented without the key, with a wrong key, or when the format marker
 * was tampered with. Enabling keyed mode on a ledger that already has v1
 * rows refuses at construction (re-keying history is indistinguishable
 * from tampering); v1 ledgers keep verifying as v1 forever by default.
 */

import Database from 'better-sqlite3';
import { createHmac, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { newEventId, newSessionId, randomId, sha256Hex } from '@aether/plugin-sdk';
import { errorMessage } from '@aether/plugin-sdk';
import { readProtectedFile, requireInsideWorkspace } from './tools';
import { redactSecrets, redactTreeSecrets } from './redact';
import type {
  AetherEvent,
  CandidateEvaluation,
  CandidateInput,
  CandidateStatus,
  EventInput,
  EventKind,
  EvolutionCandidateRecord,
  EvolutionTarget,
  LedgerStore,
  NodeId,
  ProvenanceNodeRecord,
  SessionRecord,
  SessionStatus,
  SkillMutation,
  SnapshotRecord,
} from '@aether/plugin-sdk';

/** Options for {@link SqliteLedger}. */
export interface SqliteLedgerOptions {
  /** Path of the SQLite database file. Parent directories are created on demand. */
  dbPath: string;
  /** The workspace root the ledger belongs to. */
  workspaceRoot: string;
  /**
   * Opt in to the keyed `v2` hash-chain format (HMAC-SHA256 over a
   * length-prefixed canonical form).
   *
   * - `string` / `Buffer`: raw HMAC key material (never persisted to disk).
   * - `true`: kernel-managed keyfile `<ledger dir>/ledger.key` - read when it
   *   exists, auto-generated (0600, 32 random bytes hex-encoded) when a
   *   FRESH ledger is created; an existing keyfile is never overwritten.
   *
   * When absent, `AETHER_LEDGER_HMAC_KEY` (raw secret) is honored, then an
   * existing keyfile alone. Keyed mode on a ledger that already carries v1
   * chain rows fails closed at construction. The default (no key material
   * anywhere) stays the legacy unkeyed `v1` format - byte-identical to
   * pre-format ledgers.
   */
  hmacKey?: string | Buffer | true;
}

/** Chain format versions recorded in the `ledger_metadata` table. */
export type ChainFormatVersion = 'v1' | 'v2';

/** Env var carrying raw v2 HMAC key material. */
export const AETHER_LEDGER_HMAC_KEY_ENV = 'AETHER_LEDGER_HMAC_KEY';
/** Keyfile name (inside the directory that holds the ledger database). */
export const LEDGER_KEYFILE_NAME = 'ledger.key';
/**
 * Maximum keyfile bytes ever read: a legitimate managed keyfile is 65 bytes
 * (32 random bytes hex-encoded + a newline). The generous cap only exists so
 * a hostile or runaway keyfile can never be read (or adopted as an HMAC key)
 * unbounded into memory.
 */
const LEDGER_KEYFILE_MAX_BYTES = 64 * 1024;

interface SessionRow {
  session_id: string;
  goal: string;
  status: string;
  started_at_ms: number;
  ended_at_ms: number | null;
  parent_session_id: string | null;
  forked_from_node_id: string | null;
}

interface EventRow {
  event_id: string;
  session_id: string;
  parent_task_id: string | null;
  timestamp_ms: number;
  kind: string;
  tool_name: string | null;
  args_json: string | null;
  result_hash: string | null;
  exit_code: number | null;
  snapshot_sha: string | null;
  payload_json: string | null;
}

interface SnapshotRow {
  snapshot_sha: string;
  created_ms: number;
  session_id: string | null;
  label: string;
  files_changed: number;
}

interface EventChainRow {
  seq: number;
  event_id: string;
  entry_hash: string;
  prev_hash: string;
}

/** On-demand tamper-evidence report from {@link SqliteLedger.verify}. */
export interface LedgerIntegrityReport {
  /** False whenever ANY invariant check failed (fail closed). */
  ok: boolean;
  /** Rows in the append-only `events` table. */
  eventCount: number;
  /** Hash-chain links in `event_chain`. Equal to `eventCount` when healthy. */
  chainLength: number;
  /** sha256 of the newest chain entry; null only for an empty ledger. */
  headHash: string | null;
  /** Precise failure descriptions (capped); empty when `ok`. */
  errors: string[];
  /** Which chain format was verified: 'v1' (unkeyed sha256), 'v2' (keyed HMAC-SHA256) or 'unknown' (invalid marker). Additive. */
  chainFormat?: ChainFormatVersion | 'unknown';
}

interface ProvenanceRow {
  node_id: string;
  session_id: string;
  step_label: string;
  step_index: number;
  parent_node_id: string | null;
  what: string;
  which_json: string;
  how_json: string;
  why_json: string;
  when_json: string;
  status: string;
  created_at_ms: number;
}

interface SkillMutationRow {
  id: number;
  created_ms: number;
  source: string;
  path: string;
  summary: string;
}

interface CandidateRow {
  candidate_id: string;
  target: string;
  key: string;
  version: number;
  status: string;
  payload_json: string;
  evaluation_json: string | null;
  previous_version: number | null;
  created_ms: number;
  decided_ms: number | null;
}

/**
 * Canonical schema. Column names are contractual: other layers and the
 * studio query these tables directly (read-only) through the ledger API.
 */
const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  goal TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  started_at_ms INTEGER NOT NULL,
  ended_at_ms INTEGER,
  parent_session_id TEXT,
  forked_from_node_id TEXT
);

CREATE TABLE IF NOT EXISTS events (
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

CREATE INDEX IF NOT EXISTS idx_events_session_timestamp ON events (session_id, timestamp_ms);
CREATE INDEX IF NOT EXISTS idx_events_kind ON events (kind);

CREATE TABLE IF NOT EXISTS snapshots (
  snapshot_sha TEXT PRIMARY KEY,
  created_ms INTEGER NOT NULL,
  session_id TEXT,
  label TEXT NOT NULL,
  files_changed INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS provenance_nodes (
  node_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  step_label TEXT NOT NULL,
  step_index INTEGER NOT NULL,
  parent_node_id TEXT,
  what TEXT NOT NULL,
  which_json TEXT NOT NULL,
  how_json TEXT NOT NULL,
  why_json TEXT NOT NULL,
  when_json TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_provenance_session_step ON provenance_nodes (session_id, step_index);

CREATE TABLE IF NOT EXISTS skill_mutations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_ms INTEGER NOT NULL,
  source TEXT NOT NULL,
  path TEXT NOT NULL,
  summary TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS evolution_candidates (
  candidate_id TEXT PRIMARY KEY,
  target TEXT NOT NULL,
  key TEXT NOT NULL,
  version INTEGER NOT NULL,
  status TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  evaluation_json TEXT,
  previous_version INTEGER,
  created_ms INTEGER NOT NULL,
  decided_ms INTEGER,
  UNIQUE (target, key, version)
);

CREATE INDEX IF NOT EXISTS idx_candidates_target_key ON evolution_candidates (target, key, created_ms DESC);

CREATE TABLE IF NOT EXISTS ledger_metadata (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Append-only enforcement at the DATABASE level: the events table is the
-- immutable audit trail. Any UPDATE or DELETE - from this process, a stray
-- plugin, or an external sqlite client - aborts with a descriptive error.
CREATE TRIGGER IF NOT EXISTS events_append_only_no_update
BEFORE UPDATE ON events
BEGIN
  SELECT RAISE(ABORT, 'events is append-only: UPDATE is forbidden');
END;

CREATE TRIGGER IF NOT EXISTS events_append_only_no_delete
BEFORE DELETE ON events
BEGIN
  SELECT RAISE(ABORT, 'events is append-only: DELETE is forbidden');
END;

-- Tamper-evidence hash chain over the events table. Every appended event is
-- linked to its predecessor by a sha256 over the canonical row content, in
-- the SAME transaction as the event INSERT (an interrupted append can never
-- leave a half-chained ledger). The chain table is append-only like events
-- itself; the AUTOINCREMENT sequence additionally anchors the chain length,
-- so a truncation that drops the trailing rows is still detectable.
CREATE TABLE IF NOT EXISTS event_chain (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  entry_hash TEXT NOT NULL,
  prev_hash TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS event_chain_append_only_no_update
BEFORE UPDATE ON event_chain
BEGIN
  SELECT RAISE(ABORT, 'event_chain is append-only: UPDATE is forbidden');
END;

CREATE TRIGGER IF NOT EXISTS event_chain_append_only_no_delete
BEFORE DELETE ON event_chain
BEGIN
  SELECT RAISE(ABORT, 'event_chain is append-only: DELETE is forbidden');
END;
`;

/** Genesis predecessor hash for the first chain link. */
const CHAIN_GENESIS_HASH = '0'.repeat(64);
/** Upper bound on errors reported by {@link SqliteLedger.verify}. */
const VERIFY_MAX_ERRORS = 20;
/** `ledger_metadata` key holding the chain format version. */
const CHAIN_FORMAT_METADATA_KEY = 'chain_format';
/** Domain-separation label hashed into every v2 chain link. */
const CHAIN_V2_DOMAIN = 'AETHER:ledger-chain:v2';

/** Fields of a chain entry in canonical (hash) order. */
type ChainEntry = {
  eventId: string;
  sessionId: string;
  parentTaskId?: string;
  timestampMs: number;
  kind: string;
  toolName?: string;
  argsJson?: string;
  resultHash?: string;
  exitCode?: number;
  snapshotSha?: string;
  payloadJson?: string;
};

/** The v1 canonical field sequence (identical order to the v2 form). */
function chainEntryFields(prevHash: string, entry: ChainEntry): string[] {
  return [
    prevHash,
    entry.eventId,
    entry.sessionId,
    entry.parentTaskId ?? '',
    String(entry.timestampMs),
    entry.kind,
    entry.toolName ?? '',
    entry.argsJson ?? '',
    entry.resultHash ?? '',
    entry.exitCode === undefined ? '' : String(entry.exitCode),
    entry.snapshotSha ?? '',
    entry.payloadJson ?? '',
  ];
}

/**
 * v1 chain-entry hash (the historical default): unkeyed sha256 over the
 * canonical fields joined with NUL separators. Kept BYTE-IDENTICAL to the
 * pre-format implementation - every existing v1 ledger must keep verifying
 * unchanged. The NUL-joined form is ambiguous against a writer able to
 * inject raw NULs into field values (kernel-internal inputs never do;
 * JSON-serialized fields escape NULs); the v2 form removes the ambiguity.
 */
export function chainEntryHashV1(prevHash: string, entry: ChainEntry): string {
  return sha256Hex(chainEntryFields(prevHash, entry).join('\u0000'));
}

/**
 * v2 canonical byte form: the domain label plus every field encoded as
 * `u32be(byteLength) || utf8(bytes)` - a length-prefixed encoding with no
 * separator ambiguity: no two distinct field-value sequences produce the
 * same byte string.
 */
export function canonicalChainEntryBytesV2(prevHash: string, entry: ChainEntry): Buffer {
  const fields = [CHAIN_V2_DOMAIN, ...chainEntryFields(prevHash, entry)];
  const parts: Buffer[] = [];
  for (const field of fields) {
    const bytes = Buffer.from(field, 'utf8');
    const lengthPrefix = Buffer.alloc(4);
    lengthPrefix.writeUInt32BE(bytes.length, 0);
    parts.push(lengthPrefix, bytes);
  }
  return Buffer.concat(parts);
}

/**
 * v2 chain-entry hash: HMAC-SHA256 keyed with `key` over the length-prefixed
 * canonical form. The key never lives in the database, so a tamperer with
 * direct DB write access cannot forge a consistent chain even when they
 * rewrite events AND repair the `sqlite_sequence` anchor.
 */
export function chainEntryHashV2(key: string | Buffer, prevHash: string, entry: ChainEntry): string {
  const material = typeof key === 'string' ? Buffer.from(key, 'utf8') : Buffer.from(key);
  return createHmac('sha256', material).update(canonicalChainEntryBytesV2(prevHash, entry)).digest('hex');
}

/**
 * Reads the keyfile through the tools layer's protected read (lstat
 * regular-file guard + `O_NOFOLLOW` + `O_NONBLOCK` + an fstat size cap on the
 * same fd): a FIFO planted at the kernel-owned keyfile path would hang a
 * plain `readFileSync` forever (the open waits for a writer — the same
 * kernel-hang class the file tools and the run lock refuse), a SYMLINKED
 * keyfile is followed by a plain read (adopting key material from an
 * arbitrary outside file), and an oversized keyfile would be read unbounded.
 * All of those are tampering/corruption classes here: the constructor fails
 * closed with a precise error instead. `undefined` only for a genuinely
 * ABSENT keyfile; present-but-empty is a hard error (historical rule).
 */
function readKeyFileIfExists(keyPath: string): Buffer | undefined {
  let raw: string;
  try {
    raw = readProtectedFile(keyPath, LEDGER_KEYFILE_MAX_BYTES).content;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error(`ledger: keyfile "${keyPath}" cannot be read: ${errorMessage(error)}`);
  }
  const trimmed = raw.replace(/\s+$/, '');
  if (trimmed.length === 0) {
    throw new Error(`ledger: keyfile "${keyPath}" exists but carries no key material`);
  }
  return Buffer.from(trimmed, 'utf8');
}

/**
 * Generates the managed keyfile (O_EXCL, 0600) and returns its material.
 * An existing keyfile is adopted instead of overwritten (two processes
 * bootstrapping one ledger race here safely: the loser adopts the winner).
 */
function generateKeyFile(keyPath: string): Buffer {
  const material = randomBytes(32).toString('hex');
  try {
    const fd = fs.openSync(keyPath, 'wx', 0o600);
    try {
      fs.writeSync(fd, `${material}\n`);
    } finally {
      fs.closeSync(fd);
    }
    return Buffer.from(material, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      const existing = readKeyFileIfExists(keyPath);
      if (existing !== undefined) return existing;
    }
    throw new Error(`ledger: keyfile "${keyPath}" cannot be generated: ${errorMessage(error)}`);
  }
}

/**
 * Payload serialization: plain strings are stored verbatim, objects are
 * serialized to JSON. Unknown payload shapes (circular structures, values
 * that JSON cannot represent) degrade to `String(payload)` - appendEvent
 * never throws because of its payload.
 */
function serializePayload(payload: EventInput['payload']): string | undefined {
  if (payload === undefined) return undefined;
  if (typeof payload === 'string') return payload;
  try {
    return JSON.stringify(payload);
  } catch {
    return String(payload);
  }
}

function serializeObject(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '{}';
  } catch {
    return '{}';
  }
}

/**
 * Corruption-tolerant JSON column read: a malformed value falls back to
 * `fallback` (a run must survive one damaged row) but the corruption is
 * LOUDLY reported on stderr with the exact column and row, never silently
 * absorbed.
 */
function parseJsonColumn<T>(text: string, fallback: T, context: string): T {
  try {
    return JSON.parse(text) as T;
  } catch (error) {
    console.error(
      // Operator log: the damaged column value is printed for diagnosis —
      // redacted like every other operator-visible content so credential
      // material embedded in a corrupted payload never hits stderr.
      `[aether:ledger] corrupt JSON column ${context}: ${errorMessage(error)} (value: ${redactSecrets(truncateForLog(text))})`,
    );
    return fallback;
  }
}

function truncateForLog(text: string): string {
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

/**
 * Append-only SQLite WAL ledger implementing the {@link LedgerStore}
 * contract. One instance owns exactly one connection; the database file is
 * created on demand inside its parent directory.
 */
export class SqliteLedger implements LedgerStore {
  private readonly db: Database.Database;
  private readonly dbPath: string;
  private readonly workspaceRoot: string;
  /** v2 HMAC key material; undefined = legacy unkeyed v1 instance. */
  private readonly hmacKey: Buffer | undefined;
  private closed = false;

  constructor(options: SqliteLedgerOptions) {
    // A relative dbPath resolves against the WORKSPACE ROOT, never the
    // process cwd - the ledger can never silently land outside the workspace
    // it belongs to. An ABSOLUTE dbPath (or a symlinked spelling) that lands
    // outside the root fails CLOSED at construction with a typed boundary
    // error: the ledger database and its managed keyfile are kernel-owned
    // tenant state and must stay inside the tenant's workspace.
    this.workspaceRoot = path.resolve(options.workspaceRoot);
    this.dbPath = requireInsideWorkspace(
      this.workspaceRoot,
      options.dbPath,
      'SqliteLedger: dbPath',
    );
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    const db = new Database(this.dbPath);
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.pragma('foreign_keys = ON');
    db.pragma('busy_timeout = 5000');
    db.exec(SCHEMA_SQL);
    this.db = db;
    try {
      // Keyed (v2) mode negotiation MUST run before the legacy backfill: it
      // refuses to re-key an existing v1 audit trail (indistinguishable from
      // tampering) and stamps the v2 format marker on fresh ledgers.
      this.hmacKey = this.negotiateChainKey(options.hmacKey);
      this.backfillChainIfMissing();
    } catch (error) {
      db.close(); // a refused ledger must not keep the file locked
      throw error;
    }
  }

  /** Reads the per-chain format marker; null = absent (legacy v1 ledger). */
  private readChainFormatMarker(): string | null {
    const row = this.db
      .prepare('SELECT value FROM ledger_metadata WHERE key = ?')
      .get(CHAIN_FORMAT_METADATA_KEY) as { value: string } | undefined;
    return row === undefined ? null : row.value;
  }

  /**
   * The chain format as the database records it, or 'unknown' when even the
   * marker cannot be read (closed or unusable connection). Never throws: used
   * from the failure paths of {@link verify} where honesty beats crashing.
   */
  private safeChainFormat(): ChainFormatVersion | 'unknown' {
    try {
      return this.currentChainFormat();
    } catch {
      return 'unknown';
    }
  }

  /** Records the chain format marker (single-statement atomic write). */
  private writeChainFormatMarker(version: ChainFormatVersion): void {
    this.db
      .prepare('INSERT OR REPLACE INTO ledger_metadata (key, value) VALUES (?, ?)')
      .run(CHAIN_FORMAT_METADATA_KEY, version);
  }

  /**
   * Resolves key material and enforces the keyed-mode construction rules.
   * Returns the active key material, or undefined for a legacy v1 instance.
   *
   * Fail-closed rules (each is tamper-proofing, not convenience):
   * - keyed mode over an existing v1 chain (marker or rows) NEVER re-keys:
   *   re-hashing existing history under a fresh key is indistinguishable
   *   from a full-chain rewrite by an attacker;
   * - explicit option/env material is NEVER persisted to disk;
   * - a present-but-empty keyfile is a hard error, never a silent downgrade.
   */
  private negotiateChainKey(rawOption: string | Buffer | boolean | undefined): Buffer | undefined {
    const keyPath = path.join(path.dirname(this.dbPath), LEDGER_KEYFILE_NAME);
    const marker = this.readChainFormatMarker();
    const eventCount = this.countEvents();

    let material: Buffer | undefined;
    if (rawOption === true) {
      // Kernel-managed keyfile: read it, or generate one at ledger CREATION.
      material = readKeyFileIfExists(keyPath);
      if (material === undefined) {
        if (marker === 'v2') {
          // A keyed ledger whose keyfile was lost: construct UNKEYED so the
          // ledger stays inspectable - verification and appends fail closed
          // with a precise error instead of a constructor crash.
        } else if (marker === null && eventCount === 0) {
          material = generateKeyFile(keyPath);
        } else {
          throw new Error(
            `ledger: managed keyed (v2) mode was requested but the ledger already carries ` +
              `${eventCount} ${marker === null ? 'v1' : JSON.stringify(marker)}-chain events and no keyfile exists - ` +
              're-keying existing history is refused',
          );
        }
      }
    } else if (typeof rawOption === 'string') {
      if (rawOption.length === 0) throw new Error('ledger: hmacKey option must carry non-empty key material');
      material = Buffer.from(rawOption, 'utf8');
    } else if (Buffer.isBuffer(rawOption)) {
      if (rawOption.length === 0) throw new Error('ledger: hmacKey option must carry non-empty key material');
      material = Buffer.from(rawOption);
    } else {
      const envKey = process.env[AETHER_LEDGER_HMAC_KEY_ENV];
      if (envKey !== undefined && envKey.length > 0) {
        material = Buffer.from(envKey, 'utf8');
      } else {
        // An existing keyfile alone opts the ledger into keyed mode: the
        // standard continuation story for managed ledgers.
        material = readKeyFileIfExists(keyPath);
      }
    }

    if (material === undefined) return undefined;

    if (marker === 'v2') return material;
    if (marker === null && eventCount === 0) {
      // Fresh (or empty legacy) ledger adopting the keyed format at genesis.
      this.writeChainFormatMarker('v2');
      return material;
    }
    throw new Error(
      `ledger: keyed (v2) chain mode cannot be enabled on a ledger that already carries ` +
        `${eventCount} ${marker === null ? 'v1' : JSON.stringify(marker)}-chain events - ` +
        're-keying existing history is refused (verify it unkeyed, or start a fresh keyed ledger)',
    );
  }

  /**
   * Upgrade path: a database written by a PRE-CHAIN kernel version has events
   * but an empty `event_chain` — and NO chain-format marker at all, because
   * markers were introduced together with the chain. The existing rows are
   * hashed into the chain in insertion (rowid) order inside one transaction,
   * so verification covers the entire history from the moment of upgrade.
   *
   * A PRESENT marker next to an empty chain is never a legacy database: it is
   * tampering (or at best a torn state). Re-chaining it would silently
   * rewrite the audit tables, erase the deletion evidence (the AUTOINCREMENT
   * anchor) and — under the keyed v2 format — re-sign possibly rewritten
   * history under our own key, indistinguishable from legitimate appends.
   * The kernel therefore refuses: the chain stays empty and `verify()` fails
   * closed with the count mismatch while the anchor keeps testifying.
   */
  private backfillChainIfMissing(): void {
    if (this.readChainFormatMarker() !== null) return;
    const chainRows = this.db.prepare('SELECT COUNT(*) AS total FROM event_chain').get() as {
      total: number;
    };
    if (chainRows.total > 0) return;
    const eventRows = this.db
      .prepare(
        'SELECT event_id, session_id, parent_task_id, timestamp_ms, kind, tool_name, args_json, result_hash, exit_code, snapshot_sha, payload_json FROM events ORDER BY rowid ASC',
      )
      .all() as EventRow[];
    if (eventRows.length === 0) return;
    const backfill = this.db.transaction(() => {
      let prev = CHAIN_GENESIS_HASH;
      for (const row of eventRows) {
        const entryHash = chainEntryHashV1(prev, SqliteLedger.chainHashInputFromRow(row));
        this.db
          .prepare('INSERT INTO event_chain (event_id, entry_hash, prev_hash) VALUES (?, ?, ?)')
          .run(row.event_id, entryHash, prev);
        prev = entryHash;
      }
    });
    backfill();
  }

  /**
   * Chain format as the DATABASE currently records it (re-read live so a
   * marker rewritten behind this instance's back is never trusted).
   */
  private currentChainFormat(): 'v1' | 'v2' | 'unknown' {
    const marker = this.readChainFormatMarker();
    if (marker === null || marker === 'v1') return 'v1';
    if (marker === 'v2') return 'v2';
    return 'unknown';
  }

  private static chainHashInputFromRow(row: EventRow): ChainEntry {
    return {
      eventId: row.event_id,
      sessionId: row.session_id,
      parentTaskId: row.parent_task_id ?? undefined,
      timestampMs: row.timestamp_ms,
      kind: row.kind,
      toolName: row.tool_name ?? undefined,
      argsJson: row.args_json ?? undefined,
      resultHash: row.result_hash ?? undefined,
      exitCode: row.exit_code ?? undefined,
      snapshotSha: row.snapshot_sha ?? undefined,
      payloadJson: row.payload_json ?? undefined,
    };
  }

  /** Resolved database file path. */
  get databasePath(): string {
    return this.dbPath;
  }

  /** Resolved workspace root this ledger serves. */
  get root(): string {
    return this.workspaceRoot;
  }

  // --- sessions -------------------------------------------------------------

  beginSession(goal: string, opts?: { parentSessionId?: string; forkedFromNodeId?: NodeId }): SessionRecord {
    if (typeof goal !== 'string') {
      throw new Error(`ledger: beginSession goal must be a string, got ${typeof goal}`);
    }
    // REDACTION AT INGEST: the goal is operator/user-authored free text (a
    // task like "rotate the API key sk-... and update config") and is stored
    // BOTH in the sessions table and the session_start payload; the redacted
    // spelling is used for the row, the payload AND the returned record so
    // every consumer sees one consistent value. Benign goals pass through
    // byte-identically (the redactor's false-positive guard).
    const safeGoal = redactSecrets(goal);
    const insertSessionAndEvent = this.db.transaction(() => {
      const sessionId = newSessionId();
      const startedAtMs = Date.now();
      this.db
        .prepare(
          `INSERT INTO sessions (session_id, goal, status, started_at_ms, ended_at_ms, parent_session_id, forked_from_node_id)
           VALUES (?, ?, 'active', ?, NULL, ?, ?)`,
        )
        .run(sessionId, safeGoal, startedAtMs, opts?.parentSessionId ?? null, opts?.forkedFromNodeId ?? null);
      this.appendEvent({ sessionId, kind: 'session_start', payload: { goal: safeGoal } });
      return sessionId;
    });
    // Atomic: the session row and its session_start audit event are committed
    // together or not at all - a crash can never leave a session without its
    // opening event (or vice versa).
    const sessionId = insertSessionAndEvent();
    const record = this.getSession(sessionId);
    if (!record) {
      throw new Error(`ledger: session row missing after insert: ${sessionId}`);
    }
    return record;
  }

  endSession(sessionId: string, status: SessionStatus): void {
    const existing = this.getSession(sessionId);
    if (!existing) {
      // An unknown id is a caller bug, not a no-op: silently appending a
      // session_end event for a session that does not exist would corrupt the
      // audit trail.
      throw new Error(`ledger: endSession: unknown session ${sessionId}`);
    }
    const endSessionAndEvent = this.db.transaction(() => {
      this.db
        .prepare('UPDATE sessions SET status = ?, ended_at_ms = ? WHERE session_id = ?')
        .run(status, Date.now(), sessionId);
      this.appendEvent({ sessionId, kind: 'session_end', payload: { status } });
    });
    endSessionAndEvent();
  }

  /** Re-labels a session (rewind/fork) without touching `ended_at_ms`. */
  setSessionStatus(sessionId: string, status: SessionStatus): void {
    this.db.prepare('UPDATE sessions SET status = ? WHERE session_id = ?').run(status, sessionId);
  }

  getSession(sessionId: string): SessionRecord | null {
    const row = this.db.prepare('SELECT * FROM sessions WHERE session_id = ?').get(sessionId) as SessionRow | undefined;
    return row ? SqliteLedger.sessionFromRow(row) : null;
  }

  listSessions(): SessionRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM sessions ORDER BY started_at_ms DESC, rowid DESC')
      .all() as SessionRow[];
    return rows.map((row) => SqliteLedger.sessionFromRow(row));
  }

  // --- events ---------------------------------------------------------------

  /**
   * Key-continuity check for a KEYED append onto an EXISTING chain: the
   * instance's HMAC key must verify the current chain HEAD link before any
   * row is written. Without it, wrong key material (a mistyped explicit
   * option or env var, a swapped keyfile, a rotation that lost the original)
   * would happily APPEND links under the wrong key — permanently poisoning
   * the audit trail into a mixed-key chain that NO key can ever verify again,
   * even though the pre-existing links already prove the key is wrong. The
   * refusal happens before any write, so the ledger stays exactly as it was
   * (still verifiable, still appendable with the right key).
   *
   * Fail-closed note: a head link whose recomputation mismatches can be
   * EITHER a wrong key or a tampered head row — both refuse the append; the
   * on-demand `verify()` remains the tool that names which links mismatch.
   */
  private assertKeyVerifiesChainHead(): void {
    const head = this.db
      .prepare('SELECT seq, event_id, entry_hash, prev_hash FROM event_chain ORDER BY seq DESC LIMIT 1')
      .get() as EventChainRow | undefined;
    if (head === undefined) return; // fresh keyed chain: any material becomes the genesis key
    const row = this.db
      .prepare(
        'SELECT event_id, session_id, parent_task_id, timestamp_ms, kind, tool_name, args_json, result_hash, exit_code, snapshot_sha, payload_json FROM events WHERE event_id = ?',
      )
      .get(head.event_id) as EventRow | undefined;
    if (row === undefined) {
      throw new Error(
        `ledger: append denied: the chain head (seq ${head.seq}, event ${head.event_id}) has no event row ` +
          'to verify the HMAC key against — the audit tables are inconsistent',
      );
    }
    const recomputed = chainEntryHashV2(this.hmacKey!, head.prev_hash, SqliteLedger.chainHashInputFromRow(row));
    if (recomputed !== head.entry_hash) {
      throw new Error(
        `ledger: append denied: the HMAC key does not verify the existing chain head (seq ${head.seq}) — ` +
          'wrong key material (or a tampered head link); nothing was written. ' +
          'Verify the ledger unkeyed or reopen it with the correct key.',
      );
    }
  }

  /**
   * Appends the event row AND its hash-chain link in one transaction: a crash
   * or a failing chain write rolls both back, so the audit trail can never
   * contain an unchained (unverifiable) event. The link is an HMAC-SHA256
   * (v2) when this instance carries key material, the legacy sha256 (v1)
   * otherwise - and appending to a keyed (v2) ledger without the key fails
   * closed instead of ever writing a link under the wrong format.
   */
  appendEvent(input: EventInput): AetherEvent {
    const format = this.currentChainFormat();
    if (this.hmacKey !== undefined) {
      if (format !== 'v2') {
        throw new Error(
          `ledger: append denied: this keyed (v2) ledger instance sees chain format ${format} ` +
            '(the chain-format marker was tampered with)',
        );
      }
      // Wrong-key append poisoning guard: refuse BEFORE any row is written
      // when the key does not verify the chain head (mixed-key chains are
      // unrecoverable; see assertKeyVerifiesChainHead).
      this.assertKeyVerifiesChainHead();
    } else if (format === 'v2') {
      throw new Error(
        'ledger: append denied: this ledger uses the keyed v2 chain format and no HMAC key is available ' +
          `(provide hmacKey, ${AETHER_LEDGER_HMAC_KEY_ENV} or a ${LEDGER_KEYFILE_NAME} file)`,
      );
    } else if (format === 'unknown') {
      throw new Error(
        `ledger: append denied: unknown chain format marker ${JSON.stringify(this.readChainFormatMarker())}`,
      );
    }
    const eventId = newEventId();
    const timestampMs = Date.now();
    // REDACTION AT INGEST — the ledger's own choke point: EVERY payload,
    // whatever its origin (kernel tool events, session goals, hook
    // verification objects, governed-evolution or skill-mutation events from
    // other layers), is redacted BEFORE `serializePayload` and thus before the
    // chain-entry hash is computed over the canonicalized event bytes — the
    // chain verifies over the redacted content, and the events table (and its
    // WAL) never store the secret. String payloads and every string value of
    // object payloads are covered; benign payloads are byte-identical.
    const payloadJson = serializePayload(redactTreeSecrets(input.payload) as EventInput['payload']);
    const event: AetherEvent = {
      eventId,
      sessionId: input.sessionId,
      parentTaskId: input.parentTaskId ?? undefined,
      timestampMs,
      kind: input.kind,
      toolName: input.toolName ?? undefined,
      argsJson: input.argsJson ?? undefined,
      resultHash: input.resultHash ?? undefined,
      exitCode: input.exitCode ?? undefined,
      snapshotSha: input.snapshotSha ?? undefined,
      payloadJson,
    };
    const appendEventAndChain = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO events (event_id, session_id, parent_task_id, timestamp_ms, kind, tool_name, args_json, result_hash, exit_code, snapshot_sha, payload_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          eventId,
          input.sessionId,
          input.parentTaskId ?? null,
          timestampMs,
          input.kind,
          input.toolName ?? null,
          input.argsJson ?? null,
          input.resultHash ?? null,
          input.exitCode ?? null,
          input.snapshotSha ?? null,
          payloadJson ?? null,
        );
      const last = this.db
        .prepare('SELECT entry_hash FROM event_chain ORDER BY seq DESC LIMIT 1')
        .get() as { entry_hash: string } | undefined;
      const prevHash = last?.entry_hash ?? CHAIN_GENESIS_HASH;
      const entryHash =
        this.hmacKey !== undefined
          ? chainEntryHashV2(this.hmacKey, prevHash, event)
          : chainEntryHashV1(prevHash, event);
      this.db
        .prepare('INSERT INTO event_chain (event_id, entry_hash, prev_hash) VALUES (?, ?, ?)')
        .run(eventId, entryHash, prevHash);
    });
    appendEventAndChain();
    return event;
  }

  listEvents(
    filter?: { sessionId?: string; kinds?: EventKind[]; sinceMs?: number; limit?: number },
  ): AetherEvent[] {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter?.sessionId !== undefined) {
      clauses.push('session_id = ?');
      params.push(filter.sessionId);
    }
    if (filter?.kinds !== undefined && filter.kinds.length > 0) {
      clauses.push(`kind IN (${filter.kinds.map(() => '?').join(', ')})`);
      params.push(...filter.kinds);
    }
    if (filter?.sinceMs !== undefined) {
      clauses.push('timestamp_ms >= ?');
      params.push(filter.sinceMs);
    }
    if (filter?.limit !== undefined) {
      if (
        typeof filter.limit !== 'number' ||
        !Number.isInteger(filter.limit) ||
        filter.limit <= 0
      ) {
        throw new Error(
          `ledger: listEvents limit must be a positive integer, got ${String(filter.limit)}`,
        );
      }
    }
    const where = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
    const limitSql = filter?.limit !== undefined ? ` LIMIT ${filter.limit}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM events${where} ORDER BY timestamp_ms ASC, rowid ASC${limitSql}`)
      .all(...params) as EventRow[];
    return rows.map((row) => SqliteLedger.eventFromRow(row));
  }

  // --- provenance ------------------------------------------------------------

  upsertProvenanceNode(node: ProvenanceNodeRecord): void {
    // Same at-rest posture as the event chain: the `what` narrative and the
    // which/how/why/when JSON columns are persisted verbatim into the db —
    // credential material that rode along a tool result would otherwise sit
    // unredacted OUTSIDE the hashed chain the ingest redactor covers. The
    // narrative strings and the whole JSON trees are redacted before the
    // INSERT, deterministically (INSERT OR REPLACE idempotence preserved).
    this.db
      .prepare(
        `INSERT OR REPLACE INTO provenance_nodes
           (node_id, session_id, step_label, step_index, parent_node_id, what, which_json, how_json, why_json, when_json, status, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        node.nodeId,
        node.sessionId,
        node.stepLabel,
        node.stepIndex,
        node.parentNodeId ?? null,
        redactSecrets(node.what),
        serializeObject(redactTreeSecrets(node.which)),
        serializeObject(redactTreeSecrets(node.how)),
        serializeObject(redactTreeSecrets(node.why)),
        serializeObject(redactTreeSecrets(node.when)),
        node.status,
        node.createdAtMs,
      );
  }

  listProvenanceNodes(sessionId: string): ProvenanceNodeRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM provenance_nodes WHERE session_id = ? ORDER BY step_index ASC')
      .all(sessionId) as ProvenanceRow[];
    return rows.map((row) => SqliteLedger.nodeFromRow(row));
  }

  /**
   * Resolves `nodeRef` (a step label such as `step_02`, or a full node id
   * such as `sess_x#step_02` — always constrained to `sessionId`) and marks
   * every node of the session with a strictly greater step index as
   * `reverted`. Returns the affected node ids ordered by step index. Throws
   * when `nodeRef` resolves to no node OF THIS SESSION, so a rewind can never
   * silently report success while leaving downstream nodes marked
   * `committed` (UI drift).
   */
  markReverted(sessionId: string, nodeRef: string): NodeId[] {
    const target = this.resolveProvenanceNode(sessionId, nodeRef);
    if (!target) {
      throw new Error(
        `markReverted: unknown provenance node "${nodeRef}" in session ${sessionId}`,
      );
    }
    // Atomic read-then-update: no interleaved writer can change the reverted
    // set between the SELECT and the UPDATE.
    const revertDownstream = this.db.transaction(() => {
      const rows = this.db
        .prepare(
          'SELECT node_id FROM provenance_nodes WHERE session_id = ? AND step_index > ? AND status != ? ORDER BY step_index ASC',
        )
        .all(sessionId, target.stepIndex, 'reverted') as { node_id: string }[];
      const reverted = rows.map((row) => row.node_id);
      if (reverted.length > 0) {
        this.db
          .prepare(
            'UPDATE provenance_nodes SET status = ? WHERE session_id = ? AND step_index > ? AND status != ?',
          )
          .run('reverted', sessionId, target.stepIndex, 'reverted');
      }
      return reverted;
    });
    return revertDownstream();
  }

  /** Resolves a node ref STRICTLY within `sessionId`: full node id or bare step label. */
  private resolveProvenanceNode(sessionId: string, nodeRef: string): ProvenanceNodeRecord | null {
    const row = nodeRef.includes('#')
      ? (this.db
          .prepare('SELECT * FROM provenance_nodes WHERE node_id = ? AND session_id = ?')
          .get(nodeRef, sessionId) as ProvenanceRow | undefined)
      : (this.db
          .prepare('SELECT * FROM provenance_nodes WHERE session_id = ? AND step_label = ?')
          .get(sessionId, nodeRef) as ProvenanceRow | undefined);
    return row ? SqliteLedger.nodeFromRow(row) : null;
  }

  /** Next step label for a session, e.g. `step_04` for a session with three nodes. */
  nextStepLabel(sessionId: string): string {
    const row = this.db
      .prepare('SELECT MAX(step_index) AS maxIndex FROM provenance_nodes WHERE session_id = ?')
      .get(sessionId) as { maxIndex: number | null } | undefined;
    const next = (row?.maxIndex ?? 0) + 1;
    return `step_${String(next).padStart(2, '0')}`;
  }

  // --- snapshots -------------------------------------------------------------

  recordSnapshot(record: { sha: string; label: string; sessionId?: string; filesChanged: number }): void {
    // REDACTION AT INGEST (mirror column): the label is caller-supplied text
    // stored outside the events table too — the snapshots row gets the same
    // redacted spelling the (already-redacted) event payload will carry.
    const safeLabel = redactSecrets(record.label);
    this.db
      .prepare(
        'INSERT OR REPLACE INTO snapshots (snapshot_sha, created_ms, session_id, label, files_changed) VALUES (?, ?, ?, ?, ?)',
      )
      .run(record.sha, Date.now(), record.sessionId ?? null, safeLabel, record.filesChanged);
  }

  listSnapshots(limit?: number): SnapshotRecord[] {
    if (
      limit !== undefined &&
      (typeof limit !== 'number' || !Number.isInteger(limit) || limit <= 0)
    ) {
      // Consistent with listEvents: a negative/zero/fractional limit is a
      // caller bug, not a silent `LIMIT -1` (unlimited) or a raw SQLite
      // datatype error.
      throw new Error(
        `ledger: listSnapshots limit must be a positive integer, got ${String(limit)}`,
      );
    }
    const base = 'SELECT * FROM snapshots ORDER BY created_ms DESC, rowid DESC';
    const rows = (
      limit !== undefined
        ? this.db.prepare(`${base} LIMIT ?`).all(limit)
        : this.db.prepare(base).all()
    ) as SnapshotRow[];
    return rows.map((row) => ({
      sha: row.snapshot_sha,
      createdMs: row.created_ms,
      sessionId: row.session_id ?? undefined,
      label: row.label,
      filesChanged: row.files_changed,
    }));
  }

  // --- skill mutations ---------------------------------------------------------

  recordSkillMutation(mutation: SkillMutation): void {
    // Atomic: the skill_mutations row and its skill_mutation audit event are
    // committed together. The event keeps the append-only trail consistent
    // with sessions (session_start/session_end), snapshots and candidates -
    // durable-mechanism changes are first-class audited facts.
    const recordMutationAndEvent = this.db.transaction(() => {
      this.db
        .prepare('INSERT INTO skill_mutations (created_ms, source, path, summary) VALUES (?, ?, ?, ?)')
        .run(mutation.createdMs, mutation.source, mutation.path, redactSecrets(mutation.summary));
      this.appendEvent({
        sessionId: SKILL_SESSION,
        kind: 'skill_mutation',
        payload: {
          source: mutation.source,
          path: mutation.path,
          summary: truncateForEvent(mutation.summary),
        },
      });
    });
    recordMutationAndEvent();
  }

  listSkillMutations(): SkillMutation[] {
    const rows = this.db.prepare('SELECT * FROM skill_mutations ORDER BY id ASC').all() as SkillMutationRow[];
    return rows.map((row) => ({
      createdMs: row.created_ms,
      source: row.source,
      path: row.path,
      summary: row.summary,
    }));
  }

  // --- governed self-evolution registry -----------------------------------------

  recordCandidate(input: CandidateInput): EvolutionCandidateRecord {
    const candidateId = `cand_${randomId('evo')}`;
    // Atomic: the registry row and its `evolution` audit event commit together.
    const insertCandidateAndEvent = this.db.transaction(() => {
      const createdMs = Date.now();
      // Candidate payloads are model-authored JSON persisted into a dedicated
      // column OUTSIDE the event chain — same at-rest redaction posture.
      const payloadJson = serializeObject(redactTreeSecrets(input.payload));
      this.db
        .prepare(
          `INSERT INTO evolution_candidates
             (candidate_id, target, key, version, status, payload_json, evaluation_json, previous_version, created_ms, decided_ms)
           VALUES (?, ?, ?, ?, 'proposed', ?, NULL, ?, ?, NULL)`,
        )
        .run(candidateId, input.target, input.key, input.version, payloadJson, input.previousVersion ?? null, createdMs);
      this.appendEvent({
        sessionId: EVOLUTION_SESSION,
        kind: 'evolution',
        payload: {
          phase: 'proposed',
          candidateId,
          target: input.target,
          key: input.key,
          version: input.version,
        },
      });
    });
    insertCandidateAndEvent();
    const record = this.getCandidate(candidateId);
    if (!record) throw new Error(`ledger: candidate row missing after insert: ${candidateId}`);
    return record;
  }

  listCandidates(target?: EvolutionTarget): EvolutionCandidateRecord[] {
    const rows = (
      target === undefined
        ? this.db.prepare('SELECT * FROM evolution_candidates ORDER BY created_ms DESC, rowid DESC').all()
        : this.db
            .prepare('SELECT * FROM evolution_candidates WHERE target = ? ORDER BY created_ms DESC, rowid DESC')
            .all(target)
    ) as CandidateRow[];
    return rows.map((row) => SqliteLedger.candidateFromRow(row));
  }

  getCandidate(candidateId: string): EvolutionCandidateRecord | null {
    const row = this.db
      .prepare('SELECT * FROM evolution_candidates WHERE candidate_id = ?')
      .get(candidateId) as CandidateRow | undefined;
    return row ? SqliteLedger.candidateFromRow(row) : null;
  }

  getActiveCandidate(target: EvolutionTarget, key: string): EvolutionCandidateRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM evolution_candidates
         WHERE target = ? AND key = ? AND status = 'promoted'
         ORDER BY version DESC LIMIT 1`,
      )
      .get(target, key) as CandidateRow | undefined;
    return row ? SqliteLedger.candidateFromRow(row) : null;
  }

  /**
   * Legal lifecycle transitions: proposed -> evaluating -> {promoted |
   * rejected}, plus promoted -> reverted (auto-revert). Any other transition
   * throws — a broken evolution loop must never silently corrupt the
   * registry. Every transition appends an `evolution` audit event.
   */
  setCandidateStatus(
    candidateId: string,
    status: CandidateStatus,
    evaluation?: CandidateEvaluation,
  ): EvolutionCandidateRecord {
    const current = this.getCandidate(candidateId);
    if (!current) throw new Error(`setCandidateStatus: unknown candidate ${candidateId}`);
    const legal: Record<CandidateStatus, CandidateStatus[]> = {
      proposed: ['evaluating', 'rejected'],
      evaluating: ['promoted', 'rejected'],
      promoted: ['reverted'],
      rejected: [],
      reverted: [],
    };
    if (!legal[current.status].includes(status)) {
      throw new Error(
        `setCandidateStatus: illegal transition ${current.status} -> ${status} for candidate ${candidateId}`,
      );
    }
    // Atomic: the status transition, the evaluation payload and the audit
    // event commit together - an interrupted transition can never leave the
    // registry and the audit trail disagreeing.
    const transitionAndEvent = this.db.transaction(() => {
      this.db
        .prepare(
          'UPDATE evolution_candidates SET status = ?, evaluation_json = COALESCE(?, evaluation_json), decided_ms = ? WHERE candidate_id = ?',
        )
        .run(
          status,
          evaluation === undefined ? null : serializeObject(redactTreeSecrets(evaluation)),
          Date.now(),
          candidateId,
        );
      this.appendEvent({
        sessionId: EVOLUTION_SESSION,
        kind: 'evolution',
        payload: {
          phase: status,
          candidateId,
          target: current.target,
          key: current.key,
          version: current.version,
          ...(evaluation !== undefined
            ? { verdict: evaluation.verdict, replay: evaluation.replay, regressionRatio: evaluation.regressionRatio }
            : {}),
        },
      });
    });
    transitionAndEvent();
    const updated = this.getCandidate(candidateId);
    if (!updated) throw new Error(`setCandidateStatus: candidate row missing after update: ${candidateId}`);
    return updated;
  }

  nextCandidateVersion(target: EvolutionTarget, key: string): number {
    const row = this.db
      .prepare('SELECT MAX(version) AS maxVersion FROM evolution_candidates WHERE target = ? AND key = ?')
      .get(target, key) as { maxVersion: number | null } | undefined;
    return (row?.maxVersion ?? 0) + 1;
  }

  // --- stats -------------------------------------------------------------------

  /** Total number of appended events. */
  countEvents(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS total FROM events').get() as { total: number };
    return row.total;
  }

  /** Total number of sessions. */
  countSessions(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS total FROM sessions').get() as { total: number };
    return row.total;
  }

  /**
   * On-demand tamper-evidence verification of the whole audit trail:
   *
   * 1. SQLite page-level corruption (`PRAGMA quick_check`).
   * 2. The chain-format marker: garbage, deleted-on-a-keyed-instance or
   *    v2-without-a-key states fail closed before any hashing.
   * 3. Every event row is covered by exactly one hash-chain link (count and
   *    positional pairing, both directions - verified STREAMING, with two
   *    `.iterate()` cursors in append order, so memory stays O(1) no matter
   *    how long the ledger lived).
   * 4. Every chain link's stored `entry_hash` equals the hash recomputed
   *    from the CURRENT event row content - any rewritten field is caught
   *    (v1: sha256 over the NUL-joined form; v2: HMAC-SHA256 over the
   *    length-prefixed canonical form with this instance's key).
   * 5. Chain links form an unbroken sequence: genesis predecessor, strictly
   *    increasing seq, stored `prev_hash` equal to the previous stored entry.
   * 6. The `sqlite_sequence` anchor proves chain rows were never removed —
   *    tail truncation OR a full wipe (an empty chain next to a nonzero
   *    high-water mark was never a healthy state).
   *
   * Deterministic (no wall clock, no randomness). NEVER throws: an unusable
   * connection (closed, corrupted beyond SQLite's repair) fails closed as a
   * report with `ok: false` and a precise error. Error output is capped.
   */
  verify(): LedgerIntegrityReport {
    const errors: string[] = [];
    const addError = (message: string): void => {
      if (errors.length < VERIFY_MAX_ERRORS) errors.push(message);
    };
    if (this.closed) {
      return {
        ok: false,
        eventCount: -1,
        chainLength: -1,
        headHash: null,
        errors: ['ledger is closed (connection released)'],
        // Honest additive default: the marker is unreadable while closed.
        chainFormat: 'unknown',
      };
    }
    try {
      const quickCheck = this.db.pragma('quick_check') as Array<Record<string, unknown>>;
      for (const row of quickCheck) {
        const value = Object.values(row)[0];
        if (typeof value === 'string' && value !== 'ok') {
          addError(`sqlite quick_check: ${value}`);
        }
      }

      // --- chain-format gate (fail closed before hashing anything) ---------
      const format = this.currentChainFormat();
      const rawMarker = this.readChainFormatMarker();
      const countRow = (table: string): number =>
        (this.db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get() as { total: number }).total;
      const eventCount = countRow('events');
      const chainLength = countRow('event_chain');
      if (format === 'unknown') {
        addError(
          `chain format marker is invalid: ${JSON.stringify(rawMarker)} (expected "v1" or "v2")`,
        );
      } else if (format === 'v2' && this.hmacKey === undefined) {
        addError(
          'chain format is v2 (keyed HMAC-SHA256) but no HMAC key is available: ' +
            `provide hmacKey, ${AETHER_LEDGER_HMAC_KEY_ENV} or a ${LEDGER_KEYFILE_NAME} file ` +
            '(verification fails closed without the key)',
        );
      } else if (format === 'v1' && this.hmacKey !== undefined) {
        addError(
          'chain format marker is v1 but this ledger instance is keyed (v2): ' +
            'the format marker was tampered with',
        );
      }
      if (errors.length > 0) {
        // The format gate is a hard precondition: with an unusable format
        // state, any hash comparison would be meaningless noise.
        return {
          ok: false,
          eventCount,
          chainLength,
          headHash: null,
          errors,
          chainFormat: format,
        };
      }

      if (eventCount !== chainLength) {
        addError(
          `event/chain count mismatch: ${eventCount} events vs ${chainLength} chain rows`,
        );
      }

      // --- streaming lockstep walk over both cursors -----------------------
      // Events are inserted in the same transaction as their chain link, so
      // a healthy ledger pairs the i-th event row (rowid order) with the i-th
      // chain link (seq order). Walking both cursors in lockstep keeps every
      // check of the materializing verifier while holding at most ONE row of
      // each at a time.
      const chainCursor = this.db
        .prepare('SELECT seq, event_id, entry_hash, prev_hash FROM event_chain ORDER BY seq ASC')
        .iterate()[Symbol.iterator]();
      const eventCursor = this.db
        .prepare(
          'SELECT event_id, session_id, parent_task_id, timestamp_ms, kind, tool_name, args_json, result_hash, exit_code, snapshot_sha, payload_json FROM events ORDER BY rowid ASC',
        )
        .iterate()[Symbol.iterator]();
      // Error-path-only lookup: distinguishes a missing event row from an
      // order divergence without ever materializing the event set.
      const eventExists = this.db.prepare('SELECT event_id FROM events WHERE event_id = ?');

      let previous: { seq: number; entry_hash: string } | undefined;
      let headHash: string | null = null;
      try {
        // eslint-disable-next-line no-constant-condition
        while (true) {
          const linkNext = chainCursor.next();
          if (linkNext.done) break;
          const link = linkNext.value as EventChainRow;
          if (link.seq !== (previous === undefined ? 1 : previous.seq + 1)) {
            addError(
              `chain sequence gap: expected ${previous === undefined ? 1 : previous.seq + 1}, found seq ${link.seq} (event ${link.event_id})`,
            );
          }
          const expectedPrev = previous === undefined ? CHAIN_GENESIS_HASH : previous.entry_hash;
          if (link.prev_hash !== expectedPrev) {
            addError(
              `chain link broken at seq ${link.seq} (event ${link.event_id}): prev_hash mismatch`,
            );
          }
          const paired = eventCursor.next();
          if (paired.done) {
            // Fewer events than links: the count-mismatch error above already
            // names it; nothing more to compare for this link.
          } else {
            const row = paired.value as EventRow;
            if (row.event_id !== link.event_id) {
              if (eventExists.get(link.event_id) === undefined) {
                addError(`chain references missing event ${link.event_id} (seq ${link.seq})`);
              } else {
                addError(
                  `event/chain order divergence at seq ${link.seq}: link for ${link.event_id} pairs with event ${row.event_id}`,
                );
              }
            } else {
              const recomputed =
                this.hmacKey !== undefined
                  ? chainEntryHashV2(this.hmacKey, expectedPrev, SqliteLedger.chainHashInputFromRow(row))
                  : chainEntryHashV1(expectedPrev, SqliteLedger.chainHashInputFromRow(row));
              if (recomputed !== link.entry_hash) {
                addError(
                  `hash mismatch at seq ${link.seq} (event ${link.event_id}): stored ${link.entry_hash.slice(0, 12)}…, recomputed ${recomputed.slice(0, 12)}…`,
                );
              }
            }
          }
          previous = link;
          headHash = link.entry_hash;
        }
        // Leftover events (chain shorter than events): every remaining event
        // has no chain row.
        // eslint-disable-next-line no-constant-condition
        while (true) {
          const leftover = eventCursor.next();
          if (leftover.done) break;
          addError(`event ${(leftover.value as EventRow).event_id} has no chain row`);
        }
      } finally {
        // Release both cursors even on a mid-walk failure: an open iterator
        // keeps the connection busy for every later write on this ledger.
        chainCursor.return?.();
        eventCursor.return?.();
      }

      // 6. The sqlite_sequence anchor proves chain rows were NEVER removed —
      //    including a full wipe: healthy chains never delete rows, so the
      //    AUTOINCREMENT high-water mark always equals the row count. An
      //    anchor above the row count (even when the count is zero) is proof
      //    that committed audit rows were deleted behind the triggers' back.
      const anchor = this.db
        .prepare("SELECT seq FROM sqlite_sequence WHERE name = 'event_chain'")
        .get() as { seq: number } | undefined;
      if (anchor !== undefined && anchor.seq > chainLength) {
        addError(
          `chain rows were removed: sequence anchor ${anchor.seq} > ${chainLength} chain rows ` +
            '(tail truncation or wipe)',
        );
      }
      return {
        ok: errors.length === 0,
        eventCount,
        chainLength,
        headHash,
        errors,
        chainFormat: format,
      };
    } catch (error) {
      addError(`ledger is not verifiable: ${errorMessage(error)}`);
      return {
        ok: false,
        eventCount: -1,
        chainLength: -1,
        headHash: null,
        errors,
        // Best-effort honesty: report the marker when it is still readable,
        // 'unknown' when even that query fails.
        chainFormat: this.safeChainFormat(),
      };
    }
  }

  /** Closes the underlying connection and checkpoints the WAL. Idempotent. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  // --- row mapping --------------------------------------------------------------

  private static sessionFromRow(row: SessionRow): SessionRecord {
    return {
      sessionId: row.session_id,
      goal: row.goal,
      status: row.status as SessionStatus,
      startedAtMs: row.started_at_ms,
      endedAtMs: row.ended_at_ms ?? undefined,
      parentSessionId: row.parent_session_id ?? undefined,
      forkedFromNodeId: row.forked_from_node_id ?? undefined,
    };
  }

  private static eventFromRow(row: EventRow): AetherEvent {
    return {
      eventId: row.event_id,
      sessionId: row.session_id,
      parentTaskId: row.parent_task_id ?? undefined,
      timestampMs: row.timestamp_ms,
      kind: row.kind as AetherEvent['kind'],
      toolName: row.tool_name ?? undefined,
      argsJson: row.args_json ?? undefined,
      resultHash: row.result_hash ?? undefined,
      exitCode: row.exit_code ?? undefined,
      snapshotSha: row.snapshot_sha ?? undefined,
      payloadJson: row.payload_json ?? undefined,
    };
  }

  private static nodeFromRow(row: ProvenanceRow): ProvenanceNodeRecord {
    return {
      nodeId: row.node_id,
      sessionId: row.session_id,
      stepLabel: row.step_label,
      stepIndex: row.step_index,
      parentNodeId: row.parent_node_id ?? undefined,
      what: row.what,
      which: parseJsonColumn<ProvenanceNodeRecord['which']>(row.which_json, { tool: 'unknown' }, `provenance_nodes.which_json[${row.node_id}]`),
      how: parseJsonColumn<ProvenanceNodeRecord['how']>(row.how_json, { diff: '', exitCode: -1 }, `provenance_nodes.how_json[${row.node_id}]`),
      why: parseJsonColumn<ProvenanceNodeRecord['why']>(row.why_json, {}, `provenance_nodes.why_json[${row.node_id}]`),
      when: parseJsonColumn<ProvenanceNodeRecord['when']>(row.when_json, { began: '' }, `provenance_nodes.when_json[${row.node_id}]`),
      status: row.status as ProvenanceNodeRecord['status'],
      createdAtMs: row.created_at_ms,
    };
  }

  private static candidateFromRow(row: CandidateRow): EvolutionCandidateRecord {
    return {
      candidateId: row.candidate_id,
      target: row.target as EvolutionTarget,
      key: row.key,
      version: row.version,
      status: row.status as CandidateStatus,
      payloadJson: row.payload_json,
      evaluation:
        row.evaluation_json === null
          ? undefined
          : parseJsonColumn<CandidateEvaluation>(
              row.evaluation_json,
              { verdict: 'fail', checks: [], replay: { fixtures: 0, passed: 0, elapsedMs: 0 }, tokenDelta: 0, regressionRatio: 0 },
              `evolution_candidates.evaluation_json[${row.candidate_id}]`,
            ),
      previousVersion: row.previous_version ?? undefined,
      createdMs: row.created_ms,
      decidedMs: row.decided_ms ?? undefined,
    };
  }
}

/** Event payload truncation for audit events that embed caller text. */
function truncateForEvent(text: string): string {
  return text.length > 2000 ? `${text.slice(0, 2000)}… [truncated ${text.length - 2000} chars]` : text;
}

/**
 * Pseudo-session id under which registry audit events are recorded: candidate
 * lifecycle events are runtime-governance, not task, history — they belong to
 * no user session, but they still land in the same append-only audit trail.
 */
const EVOLUTION_SESSION = 'aether:evolution';

/**
 * Pseudo-session id for durable skill-mechanism audit events (same rationale
 * as {@link EVOLUTION_SESSION}: governance facts, not task history).
 */
const SKILL_SESSION = 'aether:skills';
