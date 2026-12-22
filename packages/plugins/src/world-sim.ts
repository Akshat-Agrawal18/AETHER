/**
 * AETHER world-sim — copy-on-write shadow verification gate.
 *
 * Before a mutating effect may touch the real workspace, world-sim proves it:
 * a throwaway overlay directory is created, the workspace entries are linked
 * into it, the PROPOSED change is materialized on top of those links (real
 * copy-on-write: parent directories are re-materialized so a write can never
 * leak through a symlink into the workspace), and the verification commands
 * run inside the overlay. Only an overlay that passes every check unlocks the
 * real effect; anything else fails closed.
 */

import {
  MUTATING_TOOLS,
  Services,
  definePlugin,
  errorMessage,
  randomId,
  resolveWithin,
  truncateTail,
  type AetherPlugin,
  type CandidateEvaluation,
  type EffectDecision,
  type MutatingEffectRequest,
  type PluginContext,
  type VerificationOutcome,
} from '@aether/plugin-sdk';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  compactMessages,
  estimateTokensOf,
  isBoundedRule,
  type CompactionFixture,
  type CompactionRule,
} from './compaction';

/** Wall-clock budget for a single verification command. */
const VERIFICATION_TIMEOUT_MS = 60_000;
const MAX_LOG_BUFFER = 8 * 1024 * 1024;
/**
 * Hard byte cap on one shadow read of a `file_patch` target. It mirrors the
 * kernel tool layer's own fixed patch-read cap (4 MiB): the kernel's
 * `file_patch` refuses a larger target with a typed denial, so a target this
 * large can never take the real effect — the shadow gate must not read it
 * UNBOUNDED first (a multi-GB workspace file would OOM the verification
 * layer before the kernel's clean refusal ever ran). Failing closed here is
 * therefore never a false denial: it refuses exactly what the kernel refuses.
 */
export const SHADOW_READ_MAX_BYTES = 4 * 1024 * 1024;
/** Tags whose openings and closings must balance in a HTML document. */
const HTML_TAGS = ['html', 'head', 'body', 'div', 'section', 'script', 'style'];

/**
 * Overlay directories belonging to IN-FLIGHT verifications. Two concurrent
 * evaluations share one overlay root, and `cleanupOverlays` used to count
 * them toward `keepOverlays` — a finishing evaluation could prune the
 * OTHER evaluation's ACTIVE overlay mid-verification (verification commands
 * whose cwd vanished under them fail, poisoning the verdict of an effect that
 * was fine). Pruning therefore only ever touches overlays that are neither
 * live nor freshly removed here; crashed-run leftovers are still bounded by
 * `keepOverlays`.
 */
const activeOverlays = new Set<string>();

export function createWorldSimPlugin(): AetherPlugin {
  let ctx: PluginContext | undefined;
  return definePlugin({
    manifest: {
      name: 'world-sim',
      version: '0.1.0',
      description:
        'Shadow verification gate: proves every mutating effect in a copy-on-write workspace overlay before it may touch the real workspace, and falsifies evolution candidates by deterministic replay before promotion.',
      capabilities: ['shadow-verification', 'effect-gate', 'candidate-evaluation'],
    },
    onLoad: (pluginCtx) => {
      ctx = pluginCtx;
    },
    onUnload: () => {
      ctx = undefined;
    },
    hooks: {
      onEffect: (req) => runShadowVerification(ctx, req),
    },
  });
}

