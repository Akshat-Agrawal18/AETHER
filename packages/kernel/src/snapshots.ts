/**
 * AETHER Layer 1 - hidden content-addressed workspace snapshots.
 *
 * The snapshot store is a git object database that lives OUTSIDE the user's
 * own repository (GIT_DIR is fully redirected via the environment), so the
 * user's git history stays one hundred percent untouched. Every mutating
 * tool call is preceded by a commit of the whole workspace; restore() rewinds
 * the worktree deterministically by tree comparison plus `git read-tree`.
 *
 * All git access goes through `execFileSync` with argv arrays (no shell, so a
 * filename can never be re-parsed as an option or shell metacharacter) and a
 * captured stdio pipeline, so every operation is non-interactive and every
 * failure surfaces stderr in the thrown error. Object names (shas) are
 * validated as hex before they reach git. The git environment is scrubbed of
 * inherited `GIT_*` overrides and of global/system git config, so neither a
 * hostile parent process nor a hostile `~/.gitconfig` (e.g. `core.hooksPath`)
 * can hijack the hidden repository.
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isReservedPath, truncateTail } from '@aether/plugin-sdk';
import type { Sha, SnapshotStore } from '@aether/plugin-sdk';
import { FILE_READ_MAX_BYTES, FILE_READ_MAX_CHARS, readProtectedFile, requireInsideWorkspace, resolveToolPath } from './tools';

/** Options for {@link GitSnapshotStore}. */
export interface GitSnapshotStoreOptions {
  /** Workspace root that is snapshotted (the git work tree). */
  workspaceRoot: string;
  /** Hidden git directory used as GIT_DIR (e.g. `<workspace>/.aether/snapshots.git`). */
  gitDir: string;
  /** Ref that tracks the latest snapshot commit, e.g. `refs/aether/snapshots`. */
  ref: string;
  /**
   * Per-invocation git timeout in milliseconds (default 120s). Git runs are
   * synchronous, so an unbounded hang would deadlock the whole kernel; every
   * invocation is killed with SIGKILL at the cap.
   */
  gitTimeoutMs?: number;
}

/** Result of {@link GitSnapshotStore.verifyCommits}. */
export interface CommitVerification {
  ok: boolean;
  /** Snapshots whose commit object no longer exists (pruned/corrupted). */
  missing: string[];
}

/** Captured output limit for a single git invocation. */
const GIT_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
/** Detail limit for git error messages. */
const GIT_ERROR_MAX_CHARS = 2000;
/** Default per-invocation git timeout. */
export const GIT_DEFAULT_TIMEOUT_MS = 120_000;
/** Minimum per-invocation git timeout; smaller values are invalid, not clamped. */
const GIT_MIN_TIMEOUT_MS = 100;
/** Upper bound on divergence entries named in a restore failure message. */
const RESTORE_DIVERGENCE_MAX_ENTRIES = 10;
/**
 * Workspace entries that are never part of a snapshot. Every entry here is a
 * deliberate bloat/interference trade-off AND a rewind-coverage trade-off:
 * files under these paths are not restored by `restore()`. Runtime-internal
 * (`.aether/`, `.git/`) and reproducible build outputs only - never a generic
 * user directory name, which would silently break rewind for user files.
 */
const EXCLUDED_ENTRIES: readonly string[] = [
  '.aether/',
  '.git/',
  'node_modules/',
  'dist/',
  '.next/',
  '*.log',
];
const BASELINE_MESSAGE = 'aether: baseline';
const COMMIT_PREFIX = 'aether: ';
/** Hex object name accepted from callers (full sha-1/sha-256 or an abbreviation). */
const SHA_PATTERN = /^[0-9a-f]{4,64}$/i;
/** Characters a tracking ref name may consist of (before the policy checks). */
const REF_NAME_PATTERN = /^[A-Za-z0-9/_.-]+$/;

function assertValidSha(operation: string, sha: string): void {
  if (typeof sha !== 'string' || !SHA_PATTERN.test(sha)) {
    throw new Error(`${operation}: invalid snapshot sha: ${String(sha)}`);
  }
}

/**
 * Ref-name policy: the ref reaches git as a single argv element, so it must
 * never be parseable as an option (no leading '-'), and it must be a legal
 * ref name (no whitespace/control/NUL, no '..' traversal, no '.lock'
 * suffix, no trailing slash). The ref comes from workspace config — validated
 * here so a hostile config can never turn `git update-ref <ref>` into a
 * different git operation.
 */
