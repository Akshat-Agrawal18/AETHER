/**
 * AETHER Layer 1 - built-in worker tools.
 *
 * The kernel exposes exactly five tools: four deterministic file tools and
 * one argv-form command runner. Every filesystem operation in the kernel goes
 * through ONE physical containment choke point: {@link resolveToolPath}, which
 * enforces lexical containment, resolves the REAL path of the workspace root
 * and of the deepest existing ancestor of the target (symlinks included), and
 * rejects reserved areas (`.aether/`, `.git/`) AFTER resolution - so a symlink
 * planted inside the workspace cannot redirect a write into the runtime's own
 * state (ledger, snapshots, skills) nor out of the workspace. Child processes
 * never see a shell and always receive the sanitized environment from the
 * effect gate. Tool handlers return plain outcomes; failures are results, not
 * exceptions - only unexpected programming errors throw, and the kernel
 * pipeline converts those into failed results plus `error` events.
 */

import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isReservedPath, truncateTail } from '@aether/plugin-sdk';
import { KernelBoundaryError } from './errors';
import {
  AETHER_FILE_TOO_LARGE,
  AETHER_NOT_A_FILE,
  AETHER_PATH_ESCAPE,
  AETHER_PATH_INVALID,
  AETHER_PATH_RESERVED,
  AETHER_PATH_TOO_DEEP,
  AETHER_PATH_UNRESOLVABLE,
} from './errors';

/** `file_read` output cap in characters. */
export const FILE_READ_MAX_CHARS = 32_768;
/**
 * `file_read` input cap in bytes: files larger than this fail cleanly instead
 * of being fully loaded into memory just to be truncated to
 * {@link FILE_READ_MAX_CHARS} characters.
 */
export const FILE_READ_MAX_BYTES = 4 * 1024 * 1024;
/** `shell_exec` default timeout in milliseconds. */
export const SHELL_DEFAULT_TIMEOUT_MS = 60_000;
/** `shell_exec` maximum timeout in milliseconds (values above are clamped). */
export const SHELL_MAX_TIMEOUT_MS = 300_000;
/** `shell_exec` stdout+stderr capture cap in bytes (the COMBINED total). */
export const SHELL_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
/** Upper bound on symlink hops while resolving the deepest existing ancestor. */
const RESOLUTION_GUARD_MAX = 256;
/** SIGTERM→SIGKILL escalation grace for a timed-out process tree. */
const KILL_GRACE_MS = 500;
/** How long output streams may drain after child exit before being torn down. */
const STREAM_DRAIN_GRACE_MS = 250;
/** Exit code used when a command could not be started at all (sh convention). */
const SPAWN_FAILURE_EXIT_CODE = 127;

/**
 * Open flags for every kernel file read/write. `O_NOFOLLOW` refuses a symlink
 * at the FINAL path component: the containment choke point resolves the real
 * path immediately before the open, and the resolved target is never a
 * symlink at that moment — so an `ELOOP` here can only mean a symlink was
 * swapped in between the check and the open (a TOCTOU race), and the
 * operation fails closed instead of following it out of the workspace.
 * `O_NONBLOCK` closes the same race class for SPECIAL FILES: a FIFO swapped
 * in after the lstat guard would otherwise block the open forever (O_WRONLY
 * waits for a reader, O_RDONLY waits for a writer) and hang the synchronous
 * kernel. For REGULAR FILES O_NONBLOCK is a documented no-op — regular-file
 * I/O can never block on Linux — so reads and writes proceed exactly as
 * before; a swapped-in FIFO either fails the open immediately (ENXIO, no
 * reader) or is refused by the fd-level regular-file check. Unsupported
 * platforms (the constants are undefined there) degrade to plain open
 * flags, which is exactly the previous behavior.
 */
const OPEN_NO_FOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const OPEN_NON_BLOCK = fs.constants.O_NONBLOCK ?? 0;
const READ_FLAGS: number = fs.constants.O_RDONLY | OPEN_NO_FOLLOW | OPEN_NON_BLOCK;
const WRITE_FLAGS: fs.OpenMode =
  fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | OPEN_NO_FOLLOW | OPEN_NON_BLOCK;