async function runShadowVerification(
  ctx: PluginContext | undefined,
  req: MutatingEffectRequest,
): Promise<EffectDecision> {
  // An unloaded plugin keeps kernel defaults: world-sim enabled, derived
  // verifiers, overlay under the workspace's .aether directory.
  const worldSim = ctx
    ? ctx.config.worldSim
    : {
        enabled: true,
        commands: [] as string[],
        overlayRoot: path.join(req.workspaceRoot, '.aether', 'worldsim'),
        maxLogChars: 8_000,
        keepOverlays: 2,
      };
  if (!worldSim.enabled) return { allow: true };
  if (!MUTATING_TOOLS.includes(req.tool)) return { allow: true };

  const overlayRoot = path.resolve(worldSim.overlayRoot);
  let overlayDir: string | undefined;
  try {
    fs.mkdirSync(overlayRoot, { recursive: true });
    overlayDir = path.join(overlayRoot, `ov-${randomId('ws')}`);
    fs.mkdirSync(overlayDir, { recursive: true });
    activeOverlays.add(overlayDir);

    if (req.tool === 'shell_exec' || worldSim.commands.length > 0) {
      copyTree(req.workspaceRoot, overlayDir, overlayRoot);
    } else {
      mirrorEntries(req.workspaceRoot, overlayDir);
    }
    const affected = materializeProposedChange(req, overlayDir);
    const outcome =
      worldSim.commands.length > 0
        ? await runCommandList(worldSim.commands, overlayDir, worldSim.maxLogChars)
        : await deriveAndRun(worldSim, req, overlayDir, affected);

    const ledger = ctx?.services.tryResolve(Services.Ledger);
    if (outcome.exitCode === 0) {
      if (ledger) {
        ledger.appendEvent({
          sessionId: req.sessionId,
          kind: 'verify_pass',
          toolName: req.tool,
          payload: { tool: req.tool, command: outcome.command, exitCode: outcome.exitCode, log: outcome.log },
        });
      }
      return { allow: true };
    }
    if (ledger) {
      ledger.appendEvent({
        sessionId: req.sessionId,
        kind: 'verify_fail',
        toolName: req.tool,
        exitCode: 1,
        payload: { tool: req.tool, command: outcome.command, exitCode: outcome.exitCode, log: outcome.log },
      });
    }
    return {
      allow: false,
      simulated: true,
      reason: `world-sim verification failed: ${outcome.command} (exit ${outcome.exitCode})`,
      verification: outcome,
    };
  } catch (error) {
    return { allow: false, reason: `world-sim error: ${errorMessage(error)}` };
  } finally {
    // Retire from the active set BEFORE pruning: this evaluation's own overlay
    // is removed outright below, and the prune must not count it.
    if (overlayDir) activeOverlays.delete(overlayDir);
    cleanupOverlays(overlayDir, overlayRoot, worldSim.keepOverlays);
  }
}

// ---------------------------------------------------------------------------
// Overlay construction
// ---------------------------------------------------------------------------

/**
 * Real copies for runs that execute commands: a command writing to an existing
 * file through a link would change the workspace. `node_modules` stays linked.
 */
function copyTree(sourceDir: string, destDir: string, overlayRoot: string): void {
  for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
    const source = path.join(sourceDir, entry.name);
    const dest = path.join(destDir, entry.name);
    if (entry.name === '.aether' || entry.name === '.git' || source === overlayRoot) continue;
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') {
        fs.symlinkSync(source, dest, 'junction');
        continue;
      }
      fs.mkdirSync(dest);
      copyTree(source, dest, overlayRoot);
    } else if (entry.isFile()) {
      fs.copyFileSync(source, dest, fs.constants.COPYFILE_FICLONE);
    }
  }
}

/**
 * Materializes the PROPOSED change into the overlay (copy-on-write):
 * - `file_write`  → writes the proposed content to the overlay path
 * - `file_patch`  → reads the CURRENT file from the workspace, applies the
 *                   same find/replace semantics as the kernel tool, writes the
 *                   result into the overlay
 * - `file_delete` → unlinks the overlay path (when it is a symlink, only the
 *                   link is removed, never the workspace file)
 * - `shell_exec`  → nothing; the verification run itself produces the effects
 *
 * Returns the affected overlay path for file tools, undefined for shell_exec.
 */
