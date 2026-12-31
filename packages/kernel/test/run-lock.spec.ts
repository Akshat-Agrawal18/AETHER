/**
 * Kernel run-lock contract tests: cross-process single-flight for mutating
 * engine operations on one workspace.
 */

import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { spawn } from 'node:child_process';

import { acquireRunLock } from '../src/run-lock';

/** Spawns a detached child that writes a lock file and lives for `liveMs`. */
function spawnLockHolder(
  lockPath: string,
  liveMs: number,
): { pid: number; child: import('node:child_process').ChildProcess } {
  const child = spawn(
    process.execPath,
    [
      '-e',
      `const fs=require('node:fs');const p=${JSON.stringify(lockPath)};` +
        `fs.mkdirSync(require('node:path').dirname(p),{recursive:true});` +
        'fs.writeFileSync(p,JSON.stringify({pid:process.pid,startedAt:Date.now()}));' +
        `setTimeout(()=>{},${liveMs});`,
    ],
    { stdio: 'ignore', detached: true },
  );
  child.unref();
  return { pid: child.pid!, child };
}

/**
 * A dead but unreaped child still answers `kill(pid, 0)` (zombie); tests must
 * reap their own children before relying on pid liveness.
 */
async function waitForReap(child: import('node:child_process').ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    child.once('exit', () => resolve());
    setTimeout(resolve, 5000);
  });
}

/** Waits until `predicate` is true or `timeoutMs` elapses. */
async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return predicate();
}

function tmpDir(prefix = 'aether-runlock-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('acquireRunLock creates the aether dir and holds the lock exclusively', () => {
  const aetherDir = path.join(tmpDir(), '.aether');
  const lock = acquireRunLock(aetherDir);
  assert.equal(lock.held, true);
  assert.equal(fs.existsSync(lock.lockPath), true);
  const stored = JSON.parse(fs.readFileSync(lock.lockPath, 'utf8'));
  assert.equal(stored.pid, process.pid);
  assert.equal(typeof stored.startedAt, 'number');
  lock.release();
  assert.equal(fs.existsSync(lock.lockPath), false);
});

test('a live foreign holder blocks acquisition and reports its pid', async () => {
  const aetherDir = path.join(tmpDir(), '.aether');
  const lockPath = path.join(aetherDir, 'run.lock');
  const { pid: holderPid } = spawnLockHolder(lockPath, 2500);
  assert.equal(await waitFor(() => fs.existsSync(lockPath), 5000), true);

  const lock = acquireRunLock(aetherDir);
  assert.equal(lock.held, false);
  assert.equal(lock.holderPid, holderPid);
  lock.release(); // no-op, must not unlink the foreign lock
  assert.equal(fs.existsSync(lockPath), true);

  try {
    process.kill(holderPid, 'SIGKILL');
  } catch {
    // already gone
  }
});

test('a dead foreign holder is stolen atomically', () => {
  const aetherDir = path.join(tmpDir(), '.aether');
  const lockPath = path.join(aetherDir, 'run.lock');
  fs.mkdirSync(aetherDir, { recursive: true });
  // A pid that is guaranteed not to exist: spawn and reap a real process.
  const { execFileSync } = require('node:child_process') as typeof import('node:child_process');
  const dead = execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {
    timeout: 5000,
  });
  const deadPid = Number(String(dead).trim());
  assert.equal(Number.isInteger(deadPid), true);
  fs.writeFileSync(lockPath, `${JSON.stringify({ pid: deadPid, startedAt: Date.now() })}\n`);

  const lock = acquireRunLock(aetherDir);
  assert.equal(lock.held, true);
  assert.equal(fs.existsSync(lock.lockPath), true);
  const stored = JSON.parse(fs.readFileSync(lock.lockPath, 'utf8'));
  assert.equal(stored.pid, process.pid);
  lock.release();
});

test('same-process reentrancy refcounts instead of self-deadlocking', () => {
  const aetherDir = path.join(tmpDir(), '.aether');
  const first = acquireRunLock(aetherDir);
  const second = acquireRunLock(aetherDir);
  assert.equal(first.held, true);
  assert.equal(second.held, true);
  first.release();
  // Still held by the outer refcount: the lock file must survive.
  assert.equal(fs.existsSync(first.lockPath), true);
  second.release();
  assert.equal(fs.existsSync(first.lockPath), false);
});