/**
 * Writes `content` to `abs` with {@link WRITE_FLAGS} (symlink-final-component
 * refusal and non-blocking open included), looping over partial writes and
 * always closing the fd. The target is lstat-checked BEFORE the open: a FIFO
 * at the target would block the `O_WRONLY` open forever (a kernel hang), and
 * directories/device nodes have no business being written through file tools.
 * The open is additionally followed by an fd-level fstat: the lstat guard ran
 * BEFORE the open, so the fstat on the OPEN descriptor is the authoritative
 * proof the write lands on a regular file — a FIFO or device swapped in
 * between the guard and the open is refused here instead of being written
 * through (its content would silently vanish into the pipe).
 */
function writeProtected(abs: string, content: string): void {
  guardExistingTarget(abs, true);
  let fd: number;
  try {
    fd = fs.openSync(abs, WRITE_FLAGS);
  } catch (error) {
    // A FIFO swapped in after the guard with no reader attached fails the
    // (non-blocking) open with ENXIO instead of hanging: same typed refusal
    // as any other non-regular target, never a kernel hang.
    if (errnoCode(error) === 'ENXIO') {
      throw new FileGuardError(ERR_NOT_A_FILE, `not a writable regular file: ${abs}`);
    }
    throw error;
  }
  try {
    if (!fs.fstatSync(fd).isFile()) {
      throw new FileGuardError(ERR_NOT_A_FILE, `not a writable regular file: ${abs}`);
    }
    const buffer = Buffer.from(content, 'utf8');
    let offset = 0;
    while (offset < buffer.length) {
      offset += fs.writeSync(fd, buffer, offset, buffer.length - offset);
    }
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Typed, machine-readable failure codes of the protected file helpers.
 * Historical pair; both are members of the boundary-code taxonomy in
 * ./errors (see {@link KernelBoundaryError}).
 */
const ERR_NOT_A_FILE = AETHER_NOT_A_FILE;
const ERR_FILE_TOO_LARGE = AETHER_FILE_TOO_LARGE;

/**
 * Guard error carrying a stable machine-readable code (plus the size for
 * caps). A `KernelBoundaryError` so the kernel pipeline can surface the
 * code into the failed outcome and the persisted error event.
 */
class FileGuardError extends KernelBoundaryError {
  readonly size?: number;

  constructor(code: string, message: string, size?: number) {
    super(code, message);
    this.name = 'FileGuardError';
    this.size = size;
  }
}

function asFileGuardError(error: unknown): FileGuardError | undefined {
  return error instanceof FileGuardError ? error : undefined;
}

/**
 * Lstat guard run immediately before every protected open.
 *
 * `abs` comes from {@link resolveToolPath}, so its final component is NEVER a
 * symlink at resolution time — if the lstat now sees one it can only have
 * been swapped in between the containment check and the open (TOCTOU) and is
 * refused with an ELOOP-labeled error. Non-regular targets (FIFOs would
 * BLOCK the open indefinitely; directories and device nodes are not file
 * tools' business) are refused as `ERR_NOT_A_FILE`. An absent target is fine
 * for writers (`allowMissing: true`, `O_CREAT` will create it) and surfaces
 * as a plain ENOENT for readers.
 */
function guardExistingTarget(abs: string, allowMissing: boolean): void {
  let stats: fs.Stats;
  try {
    stats = fs.lstatSync(abs);
  } catch (error) {
    if (allowMissing && isMissingFile(error)) return;
    throw error;
  }
  if (stats.isSymbolicLink()) {
    throw new FileGuardError(
      'ELOOP',
      `ELOOP: final path component is a symlink (swapped after containment resolution): ${abs}`,
    );
  }
  if (!stats.isFile()) {
    throw new FileGuardError(ERR_NOT_A_FILE, `not a regular file: ${abs}`);
  }
}

/**
 * Identity (device + inode pair) of the descriptor a protected read
 * actually read from. The pair is stable across RENAMES — an fd keeps
 * pointing at the same inode wherever the file is moved in the directory
 * tree — which makes it the identity token a caller can use to answer "is
 * the file at this path still the same file I read?" without racing one
 * stat against a later stat. Consumed by the run lock's steal/restore
 * protocol; additive to the historical return shape.
 */
export interface FileIdentity {
  dev: number;
  ino: number;
}

/**
 * Reads the file at `abs` through ONE descriptor opened with
 * {@link READ_FLAGS} (O_NOFOLLOW + O_NONBLOCK), guarded by
 * {@link guardExistingTarget}:
 *
 * - the fstat AND the read happen on the SAME fd the guard allowed, so a
 *   path swapped to a symlink after resolution fails (ELOOP) instead of
 *   leaking outside content, and
 * - the size cap is enforced on the fd's OWN stat — a file that grows
 *   between a stat and a separate read can never blow the read budget, and
 * - a FIFO swapped in between the guard and the open is opened non-blocking
 *   (no kernel hang waiting for a writer) and refused by the fd-level
 *   regular-file check below instead of ever being read through.
 *
 * The read is bounded to exactly the fstat size; a file that shrinks
 * mid-read yields its (shorter) prefix. The return additionally carries the
 * fd's {@link FileIdentity} so callers that must later act on the FILE they
 * examined can verify the path still names the same inode.
 */
export function readProtectedFile(
  abs: string,
  capBytes: number,
): { content: string; bytes: number; identity: FileIdentity } {
  guardExistingTarget(abs, false);
  const fd = fs.openSync(abs, READ_FLAGS);
  try {
    const stats = fs.fstatSync(fd);
    if (!stats.isFile()) {
      throw new FileGuardError(ERR_NOT_A_FILE, `not a regular file: ${abs}`);
    }
    if (stats.size > capBytes) {
      throw new FileGuardError(
        ERR_FILE_TOO_LARGE,
        `file is ${stats.size} bytes and exceeds the ${capBytes}-byte read cap: ${abs}`,
        stats.size,
      );
    }
    const buffer = Buffer.alloc(stats.size);
    let offset = 0;
    while (offset < buffer.length) {
      const read = fs.readSync(fd, buffer, offset, buffer.length - offset, null);
      if (read <= 0) break; // shrank mid-read: keep the prefix we have
      offset += read;
    }
    return { content: buffer.toString('utf8'), bytes: offset, identity: { dev: stats.dev, ino: stats.ino } };
  } finally {
    fs.closeSync(fd);
  }
}

/** Result of resolving a tool path through the containment choke point. */
export interface ResolvedToolPath {
  /** Real (symlink-resolved) path of the workspace root. */
  realRoot: string;
  /** Resolved absolute target: real ancestor plus the not-yet-existing tail. */
  abs: string;
  /** `abs` relative to `realRoot` with posix separators; `.` for the root. */
  rel: string;
}

/**
 * THE single physical containment check for every kernel filesystem path.
 *
 * 1. Lexical: `path.resolve` the target inside the workspace root and reject
 *    `..`/absolute escapes.
 * 2. Physical: resolve the REAL path of the workspace root, then walk up to
 *    the deepest EXISTING ancestor of the target and resolve it through
 *    `fs.realpathSync` - a symlink inside the workspace pointing OUT is
 *    rejected, and a symlink pointing into `.aether`/`.git` is rejected by
 *    re-checking the reserved areas on the RESOLVED path (including the
 *    not-yet-existing tail).
 *
 * Throws a typed {@link KernelBoundaryError} with a stable `AETHER_*` code
 * (see ./errors) and the precise historical message naming the offending
 * input; callers translate the throw into their failure channel (tool error
 * event, gate denial or skipped diff hunk), and the kernel pipeline carries
 * the code additively into the failed outcome and the error event. Resolution
 * happens immediately before the caller's operation, which keeps the check
 * as TOCTOU-tight as the Node API allows; write paths additionally
 * re-resolve after parent-directory creation.
 */
export function resolveToolPath(workspaceRoot: string, relPath: string): ResolvedToolPath {
  if (typeof relPath !== 'string' || relPath.length === 0) {
    throw new KernelBoundaryError(
      AETHER_PATH_INVALID,
      `path must be a non-empty string: ${String(relPath)}`,
    );
  }
  const absRoot = path.resolve(workspaceRoot);
  const abs = path.resolve(absRoot, relPath);
  if (abs !== absRoot && !abs.startsWith(absRoot + path.sep)) {
    throw new KernelBoundaryError(AETHER_PATH_ESCAPE, `path escapes workspace root: ${relPath}`);
  }
  // Windows reports an over-long name as merely missing, so refuse it here as Linux does.
  if (path.relative(absRoot, abs).split(path.sep).some((part) => part.length > 255)) {
    throw new KernelBoundaryError(AETHER_PATH_UNRESOLVABLE, `path is not resolvable inside the workspace: ${relPath} (ENAMETOOLONG)`);
  }
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(absRoot);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'unknown';
    throw new KernelBoundaryError(
      AETHER_PATH_UNRESOLVABLE,
      `workspace root is not resolvable: ${absRoot} (${code})`,
    );
  }
  let probe = abs;
  const tail: string[] = [];
  for (let guard = 0; guard < RESOLUTION_GUARD_MAX; guard += 1) {
    let real: string;
    try {
      real = fs.realpathSync(probe);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        throw new KernelBoundaryError(
          AETHER_PATH_UNRESOLVABLE,
          `path is not resolvable inside the workspace: ${relPath} (${code ?? 'unknown'})`,
        );
      }
      // The tail components do not exist yet: remember them and resolve the
      // nearest existing ancestor instead. `abs` was already resolved
      // lexically, so no tail component can be `..`.
      tail.unshift(path.basename(probe));
      const parent = path.dirname(probe);
      if (parent === probe) {
        throw new KernelBoundaryError(AETHER_PATH_ESCAPE, `path escapes workspace root: ${relPath}`);
      }
      probe = parent;
      continue;
    }
    if (real !== realRoot && !real.startsWith(realRoot + path.sep)) {
      throw new KernelBoundaryError(
        AETHER_PATH_ESCAPE,
        `path escapes workspace root via symlink: ${relPath} (resolves to ${real})`,
      );
    }
    const resolved = tail.length === 0 ? real : path.join(real, ...tail);
    const rel = relativePosix(realRoot, resolved);
    // The JS realpath keeps the CALLER's spelling on case-insensitive volumes
    // (8.3 `GIT~1`, `AETHER~1`); the native one returns the on-disk name.
    const onDisk = relativePosix(fs.realpathSync.native(realRoot), fs.realpathSync.native(real));
    if (isReservedPath(rel) || isReservedPath(onDisk)) {
      throw new KernelBoundaryError(
        AETHER_PATH_RESERVED,
        `reserved path rejected: ${relPath} (resolves to ${rel})`,
      );
    }
    return { realRoot, abs: resolved, rel };
  }
  throw new KernelBoundaryError(
    AETHER_PATH_TOO_DEEP,
    `path is too deep to resolve inside the workspace: ${relPath}`,
  );
}