function materializeProposedChange(req: MutatingEffectRequest, overlayDir: string): string | undefined {
  const args = req.args ?? {};
  const rel = typeof args.path === 'string' ? args.path : '';
  switch (req.tool) {
    case 'file_write': {
      if (rel === '') throw new Error('file_write: missing path argument');
      const target = materializeParentChain(req.workspaceRoot, overlayDir, rel);
      breakSymbolicLink(target);
      fs.writeFileSync(target, typeof args.content === 'string' ? args.content : String(args.content ?? ''), 'utf8');
      return target;
    }
    case 'file_patch': {
      if (rel === '') throw new Error('file_patch: missing path argument');
      const source = resolveWithin(req.workspaceRoot, rel);
      if (!fs.existsSync(source)) throw new Error(`file_patch: file not found in workspace: ${rel}`);
      // Bounded read (see SHADOW_READ_MAX_BYTES): a target the kernel's own
      // file_patch tool cannot read must be refused HERE, cheaply and cleanly,
      // instead of buffering it whole into the shadow gate.
      let size: number;
      try {
        size = fs.statSync(source).size;
      } catch (error) {
        throw new Error(`file_patch: target "${rel}" is not statable: ${errorMessage(error)}`);
      }
      if (size > SHADOW_READ_MAX_BYTES) {
        throw new Error(
          `file_patch: target "${rel}" is ${size} bytes and exceeds the shadow read cap of ${SHADOW_READ_MAX_BYTES} bytes — ` +
            'the kernel patch tool refuses the same target, so the effect can never run',
        );
      }
      const original = fs.readFileSync(source, 'utf8');
      const find = typeof args.find === 'string' ? args.find : String(args.find ?? '');
      if (find === '') throw new Error(`file_patch: empty search string: ${rel}`);
      if (!original.includes(find)) throw new Error(`file_patch: search string not found in ${rel}`);
      const replace = typeof args.replace === 'string' ? args.replace : String(args.replace ?? '');
      const target = materializeParentChain(req.workspaceRoot, overlayDir, rel);
      breakSymbolicLink(target);
      fs.writeFileSync(target, original.split(find).join(replace), 'utf8');
      return target;
    }
    case 'file_delete': {
      if (rel === '') throw new Error('file_delete: missing path argument');
      const target = materializeParentChain(req.workspaceRoot, overlayDir, rel);
      try {
        fs.lstatSync(target);
        fs.unlinkSync(target);
      } catch {
        // Already absent from the overlay: deleting is a no-op there.
      }
      return target;
    }
    default:
      return undefined;
  }
}

/**
 * Walks the parent chain of `rel` inside the overlay and converts every
 * symlinked directory on the way into a real directory populated with
 * symlinks of the original entries. This is what makes nested writes true
 * copy-on-write: writing `sub/app.js` replaces the `sub` symlink with a real
 * overlay directory instead of writing through the link into the workspace.
 * Returns the overlay path of `rel` itself (unchanged; callers break its
 * symlink when a real file must be written).
 */
function materializeParentChain(workspaceRoot: string, overlayDir: string, rel: string): string {
  const parts = relativePartsInside(overlayDir, rel);
  let current = overlayDir;
  for (let i = 0; i < parts.length - 1; i++) {
    const next = path.join(current, parts[i]);
    const sourceDir = path.join(workspaceRoot, ...parts.slice(0, i + 1));
    let stat: fs.Stats | undefined;
    try {
      stat = fs.lstatSync(next);
    } catch {
      stat = undefined;
    }
    if (stat === undefined || stat.isSymbolicLink()) {
      if (stat?.isSymbolicLink()) fs.rmSync(next, { force: true });
      fs.mkdirSync(next, { recursive: true });
      if (isRealDirectory(sourceDir)) mirrorEntries(sourceDir, next);
    }
    current = next;
  }
  return path.join(current, parts[parts.length - 1] ?? '');
}

/** Validated relative segments of `rel` inside `root` (never escapes). */
function relativePartsInside(root: string, rel: string): string[] {
  const abs = resolveWithin(root, rel);
  return path.relative(path.resolve(root), abs).split(path.sep).filter((part) => part.length > 0 && part !== '.');
}

function isRealDirectory(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Symlinks the entries of `sourceDir` into `destDir`. Links and `.aether`/`.git`
 * are skipped so cycles can never form. Windows without the symlink privilege
 * gets junctions for directories and copies for files.
 */
function mirrorEntries(sourceDir: string, destDir: string): void {
  for (const entry of fs.readdirSync(sourceDir)) {
    if (entry === '.aether' || entry === '.git') continue;
    const source = path.join(sourceDir, entry);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(source);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink()) continue;
    const dest = path.join(destDir, entry);
    if (stat.isDirectory()) {
      fs.symlinkSync(source, dest, 'junction');
      continue;
    }
    try {
      fs.symlinkSync(source, dest, 'file');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
      fs.copyFileSync(source, dest, fs.constants.COPYFILE_FICLONE);
    }
  }
}

/** Unlinks `target` when it is a symlink so writes create a real overlay file. */
function breakSymbolicLink(target: string): void {
  try {
    if (fs.lstatSync(target).isSymbolicLink()) fs.unlinkSync(target);
  } catch {
    // Absent targets are written fresh.
  }
}

// ---------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------