function assertValidRef(ref: string): string {
  if (
    typeof ref !== 'string' ||
    ref.length === 0 ||
    ref.startsWith('-') ||
    ref.startsWith('/') ||
    ref.endsWith('/') ||
    ref.includes('..') ||
    ref.endsWith('.lock') ||
    !REF_NAME_PATTERN.test(ref)
  ) {
    throw new Error(
      `GitSnapshotStore: invalid snapshots ref ${JSON.stringify(String(ref).slice(0, 80))}: ` +
        'must be a non-empty git ref name (no leading "-", no whitespace or control characters, ' +
        'no "..", no ".lock" suffix)',
    );
  }
  return ref;
}

function assertValidTreePath(operation: string, relPath: string): void {
  if (
    typeof relPath !== 'string' ||
    relPath.length === 0 ||
    relPath.startsWith('-') ||
    path.isAbsolute(relPath) ||
    relPath.split(/[\\/]/).some((segment) => segment === '..' || segment.length === 0)
  ) {
    throw new Error(`${operation}: invalid workspace-relative path: ${String(relPath)}`);
  }
}

/**
 * Hidden content-addressed snapshot store implementing the
 * {@link SnapshotStore} contract.
 */
export class GitSnapshotStore implements SnapshotStore {
  private readonly workspaceRoot: string;
  private readonly gitDir: string;
  private readonly ref: string;
  private readonly gitTimeoutMs: number;
  private readonly gitEnv: NodeJS.ProcessEnv;

  constructor(options: GitSnapshotStoreOptions) {
    // Relative locations resolve against the WORKSPACE ROOT (never the
    // process cwd, which could move the hidden repo outside the workspace).
    // The git dir must additionally land STRICTLY INSIDE the workspace -
    // lexically AND physically (a symlinked `.aether`, or an absolute
    // `snapshotsGitDir` from a config, can never point tenant A's snapshot
    // store into tenant B's workspace: construction fails closed).
    this.workspaceRoot = path.resolve(options.workspaceRoot);
    this.gitDir = requireInsideWorkspace(
      this.workspaceRoot,
      options.gitDir,
      'GitSnapshotStore: snapshotsGitDir',
    );
    this.ref = assertValidRef(options.ref);
    if (
      options.gitTimeoutMs !== undefined &&
      (typeof options.gitTimeoutMs !== 'number' ||
        !Number.isFinite(options.gitTimeoutMs) ||
        options.gitTimeoutMs < GIT_MIN_TIMEOUT_MS)
    ) {
      throw new Error(
        `GitSnapshotStore: gitTimeoutMs must be a finite number >= ${GIT_MIN_TIMEOUT_MS}, got ${String(options.gitTimeoutMs)}`,
      );
    }
    this.gitTimeoutMs = options.gitTimeoutMs ?? GIT_DEFAULT_TIMEOUT_MS;
    this.gitEnv = buildGitEnv(this.gitDir, this.workspaceRoot);
  }

  /**
   * Creates the hidden repository on first use: `git init` with a fully
   * redirected GIT_DIR, a deterministic identity, an info/exclude that keeps
   * runtime-internal directories out of the snapshots, one baseline commit
   * and the tracking ref. The exclude file is refreshed on every call, so a
   * repository created by an older kernel version self-heals to the current
   * exclusion list.
   */
  ensureRepo(): void {
    if (fs.existsSync(path.join(this.gitDir, 'HEAD'))) {
      this.writeExcludeFile();
      return;
    }
    fs.mkdirSync(path.join(this.gitDir, 'info'), { recursive: true });
    this.run(['init']);
    this.run(['config', 'core.bare', 'false']);
    this.run(['config', 'user.name', 'AETHER Kernel']);
    this.run(['config', 'user.email', 'kernel@aether.local']);
    this.run(['config', 'core.autocrlf', 'false']);
    this.writeExcludeFile();
    this.run(['add', '-A']);
    const hasPendingChanges = this.run(['status', '--porcelain']).trim().length > 0;
    if (hasPendingChanges) {
      this.run(['commit', '-q', '-m', BASELINE_MESSAGE]);
    } else {
      this.run(['commit', '-q', '--allow-empty', '-m', BASELINE_MESSAGE]);
    }
    this.run(['update-ref', this.ref, 'HEAD']);
  }

  /** (Re)writes the runtime-owned info/exclude of the hidden repository. */
  private writeExcludeFile(): void {
    const infoDir = path.join(this.gitDir, 'info');
    fs.mkdirSync(infoDir, { recursive: true });
    fs.writeFileSync(path.join(infoDir, 'exclude'), `${EXCLUDED_ENTRIES.join('\n')}\n`, 'utf8');
  }

