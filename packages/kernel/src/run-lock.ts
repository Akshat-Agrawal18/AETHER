/**
 * AETHER kernel — cross-process run lock.
 *
 * Serializes mutating engine operations (run / rewind / fork) on ONE workspace
 * across process boundaries. The studio's in-process single-flight lock only
 * guards one Node process; two CLI invocations (or a CLI plus the studio) boot
 * separate runtimes on the same workspace, where SQLite WAL serializes ledger
 * writes but snapshot/provenance ordering across processes is unguarded.
 * This lock closes that hole.
 *
 * Design (no native deps, crash-safe):
 *   - `<aetherDir>/run.lock` is published ATOMICALLY: the complete JSON
 *     content is written to a unique temp file and then `link()`ed onto the
 *     lock path (`link` fails with EEXIST exactly when a contender already
 *     holds it). A contender can therefore only ever observe the lock file
 *     ABSENT or COMPLETE — never a torn 0-byte/partial lock that a
 *     mid-write crash of a legacy writer would leave behind.
 *   - A live foreign holder blocks the acquire; the caller reports the
 *     holder pid honestly. LIVENESS EVIDENCE (strongest first, all best-effort):
 *     + Linux `/proc/<pid>/stat` state `Z`/`X` — the holder is DEAD though
 *       still unreaped: `kill(pid,0)` succeeds on a zombie, so pid-liveness
 *       alone would block the workspace until somebody reaped it. /proc
 *       state evidence removes that reap dependency entirely: the zombie is
 *       provably dead and the steal proceeds without waiting for anyone.
 *     + The holder's process START TICKS (stat field 22, recorded at publish
 *       as the additive `startTicks` lock field): a live pid whose start
 *       ticks differ from the recorded ones is a REUSED pid — the recorded
 *       holder is gone and the lock is stale even though the pid is alive.
 *     + Absent, unreadable or unparsable /proc evidence (non-Linux, hidden
 *       procfs) degrades to EXACTLY the historical `kill(pid,0)` semantics,
 *       including the EPERM-counts-as-alive rule — no new failure mode on
 *       platforms without the evidence.
 *   - A dead holder (crashed CLI / studio) is stolen ATOMICALLY: contenders
 *     `rename()` the stale lock to a unique morgue name; exactly one rename
 *     wins, the losers observe ENOENT and retry the create. The winner
 *     re-reads the morgue before deleting it: if the lock was REPLACED by a
 *     live holder between the liveness probe and the rename (a TOCTOU steal
 *     of a live lock), the morgue is renamed back and the steal is treated
 *     as lost. No stolen lock is ever unlinked in place.
 *   - A corrupt/unreadable lock (torn writer, crash of a non-atomic legacy
 *     implementation, or tampering) is only stolen once it is older than
 *     `max(staleMs, CORRUPT_LOCK_MIN_GRACE_MS)` — a fresh corrupt lock is
 *     REPORTED, never stolen, so a live holder mid-publish can never be
 *     stolen from under itself. Corrupt content includes: a NON-POSITIVE
 *     pid (`kill(0,0)` probes our own process group and always "succeeds"),
 *     a pid beyond the kernel's representable int32 pid space (no supported
 *     platform assigns one, and `kill()` cannot even express it — Node
 *     throws a non-errno TypeError before the syscall, which must never
 *     count as liveness evidence), a NON-REGULAR lock file (a FIFO planted
 *     at the kernel-owned lock path would block a plain read forever — the
 *     same kernel-hang class the file tools refuse), an oversized lock file
 *     (reads are capped; a hostile or runaway writer cannot OOM the
 *     reader), or a lock path that is itself a SYMLINK (never followed: the
 *     path is kernel-owned and a planted link is tampering). All of these
 *     flow through the same grace window instead of blocking the workspace
 *     forever.
 *   - Same-process reentrancy is refcounted and keyed by the REAL path of
 *     the aether dir: a second acquire in the same process (e.g. the studio
 *     wrapping run + audit, or the same workspace reached through a symlinked
 *     path spelling) never deadlocks or self-steals itself.
 *   - A lockfile carrying OUR pid without an in-process record means pid
 *     reuse after a crash — treated as stale and stolen.
 *   - `release()` only unlinks the lock file when it still carries OUR pid —
 *     a file replaced by a foreign holder (recovery raced with our release)
 *     is never deleted by us.
 *
 * Leftover `.stale-*` morgue files (a failed best-effort cleanup) and
 * `.new-*` temp files never block anything: only `run.lock` is ever probed.
 *
 * Callers MUST release the lock in a `finally` block; a forgotten release is
 * recovered by the dead-pid steal on the next acquire in another process.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import { readProtectedFile } from './tools';
import type { FileIdentity } from './tools';
import { AETHER_LOCK_CORRUPT, AETHER_LOCK_HELD, AETHER_LOCK_STALE } from './errors';

/**
 * Result of an acquire attempt. `release()` is safe to call when not held.
 *
 * `code` (additive, present only when `held` is `false`) names WHY the
 * acquire failed, so enterprise consumers can branch without scraping the
 * handle fields: `AETHER_LOCK_HELD` - a live foreign holder holds the lock
 * (`holderPid` names it); `AETHER_LOCK_CORRUPT` - the lock path carries
 * unreadable/corrupt content still inside its grace window; `AETHER_LOCK_STALE`
 * - the steal budget was exhausted by pathological churn with no live holder.
 */