/** Runs the configured commands (whitespace-split argv) in the overlay. */
async function runCommandList(
  commands: string[],
  overlayDir: string,
  maxLogChars: number,
): Promise<VerificationOutcome> {
  const list = commands.map((command) => command.trim()).filter((command) => command.length > 0);
  let last: VerificationOutcome = { command: '(no verification commands)', exitCode: 0, log: '' };
  for (const command of list) {
    const argv = command.split(/\s+/);
    last = await execVerification(command, argv[0] ?? '', argv.slice(1), overlayDir, maxLogChars);
    if (last.exitCode !== 0) return last;
  }
  return last;
}

/** Derives the verification from the tool and the affected path extension. */
async function deriveAndRun(
  worldSim: { maxLogChars: number },
  req: MutatingEffectRequest,
  overlayDir: string,
  affected: string | undefined,
): Promise<VerificationOutcome> {
  if (req.tool === 'shell_exec') {
    // Run the proposed command itself in the overlay; its side effects land
    // on overlay copies only, and its exit code is the verification verdict.
    const argv = Array.isArray(req.args.command) ? req.args.command.map(String) : [];
    const cwdRel = typeof req.args.cwd === 'string' ? req.args.cwd : '.';
    const cwd = resolveWithin(overlayDir, cwdRel);
    return execVerification(argv.join(' '), argv[0] ?? '', argv.slice(1), cwd, worldSim.maxLogChars);
  }
  const rel = typeof req.args.path === 'string' ? req.args.path : '';
  const overlayPath = affected ?? path.join(overlayDir, rel);
  const ext = path.extname(overlayPath).toLowerCase();
  if (req.tool === 'file_delete') return checkDeleted(overlayPath, rel);
  switch (ext) {
    case '.html':
    case '.htm':
      return htmlCheck(overlayPath, rel);
    case '.css':
      return cssCheck(overlayPath, rel);
    case '.js':
    case '.mjs':
    case '.cjs':
      return execVerification(`node --check ${overlayPath}`, 'node', ['--check', overlayPath], overlayDir, worldSim.maxLogChars);
    case '.ts':
    case '.tsx': {
      const tsconfig = path.join(req.workspaceRoot, 'tsconfig.json');
      // Run through node: the `.bin/tsc` shim cannot be exec'd on Windows.
      const tscBin = path.join(req.workspaceRoot, 'node_modules', 'typescript', 'bin', 'tsc');
      if (fs.existsSync(tsconfig) && fs.existsSync(tscBin)) {
        return execVerification(`${tscBin} --noEmit`, process.execPath, [tscBin, '--noEmit'], overlayDir, worldSim.maxLogChars);
      }
      return balanceCheck(overlayPath, rel);
    }
    default:
      return sanityCheck(overlayPath, rel);
  }
}

function execVerification(
  display: string,
  command: string,
  argv: string[],
  cwd: string,
  maxLogChars: number,
): Promise<VerificationOutcome> {
  return new Promise<VerificationOutcome>((resolve) => {
    execFile(
      command,
      argv,
      { cwd, timeout: VERIFICATION_TIMEOUT_MS, maxBuffer: MAX_LOG_BUFFER, windowsHide: true },
      (error, stdout, stderr) => {
        let exitCode = 0;
        if (error) {
          if (typeof error.code === 'number') exitCode = error.code;
          else if (error.killed) exitCode = 124;
          else if (error.code === 'ENOENT') exitCode = 127;
          else exitCode = 1;
        }
        const log = truncateTail(`${stdout ?? ''}${stderr ?? ''}`.trim(), maxLogChars);
        resolve({ command: display, exitCode, log });
      },
    );
  });
}

function readOverlayContent(overlayPath: string): string {
  try {
    return fs.readFileSync(overlayPath, 'utf8');
  } catch {
    return '';
  }
}

function htmlCheck(overlayPath: string, rel: string): VerificationOutcome {
  const content = readOverlayContent(overlayPath);
  const problems: string[] = [];
  for (const tag of HTML_TAGS) {
    const opened = countMatches(content, new RegExp(`<${tag}(?=[\\s>])`, 'g'));
    const closed = countMatches(content, new RegExp(`</${tag}>`, 'g'));
    if (opened !== closed) problems.push(`<${tag}>: ${opened} opened, ${closed} closed`);
  }
  return {
    command: `worldsim:html-structure ${rel}`,
    exitCode: problems.length === 0 ? 0 : 1,
    log:
      problems.length === 0
        ? `html structure ok (${HTML_TAGS.length} tracked tags balanced)`
        : `unbalanced tags: ${problems.join('; ')}`,
  };
}