  /**
   * Creates a content-addressed snapshot of the workspace. Idempotent: when
   * nothing changed since the last commit, the existing sha is returned with
   * `filesChanged: 0` and no commit is produced. Session attribution is NOT
   * stored in git: the caller records it in the ledger (`recordSnapshot`),
   * which is the single source of truth for who triggered a snapshot.
   */
  snapshot(label: string, _sessionId?: string): { sha: Sha; filesChanged: number } {
    this.ensureRepo();
    this.run(['add', '-A']);
    const changedPaths = this.run(['status', '--porcelain'])
      .split('\n')
      .filter((line) => line.trim().length > 0);
    if (changedPaths.length === 0) {
      const head = this.tryRun(['rev-parse', 'HEAD']);
      if (head !== null) {
        return { sha: head.trim(), filesChanged: 0 };
      }
      this.run(['commit', '-q', '--allow-empty', '-m', this.commitMessage(label)]);
    } else {
      this.run(['commit', '-q', '-m', this.commitMessage(label)]);
    }
    const sha = this.run(['rev-parse', 'HEAD']).trim();
    this.run(['update-ref', this.ref, sha]);
    return { sha, filesChanged: changedPaths.length };
  }

  /**
   * Deterministically restores the workspace's TRACKED state to the tree of
   * `sha` and fails loudly whenever it cannot:
   *
   * 1. `git read-tree -u --reset` rewrites tracked state — but when it cannot
   *    create/update a file (unwritable path) it hard-fails, while a failed
   *    UNLINK only WARNS and still exits 0.
   * 2. The planned removals (files in the latest tree but not in the target)
   *    are removed independently through the kernel's containment choke
   *    point: a file that cannot be removed (EACCES, EPERM, ...) aborts the
   *    restore — a partially restored worktree must never report success.
   * 3. Verification: `git status --porcelain` must show zero UNSTAGED
   *    modification/deletion entries afterwards — staged entries are the
   *    expected revert, untracked entries are deliberately left alone (the
   *    provenance began-fallback rewind of the last step depends on
   *    never-committed output surviving; tracked-state exactness is the
   *    kernel's contract, not whole-worktree exactness).
   *
   * The restored state is then committed and the tracking ref is moved to
   * it, so HEAD and the ref keep describing the worktree exactly — otherwise
   * the next idempotent `snapshot()` would return the PRE-rewind commit and
   * a later rewind-by-`began` would silently resurrect reverted files.
   * The seal commits the INDEX — which `read-tree -u --reset` has just set
   * to EXACTLY the target tree — and deliberately NOT `add -A`: untracked
   * files (the never-committed post-effect output the began-fallback rewind
   * compat above depends on) stay untracked, so a REPEATED rewind (the
   * crash-retry of an interrupted rewind, or simply rewinding again)
   * treats them exactly like the first rewind did instead of computing them
   * as "in the latest tree but not in the target" and removing them. The
   * next `snapshot()` still commits the whole worktree as designed.
   * Returns the removed paths and the elapsed milliseconds.
   */
  restore(sha: string): { removedFiles: string[]; elapsedMs: number } {
    this.ensureRepo();
    assertValidSha('restore', sha);
    if (this.tryRun(['cat-file', '-e', `${sha}^{commit}`]) === null) {
      throw new Error(`restore: unknown snapshot commit: ${sha}`);
    }
    const startedAt = performance.now();
    const latest =
      this.tryRun(['rev-parse', this.ref])?.trim() ?? this.tryRun(['rev-parse', 'HEAD'])?.trim() ?? null;
    const latestFiles = latest !== null ? this.listTreeFiles(latest) : [];
    const targetFiles = new Set(this.listTreeFiles(sha));
    const removedFiles = latestFiles.filter((file) => !targetFiles.has(file));
    this.run(['read-tree', '-u', '--reset', sha]);
    for (const relPath of removedFiles) {
      this.removeWorkspaceFile(relPath);
    }
    // Verification: only STAGED divergence (index vs HEAD — the revert being
    // applied) is expected now; an unstaged modification or deletion means
    // git skipped a required update (it only WARNED) and the worktree did
    // not reach the target tree's tracked state.
    const divergence = this.run(['status', '--porcelain'])
      .split('\n')
      .filter((line) => line.length >= 2 && line[0] !== '?' && line[1] !== ' ');
    if (divergence.length > 0) {
      throw new Error(
        `restore: worktree did not reach the target tree of ${sha}: ` +
          `${divergence.slice(0, RESTORE_DIVERGENCE_MAX_ENTRIES).join('; ')} ` +
          '(git skipped a required update — check for unwritable paths)',
      );
    }
    // Seal the restored state: HEAD and the tracking ref now describe the
    // index — the target tree — exactly. Committing the index (NOT `add -A`)
    // keeps never-committed files untracked, preserving idempotent repeated
    // rewinds (see the method doc above).
    this.run(['commit', '-q', '--allow-empty', '-m', `aether: restore ${sha.slice(0, 12)}`]);
    const restoredHead = this.run(['rev-parse', 'HEAD']).trim();
    this.run(['update-ref', this.ref, restoredHead]);
    return { removedFiles, elapsedMs: performance.now() - startedAt };
  }

