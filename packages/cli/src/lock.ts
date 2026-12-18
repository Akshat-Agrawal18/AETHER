/**
 * AETHER CLI — cross-process workspace run lock.
 *
 * The kernel exports `acquireRunLock(aetherDir)`: an O_EXCL lock file at
 * `<aetherDir>/run.lock` with a live-pid check and an atomic dead-holder
 * steal. Two CLI invocations (or a CLI plus the studio) boot separate
 * runtimes on one workspace; SQLite WAL serializes ledger writes but
 * snapshot/provenance ordering across processes is unguarded — the lock
 * closes that hole for every MUTATING command (run / fork / rewind / sleep).
 * Read-only commands (status / sessions / inspect) stay lock-free.
 *
 * The studio's mutating routes hold the exact same lock around their critical
 * sections (see apps/studio/src/lib/aether-server.ts), so the CLI and the
 * studio serialize against each other on the same file, and the conflict
 * message below is byte-identical on both surfaces.
 */

import { acquireRunLock } from "@aether/kernel";
import { loadConfig } from "@aether/plugin-sdk";
import { color } from "./output";

/**
 * Distinct exit code for "another aether process holds this workspace": a
 * caller scripting the CLI can tell a lock conflict (retry later / surface a
 * "busy" state) apart from a genuine command failure (exit 1).
 */
export const LOCKED_EXIT_CODE = 3;

/** Uniform lock-conflict message shared with the studio's 409 payload. */
export const LOCK_CONFLICT_MESSAGE = "workspace is locked by another aether process";

/** Help text appended to every lock-guarded command's description. */
export const LOCK_HELP_NOTE = "exits 3 when the workspace is locked by another aether process";

/** `workspace is locked by another aether process (pid N)` — pid omitted when unknown. */
export function lockConflictMessage(holderPid?: number): string {
  return holderPid !== undefined ? `${LOCK_CONFLICT_MESSAGE} (pid ${holderPid})` : LOCK_CONFLICT_MESSAGE;
}

/**
 * The workspace's `.aether` directory, resolved EXACTLY like the runtime
 * bootstrap resolves it (`loadConfig` — so an `aetherDir` override in
 * aether.config.json is honored) so the CLI and the studio always lock the
 * same file. Pure resolution: no runtime is booted, no ledger is opened.
 */
export function workspaceAetherDir(workspaceRoot: string): string {
  return loadConfig(workspaceRoot).aetherDir;
}

/**
 * Runs a mutating engine operation under the cross-process workspace run
 * lock. The lock is taken BEFORE the runtime boots (a conflicted invocation
 * never opens the ledger or starts a plugin watcher) and released in a
 * `finally` that covers thrown errors — a failed run never leaves a stale
 * lock behind (a crashed one is recovered by the kernel's dead-pid steal).
 *
 * On conflict the uniform message goes to stderr and the caller's exit code
 * is `LOCKED_EXIT_CODE` (3).
 */
export async function runUnderWorkspaceLock<T extends number>(
  workspaceRoot: string,
  operation: () => Promise<T>,
): Promise<number> {
  const lock = acquireRunLock(workspaceAetherDir(workspaceRoot));
  if (!lock.held) {
    process.stderr.write(`${color("rose", "error")} · ${lockConflictMessage(lock.holderPid)}\n`);
    return LOCKED_EXIT_CODE;
  }
  try {
    return await operation();
  } finally {
    lock.release();
  }
}