function cssCheck(overlayPath: string, rel: string): VerificationOutcome {
  const content = readOverlayContent(overlayPath);
  const problems: string[] = [];
  const opened = countMatches(content, /\{/g);
  const closed = countMatches(content, /\}/g);
  if (opened !== closed) problems.push(`braces: ${opened} opened, ${closed} closed`);
  if (content.includes('\0')) problems.push('NUL byte present');
  return {
    command: `worldsim:css-structure ${rel}`,
    exitCode: problems.length === 0 ? 0 : 1,
    log: problems.length === 0 ? `css structure ok (${opened} balanced blocks)` : `unbalanced css: ${problems.join('; ')}`,
  };
}

/** Brace/paren/bracket balance + NUL check (TS fallback without a workspace tsc). */
function balanceCheck(overlayPath: string, rel: string): VerificationOutcome {
  const content = readOverlayContent(overlayPath);
  const problems: string[] = [];
  for (const [open, close] of [
    ['{', '}'],
    ['(', ')'],
    ['[', ']'],
  ] as [string, string][]) {
    const opened = countMatches(content, new RegExp(escapeRegExp(open), 'g'));
    const closed = countMatches(content, new RegExp(escapeRegExp(close), 'g'));
    if (opened !== closed) problems.push(`'${open}${close}': ${opened} opened, ${closed} closed`);
  }
  if (content.includes('\0')) problems.push('NUL byte present');
  return {
    command: `worldsim:balance-check ${rel}`,
    exitCode: problems.length === 0 ? 0 : 1,
    log: problems.length === 0 ? `delimiters balanced (${content.length} chars)` : `unbalanced delimiters: ${problems.join('; ')}`,
  };
}

/** Non-empty + no NUL bytes (unknown extensions / no extension). */
function sanityCheck(overlayPath: string, rel: string): VerificationOutcome {
  let bytes = 0;
  let hasNul = false;
  try {
    const buffer = fs.readFileSync(overlayPath);
    bytes = buffer.length;
    hasNul = buffer.includes(0);
  } catch {
    // Absent content counts as empty.
  }
  const problem = bytes === 0 ? 'file is empty' : hasNul ? 'NUL byte present' : '';
  return {
    command: `worldsim:structural-sanity ${rel}`,
    exitCode: problem === '' ? 0 : 1,
    log: problem === '' ? `structural sanity ok (${bytes} bytes)` : problem,
  };
}

/** After `file_delete`, the path must be gone from the overlay. */
function checkDeleted(overlayPath: string, rel: string): VerificationOutcome {
  let present = false;
  try {
    fs.lstatSync(overlayPath);
    present = true;
  } catch {
    present = false;
  }
  return {
    command: `worldsim:check-deleted ${rel}`,
    exitCode: present ? 1 : 0,
    log: present ? 'path still present in overlay' : 'path absent in overlay',
  };
}

function countMatches(content: string, pattern: RegExp): number {
  return (content.match(pattern) ?? []).length;
}

// ---------------------------------------------------------------------------
// Deterministic candidate evaluation (governed self-evolution)
// ---------------------------------------------------------------------------

/**
 * Evaluates a proposed compaction-heuristic candidate against the recorded
 * replay corpus — the exact same `compactMessages` function the runtime ran,
 * on the fixtures the live hook persisted. This is world-sim's second job:
 * beyond shadow-verifying single effects, it falsifies candidate mechanisms
 * BEFORE promotion. Every check is deterministic and costs zero model tokens.
 *
 * Invariants replayed per fixture (a failing check fails the candidate):
 * 1. `bounded-rule`     — the proposed parameters stay within hard bounds;
 * 2. `system-preserved` — the system prompt survives verbatim;
 * 3. `newest-preserved` — the newest tool result survives verbatim;
 * 4. `reduces-context`  — the compacted context is not larger than the input;
 * 5. `deterministic`    — two replays are byte-identical;
 * 6. `regression`       — compacted tokens stay within
 *                         `maxRegressionRatio` of the incumbent rule.
 */
