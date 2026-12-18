/**
 * AETHER Layer 1 - stable boundary-violation error codes.
 *
 * Enterprise consumers branch on machine-readable failures at the kernel's
 * trust boundaries (path containment, file guards, run lock). Historically
 * `resolveToolPath` threw plain `Error`s whose only contract was the human
 * message text; the file guards already carried two codes
 * (`AETHER_NOT_A_FILE`, `AETHER_FILE_TOO_LARGE`). This module fixes the
 * taxonomy: one `KernelBoundaryError` class carrying a stable `code` from
 * this file, with the historical message text preserved verbatim
 * (backward-compat: existing specs assert message substrings).
 *
 * The codes are contractual constants: never rename one, only add. Where the
 * kernel converts a thrown tool error into a failed result plus an `error`
 * event, the code is carried additively into the failed outcome
 * (`meta.code`) and into the persisted event payload (`payload.code`).
 */

/** Stable machine-readable error code for boundary violations. */
export type KernelBoundaryErrorCode =
  | 'AETHER_PATH_INVALID'
  | 'AETHER_PATH_ESCAPE'
  | 'AETHER_PATH_UNRESOLVABLE'
  | 'AETHER_PATH_RESERVED'
  | 'AETHER_PATH_TOO_DEEP'
  | 'AETHER_NOT_A_FILE'
  | 'AETHER_FILE_TOO_LARGE'
  | 'AETHER_LOCK_HELD'
  | 'AETHER_LOCK_STALE'
  | 'AETHER_LOCK_CORRUPT';

/** The `relPath` argument was not a usable path string at all. */
export const AETHER_PATH_INVALID: 'AETHER_PATH_INVALID' = 'AETHER_PATH_INVALID';
/** The target escaped the workspace root - lexically (`..`/absolute), or via a symlink that resolves outside. */
export const AETHER_PATH_ESCAPE: 'AETHER_PATH_ESCAPE' = 'AETHER_PATH_ESCAPE';
/** The workspace root or an ancestor of the target could not be resolved (realpath failure other than ENOENT). */
export const AETHER_PATH_UNRESOLVABLE: 'AETHER_PATH_UNRESOLVABLE' = 'AETHER_PATH_UNRESOLVABLE';
/** The target resolves into the runtime's reserved areas (`.aether/`, `.git/`). */
export const AETHER_PATH_RESERVED: 'AETHER_PATH_RESERVED' = 'AETHER_PATH_RESERVED';
/** The symlink-hopping resolution guard was exhausted before the target resolved. */
export const AETHER_PATH_TOO_DEEP: 'AETHER_PATH_TOO_DEEP' = 'AETHER_PATH_TOO_DEEP';
/** The target (or swapped-in replacement) is not a regular file - FIFOs, directories, devices. */
export const AETHER_NOT_A_FILE: 'AETHER_NOT_A_FILE' = 'AETHER_NOT_A_FILE';
/** The target exceeds the byte cap of the protected read. */
export const AETHER_FILE_TOO_LARGE: 'AETHER_FILE_TOO_LARGE' = 'AETHER_FILE_TOO_LARGE';
/** Run lock: a live foreign holder currently holds the workspace run lock. */
export const AETHER_LOCK_HELD: 'AETHER_LOCK_HELD' = 'AETHER_LOCK_HELD';
/** Run lock: the acquire failed without a live holder (steal budget exhausted by pathological churn). */
export const AETHER_LOCK_STALE: 'AETHER_LOCK_STALE' = 'AETHER_LOCK_STALE';
/** Run lock: the lock path carries unreadable/corrupt content still inside its grace window. */
export const AETHER_LOCK_CORRUPT: 'AETHER_LOCK_CORRUPT' = 'AETHER_LOCK_CORRUPT';

/**
 * Typed kernel boundary error: a stable machine-readable `code` plus the
 * historical human message. Subclasses (the file-guard error) may add
 * fields; the class deliberately stays an `Error` so every existing
 * `assert.throws(..., /message/)` and `errorMessage()` path keeps working.
 */
export class KernelBoundaryError extends Error {
  /** Stable `AETHER_*` code from this module. */
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'KernelBoundaryError';
    this.code = code;
  }
}

/**
 * Extracts the boundary code from any thrown error, when it carries one.
 * Deliberately duck-typed (checks for a non-empty string `code` property):
 * the kernel pipeline catches arbitrary plugin/tool errors, and any error
 * object that honestly self-describes with an `AETHER_*` code is surfaced
 * instead of being flattened to text.
 */
export function boundaryCodeOf(error: unknown): string | undefined {
  if (error === null || typeof error !== 'object') return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && code.length > 0 ? code : undefined;
}