  /** Unified diff of the current worktree against `fromSha`. */
  diff(fromSha: string): string {
    this.ensureRepo();
    if (fromSha.trim().length === 0) return '';
    assertValidSha('diff', fromSha);
    const tracked = this.run(['diff', fromSha]);
    // `git diff <commit>` does not show untracked files — but AETHER captures
    // the diff directly after a mutation, before the next snapshot commits
    // the new file. Synthesize new-file hunks for every untracked path so the
    // provenance HOW channel is complete for created files. Untracked entries
    // that fail the kernel's physical containment check (e.g. a symlink
    // planted in the workspace pointing OUT) are refused: their content must
    // never be exfiltrated into the ledger. `-z` yields EXACT paths — git
    // C-quotes unusual names (newlines, spaces) in the line-based form, which
    // would silently drop their hunks.
    const untracked = this.tryRun(['ls-files', '--others', '--exclude-standard', '-z']);
    if (untracked === null || untracked.length === 0) return tracked;
    const blocks: string[] = [];
    if (tracked.length > 0) blocks.push(tracked);
    for (const relPath of untracked.split('\0').filter((line) => line.length > 0)) {
      let content: string;
      try {
        const resolved = resolveToolPath(this.workspaceRoot, relPath).abs;
        // Protected read (lstat guard + O_NOFOLLOW + fstat size cap on the
        // SAME fd): a path swapped to an escaping symlink AFTER the
        // containment resolution fails with ELOOP here instead of leaking
        // the outside content into the ledger, and an oversized file is
        // never loaded at all.
        content = readProtectedFile(resolved, FILE_READ_MAX_BYTES).content;
      } catch {
        // Unreadable, missing, oversized, or NOT contained inside the
        // workspace: no hunk.
        continue;
      }
      if (content.includes('\0')) continue; // binary files: no textual hunk
      const body = truncateTail(content, FILE_READ_MAX_CHARS)
        .split('\n')
        .map((line) => `+${line}`)
        .join('\n')
        .replace(/\n$/, '');
      blocks.push(
        `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\n--- /dev/null\n+++ b/${relPath}\n${body}\n`,
      );
    }
    return blocks.join('\n');
  }

  /** File content at `sha` for a workspace-relative path, or null when absent. */
  readFileAt(sha: string, relPath: string): string | null {
    assertValidSha('readFileAt', sha);
    assertValidTreePath('readFileAt', relPath);
    return this.tryRun(['show', `${sha}:${relPath}`]);
  }

  /** Commit id of the tracking ref, or null when no snapshot exists yet. */
  latestSha(): Sha | null {
    const resolved = this.tryRun(['rev-parse', this.ref]);
    if (resolved === null) return null;
    const sha = resolved.trim();
    return sha.length > 0 ? sha : null;
  }

  /**
   * Verifies that every given commit object still exists in the snapshot
   * store. The ledger records the snapshot shas it depends on; this check
   * lets a caller (health endpoint, rewind preflight) fail closed BEFORE a
   * rewind discovers a pruned object mid-restore.
   */
  verifyCommits(shas: string[]): CommitVerification {
    const missing: string[] = [];
    for (const sha of shas) {
      assertValidSha('verifyCommits', sha);
      if (this.tryRun(['cat-file', '-e', `${sha}^{commit}`]) === null) {
        missing.push(sha);
      }
    }
    return { ok: missing.length === 0, missing };
  }

  /**
   * Compacts the object store (`git gc`). SAFE BY CONSTRUCTION for anything
   * the ledger references: snapshot commits form a linear chain and every
   * recorded sha is an ancestor of the tracking ref, so `git gc` can only
   * remove genuinely unreachable objects. Runs with the repository's default
   * prune grace period (two weeks) as a second belt-and-braces margin.
   */
  gc(): void {
    this.run(['gc', '--quiet']);
  }

  // --- internals ---------------------------------------------------------------

  /** Lists every file path recorded in the tree of `refLike` (exact, NUL-delimited). */
  private listTreeFiles(refLike: string): string[] {
    return this.run(['-c', 'core.quotePath=false', 'ls-tree', '-r', '--name-only', '-z', refLike])
      .split('\0')
      .filter((line) => line.length > 0);
  }