export function evaluateCompactionCandidate(input: {
  candidate: CompactionRule;
  incumbent: CompactionRule;
  fixtures: CompactionFixture[];
  maxKeepLines: number;
  maxRegressionRatio: number;
}): CandidateEvaluation {
  const startedAt = performance.now();
  const checks: { name: string; pass: boolean; detail: string }[] = [];

  const bounded = isBoundedRule(input.candidate, input.maxKeepLines);
  checks.push({
    name: 'bounded-rule',
    pass: bounded,
    detail: bounded
      ? `keepHead=${input.candidate.keepHeadLines} keepTail=${input.candidate.keepTailLines} (bounds 4..${input.maxKeepLines})`
      : `rule outside bounds 4..${input.maxKeepLines}: keepHead=${input.candidate.keepHeadLines} keepTail=${input.candidate.keepTailLines}`,
  });

  let passed = 0;
  let tokenDelta = 0;
  let incumbentTokens = 0;
  let candidateTokens = 0;
  let systemPreserved = true;
  let newestPreserved = true;
  let reducesContext = true;
  let deterministic = true;
  for (const fixture of input.fixtures) {
    const before = estimateTokensOf(fixture.messages);
    const replayed = compactMessages(fixture.messages, input.candidate);
    const replayedAgain = compactMessages(fixture.messages, input.candidate);
    const after = estimateTokensOf(replayed);
    const incumbentAfter = estimateTokensOf(compactMessages(fixture.messages, input.incumbent));

    const system = fixture.messages.find((message) => message.role === 'system');
    if (system !== undefined) {
      const replayedSystem = replayed.find((message) => message.role === 'system');
      if (replayedSystem?.content !== system.content) systemPreserved = false;
    }
    let lastToolIndex = -1;
    for (let i = fixture.messages.length - 1; i >= 0; i--) {
      if (fixture.messages[i].role === 'tool') {
        lastToolIndex = i;
        break;
      }
    }
    if (lastToolIndex >= 0) {
      let replayedLastTool = -1;
      for (let i = replayed.length - 1; i >= 0; i--) {
        if (replayed[i].role === 'tool') {
          replayedLastTool = i;
          break;
        }
      }
      if (replayedLastTool < 0 || replayed[replayedLastTool].content !== fixture.messages[lastToolIndex].content) {
        newestPreserved = false;
      }
    }
    if (after > before) reducesContext = false;
    if (JSON.stringify(replayed) !== JSON.stringify(replayedAgain)) deterministic = false;

    tokenDelta += after - incumbentAfter;
    candidateTokens += after;
    incumbentTokens += incumbentAfter;
    passed += 1;
  }

  checks.push({
    name: 'system-preserved',
    pass: systemPreserved,
    detail: systemPreserved ? 'system prompt verbatim on every fixture' : 'a fixture lost or altered the system prompt',
  });
  checks.push({
    name: 'newest-preserved',
    pass: newestPreserved,
    detail: newestPreserved ? 'newest tool result verbatim on every fixture' : 'a fixture lost or altered the newest tool result',
  });
  checks.push({
    name: 'reduces-context',
    pass: reducesContext,
    detail: reducesContext ? 'compacted context never grew' : 'a fixture compacted to MORE tokens than the input',
  });
  checks.push({
    name: 'deterministic',
    pass: deterministic,
    detail: deterministic ? 'double replay byte-identical' : 'replays diverged between runs',
  });

  // No corpus = no evidence: a candidate that cannot be falsified must not
  // be promoted. Zero fixtures fail the replay check outright.
  const regressionRatio = incumbentTokens > 0 ? candidateTokens / incumbentTokens : Number.POSITIVE_INFINITY;
  const corpusOk = input.fixtures.length > 0;
  const regressionPass = corpusOk && Number.isFinite(regressionRatio) && regressionRatio <= input.maxRegressionRatio;
  checks.push({
    name: 'replay-corpus',
    pass: corpusOk,
    detail: corpusOk
      ? `${input.fixtures.length} recorded fixture(s) replayed`
      : 'no compaction fixtures recorded — the candidate cannot be falsified, so it cannot be promoted',
  });
  checks.push({
    name: 'regression',
    pass: regressionPass,
    detail: Number.isFinite(regressionRatio)
      ? `ratio ${regressionRatio.toFixed(3)} vs incumbent (tolerance ${input.maxRegressionRatio})`
      : 'regression undefined without an incumbent baseline',
  });

  const elapsedMs = performance.now() - startedAt;
  return {
    verdict: checks.every((check) => check.pass) ? 'pass' : 'fail',
    checks,
    replay: { fixtures: input.fixtures.length, passed, elapsedMs },
    tokenDelta,
    regressionRatio: Number.isFinite(regressionRatio) ? Math.round(regressionRatio * 1000) / 1000 : Number.POSITIVE_INFINITY,
  };
}

