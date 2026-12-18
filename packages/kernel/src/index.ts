/**
 * @aether/kernel - AETHER Layer 1.
 *
 * The immutable deterministic runtime kernel: an append-only SQLite WAL event
 * ledger, a hidden content-addressed git snapshot engine, the effect
 * boundary gate, and the tool executor that ties them together. Everything
 * here is deterministic and costs zero model tokens.
 */

export { Kernel } from './kernel';
export type { KernelOptions, KernelHealth, GateStats } from './kernel';
export { SqliteLedger } from './ledger';
export type { SqliteLedgerOptions, LedgerIntegrityReport, ChainFormatVersion } from './ledger';
export {
  AETHER_LEDGER_HMAC_KEY_ENV,
  LEDGER_KEYFILE_NAME,
  chainEntryHashV1,
  chainEntryHashV2,
  canonicalChainEntryBytesV2,
} from './ledger';
export { GitSnapshotStore } from './snapshots';
export type { GitSnapshotStoreOptions, CommitVerification } from './snapshots';
export { GIT_DEFAULT_TIMEOUT_MS } from './snapshots';
export { EffectGate } from './effect-gate';
export type { GateDecision } from './effect-gate';
export { acquireRunLock } from './run-lock';
export type { RunLockHandle, RunLockOptions } from './run-lock';
export { KERNEL_TOOLS } from './tools';
export type { KernelToolContext, KernelToolHandler, KernelToolOutcome } from './tools';
export { resolveToolPath } from './tools';
export type { ResolvedToolPath } from './tools';
export {
  FILE_READ_MAX_CHARS,
  FILE_READ_MAX_BYTES,
  SHELL_DEFAULT_TIMEOUT_MS,
  SHELL_MAX_TIMEOUT_MS,
  SHELL_MAX_BUFFER_BYTES,
} from './tools';
export { KernelBoundaryError, boundaryCodeOf } from './errors';
export type { KernelBoundaryErrorCode } from './errors';
export {
  AETHER_PATH_INVALID,
  AETHER_PATH_ESCAPE,
  AETHER_PATH_UNRESOLVABLE,
  AETHER_PATH_RESERVED,
  AETHER_PATH_TOO_DEEP,
  AETHER_NOT_A_FILE,
  AETHER_FILE_TOO_LARGE,
  AETHER_LOCK_HELD,
  AETHER_LOCK_STALE,
  AETHER_LOCK_CORRUPT,
} from './errors';
export { redactSecrets, redactMetaSecrets, redactTreeSecrets, REDACT_MAX_MATCHES } from './redact';
export type { RedactionKind } from './redact';