  /**
   * Unlinks a restored-away file. The path comes from the snapshot store's
   * own tree listing, but it still goes through the kernel's physical
   * containment choke point (symlink escapes and reserved areas are refused)
   * before anything is removed. Already-missing files never throw; every
   * OTHER failure (EACCES, EPERM, ...) fails the restore loudly — a restore
   * that could not remove a reverted file must never report success.
   */
  private removeWorkspaceFile(relPath: string): void {
    if (relPath.length === 0 || isReservedPath(relPath)) return;
    let abs: string;
    try {
      abs = resolveToolPath(this.workspaceRoot, relPath).abs;
    } catch {
      // Refuse to follow anything that escapes the workspace or lands in a
      // reserved area: a restore never deletes outside its own worktree.
      return;
    }
    if (abs === this.workspaceRoot || !abs.startsWith(this.workspaceRoot + path.sep)) return;
    try {
      fs.rmSync(abs, { force: true });
    } catch (error) {
      // force:true already tolerates ENOENT; anything left is a REAL failure.
      const code = (error as NodeJS.ErrnoException).code ?? 'unknown';
      throw new Error(
        `restore: could not remove "${relPath}" from the workspace (${code}): ` +
          'the worktree is only partially restored',
      );
    }
  }

  /** Commit message with the label sanitized to a single safe line. */
  private commitMessage(label: string): string {
    const sanitized = label
      .replace(/[\r\n\u0000]+/g, ' ')
      .trim()
      .slice(0, 200);
    return `${COMMIT_PREFIX}${sanitized.length > 0 ? sanitized : 'snapshot'}`;
  }

  private run(args: string[]): string {
    try {
      return this.execGit(args);
    } catch (error) {
      throw new Error(`git ${args.join(' ')} failed: ${truncateTail(this.failureDetail(error), GIT_ERROR_MAX_CHARS)}`);
    }
  }

  private tryRun(args: string[]): string | null {
    try {
      return this.execGit(args);
    } catch {
      return null;
    }
  }

  private execGit(args: string[]): string {
    try {
      return execFileSync('git', args, {
        cwd: this.workspaceRoot,
        env: this.gitEnv,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: GIT_MAX_BUFFER_BYTES,
        timeout: this.gitTimeoutMs,
        killSignal: 'SIGKILL',
      });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'ETIMEDOUT') {
        throw new Error(
          `git ${args.join(' ')} timed out after ${this.gitTimeoutMs}ms (killed)`,
        );
      }
      const detail = this.failureDetail(error);
      // A STALE lock from a killed git process is the one failure an operator
      // can act on directly - make the remedy explicit instead of a bare git
      // stderr dump. (A permission failure on the same path must NOT trigger
      // the hint: there is no stale lock to remove in that case.)
      if (/index\.lock/.test(detail) && /File exists/.test(detail)) {
        throw new Error(
          `${detail} (stale index.lock at ${path.join(this.gitDir, 'index.lock')} may need manual removal)`,
        );
      }
      throw error;
    }
  }

  private failureDetail(error: unknown): string {
    const candidate = error as { stderr?: Buffer | string; message?: string };
    let stderr = '';
    if (typeof candidate.stderr === 'string') {
      stderr = candidate.stderr;
    } else if (Buffer.isBuffer(candidate.stderr)) {
      stderr = candidate.stderr.toString('utf8');
    }
    const detail = stderr.trim().length > 0 ? stderr.trim() : (candidate.message ?? String(error)).trim();
    return detail.length > 0 ? detail : 'unknown git failure';
  }
}

/**
 * Builds the git child environment: the parent environment minus EVERY
 * inherited `GIT_*` override (GIT_INDEX_FILE, GIT_OBJECT_DIRECTORY,
 * GIT_CEILING_DIRECTORIES, ... could silently redirect or corrupt the hidden
 * repository), plus the two redirects we own. Global and system git config
 * are disabled, so a hostile `~/.gitconfig` (for example `core.hooksPath`
 * pointing at executable hooks, or `core.fsmonitor`) can never hijack a
 * snapshot commit; the repository's own local config is the only input.
 */
function buildGitEnv(gitDir: string, workspaceRoot: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (key.startsWith('GIT_')) continue;
    env[key] = value;
  }
  env.GIT_DIR = gitDir;
  env.GIT_WORK_TREE = workspaceRoot;
  env.GIT_TERMINAL_PROMPTS = '0';
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = '/dev/null';
  return env;
}