export interface RunLockHandle {
  /** `true` when this process holds the lock after the call. */
  readonly held: boolean;
  /** Pid of the live foreign holder when `held` is `false`. */
  readonly holderPid?: number;
  /** Stable `AETHER_LOCK_*` failure code; present only when `held` is `false`. */
  readonly code?: string;
  /** Absolute path of the lock file (never inside the ledger). */
  readonly lockPath: string;
  /** Releases the lock (idempotent, reentrant-aware; no-op when not held). */
  release(): void;
}

/** Options for `acquireRunLock()`. */
export interface RunLockOptions {
  /**
   * How long to keep polling when a live foreign holder exists. Default `0`
   * (fail fast — the CLI and the studio both surface a clean conflict).
   */
  waitTimeoutMs?: number;
  /** Poll interval while waiting. Default `100` ms, clamped to `[1, 1000]`. */
  pollMs?: number;
  /**
   * Grace period during which a lock created by a foreign pid that cannot be
   * probed (e.g. permission errors) is still considered fresh. Default 0 —
   * an unprobeable holder is reported, not stolen.
   */
  staleMs?: number;
}

/** Maximum steal rounds before giving up (guards against pathological churn). */
const MAX_STEAL_ROUNDS = 8;

/**
 * Maximum lock-file bytes ever read. A legitimate lock record is ~100 bytes;
 * the generous cap only exists so a hostile or runaway-torn lock file can
 * never be read (or JSON-parsed) unbounded into memory.
 */
const LOCK_FILE_MAX_BYTES = 4096;

/**
 * Largest pid the lock reader accepts: the int32 pid space is the widest any
 * supported platform assigns, and the widest `kill()` can express at all.
 * A recorded pid above it is corrupt content — Node's kill validation throws
 * a NON-errno TypeError before the syscall, which the old `code !== 'ESRCH'`
 * rule misread as "alive", blocking the workspace forever.
 */
const PID_PROBE_MAX = 2_147_483_647;

/**
 * Minimum age before a corrupt/unreadable lock may be stolen, even when
 * `staleMs` is 0. The window matches the worst-case publish latency of a
 * NON-atomic foreign writer: stealing a fresh corrupt lock could steal from a
 * live holder that is still mid-write. Our own publishes are atomic (temp +
 * `link`), so this grace only ever protects foreign/legacy writers.
 */
const CORRUPT_LOCK_MIN_GRACE_MS = 1000;