function relativePosix(realRoot: string, abs: string): string {
  const rel = path.relative(realRoot, abs);
  return rel.length > 0 ? rel.split(path.sep).join('/') : '.';
}

/**
 * Containment assertion for kernel-OWNED state locations (the ledger
 * database, the hidden snapshot repository, the managed keyfile directory):
 * the candidate must land STRICTLY INSIDE the workspace root - lexically,
 * AND physically (the nearest existing ancestor is resolved through
 * `realpath`, so a symlinked `.aether` cannot redirect kernel state into a
 * foreign workspace). A misconfigured absolute path (or a symlink spelling)
 * that resolves outside the root fails CLOSED at construction with a typed
 * {@link KernelBoundaryError} instead of silently writing tenant state into
 * another workspace.
 */
export function requireInsideWorkspace(workspaceRoot: string, candidate: string, what: string): string {
  const absRoot = path.resolve(workspaceRoot);
  const abs = path.resolve(absRoot, candidate);
  if (abs === absRoot || !abs.startsWith(absRoot + path.sep)) {
    throw new KernelBoundaryError(
      AETHER_PATH_ESCAPE,
      `${what} "${candidate}" resolves outside the workspace root (${absRoot})`,
    );
  }
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(absRoot);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'unknown';
    throw new KernelBoundaryError(
      AETHER_PATH_UNRESOLVABLE,
      `${what}: workspace root is not resolvable: ${absRoot} (${code})`,
    );
  }
  // Walk to the nearest EXISTING ancestor and require its REAL path to stay
  // inside the real root (the not-yet-existing tail is lexical and was
  // already boundary-checked above).
  let probe = abs;
  for (let guard = 0; guard < RESOLUTION_GUARD_MAX; guard += 1) {
    let real: string;
    try {
      real = fs.realpathSync(probe);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        throw new KernelBoundaryError(
          AETHER_PATH_UNRESOLVABLE,
          `${what} "${candidate}" is not resolvable inside the workspace (${code ?? 'unknown'})`,
        );
      }
      const parent = path.dirname(probe);
      if (parent === probe) {
        throw new KernelBoundaryError(
          AETHER_PATH_ESCAPE,
          `${what} "${candidate}" resolves outside the workspace root (${absRoot})`,
        );
      }
      probe = parent;
      continue;
    }
    if (real !== realRoot && !real.startsWith(realRoot + path.sep)) {
      throw new KernelBoundaryError(
        AETHER_PATH_ESCAPE,
        `${what} "${candidate}" resolves outside the workspace root via symlink (${real})`,
      );
    }
    return abs;
  }
  throw new KernelBoundaryError(AETHER_PATH_TOO_DEEP, `${what} "${candidate}" is too deep to resolve inside the workspace`);
}