test('waitTimeoutMs polls until the foreign holder exits', async () => {
  const aetherDir = path.join(tmpDir(), '.aether');
  const lockPath = path.join(aetherDir, 'run.lock');
  const { pid: holderPid, child } = spawnLockHolder(lockPath, 300);
  assert.equal(await waitFor(() => fs.existsSync(lockPath), 5000), true);
  await waitForReap(child);

  const lock = acquireRunLock(aetherDir, { waitTimeoutMs: 5000, pollMs: 40 });
  assert.equal(lock.held, true);
  assert.equal(fs.existsSync(lock.lockPath), true);
  lock.release();
  void holderPid;
});

test('release is idempotent and safe when never held', () => {
  const aetherDir = path.join(tmpDir(), '.aether');
  const lock = acquireRunLock(aetherDir);
  lock.release();
  lock.release(); // double release must not throw
  const neverHeld = acquireRunLock(path.join(tmpDir(), 'other'));
  neverHeld.release(); // not held → release is a documented no-op
  assert.equal(neverHeld.held, true); // fresh dir always acquires
  neverHeld.release();
});

// ---------------------------------------------------------------------------
// Forensic hardening: zombie semantics, atomic publish, steal races, corrupt
// locks, morgue leftovers and release precision.
// ---------------------------------------------------------------------------

/** The real fs module object the kernel source reads (patchable via require). */
function realFs(): typeof import('node:fs') {
  return require('node:fs') as typeof import('node:fs'); // eslint-disable-line @typescript-eslint/no-require-imports
}

function lockPathsOf(aetherDir: string): { lockPath: string } {
  return { lockPath: path.join(path.resolve(aetherDir), 'run.lock') };
}