/** Random suffix generator shared by temp and morgue names. */
function uniqueSuffix(): string {
  return `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

interface InProcessEntry {
  refCount: number;
  release(): void;
}

// Same-process reentrancy bookkeeping, keyed by absolute lock path.
const inProcessLocks = new Map<string, InProcessEntry>();

interface LockFileContent {
  pid: number;
  startedAt: number;
  /**
   * Linux process start ticks (`/proc/<pid>/stat` field 22) recorded at
   * publish, best-effort. Compared on probe: a live pid with DIFFERENT start
   * ticks is a reused pid — the recorded holder is gone, so the lock is
   * stale. Absent (non-Linux writer, older kernel, unparsable) or non-integer
   * values mean NO evidence: exactly the pid-liveness semantics apply.
   * Additive field: readers that do not know it ignore it.
   */
  startTicks?: number;
}

/** A successfully read lock file: its parsed content plus the identity of the exact file the content came from. */
interface LockRead {
  content: LockFileContent;
  identity: FileIdentity;
}

/**
 * Reads and parses a lock file; `null` when absent, unreadable or corrupt.
 *
 * The read itself goes through the tools layer's protected read: lstat
 * regular-file guard (a FIFO planted at the lock path would block a plain
 * `readFileSync` FOREVER — the open waits for a writer, the exact kernel-hang
 * class the file tools refuse), `O_NOFOLLOW` (the lock path is kernel-owned;
 * a planted symlink is tampering and is never followed to probe a "live
 * holder"), and a hard byte cap (an oversized lock is corrupt content, never
 * an unbounded read). Every refusal surfaces here as corrupt/absent content
 * and flows through the corrupt-lock grace window — none of them may hang or
 * block the workspace forever.
 *
 * On success the return carries the fd's `identity` (dev+inode pair): the
 * exact file the content was read from, stable across renames. The steal
 * protocol compares it against what a later rename actually moved — a
 * steal must never destroy a file it did not examine.
 */
function readLockFile(lockPath: string): LockRead | null {
  let raw: string;
  let identity: FileIdentity;
  try {
    const read = readProtectedFile(lockPath, LOCK_FILE_MAX_BYTES);
    raw = read.content;
    identity = read.identity;
  } catch {
    return null; // absent, unreadable, non-regular, symlinked or oversized
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      typeof (parsed as { pid?: unknown }).pid === 'number' &&
      Number.isInteger((parsed as { pid: number }).pid)
    ) {
      const record = parsed as { pid: number; startedAt?: unknown; startTicks?: unknown };
      // A NON-POSITIVE pid is corrupt content, never a probeable holder:
      // kill(0, 0) "succeeds" against our own process group (blocking the
      // workspace forever) and negative pids target foreign process groups.
      // A pid BEYOND the int32 space is the same corrupt class: no supported
      // platform assigns one and `kill()` cannot even express it (Node throws
      // a non-errno TypeError before the syscall — never liveness evidence).
      // Routing all of them through the corrupt-lock grace window keeps the
      // fresh-corrupt tolerance while still recovering an aged one.
      if (record.pid <= 0 || record.pid > PID_PROBE_MAX) return null;
      const content: LockFileContent = {
        pid: record.pid,
        startedAt: typeof record.startedAt === 'number' ? record.startedAt : 0,
        ...(typeof record.startTicks === 'number' && Number.isInteger(record.startTicks)
          ? { startTicks: record.startTicks }
          : {}),
      };
      return { content, identity };
    }
  } catch {
    // fall through: corrupt content is treated as absent
  }
  return null;
}

/**
 * Best-effort `/proc/<pid>/stat` read. Returns the process state character
 * and start ticks (field 22), or null whenever /proc carries no usable
 * evidence for the pid (non-Linux, hidden procfs, reaped pid, unparsable
 * content) — the caller then falls back to the kill(pid,0) semantics.
 *
 * The comm field (overall field 2) may itself contain spaces and `)`
 * characters, so the parse anchors on the LAST `)` — naive whitespace
 * splitting would misattribute every field for such a process name.
 */
interface ProcStat {
  state: string;
  startTicks: number;
}

function readProcStat(pid: number): ProcStat | null {
  let raw: string;
  try {
    raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch {
    return null; // no /proc evidence for this pid (absent, hidden, or reaped)
  }
  const close = raw.lastIndexOf(')');
  if (close === -1) return null;
  // fields[0] is overall field 3 (state); overall field 22 (starttime) sits
  // at index 22 - 3 = 19 of the post-comm remainder.
  const fields = raw.slice(close + 1).trim().split(/\s+/);
  if (fields.length < 20 || fields[0].length !== 1) return null;
  if (!/^\d+$/.test(fields[19])) return null;
  return { state: fields[0], startTicks: Number(fields[19]) };
}

/**
 * Liveness verdict for a RECORDED lock holder, combining all available
 * evidence (strongest first):
 *
 * 1. `/proc` state `Z` (zombie: dead, merely unreaped — `kill(pid,0)` still
 *    succeeds, but the holder will never run again) or `X` (dead): the lock
 *    may be stolen with NO reap dependency on anybody.
 * 2. A start-ticks MISMATCH between the recorded holder and the live pid:
 *    the pid was reused by a new process after the holder died — the lock
 *    is stale even though the pid itself is alive and well.
 * 3. Otherwise alive; or, whenever /proc carries no evidence (non-Linux,
 *    hidden procfs, unparsable), exactly the historical `kill(pid,0)`
 *    semantics — including the documented EPERM-counts-as-alive rule.
 */
function isHolderAlive(record: LockFileContent): boolean {
  const stat = readProcStat(record.pid);
  if (stat !== null) {
    if (stat.state === 'Z' || stat.state === 'X') return false;
    if (record.startTicks !== undefined && stat.startTicks !== record.startTicks) return false;
    return true;
  }
  try {
    process.kill(record.pid, 0);
    return true;
  } catch (error) {
    const code = (error as { code?: string }).code;
    // The pid exists but we may not signal it: alive (documented rule).
    if (code === 'EPERM') return true;
    // No such process: dead.
    if (code === 'ESRCH') return false;
    // Any other errno is an unknown-platform liveness failure: conservatively
    // alive, exactly like the historical rule.
    if (typeof code === 'string' && code.length > 0) return true;
    // A NON-errno failure (e.g. Node's argument validation for an impossible
    // pid the syscall layer never saw) cannot be evidence of a live process:
    // dead. Defense in depth behind the pid bound above — the steal-time
    // morgue re-read runs through the same reader, but this keeps the
    // fallback total and honest even if a future path reintroduces one.
    return false;
  }
}

/**
 * Publishes the lock ATOMICALLY and returns the identity of the file this
 * process created (`null` when a contender already holds the lock). The
 * identity is taken from the TEMP file (whose inode becomes the lock file
 * through the `link`) — or from the still-open descriptor on the legacy
 * path — so it names exactly the file WE created, immune to the probe/act
 * races a separate stat of the published path would have.
 */
function tryCreateLock(lockPath: string, content: LockFileContent): FileIdentity | null {
  const temp = `${lockPath}.new-${uniqueSuffix()}`;
  let fd: number | undefined;
  try {
    fd = fs.openSync(temp, 'wx', 0o600);
    fs.writeSync(fd, `${JSON.stringify(content)}\n`);
    const created = fs.fstatSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.linkSync(temp, lockPath);
    return { dev: created.dev, ino: created.ino };
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === 'EEXIST' || code === 'EISDIR' || code === 'EOPNOTSUPP') return null;
    if (code === 'EPERM' || code === 'ENOSYS' || code === 'EXDEV' || code === 'ENOTSUP') {
      // Hard links unsupported here: legacy exclusive create + write.
      return tryCreateLockLegacy(lockPath, content);
    }
    throw new Error(`run lock "${lockPath}" cannot be created: ${errorMessage(error)}`);
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // The write already succeeded or failed; closing is best-effort.
      }
    }
    try {
      fs.unlinkSync(temp);
    } catch {
      // Best-effort temp cleanup; a leftover .new-* file never blocks.
    }
  }
}

/** Legacy fallback for filesystems without hard links. */
function tryCreateLockLegacy(lockPath: string, content: LockFileContent): FileIdentity | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(lockPath, 'wx');
    fs.writeSync(fd, `${JSON.stringify(content)}\n`);
    const created = fs.fstatSync(fd);
    return { dev: created.dev, ino: created.ino };
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === 'EEXIST' || code === 'EISDIR' || code === 'EOPNOTSUPP') return null;
    throw new Error(`run lock "${lockPath}" cannot be created: ${errorMessage(error)}`);
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // The write already succeeded or failed; closing is best-effort.
      }
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Steals a lock held by a dead (or unrecorded-our-pid) holder. Only the
 * winner of the atomic rename may unlink; losers retry the create.
 *
 * `probed` is the lock read the caller based its steal decision on (the
 * content AND the exact file identity). Two guards make the steal honest
 * under a stale probe (the 3-party steal-restore race):
 *
 * 1. IDENTITY: if the morgue does not carry the exact file the caller
 *    examined (the lock was REPLACED between the probe and the rename — by a
 *    live foreign holder, or by any other file), the stealer never examined
 *    what it is holding in the morgue and must NOT destroy it: it restores
 *    it instead.
 * 2. LIVENESS: if the morgue carries a live foreign pid (same liveness
 *    evidence as the acquire loop — zombie state and pid-reuse start-ticks
 *    both count as dead), the same restore applies.
 *
 * The RESTORE is atomic-with-respect-to-creations: `link(morgue, lockPath)`
 * fails with EEXIST exactly when a new winner has already (re-)created the
 * lock in the window — unlike `rename`, a link never silently CLOBBERS the
 * new winner's file. When the restore loses that race the morgue is
 * PRESERVED (never unlinked): it is the only surviving record of the file
 * the steal raced against, and a leftover `.stale-*` file never blocks
 * anything (only `run.lock` is ever probed). Filesystems without hard-link
 * support degrade to the historical rename-based restore (best effort).
 */
function stealLock(lockPath: string, probed: LockRead | null): void {
  const morgue = `${lockPath}.stale-${uniqueSuffix()}`;
  try {
    fs.renameSync(lockPath, morgue);
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === 'ENOENT') return; // someone else stole it first
    throw new Error(`run lock "${lockPath}" cannot be stolen: ${errorMessage(error)}`);
  }
  // We won the rename. Did we steal what the caller examined?
  const stolen = readLockFile(morgue);
  const unexaminedReplacement =
    probed !== null && (stolen === null || !sameIdentity(probed.identity, stolen.identity));
  const liveForeign = stolen !== null && stolen.content.pid !== process.pid && isHolderAlive(stolen.content);
  if (unexaminedReplacement || liveForeign) {
    // Restore atomically-if-absent: a link fails with EEXIST exactly when a
    // new holder won a create in the window, instead of rename-replacing
    // (clobbering) that holder's fresh lock file.
    try {
      fs.linkSync(morgue, lockPath);
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === 'EEXIST') return; // lost to a new winner: PRESERVE the morgue as evidence
      if (code === 'EPERM' || code === 'ENOSYS' || code === 'EXDEV' || code === 'ENOTSUP' || code === 'EOPNOTSUPP') {
        // Hard links unsupported here: the historical rename-based restore
        // (best effort on such filesystems).
        try {
          fs.renameSync(morgue, lockPath);
        } catch {
          // A new holder won a create in the window: PRESERVE the morgue.
        }
        return; // restored, or preserved for a new winner either way
      }
      return; // any other failure: PRESERVE the morgue (never destroy the unexamined file)
    }
    // The link restored the file atomically: drop the morgue name (the
    // inode survives at the lock path — same exact file the holder created).
    try {
      fs.unlinkSync(morgue);
    } catch {
      // Best-effort cleanup; a leftover .stale- file never blocks anything.
    }
    return;
  }
  // We won the rename legitimately against the file we examined: the morgue
  // entry is ours alone to remove.
  try {
    fs.unlinkSync(morgue);
  } catch {
    // Best-effort cleanup; a leftover .stale- file never blocks anything.
  }
}

/** True when both identities name the same file (device + inode). */
function sameIdentity(a: FileIdentity, b: FileIdentity): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

/**
 * Acquires the workspace run lock. Mutating engine operations (run, rewind,
 * fork) hold it for their whole critical section, across processes:
 *
 *   const lock = acquireRunLock(aetherDir);
 *   if (!lock.held) throw new Error(`workspace is busy (pid ${lock.holderPid})`);
 *   try {
 *     // ... mutate ...
 *   } finally {
 *     lock.release();
 *   }
 *
 * `waitTimeoutMs > 0` polls for the holder to exit instead of failing fast.
 *
 * Option validation follows the strict present-but-invalid discipline: an
 * option that is present but NOT a finite number (NaN, ±Infinity) is a
 * caller bug and fails LOUDLY. A non-finite `waitTimeoutMs` would otherwise
 * poll FOREVER (`Date.now() + NaN` never passes), and a non-finite
 * `pollMs` makes the bounded poll sleep wait forever (`Atomics.wait` treats
 * a NaN timeout as infinite) — a silent hang of the acquiring process
 * instead of an honest error. Finite negatives keep the documented clamps.
 */
export function acquireRunLock(aetherDir: string, options: RunLockOptions = {}): RunLockHandle {
  for (const [name, value] of [
    ['waitTimeoutMs', options.waitTimeoutMs],
    ['pollMs', options.pollMs],
    ['staleMs', options.staleMs],
  ] as const) {
    if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value))) {
      throw new Error(`run lock: "${name}" must be a finite number, got ${String(value)}`);
    }
  }
  const absoluteDir = path.resolve(aetherDir);
  const lockPath = path.join(absoluteDir, 'run.lock');
  const waitTimeoutMs = Math.max(0, options.waitTimeoutMs ?? 0);
  const pollMs = Math.min(1000, Math.max(1, options.pollMs ?? 100));
  const staleMs = Math.max(0, options.staleMs ?? 0);

  try {
    fs.mkdirSync(absoluteDir, { recursive: true });
  } catch (error) {
    throw new Error(`run lock directory "${absoluteDir}" cannot be created: ${errorMessage(error)}`);
  }

  // The in-process reentrancy map is keyed by the REAL path of the aether
  // dir (after the mkdir above, so it always exists): two spellings of the
  // same directory (a symlinked workspace path) must map to ONE lock entry —
  // keyed lexically, the alias spelling would see "our pid with no
  // in-process record" (the pid-reuse signature) and self-steal its own
  // live lock.
  const lockKey = (() => {
    try {
      return fs.realpathSync(absoluteDir);
    } catch {
      return absoluteDir; // unresolvable (raced removal): the lexical key is still correct
    }
  })();

  // Same-process reentrancy: refcount and share the existing release.
  const existing = inProcessLocks.get(lockKey);
  if (existing) {
    existing.refCount += 1;
    return { held: true, lockPath, release: existing.release };
  }

  // Pid-reuse evidence recorded at publish (best-effort): absent on
  // platforms without /proc — readers without the field keep the exact
  // pid-liveness semantics.
  const ourStartTicks = readProcStat(process.pid)?.startTicks;
  const content: LockFileContent = {
    pid: process.pid,
    startedAt: Date.now(),
    ...(ourStartTicks !== undefined ? { startTicks: ourStartTicks } : {}),
  };
  const deadline = Date.now() + waitTimeoutMs;
  let lastHolderPid: number | undefined;
  let stealRounds = 0;

  // Poll iterations never consume steal budget; only actual steal attempts do.
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const created = tryCreateLock(lockPath, content);
    if (created !== null) {
      // The exact file this process created (dev+inode): release() unlinks
      // ONLY this file — the pid alone is forgeable content, and a same-pid
      // replacement planted at the lock path (a 3-party steal aftermath)
      // must never be deleted by our release.
      const selfIdentity: FileIdentity = created;
      const release = (): void => {
        const entry = inProcessLocks.get(lockKey);
        if (!entry) return;
        entry.refCount -= 1;
        if (entry.refCount > 0) return;
        inProcessLocks.delete(lockKey);
        // Unlink only a lock that still carries OUR pid: a file replaced by
        // a foreign holder (a recovery raced with our release) is not ours to
        // delete - removing it would steal the new holder's lock.
        const current = readLockFile(lockPath);
        if (current === null || current.content.pid !== process.pid) return;
        // INODE PRECISION: even a file carrying our pid is unlinked only when
        // it is still the exact file we created — never a forged replacement.
        if (!sameIdentity(selfIdentity, current.identity)) return;
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // Never throw from release(); a leftover lock with a live pid is
          // honest state, and one with a dead pid is stolen on the next
          // acquire.
        }
      };
      inProcessLocks.set(lockKey, { refCount: 1, release });
      return { held: true, lockPath, release };
    }

    const holder = readLockFile(lockPath);
    if (holder === null) {
      // The file exists (create failed) but carries no readable holder. A
      // fresh-but-corrupt lock is only stolen after the grace period
      // (`max(staleMs, CORRUPT_LOCK_MIN_GRACE_MS)`): a live foreign writer
      // mid-publish (non-atomic legacy writer) must never be stolen from
      // under itself. Older than the grace: treated as abandoned.
      const corruptGraceMs = Math.max(staleMs, CORRUPT_LOCK_MIN_GRACE_MS);
      const mtime = safeMtimeMs(lockPath);
      // The lock vanished between the failed create and this read (a racing
      // stealer moved it): try again instead of reporting an unknown holder.
      if (mtime === null && ++stealRounds <= MAX_STEAL_ROUNDS) continue;
      if (mtime !== null && Date.now() - mtime >= corruptGraceMs) {
        if (++stealRounds > MAX_STEAL_ROUNDS) break;
        stealLock(lockPath, null); // no readable probe existed: corrupt-content semantics
        continue;
      }
      lastHolderPid = undefined;
    } else if (holder.content.pid === process.pid) {
      // Our pid with no in-process record: pid reuse after a crash — stale.
      if (++stealRounds > MAX_STEAL_ROUNDS) break;
      stealLock(lockPath, holder);
      continue;
    } else if (isHolderAlive(holder.content)) {
      lastHolderPid = holder.content.pid;
    } else {
      // Dead by EVIDENCE (zombie state, pid-reuse start-ticks mismatch) or
      // by kill(pid,0): steal — no reap dependency on anybody.
      if (++stealRounds > MAX_STEAL_ROUNDS) break;
      stealLock(lockPath, holder);
      continue;
    }

    if (Date.now() >= deadline) {
      return {
        held: false,
        ...(lastHolderPid !== undefined ? { holderPid: lastHolderPid } : {}),
        code: lastHolderPid !== undefined ? AETHER_LOCK_HELD : AETHER_LOCK_CORRUPT,
        lockPath,
        release: () => undefined,
      };
    }
    sleepSync(Math.min(pollMs, Math.max(1, deadline - Date.now())));
  }

  return {
    held: false,
    ...(lastHolderPid !== undefined ? { holderPid: lastHolderPid } : {}),
    // The steal budget was exhausted by pathological churn: an observed live
    // holder is still reported as HELD (honestly); otherwise the lock kept
    // changing hands with no live holder - STALE.
    code: lastHolderPid !== undefined ? AETHER_LOCK_HELD : AETHER_LOCK_STALE,
    lockPath,
    release: () => undefined,
  };
}

function safeMtimeMs(file: string): number | null {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

/** True synchronous bounded sleep for lock polling (Atomics.wait, no busy-wait). */
const sleepCell = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms: number): void {
  Atomics.wait(sleepCell, 0, 0, Math.max(0, ms));
}