/** Execution context handed to every built-in tool. */
export interface KernelToolContext {
  /** Absolute workspace root; every path is resolved inside it. */
  workspaceRoot: string;
  /** Sanitized child environment from the effect gate (no credentials). */
  env: NodeJS.ProcessEnv;
  /** Active models config: decides where API keys are sent, so tools may not change it. */
  modelsConfigPath?: string;
}

/** Uniform outcome of a built-in tool. */
export interface KernelToolOutcome {
  ok: boolean;
  exitCode: number;
  output: string;
  meta?: Record<string, unknown>;
}

export type KernelToolHandler = (
  args: Record<string, unknown>,
  ctx: KernelToolContext,
) => Promise<KernelToolOutcome> | KernelToolOutcome;

function fail(output: string): KernelToolOutcome {
  return { ok: false, exitCode: 1, output };
}

/**
 * Failed outcome carrying a stable boundary code (`meta.code`, additive): the
 * guard-level refusals the file tools translate into RESULTS (not throws)
 * stay machine-readable for enterprise consumers, exactly like the thrown
 * containment violations the kernel pipeline converts for them.
 */
function failCoded(output: string, code: string): KernelToolOutcome {
  return { ok: false, exitCode: 1, output, meta: { code } };
}

function requireString(value: unknown, tool: string, field: string): string {
  if (typeof value !== 'string') {
    throw new Error(`${tool}: "${field}" must be a string`);
  }
  return value;
}

function errnoCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

function isMissingFile(error: unknown): boolean {
  return errnoCode(error) === 'ENOENT';
}

function countOccurrences(text: string, needle: string): number {
  if (needle.length === 0) return 0;
  return text.split(needle).length - 1;
}

// ---------------------------------------------------------------------------
// file tools
// ---------------------------------------------------------------------------

function fileRead(args: Record<string, unknown>, ctx: KernelToolContext): KernelToolOutcome {
  const relPath = requireString(args.path, 'file_read', 'path');
  const resolved = resolveToolPath(ctx.workspaceRoot, relPath);
  let content: string;
  let bytes: number;
  try {
    ({ content, bytes } = readProtectedFile(resolved.abs, FILE_READ_MAX_BYTES));
  } catch (error) {
    if (isMissingFile(error)) return fail(`file not found: ${relPath}`);
    const guard = asFileGuardError(error);
    if (guard?.code === ERR_NOT_A_FILE) return failCoded(`not a readable file: ${relPath}`, ERR_NOT_A_FILE);
    if (guard?.code === ERR_FILE_TOO_LARGE) {
      return failCoded(
        `file is ${guard.size} bytes and exceeds the ${FILE_READ_MAX_BYTES}-byte read cap: ${relPath}`,
        ERR_FILE_TOO_LARGE,
      );
    }
    throw error; // ELOOP (TOCTOU), EACCES, ... — loud, fail closed
  }
  return {
    ok: true,
    exitCode: 0,
    output: truncateTail(content, FILE_READ_MAX_CHARS),
    meta: { path: relPath, bytes },
  };
}

/** On-disk spelling of an existing path; case-folded where the volume usually is. */
function pathIdentity(abs: string): string {
  let real = abs;
  try {
    real = fs.realpathSync.native(abs);
  } catch {
    // Not created yet: the lexical spelling is all there is.
  }
  // NTFS: `name::$DATA`, `name.` and `name ` all open `name`.
  if (process.platform === 'win32') real = real.replace(/[. ]*(:[^\\/]*)?$/, '');
  return process.platform === 'win32' || process.platform === 'darwin' ? real.toLowerCase() : real;
}