test('ZOMBIE SEMANTICS: a dead-but-unreaped holder is detected DEAD via /proc and stolen immediately (no reap dependency)', { skip: process.platform === "win32" && "needs /proc and zombie processes" }, async () => {
  const aetherDir = path.join(tmpDir(), '.aether');
  const { lockPath } = lockPathsOf(aetherDir);
  fs.mkdirSync(aetherDir, { recursive: true });
  // A zombie holder: a grandchild that DIED but whose parent is SIGSTOPped
  // before its runtime could reap it. `kill(pid, 0)` still succeeds on a
  // zombie - pid liveness alone cannot prove a holder is alive. Pre-fix this
  // was a documented reap-dependency: the lock BLOCKED until the parent was
  // reaped or died. The /proc state evidence ('Z') closes that gap: the
  // zombie is provably dead, and the steal no longer waits for anybody.
  const pidFile = path.join(tmpDir(), `zombie-${Date.now()}.pid`);
  const helper = spawn(
    process.execPath,
    [
      '-e',
      `const { spawn } = require('node:child_process');` +
        `const fs = require('node:fs');` +
        `const g = spawn(process.execPath, ['-e', 'setTimeout(()=>{},800)'], { stdio: 'ignore' });` +
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));` +
        `process.kill(process.pid, 'SIGSTOP');`,
    ],
    { stdio: 'ignore' },
  );
  try {
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(pidFile) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const zombiePid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.ok(Number.isInteger(zombiePid) && zombiePid > 0, `grandchild pid captured: ${zombiePid}`);
    fs.writeFileSync(lockPath, `${JSON.stringify({ pid: zombiePid, startedAt: Date.now() })}\n`);

    // The holder is dead but unreaped: pid liveness says alive (zombie), and
    // the lock file names it. The acquire must steal it PROMPTLY anyway.
    await new Promise((resolve) => setTimeout(resolve, 1400)); // grandchild dies while parent is parked
    assert.equal(
      (() => {
        try {
          process.kill(zombiePid, 0);
          return true;
        } catch {
          return false;
        }
      })(),
      true,
      'precondition: the zombie still answers kill(pid,0) (unreaped)',
    );
    const before = Date.now();
    const recovered = acquireRunLock(aetherDir);
    assert.equal(recovered.held, true, 'a zombie holder is provably dead via /proc and stolen immediately');
    assert.ok(Date.now() - before < 500, 'the steal is prompt, no waiting for a reap');
    assert.equal(
      JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid,
      process.pid,
      'we hold the recovered lock',
    );
    // The steal never needed the reap: the zombie still exists.
    try {
      process.kill(zombiePid, 0);
      assert.ok(true, 'the zombie was never reaped for the steal to succeed');
    } catch {
      // reaped in the meantime (reparenting raced) - the steal is still valid
    }
    recovered.release();

    // Cleanup sanity: killing the parked parent lets init reap the zombie.
    process.kill(helper.pid, 'SIGKILL');
    const reaped = await waitFor(() => {
      try {
        process.kill(zombiePid, 0);
        return false;
      } catch {
        return true;
      }
    }, 5000);
    assert.equal(reaped, true, 'the zombie was reaped once its parent died');
  } finally {
    try {
      process.kill(helper.pid, 'SIGKILL');
    } catch {
      // already gone
    }
    fs.rmSync(path.dirname(pidFile), { recursive: true, force: true });
    fs.rmSync(path.dirname(aetherDir), { recursive: true, force: true });
  }
});

test('ATOMIC PUBLISH: the lock file is never observable in a torn state (contender probe at the create boundary)', () => {
  const aetherDir = path.join(tmpDir(), '.aether');
  const { lockPath } = lockPathsOf(aetherDir);
  const fsModule = realFs();
  const violations: string[] = [];

  // Simulate the worst-case interleaving: a contender reads the lock file at
  // the exact moment the create-side syscall has "started". The observable
  // invariant: the file is either ABSENT (ENOENT) or carries COMPLETE valid
  // JSON - never a torn 0-byte/partial lock.
  const probe = (): void => {
    let raw: string;
    try {
      raw = fsModule.readFileSync(lockPath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; // absent: fine
      return; // unrelated failure: not this probe's business
    }
    try {
      const parsed = JSON.parse(raw) as { pid?: unknown };
      if (typeof parsed.pid !== 'number') throw new Error('no pid');
    } catch {
      violations.push(`torn lock observed: ${JSON.stringify(raw.slice(0, 40))}`);
    }
  };

  const originalOpen = fsModule.openSync;
  const originalLink = fsModule.linkSync;
  fsModule.openSync = ((...args: Parameters<typeof fsModule.openSync>) => {
    const fd = originalOpen(...args);
    if (String(args[0]) === lockPath) probe();
    return fd;
  }) as typeof fsModule.openSync;
  fsModule.linkSync = ((...args: Parameters<typeof fsModule.linkSync>) => {
    const result = originalLink(...args);
    if (String(args[1]) === lockPath) probe();
    return result;
  }) as typeof fsModule.linkSync;
  try {
    const lock = acquireRunLock(aetherDir);
    assert.equal(lock.held, true);
    lock.release();
  } finally {
    fsModule.openSync = originalOpen;
    fsModule.linkSync = originalLink;
  }
  assert.deepEqual(
    violations,
    [],
    'a contender at the create boundary must never observe a torn (unparseable) lock file',
  );
  fs.rmSync(aetherDir, { recursive: true, force: true });
});

test('CONCURRENT STEAL: real processes racing a dead holder — exactly one ends up holding', async () => {
  const aetherDir = path.join(tmpDir(), '.aether');
  const { lockPath } = lockPathsOf(aetherDir);
  fs.mkdirSync(aetherDir, { recursive: true });
  // A guaranteed-dead holder pid.
  const { execFileSync: execSync } = require('node:child_process') as typeof import('node:child_process');
  const deadPid = Number(
    String(execSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { timeout: 5000 })).trim(),
  );
  fs.writeFileSync(lockPath, `${JSON.stringify({ pid: deadPid, startedAt: Date.now() })}\n`);

  // A start barrier so all children fire at the same instant.
  const barrier = path.join(tmpDir(), `barrier-${Date.now()}`);
  const CHILD_COUNT = 3;
  const childScript =
    `const fs = await import('node:fs');` +
    `const barrier = ${JSON.stringify(barrier)};` +
    `const deadline = Date.now() + 10000;` +
    `while (!fs.existsSync(barrier) && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);` +
    `const { acquireRunLock } = await import('./src/run-lock');` +
    `const lock = acquireRunLock(${JSON.stringify(aetherDir)});` +
    `if (lock.held) { process.stdout.write('HELD ' + process.pid + '\\n'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500); lock.release(); }` +
    `else { process.stdout.write('BLOCKED ' + (lock.holderPid ?? 0) + '\\n'); }`;

  const children = Array.from({ length: CHILD_COUNT }, () =>
    spawn(process.execPath, ['--import', 'tsx', '-e', childScript], {
      cwd: path.resolve(__dirname, '..'),
      stdio: ['ignore', 'pipe', 'pipe'],
    }),
  );
  try {
    fs.writeFileSync(barrier, 'go');
    const lines: string[] = [];
    const outputs = children.map(
      (child) =>
        new Promise<string>((resolve) => {
          let out = '';
          child.stdout.on('data', (chunk: Buffer) => {
            out += chunk.toString('utf8');
          });
          child.stderr.on('data', (chunk: Buffer) => {
            out += chunk.toString('utf8');
          });
          child.on('exit', () => resolve(out));
        }),
    );
    const results = await Promise.all(outputs);
    for (const result of results) {
      for (const line of result.split('\n')) {
        if (/^(HELD|BLOCKED)/.test(line)) lines.push(line.trim());
      }
    }
    assert.equal(lines.length, CHILD_COUNT, `every child reported: ${JSON.stringify(results)}`);
    const holders = lines.filter((line) => line.startsWith('HELD'));
    const blocked = lines.filter((line) => line.startsWith('BLOCKED'));
    assert.equal(holders.length, 1, `exactly one process holds the lock: ${JSON.stringify(lines)}`);
    assert.equal(blocked.length, CHILD_COUNT - 1);
    const holderPid = Number(/HELD (\d+)/.exec(holders[0])?.[1] ?? 0);
    assert.ok(holderPid > 0);
    for (const line of blocked) {
      assert.equal(
        Number(/BLOCKED (\d+)/.exec(line)?.[1] ?? 0),
        holderPid,
        `losers report the winner's pid: ${line}`,
      );
    }
    // The winner released: the lock is free again.
    const reclaimed = acquireRunLock(aetherDir, { waitTimeoutMs: 3000, pollMs: 50 });
    assert.equal(reclaimed.held, true, 'the lock is free after the winner released');
    reclaimed.release();
  } finally {
    for (const child of children) {
      try {
        child.kill('SIGKILL');
      } catch {
        // already gone
      }
    }
    fs.rmSync(aetherDir, { recursive: true, force: true });
  }
});