/**
 * Evaluates a proposed durable-heuristic candidate (the AGENTS.md / skills
 * text mechanism): the content must be exactly re-derivable from the ledger's
 * failure signal (deterministic derivation), bounded, append-only relative to
 * the incumbent content, and duplicate-free. Deterministic, zero tokens.
 */
export function evaluateHeuristicCandidate(input: {
  derivedContent: string;
  incumbentContent: string;
  maxLines: number;
  maxLineLength: number;
}): CandidateEvaluation {
  const startedAt = performance.now();
  const checks: { name: string; pass: boolean; detail: string }[] = [];
  const lines = input.derivedContent.split('\n').filter((line) => line.length > 0);

  const nonEmpty = lines.length > 0;
  checks.push({
    name: 'non-empty',
    pass: nonEmpty,
    detail: nonEmpty ? `${lines.length} heuristic line(s)` : 'empty derivation',
  });

  const bounded = lines.length <= input.maxLines && lines.every((line) => line.length <= input.maxLineLength);
  checks.push({
    name: 'bounded',
    pass: bounded,
    detail: bounded
      ? `${lines.length} lines, max ${Math.max(0, ...lines.map((line) => line.length), 0)} chars (caps ${input.maxLines}/${input.maxLineLength})`
      : `violates caps ${input.maxLines} lines / ${input.maxLineLength} chars`,
  });

  const seen = new Set<string>();
  const duplicateFree = lines.every((line) => (seen.has(line) ? false : (seen.add(line), true)));
  checks.push({
    name: 'duplicate-free',
    pass: duplicateFree,
    detail: duplicateFree ? 'no duplicate heuristic lines' : 'a heuristic line appears twice',
  });

  const incumbentLines = new Set(
    input.incumbentContent.split('\n').filter((line) => line.length > 0),
  );
  // Append-only: every incumbent line must survive; only additions are legal.
  const incumbentSubset = [...incumbentLines].every((line) => seen.has(line));
  checks.push({
    name: 'append-only',
    pass: incumbentSubset,
    detail: incumbentSubset
      ? `incumbent ${incumbentLines.size} line(s) fully retained, ${seen.size - incumbentLines.size} new`
      : 'proposed content dropped an incumbent heuristic line (not append-only)',
  });

  // Deterministic derivation is verified by the caller (bio-memory re-derives
  // and byte-compares); here the replay stat records the corpus size.
  const elapsedMs = performance.now() - startedAt;
  return {
    verdict: checks.every((check) => check.pass) ? 'pass' : 'fail',
    checks,
    replay: { fixtures: lines.length, passed: lines.length, elapsedMs },
    tokenDelta: 0,
    regressionRatio: 1,
  };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ---------------------------------------------------------------------------
// Overlay hygiene
// ---------------------------------------------------------------------------

/**
 * Removes the current overlay and prunes older leftovers: at most
 * `keepOverlays` overlay directories (by mtime) survive under the overlay
 * root for post-mortem debugging. IN-FLIGHT overlays of concurrent
 * evaluations are never counted and never pruned (see `activeOverlays`).
 */
function cleanupOverlays(overlayDir: string | undefined, overlayRoot: string, keepOverlays: number): void {
  if (overlayDir) {
    try {
      fs.rmSync(overlayDir, { recursive: true, force: true });
    } catch {
      // The decision is already made; cleanup must never throw.
    }
  }
  try {
    if (!fs.existsSync(overlayRoot)) return;
    const stale = fs
      .readdirSync(overlayRoot)
      .filter((entry) => entry.startsWith('ov-'))
      .map((entry) => {
        const dir = path.join(overlayRoot, entry);
        return { dir, mtimeMs: fs.statSync(dir).mtimeMs, active: activeOverlays.has(dir) };
      })
      // A concurrent evaluation's live overlay is not a leftover: pruning it
      // would delete the cwd out from under its running verification commands.
      .filter((entry) => !entry.active)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const entry of stale.slice(Math.max(0, keepOverlays))) {
      try {
        fs.rmSync(entry.dir, { recursive: true, force: true });
      } catch {
        // Ignore vanished entries (concurrent runs).
      }
    }
  } catch {
    // Best-effort pruning.
  }
}