/** `resolveToolPath` for mutations: also refuses every file the model router may load. */
function resolveMutablePath(ctx: KernelToolContext, relPath: string): ResolvedToolPath {
  const target = resolveToolPath(ctx.workspaceRoot, relPath);
  const identity = pathIdentity(target.abs);
  const candidates = [path.join(ctx.workspaceRoot, 'models.config.json'), ctx.modelsConfigPath, process.env.AETHER_MODELS_CONFIG?.trim()];
  for (const candidate of candidates) {
    if (!candidate) continue;
    let config = path.resolve(candidate);
    try {
      config = resolveToolPath(ctx.workspaceRoot, path.relative(ctx.workspaceRoot, config)).abs;
    } catch {
      // Outside the workspace or already reserved: tools cannot reach it anyway.
    }
    if (pathIdentity(config) === identity) {
      throw new KernelBoundaryError(AETHER_PATH_RESERVED, `models config is read-only for tools: ${relPath}`);
    }
  }
  return target;
}

function fileWrite(args: Record<string, unknown>, ctx: KernelToolContext): KernelToolOutcome {
  const relPath = requireString(args.path, 'file_write', 'path');
  const content = requireString(args.content, 'file_write', 'content');
  const first = resolveMutablePath(ctx, relPath);
  fs.mkdirSync(path.dirname(first.abs), { recursive: true });
  // TOCTOU tightening: parent directories were just created, so the FULL
  // target path is resolvable now - re-run the containment check immediately
  // before the write so a symlink swapped into the created chain between
  // resolution and write is still caught.
  const final = resolveMutablePath(ctx, relPath);
  // The open itself additionally refuses a symlink at the final component
  // (O_NOFOLLOW): a link swapped in AFTER the re-resolution fails closed
  // with ELOOP instead of writing through it.
  try {
    writeProtected(final.abs, content);
  } catch (error) {
    if (asFileGuardError(error)?.code === ERR_NOT_A_FILE) {
      return failCoded(`not a writable regular file: ${relPath}`, ERR_NOT_A_FILE);
    }
    throw error;
  }
  const bytes = Buffer.byteLength(content, 'utf8');
  return { ok: true, exitCode: 0, output: `wrote ${relPath} (${bytes} bytes)`, meta: { path: relPath, bytes } };
}

function filePatch(args: Record<string, unknown>, ctx: KernelToolContext): KernelToolOutcome {
  const relPath = requireString(args.path, 'file_patch', 'path');
  const find = requireString(args.find, 'file_patch', 'find');
  const replace = requireString(args.replace, 'file_patch', 'replace');
  let content: string;
  try {
    // Bounded, symlink-refusing read (same cap as file_read): pre-fix the
    // whole target file was loaded into memory with no size check at all.
    content = readProtectedFile(resolveToolPath(ctx.workspaceRoot, relPath).abs, FILE_READ_MAX_BYTES).content;
  } catch (error) {
    if (isMissingFile(error)) return fail(`file not found: ${relPath}`);
    const guard = asFileGuardError(error);
    if (guard?.code === ERR_FILE_TOO_LARGE) {
      return failCoded(
        `file is ${guard.size} bytes and exceeds the ${FILE_READ_MAX_BYTES}-byte patch read cap: ${relPath}`,
        ERR_FILE_TOO_LARGE,
      );
    }
    throw error;
  }
  const replacements = countOccurrences(content, find);
  if (replacements === 0) {
    return fail(`patch target not found: ${relPath} (find string occurs 0 times)`);
  }
  const patched = content.split(find).join(replace);
  // Re-resolve immediately before the write (TOCTOU tightening, same as
  // file_write); the open refuses a final-component symlink via O_NOFOLLOW.
  writeProtected(resolveMutablePath(ctx, relPath).abs, patched);
  return {
    ok: true,
    exitCode: 0,
    output: `patched ${relPath} (${replacements} replacement${replacements === 1 ? '' : 's'})`,
    meta: { path: relPath, replacements },
  };
}

function fileDelete(args: Record<string, unknown>, ctx: KernelToolContext): KernelToolOutcome {
  const relPath = requireString(args.path, 'file_delete', 'path');
  const abs = resolveMutablePath(ctx, relPath).abs;
  try {
    fs.unlinkSync(abs);
  } catch (error) {
    if (isMissingFile(error)) return fail(`file not found: ${relPath}`);
    throw error;
  }
  return { ok: true, exitCode: 0, output: `deleted ${relPath}`, meta: { path: relPath } };
}