test('STEAL LOSER: a contender that loses the atomic rename (ENOENT) retries the create cleanly', () => {
  const aetherDir = path.join(tmpDir(), '.aether');
  const { lockPath } = lockPathsOf(aetherDir);
  fs.mkdirSync(aetherDir, { recursive: true });
  const { execFileSync: execSync } = require('node:child_process') as typeof import('node:child_process');
  const deadPid = Number(
    String(execSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { timeout: 5000 })).trim(),
  );
  fs.writeFileSync(lockPath, `${JSON.stringify({ pid: deadPid, startedAt: Date.now() })}\n`);

  const fsModule = realFs();
  const originalRename = fsModule.renameSync;
  let raceInjected = false;
  const competitorMorgue = `${lockPath}.stale-competitor`;
  fsModule.renameSync = ((...args: Parameters<typeof fsModule.renameSync>) => {
    const [from, to] = args as [string, string];
    if (from === lockPath && String(to).includes('.stale-') && !raceInjected) {
      // Simulate a competitor winning the rename right before our own steal:
      // our rename then hits ENOENT and must be tolerated.
      raceInjected = true;
      originalRename(lockPath, competitorMorgue);
    }
    return originalRename(...args);
  }) as typeof fsModule.renameSync;
  try {
    const lock = acquireRunLock(aetherDir);
    assert.equal(lock.held, true, 'the rename loser retries the create and still acquires');
    const stored = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { pid: number };
    assert.equal(stored.pid, process.pid);
    lock.release();
  } finally {
    fsModule.renameSync = originalRename;
  }
  // The simulated competitor cleans its own morgue (as a real winner would);
  // afterwards no morgue files from OUR acquire remain.
  fs.rmSync(competitorMorgue, { force: true });
  const leftovers = fs.readdirSync(aetherDir).filter((name) => name.includes('.stale-'));
  assert.deepEqual(leftovers, [], `morgue files are cleaned: ${JSON.stringify(leftovers)}`);
  fs.rmSync(aetherDir, { recursive: true, force: true });
});

test('STEAL TOCTOU: a lock replaced by a LIVE holder mid-race is restored, not stolen', async () => {
  const aetherDir = path.join(tmpDir(), '.aether');
  const { lockPath } = lockPathsOf(aetherDir);
  fs.mkdirSync(aetherDir, { recursive: true });
  // Plant a dead holder so our acquire decides to steal.
  const { execFileSync: execSync } = require('node:child_process') as typeof import('node:child_process');
  const deadPid = Number(
    String(execSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { timeout: 5000 })).trim(),
  );
  fs.writeFileSync(lockPath, `${JSON.stringify({ pid: deadPid, startedAt: Date.now() })}\n`);

  // A REAL live holder (its pid in the lock file) that acquired while our
  // acquire was between the liveness read and the steal rename.
  const liveHolder = spawn(
    process.execPath,
    ['-e', `setTimeout(()=>{}, 2500)`],
    { stdio: 'ignore' },
  );
  liveHolder.unref();
  await new Promise((resolve) => setTimeout(resolve, 150));
  const livePid = liveHolder.pid!;

  const fsModule = realFs();
  const originalRename = fsModule.renameSync;
  let injected = false;
  fsModule.renameSync = ((...args: Parameters<typeof fsModule.renameSync>) => {
    const [from] = args as [string, string];
    if (from === lockPath && !injected) {
      injected = true;
      // The lock file was REPLACED by the live holder between our read and
      // the rename: the steal would take a live holder's lock away.
      fs.writeFileSync(lockPath, `${JSON.stringify({ pid: livePid, startedAt: Date.now() })}\n`);
    }
    return originalRename(...args);
  }) as typeof fsModule.renameSync;
  try {
    const lock = acquireRunLock(aetherDir);
    assert.equal(
      lock.held,
      false,
      'a steal that turns out to hit a live holder must not keep the lock',
    );
    assert.equal(lock.holderPid, livePid, 'the live holder is reported honestly');
    // The live holder's lock file was restored intact.
    assert.equal(fs.existsSync(lockPath), true, 'the live holder still holds the lock file');
    const stored = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { pid: number };
    assert.equal(stored.pid, livePid);
  } finally {
    fsModule.renameSync = originalRename;
    try {
      liveHolder.kill('SIGKILL');
    } catch {
      // already gone
    }
  }
  fs.rmSync(aetherDir, { recursive: true, force: true });
});

test('CRASH WITHOUT RELEASE: a holder killed mid-critical-section is recovered by the dead-pid steal', async () => {
  const aetherDir = path.join(tmpDir(), '.aether');
  const { lockPath } = lockPathsOf(aetherDir);
  fs.mkdirSync(aetherDir, { recursive: true });
  const childScript =
    `const { acquireRunLock } = await import('./src/run-lock');` +
    `const lock = acquireRunLock(${JSON.stringify(aetherDir)});` +
    `if (lock.held) { process.stdout.write('HELD'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000); }` +
    `else { process.stdout.write('BLOCKED'); process.exit(1); }`;
  const child = spawn(process.execPath, ['--import', 'tsx', '-e', childScript], {
    cwd: path.resolve(__dirname, '..'),
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  try {
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
    });
    assert.equal(await waitFor(() => out.includes('HELD'), 8000), true, 'the child acquired the lock');
    // Crash: SIGKILL, no release, no finally, nothing.
    process.kill(child.pid!, 'SIGKILL');
    await waitForReap(child);
    const lock = acquireRunLock(aetherDir, { waitTimeoutMs: 5000, pollMs: 40 });
    assert.equal(lock.held, true, 'a crashed holder is recovered by the dead-pid steal');
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid, process.pid);
    lock.release();
  } finally {
    try {
      child.kill('SIGKILL');
    } catch {
      // already gone
    }
    fs.rmSync(aetherDir, { recursive: true, force: true });
  }
});

test('CORRUPT LOCK: a fresh corrupt lock is NOT stolen during the grace window (torn-write tolerance)', () => {
  const aetherDir = path.join(tmpDir(), '.aether');
  const { lockPath } = lockPathsOf(aetherDir);
  fs.mkdirSync(aetherDir, { recursive: true });
  // A torn/0-byte lock as a legacy or foreign writer would leave it.
  fs.writeFileSync(lockPath, '');
  const lock = acquireRunLock(aetherDir); // fail fast: held:false during grace
  assert.equal(lock.held, false, 'a fresh corrupt lock is reported, not stolen (grace window)');
  assert.equal(lock.holderPid, undefined);
  lock.release(); // no-op

  // After the grace period the corrupt lock is abandoned and stolen.
  const stale = new Date(Date.now() - 60_000);
  fs.utimesSync(lockPath, stale, stale);
  const recovered = acquireRunLock(aetherDir);
  assert.equal(recovered.held, true, 'an old corrupt lock is treated as abandoned and stolen');
  recovered.release();
  fs.rmSync(aetherDir, { recursive: true, force: true });
});