// ---------------------------------------------------------------------------
// shell_exec (argv form, never a shell)
// ---------------------------------------------------------------------------

interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  /** True when the child was killed because it exceeded the output capture cap. */
  bufferOverflowed: boolean;
  /** errno-style code when the child could not be started at all (ENOENT, EACCES...); null otherwise. */
  spawnError: string | null;
}

/**
 * Kills the child's whole process TREE. Children are spawned detached (they
 * become their own process-group leader), so a negative pid signal reaches
 * every descendant that stayed in the group - a timed-out command cannot
 * leave orphaned grandchildren behind.
 */
function killTree(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (pid === undefined) return;
  try {
    process.kill(-pid, signal);
    return;
  } catch {
    // The group is already gone, or group signals are unsupported: fall
    // through to the direct child only.
  }
  try {
    child.kill(signal);
  } catch {
    // Already dead - nothing to escalate to.
  }
}

function runProcess(
  file: string,
  argv: string[],
  options: { cwd: string; timeout: number; env: NodeJS.ProcessEnv },
): Promise<ExecResult> {
  return new Promise((resolve) => {
    let timedOut = false;
    let bufferOverflowed = false;
    let spawnError: string | null = null;
    let exitCode: number | null = null;
    let exited = false;
    let stdoutEnded = false;
    let stderrEnded = false;
    let settled = false;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let graceTimer: NodeJS.Timeout | undefined;
    let drainTimer: NodeJS.Timeout | undefined;

    let child: ChildProcess;
    try {
      child = spawn(file, argv, {
        cwd: options.cwd,
        env: options.env,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      // Synchronous validation failure - same channel as an async spawn error.
      resolve({
        stdout: '',
        stderr: '',
        exitCode: SPAWN_FAILURE_EXIT_CODE,
        timedOut: false,
        bufferOverflowed: false,
        spawnError: errorMessageCode(error),
      });
      return;
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalBytes = 0;

    const finish = (): void => {
      if (settled) return;
      settled = true;
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
      if (graceTimer !== undefined) clearTimeout(graceTimer);
      if (drainTimer !== undefined) clearTimeout(drainTimer);
      // Release the pipe fds now: grandchildren that inherited the write
      // ends would otherwise keep them open past the child's exit forever.
      child.stdout?.destroy();
      child.stderr?.destroy();
      // The direct child has exited (or never started), so anything still
      // alive in its process group is an ORPHANED descendant the command
      // left behind (e.g. a backgrounded helper). A captured shell_exec
      // result must not leak running processes past the call: kill the
      // group (a no-op when nothing survived — ESRCH is swallowed).
      killTree(child, 'SIGKILL');
      resolve({
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        exitCode: spawnError !== null ? SPAWN_FAILURE_EXIT_CODE : (exitCode ?? 1),
        timedOut,
        bufferOverflowed,
        spawnError,
      });
    };

    // The child exited; wait briefly for the final stdout/stderr chunks to
    // drain, then finish (never block on grandchildren holding the pipes).
    const afterExit = (): void => {
      if (stdoutEnded && stderrEnded) {
        finish();
        return;
      }
      drainTimer = setTimeout(finish, STREAM_DRAIN_GRACE_MS);
    };

    timeoutTimer = setTimeout(() => {
      timedOut = true;
      killTree(child, 'SIGTERM');
      // Escalate when the tree ignores the polite signal.
      graceTimer = setTimeout(() => killTree(child, 'SIGKILL'), KILL_GRACE_MS);
    }, options.timeout);

    const capture = (chunk: Buffer, sink: Buffer[]): void => {
      if (bufferOverflowed) return; // already over the cap: drop the flood
      if (totalBytes + chunk.length > SHELL_MAX_BUFFER_BYTES) {
        const room = SHELL_MAX_BUFFER_BYTES - totalBytes;
        if (room > 0) sink.push(chunk.subarray(0, room));
        bufferOverflowed = true;
        killTree(child, 'SIGKILL');
        return;
      }
      totalBytes += chunk.length;
      sink.push(chunk);
    };

    child.stdout?.on('data', (chunk: Buffer) => capture(chunk, stdoutChunks));
    child.stderr?.on('data', (chunk: Buffer) => capture(chunk, stderrChunks));
    child.stdout?.once('end', () => {
      stdoutEnded = true;
      if (exited) afterExit();
    });
    child.stderr?.once('end', () => {
      stderrEnded = true;
      if (exited) afterExit();
    });
    child.on('error', (error) => {
      // The command never ran (missing binary, unresolvable cwd, EACCES...).
      spawnError = errorMessageCode(error);
      finish();
    });
    child.on('exit', (code) => {
      exited = true;
      exitCode = code;
      afterExit();
    });
  });
}

/** errno-style code of a spawn failure, defaulting to a generic label. */
function errorMessageCode(error: unknown): string {
  return (error as NodeJS.ErrnoException)?.code ?? 'SPAWN_ERROR';
}

async function shellExec(args: Record<string, unknown>, ctx: KernelToolContext): Promise<KernelToolOutcome> {
  const command = args.command;
  if (!Array.isArray(command) || command.length === 0 || command.some((token) => typeof token !== 'string')) {
    throw new Error('shell_exec: "command" must be a non-empty array of strings');
  }
  const argv = command as string[];
  // Strict option validation: an ABSENT cwd/timeoutMs gets the documented
  // default; a PRESENT-but-invalid one is a caller bug and must fail loudly
  // instead of silently falling back to the default.
  if (args.cwd !== undefined && (typeof args.cwd !== 'string' || args.cwd.length === 0)) {
    throw new Error('shell_exec: "cwd" must be a non-empty string');
  }
  const cwdSpec = typeof args.cwd === 'string' ? args.cwd : '.';
  const cwd = resolveToolPath(ctx.workspaceRoot, cwdSpec).abs;
  if (
    args.timeoutMs !== undefined &&
    (typeof args.timeoutMs !== 'number' || !Number.isFinite(args.timeoutMs) || args.timeoutMs <= 0)
  ) {
    throw new Error('shell_exec: "timeoutMs" must be a positive finite number');
  }
  const requestedTimeout =
    typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs) && args.timeoutMs > 0
      ? args.timeoutMs
      : SHELL_DEFAULT_TIMEOUT_MS;
  const timeout = Math.min(requestedTimeout, SHELL_MAX_TIMEOUT_MS);
  const { stdout, stderr, exitCode, timedOut, bufferOverflowed, spawnError } = await runProcess(argv[0], argv.slice(1), {
    cwd,
    timeout,
    env: ctx.env,
  });
  const combined = `${stdout}${stderr}`;
  const meta: Record<string, unknown> = { command: argv.join(' ') };
  if (spawnError !== null) {
    // The command never started: report WHY instead of a fake "exit code 1".
    meta.spawnError = spawnError;
    return {
      ok: false,
      exitCode: SPAWN_FAILURE_EXIT_CODE,
      output: `command could not be started (${spawnError}): ${argv.join(' ')}`,
      meta,
    };
  }
  if (timedOut) meta.timedOut = true;
  if (bufferOverflowed) meta.outputTruncated = true;
  if (exitCode === 0 && !timedOut && !bufferOverflowed) {
    return { ok: true, exitCode: 0, output: combined, meta };
  }
  const output =
    combined.length > 0
      ? combined
      : timedOut
        ? `command timed out after ${timeout}ms: ${argv.join(' ')}`
        : bufferOverflowed
          ? `command output exceeded the ${SHELL_MAX_BUFFER_BYTES}-byte capture cap: ${argv.join(' ')}`
          : `command failed with exit code ${exitCode}: ${argv.join(' ')}`;
  return { ok: false, exitCode: timedOut || bufferOverflowed ? 1 : exitCode, output, meta };
}

/**
 * The kernel's built-in tool registry. The keys are contractual tool names
 * (they match the worker tool schemas of the plugin SDK); unknown tool
 * names never reach this map. Frozen: no layer may mutate the kernel's tool
 * surface at runtime (a hot-reloaded plugin must go through the registry,
 * never through this map).
 */
export const KERNEL_TOOLS: Readonly<Record<string, KernelToolHandler>> = Object.freeze({
  file_read: fileRead,
  file_write: fileWrite,
  file_patch: filePatch,
  file_delete: fileDelete,
  shell_exec: shellExec,
});