test('CORRUPT LOCK: staleMs extends the grace; an older-than-grace corrupt lock is stolen', () => {
  const aetherDir = path.join(tmpDir(), '.aether');
  const { lockPath } = lockPathsOf(aetherDir);
  fs.mkdirSync(aetherDir, { recursive: true });
  fs.writeFileSync(lockPath, 'not-json{');
  // Older than the built-in minimum grace but younger than staleMs: blocked.
  const twoSecondsAgo = new Date(Date.now() - 2000);
  fs.utimesSync(lockPath, twoSecondsAgo, twoSecondsAgo);
  const patient = acquireRunLock(aetherDir, { staleMs: 60_000 });
  assert.equal(patient.held, false, 'staleMs extends the corrupt-lock grace window');
  patient.release();

  // Older than staleMs: stolen.
  const ancient = new Date(Date.now() - 70_000);
  fs.utimesSync(lockPath, ancient, ancient);
  const stolen = acquireRunLock(aetherDir, { staleMs: 60_000 });
  assert.equal(stolen.held, true, 'a corrupt lock older than the grace is abandoned');
  stolen.release();
  fs.rmSync(aetherDir, { recursive: true, force: true });
});

test('MORGUE LEFTOVER: a .stale-* morgue that cannot be unlinked never blocks anything', () => {
  const aetherDir = path.join(tmpDir(), '.aether');
  const { lockPath } = lockPathsOf(aetherDir);
  fs.mkdirSync(aetherDir, { recursive: true });
  const { execFileSync: execSync } = require('node:child_process') as typeof import('node:child_process');
  const deadPid = Number(
    String(execSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { timeout: 5000 })).trim(),
  );
  fs.writeFileSync(lockPath, `${JSON.stringify({ pid: deadPid, startedAt: Date.now() })}\n`);

  const fsModule = realFs();
  const originalUnlink = fsModule.unlinkSync;
  fsModule.unlinkSync = ((...args: Parameters<typeof fsModule.unlinkSync>) => {
    const [target] = args as [string];
    if (String(target).includes('.stale-')) {
      throw Object.assign(new Error('simulated morgue unlink failure'), { code: 'EACCES' });
    }
    return originalUnlink(...args);
  }) as typeof fsModule.unlinkSync;
  try {
    const first = acquireRunLock(aetherDir);
    assert.equal(first.held, true, 'the steal wins even when the morgue cannot be unlinked');
    const leftovers = fs.readdirSync(aetherDir).filter((name) => name.includes('.stale-'));
    assert.equal(leftovers.length, 1, 'the morgue file was left behind (best-effort cleanup)');
    first.release();
    const second = acquireRunLock(aetherDir);
    assert.equal(second.held, true, 'a leftover .stale-* file never blocks the next acquire');
    second.release();
    // The leftover morgue still exists and still does not block.
    assert.equal(fs.readdirSync(aetherDir).some((name) => name.includes('.stale-')), true);
  } finally {
    fsModule.unlinkSync = originalUnlink;
  }
  fs.rmSync(aetherDir, { recursive: true, force: true });
});

test('RELEASE PRECISION: release never unlinks a lock file that was replaced by a foreign holder', () => {
  const aetherDir = path.join(tmpDir(), '.aether');
  const { lockPath } = lockPathsOf(aetherDir);
  const lock = acquireRunLock(aetherDir);
  assert.equal(lock.held, true);
  // Simulate our lock having been stolen/replaced while we held it (the only
  // writer that can produce this state is a foreign recovery path): the file
  // now carries a foreign pid.
  const foreign = { pid: process.pid + 1, startedAt: Date.now() };
  fs.writeFileSync(lockPath, `${JSON.stringify(foreign)}\n`);
  lock.release();
  assert.equal(
    fs.existsSync(lockPath),
    true,
    'release must not delete a lock file that no longer carries our pid',
  );
  const stored = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { pid: number };
  assert.equal(stored.pid, foreign.pid);
  fs.rmSync(aetherDir, { recursive: true, force: true });
});
