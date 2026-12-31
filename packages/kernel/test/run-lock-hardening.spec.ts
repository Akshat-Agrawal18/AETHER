/**
 * @aether/kernel — run-lock hardening (B2B pilot pass): TRUE zombie recovery
 * via /proc state evidence (no reap dependency), pid-reuse detection via
 * process start-ticks, corrupt pid fields (non-positive AND beyond the
 * kernel's representable pid space), symlink spellings of the aether dir,
 * real-process contention under waitTimeoutMs, interrupted-steal leftovers,
 * and lock-read hardening (a FIFO planted at the lock path never hangs the
 * acquire; an oversized lock is a bounded read; a planted symlink at the
 * kernel-owned lock path is never followed).
 *
 * Every test that names a defect was written FAILING-FIRST against the
 * pre-fix code (see the individual comments); the remaining ones pin
 * already-documented invariants that had no dedicated regression test.
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { acquireRunLock } from "../src/run-lock";

const require = createRequire(import.meta.url) as NodeRequire;

/** The real fs module object the kernel source reads (patchable via require). */
function realFs(): typeof import("node:fs") {
  return require("node:fs") as typeof import("node:fs");
}

function tmpDir(prefix = "aether-runlock-hard-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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

// ---------------------------------------------------------------------------
// /proc evidence helpers (parsed INDEPENDENTLY of the kernel source so the
// tests do not couple to the implementation they pin).
// ---------------------------------------------------------------------------

/** Linux process state character from /proc/<pid>/stat; null when absent. */
function procStateOf(pid: number): string | null {
  let raw: string;
  try {
    raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch {
    return null;
  }
  const tail = raw.slice(raw.lastIndexOf(")") + 1).trim();
  const fields = tail.split(/\s+/);
  return fields.length > 0 && fields[0].length === 1 ? fields[0] : null;
}

/** Linux process start ticks (/proc/<pid>/stat field 22); null when absent. */
function startTicksOf(pid: number): number | null {
  let raw: string;
  try {
    raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch {
    return null;
  }
  const tail = raw.slice(raw.lastIndexOf(")") + 1).trim();
  const ticks = tail.split(/\s+/)[19];
  return ticks !== undefined && /^\d+$/.test(ticks) ? Number(ticks) : null;
}

/** Waits for the pid to reach a given /proc state (or vanish). */
async function waitForState(pid: number, state: string, timeoutMs: number): Promise<boolean> {
  return waitFor(() => procStateOf(pid) === state, timeoutMs);
}

/**
 * Spawns a grandchild through an intermediate helper that parks itself with
 * SIGSTOP right after the spawn — the helper can therefore NEVER reap the
 * grandchild, and a grandchild that dies stays a GENUINE unreaped zombie
 * (answering kill(pid,0)) for as long as the helper lives. The grandchild
 * script is the test's; `lockPath` is handed to it for self-publishing.
 */
function spawnUnreapableGrandchild(grandchildScript: string, pidFile: string): {
  helper: ReturnType<typeof spawn>;
} {
  const helper = spawn(
    process.execPath,
    [
      "-e",
      `const { spawn } = require('node:child_process');` +
        `const fs = require('node:fs');` +
        `const g = spawn(process.execPath, ['-e', ${JSON.stringify(grandchildScript)}], { stdio: 'ignore' });` +
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));` +
        `process.kill(process.pid, 'SIGSTOP');`,
    ],
    { stdio: "ignore" },
  );
  return { helper };
}

/** Reads the grandchild pid the parked helper captured. */
async function readGrandchildPid(pidFile: string): Promise<number> {
  assert.equal(
    await waitFor(() => fs.existsSync(pidFile), 5000),
    true,
    "the parked helper captured the grandchild pid",
  );
  const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
  assert.ok(Number.isInteger(pid) && pid > 0, `grandchild pid captured: ${pid}`);
  return pid;
}

function killSilently(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // already gone
  }
}

// ---------------------------------------------------------------------------
// Zombie recovery (pass-5 remaining item: the reap dependency)
// ---------------------------------------------------------------------------

test("ZOMBIE RECOVERY (SIGKILL mid-hold): the next acquire steals immediately, before the holder is reaped", { skip: process.platform === "win32" && "needs /proc and zombie processes" }, async () => {
  const aetherDir = path.join(tmpDir(), ".aether");
  const lockPath = path.join(aetherDir, "run.lock");
  const pidFile = path.join(tmpDir(), "gpid.txt");
  // The holder publishes its own lock, then parks for 30s.
  const { helper } = spawnUnreapableGrandchild(
    `const fs = require('node:fs');` +
      `fs.mkdirSync(require('node:path').dirname(${JSON.stringify(lockPath)}), { recursive: true });` +
      `fs.writeFileSync(${JSON.stringify(lockPath)}, JSON.stringify({ pid: process.pid, startedAt: Date.now() }) + '\\n');` +
      `setTimeout(() => {}, 30000);`,
    pidFile,
  );
  try {
    const holderPid = await readGrandchildPid(pidFile);
    assert.equal(await waitFor(() => fs.existsSync(lockPath), 5000), true, "the holder published its lock");
    // Crash: SIGKILL the holder mid-hold. Its parent is SIGSTOPped, so the
    // holder becomes a genuine unreaped zombie that still answers
    // kill(pid,0).
    killSilently(holderPid);
    assert.equal(await waitForState(holderPid, "Z", 5000), true, "the killed holder reached zombie state");
    assert.equal(procStateOf(holderPid), "Z", "the zombie state is /proc-observable");
    // PRE-FIX: the zombie answers kill(pid,0), so the acquire blocks
    // (held:false) until somebody reaps the holder — which nobody can.
    const lock = acquireRunLock(aetherDir);
    assert.equal(lock.held, true, "a zombie holder is detected dead and stolen immediately");
    assert.equal(JSON.parse(fs.readFileSync(lockPath, "utf8")).pid, process.pid);
    // The steal needed NO reap: the holder is still an unreaped zombie.
    assert.equal(procStateOf(holderPid), "Z", "the zombie was never reaped for the steal to succeed");
    lock.release();
  } finally {
    killSilently(helper.pid);
    fs.rmSync(path.dirname(pidFile), { recursive: true, force: true });
    fs.rmSync(path.dirname(aetherDir), { recursive: true, force: true }); // the whole mkdtemp parent, .aether included
  }
});

test("ZOMBIE FALLBACK: without /proc evidence the historical kill(pid,0) semantics return (zombie blocks)", { skip: process.platform === "win32" && "needs /proc and zombie processes" }, async () => {
  const aetherDir = path.join(tmpDir(), ".aether");
  const lockPath = path.join(aetherDir, "run.lock");
  const pidFile = path.join(tmpDir(), "gpid.txt");
  // The grandchild publishes the lock and dies while its parent is parked.
  const { helper } = spawnUnreapableGrandchild(
    `const fs = require('node:fs');` +
      `fs.mkdirSync(require('node:path').dirname(${JSON.stringify(lockPath)}), { recursive: true });` +
      `setTimeout(() => {` +
      `  fs.writeFileSync(${JSON.stringify(lockPath)}, JSON.stringify({ pid: process.pid, startedAt: Date.now() }) + '\\n');` +
      `  process.exit(0);` +
      `}, 700);`,
    pidFile,
  );
  try {
    const zombiePid = await readGrandchildPid(pidFile);
    assert.equal(await waitFor(() => fs.existsSync(lockPath), 8000), true, "the zombie holder published its lock");
    assert.equal(await waitForState(zombiePid, "Z", 5000), true, "the holder is a genuine unreaped zombie");

    // Simulate /proc being unavailable (non-Linux, hidden procfs): the
    // kernel must degrade to EXACTLY the old kill(pid,0) semantics — the
    // zombie answers the probe, so the lock blocks. No new failure mode,
    // no silent behavior change on platforms without the evidence.
    const fsModule = realFs();
    const originalReadFileSync = fsModule.readFileSync;
    fsModule.readFileSync = ((...args: Parameters<typeof fsModule.readFileSync>) => {
      if (String(args[0]).startsWith("/proc/")) {
        const error = new Error("simulate: /proc unavailable") as NodeJS.ErrnoException;
        error.code = "ENOENT";
        throw error;
      }
      return originalReadFileSync(...args);
    }) as typeof fsModule.readFileSync;
    try {
      const blocked = acquireRunLock(aetherDir);
      assert.equal(blocked.held, false, "without /proc evidence a zombie holder blocks (legacy semantics)");
      blocked.release();
    } finally {
      fsModule.readFileSync = originalReadFileSync;
    }

    // With the evidence restored, the very same lock is stolen.
    const recovered = acquireRunLock(aetherDir);
    assert.equal(recovered.held, true, "with /proc evidence the zombie holder is stolen");
    recovered.release();
  } finally {
    killSilently(helper.pid);
    fs.rmSync(path.dirname(pidFile), { recursive: true, force: true });
    fs.rmSync(path.dirname(aetherDir), { recursive: true, force: true }); // the whole mkdtemp parent, .aether included
  }
});

// ---------------------------------------------------------------------------
// Pid-reuse window (start-ticks evidence)
// ---------------------------------------------------------------------------

/** A live foreign process with its real /proc start ticks. */
async function spawnLiveHolder(): Promise<{ pid: number; ticks: number }> {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 8000)"], { stdio: "ignore" });
  child.unref();
  const deadline = Date.now() + 5000;
  let ticks: number | null = null;
  while (Date.now() < deadline) {
    ticks = startTicksOf(child.pid!);
    if (ticks !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(ticks !== null, "the live holder's start ticks are readable");
  return { pid: child.pid!, ticks };
}

test("PID REUSE: a live pid with MISMATCHED start-ticks is stale (stolen immediately)", { skip: process.platform === "win32" && "needs /proc and zombie processes" }, async () => {
  const aetherDir = path.join(tmpDir(), ".aether");
  const lockPath = path.join(aetherDir, "run.lock");
  fs.mkdirSync(aetherDir, { recursive: true });
  const { pid, ticks } = await spawnLiveHolder();
  try {
    // The recorded holder died and the pid was REUSED by this new live
    // process: the lock content carries the OLD holder's start ticks.
    fs.writeFileSync(
      lockPath,
      `${JSON.stringify({ pid, startedAt: Date.now() - 60_000, startTicks: ticks + 12345 })}\n`,
    );
    // PRE-FIX: the live pid blocks the acquire forever (liveness alone is
    // trusted, the reuse window is invisible).
    const lock = acquireRunLock(aetherDir);
    assert.equal(lock.held, true, "a start-ticks mismatch proves pid reuse: the lock is stale");
    assert.equal(JSON.parse(fs.readFileSync(lockPath, "utf8")).pid, process.pid);
    lock.release();
  } finally {
    killSilently(pid);
    fs.rmSync(path.dirname(aetherDir), { recursive: true, force: true }); // the whole mkdtemp parent, .aether included
  }
});

test("PID REUSE: MATCHING start-ticks keep a genuinely live holder blocking (never stolen)", { skip: process.platform === "win32" && "needs /proc and zombie processes" }, async () => {
  const aetherDir = path.join(tmpDir(), ".aether");
  const lockPath = path.join(aetherDir, "run.lock");
  fs.mkdirSync(aetherDir, { recursive: true });
  const { pid, ticks } = await spawnLiveHolder();
  try {
    fs.writeFileSync(
      lockPath,
      `${JSON.stringify({ pid, startedAt: Date.now(), startTicks: ticks })}\n`,
    );
    const lock = acquireRunLock(aetherDir);
    assert.equal(lock.held, false, "a same-generation live holder is never stolen");
    assert.equal(lock.holderPid, pid, "the live holder is reported honestly");
    lock.release();
    assert.equal(fs.existsSync(lockPath), true, "the live holder keeps its lock file");
  } finally {
    killSilently(pid);
    fs.rmSync(path.dirname(aetherDir), { recursive: true, force: true }); // the whole mkdtemp parent, .aether included
  }
});

test("PID REUSE: our own publishes carry start-ticks (the evidence is additive and best-effort)", () => {
  const aetherDir = path.join(tmpDir(), ".aether");
  const lock = acquireRunLock(aetherDir);
  try {
    assert.equal(lock.held, true);
    const stored = JSON.parse(fs.readFileSync(lock.lockPath, "utf8")) as {
      pid: number;
      startedAt: number;
      startTicks?: number;
    };
    assert.equal(stored.pid, process.pid);
    assert.equal(typeof stored.startedAt, "number");
    if (startTicksOf(process.pid) !== null) {
      assert.equal(typeof stored.startTicks, "number", "start-ticks are recorded when /proc can supply them");
      assert.equal(stored.startTicks, startTicksOf(process.pid), "they are THIS process's start ticks");
    } else {
      assert.equal(stored.startTicks, undefined, "no /proc evidence: the field is simply absent");
    }
  } finally {
    lock.release();
    fs.rmSync(path.dirname(aetherDir), { recursive: true, force: true }); // the whole mkdtemp parent, .aether included
  }
});

// ---------------------------------------------------------------------------
// Corrupt pid fields
// ---------------------------------------------------------------------------

test("CORRUPT PID: pid 0 in a lock file is corrupt content, never a live holder (kill(0,0) always succeeds)", () => {
  const aetherDir = path.join(tmpDir(), ".aether");
  const lockPath = path.join(aetherDir, "run.lock");
  fs.mkdirSync(aetherDir, { recursive: true });
  // kill(pid, 0) with pid 0 probes OUR OWN process group — it ALWAYS
  // succeeds, so a {pid: 0} lock would block the workspace forever on every
  // probe. It is corrupt content and must flow through the corrupt-lock
  // grace window like any other torn writer output.
  fs.writeFileSync(lockPath, `${JSON.stringify({ pid: 0, startedAt: Date.now() })}\n`);
  const stale = new Date(Date.now() - 60_000);
  fs.utimesSync(lockPath, stale, stale);
  // PRE-FIX: held:false forever (the pid-0 probe "succeeds").
  const recovered = acquireRunLock(aetherDir);
  assert.equal(recovered.held, true, "an aged pid-0 lock is abandoned corrupt content, stolen after the grace");
  recovered.release();
  fs.rmSync(path.dirname(aetherDir), { recursive: true, force: true }); // the whole mkdtemp parent, .aether included
});

test("CORRUPT PID: negative pids are corrupt too — fresh (reported, grace respected), aged (stolen)", () => {
  const aetherDir = path.join(tmpDir(), ".aether");
  const lockPath = path.join(aetherDir, "run.lock");
  fs.mkdirSync(aetherDir, { recursive: true });
  fs.writeFileSync(lockPath, `${JSON.stringify({ pid: -7, startedAt: Date.now() })}\n`);
  const fresh = acquireRunLock(aetherDir);
  assert.equal(fresh.held, false, "a fresh corrupt-pid lock is reported, not stolen (grace window)");
  assert.equal(fresh.holderPid, undefined);
  fresh.release();
  const stale = new Date(Date.now() - 60_000);
  fs.utimesSync(lockPath, stale, stale);
  const aged = acquireRunLock(aetherDir);
  assert.equal(aged.held, true, "an aged corrupt-pid lock is abandoned and stolen");
  aged.release();
  fs.rmSync(path.dirname(aetherDir), { recursive: true, force: true }); // the whole mkdtemp parent, .aether included
});

// ---------------------------------------------------------------------------
// Symlink spellings of the aether dir (same-process self-steal)
// ---------------------------------------------------------------------------

test("SYMLINK SPELLING: acquiring the same dir via two spellings refcounts instead of self-stealing", () => {
  const parent = tmpDir();
  const realDir = path.join(parent, "w", ".aether");
  fs.mkdirSync(realDir, { recursive: true });
  fs.symlinkSync(path.join(parent, "w"), path.join(parent, "alias"));
  try {
    const first = acquireRunLock(path.join(parent, "w", ".aether"));
    assert.equal(first.held, true);
    // PRE-FIX: the alias spelling has no in-process record for ITS lexical
    // key, so the second acquire sees "our pid, no record" (the pid-reuse
    // signature) and STEALS its own live lock.
    const second = acquireRunLock(path.join(parent, "alias", ".aether"));
    assert.equal(second.held, true, "the alias spelling acquires reentrantly");
    first.release();
    // Still held by the outer refcount: the lock file must survive.
    assert.equal(fs.existsSync(path.join(realDir, "run.lock")), true, "the refcount keeps the lock file");
    second.release();
    assert.equal(fs.existsSync(path.join(realDir, "run.lock")), false, "fully released");
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Contention with REAL processes under waitTimeoutMs
// ---------------------------------------------------------------------------

test("CONTENTION: one holder + 3 waiters + 1 fail-faster — exactly one winner at a time, honest holderPid", async () => {
  const aetherDir = path.join(tmpDir(), ".aether");
  const pkgRoot = path.resolve(__dirname, "..");
  const dirLiteral = JSON.stringify(aetherDir);

  // The initial holder: fail-fast acquire, hold ~1.5s, release, exit.
  const holderScript =
    `const { acquireRunLock } = await import('./src/run-lock');` +
    `const lock = acquireRunLock(${dirLiteral});` +
    `if (lock.held) {` +
    `  process.stdout.write('HENTER ' + Date.now() + '\\n');` +
    `  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);` +
    `  process.stdout.write('HEXIT ' + Date.now() + '\\n');` +
    `  lock.release();` +
    `} else { process.stdout.write('HBLOCKED ' + (lock.holderPid ?? 0) + '\\n'); }`;

  // Waiters: wait-and-win under waitTimeoutMs, hold briefly, release.
  const waiterScript =
    `const { acquireRunLock } = await import('./src/run-lock');` +
    `const lock = acquireRunLock(${dirLiteral}, { waitTimeoutMs: 9000, pollMs: 25 });` +
    `if (lock.held) {` +
    `  process.stdout.write('WENTER ' + Date.now() + '\\n');` +
    `  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);` +
    `  process.stdout.write('WEXIT ' + Date.now() + '\\n');` +
    `  lock.release();` +
    `  process.stdout.write('WDONE\\n');` +
    `} else { process.stdout.write('WBLOCKED ' + (lock.holderPid ?? 0) + '\\n'); }`;

  // A fail-faster: proves the conflict surfaces holderPid under contention.
  const fastScript =
    `const { acquireRunLock } = await import('./src/run-lock');` +
    `const lock = acquireRunLock(${dirLiteral});` +
    `if (lock.held) { process.stdout.write('FHELD\\n'); lock.release(); }` +
    `else { process.stdout.write('FBLOCKED ' + (lock.holderPid ?? 0) + '\\n'); }`;

  const holder = spawn(process.execPath, ["--import", "tsx", "-e", holderScript], {
    cwd: pkgRoot,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const children: ReturnType<typeof spawn>[] = [holder];
  const collect = (child: ReturnType<typeof spawn>): Promise<string> =>
    new Promise((resolve) => {
      let out = "";
      child.stdout?.on("data", (chunk: Buffer) => {
        out += chunk.toString("utf8");
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        out += chunk.toString("utf8");
      });
      child.on("exit", () => resolve(out));
    });
  const holderOutput = collect(holder);
  try {
    // The holder must be holding before the contenders fire.
    assert.equal(await waitFor(() => fs.existsSync(path.join(aetherDir, "run.lock")), 8000), true);
    await waitFor(() => {
      try {
        return JSON.parse(fs.readFileSync(path.join(aetherDir, "run.lock"), "utf8")).pid === holder.pid;
      } catch {
        return false;
      }
    }, 8000);

    for (const script of [waiterScript, waiterScript, waiterScript, fastScript]) {
      children.push(spawn(process.execPath, ["--import", "tsx", "-e", script], {
        cwd: pkgRoot,
        stdio: ["ignore", "pipe", "pipe"],
      }));
    }
    const outputs = await Promise.all(children.map(collect));
    const text = outputs.join("\n");

    // The fail-faster lost to the live initial holder and NAMED its pid.
    const fastLine = /FBLOCKED (\d+)/.exec(text)?.[1];
    assert.ok(fastLine !== undefined, `the fail-faster reported a conflict: ${JSON.stringify(text)}`);
    assert.equal(Number(fastLine), holder.pid, "the reported holder pid is the live holder's pid");

    // Every waiter wait-and-won exactly once (ENTER/EXIT/DONE).
    const enters = [...text.matchAll(/WENTER (\d+)/g)].map((match) => Number(match[1]));
    const exits = [...text.matchAll(/WEXIT (\d+)/g)].map((match) => Number(match[1]));
    assert.equal(enters.length, 3, `all three waiters won the lock: ${JSON.stringify(text)}`);
    assert.equal(exits.length, 3);
    assert.equal((text.match(/WBLOCKED/g) ?? []).length, 0, "nobody was starved out under waitTimeoutMs");

    // Serialization proof: no two holders ever overlapped (holder interval
    // included — it is a real hold interval like the waiters').
    const intervals: Array<[number, number]> = [];
    const holderEnter = Number(/HENTER (\d+)/.exec(text)?.[1] ?? Number.NaN);
    const holderExit = Number(/HEXIT (\d+)/.exec(text)?.[1] ?? Number.NaN);
    intervals.push([holderEnter, holderExit]);
    enters
      .map((enter, index) => [enter, exits[index]] as [number, number])
      .forEach((interval) => intervals.push(interval));
    intervals.sort((a, b) => a[0] - b[0]);
    for (let index = 1; index < intervals.length; index += 1) {
      assert.ok(
        intervals[index - 1][1] <= intervals[index][0],
        `hold intervals never overlap: ${JSON.stringify(intervals)}`,
      );
    }
    // The lock is free again afterwards.
    const reclaimed = acquireRunLock(aetherDir, { waitTimeoutMs: 3000, pollMs: 50 });
    assert.equal(reclaimed.held, true, "the lock is free after everyone released");
    reclaimed.release();
  } finally {
    for (const child of children) {
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
    }
    await holderOutput.catch(() => undefined);
    fs.rmSync(path.dirname(aetherDir), { recursive: true, force: true }); // the whole mkdtemp parent, .aether included
  }
});

// ---------------------------------------------------------------------------
// Interrupted steals / leftovers
// ---------------------------------------------------------------------------

test("INTERRUPTED STEAL: leftover .stale-* and .new-* files with NO run.lock never block", () => {
  const aetherDir = path.join(tmpDir(), ".aether");
  fs.mkdirSync(aetherDir, { recursive: true });
  // A process that crashed between the steal rename and the morgue unlink
  // (or between the temp write and the link) leaves exactly these.
  fs.writeFileSync(path.join(aetherDir, "run.lock.stale-1234-1700000000-abc123"), "crashed before unlink");
  fs.writeFileSync(path.join(aetherDir, "run.lock.new-1234-1700000000-def456"), "crashed before link");
  // With run.lock ABSENT: acquire must simply succeed — only run.lock is probed.
  const lock = acquireRunLock(aetherDir);
  assert.equal(lock.held, true, "leftover morgue and temp files never block an acquire");
  lock.release();
  assert.equal(fs.existsSync(path.join(aetherDir, "run.lock")), false);
  // And they still do not block when a live lock exists alongside them.
  const again = acquireRunLock(aetherDir);
  assert.equal(again.held, true);
  again.release();
  fs.rmSync(path.dirname(aetherDir), { recursive: true, force: true }); // the whole mkdtemp parent, .aether included
});

test("CONTAINMENT: a lock path planted as a symlink is renamed away, never written through or followed", () => {
  const aetherDir = path.join(tmpDir(), ".aether");
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "aether-outside-"));
  const victim = path.join(outside, "victim.json");
  fs.mkdirSync(aetherDir, { recursive: true });
  try {
    fs.writeFileSync(victim, "legacy-torn-lock-content", "utf8");
    const stale = new Date(Date.now() - 60_000);
    fs.utimesSync(victim, stale, stale);
    fs.symlinkSync(victim, path.join(aetherDir, "run.lock"));
    // The symlink "resolves" to old, unparsable content: the corrupt-grace
    // path steals it — by renaming the LINK, never by writing through it.
    const lock = acquireRunLock(aetherDir);
    assert.equal(lock.held, true, "the symlinked lock path is recovered");
    assert.equal(
      fs.readFileSync(victim, "utf8"),
      "legacy-torn-lock-content",
      "the symlink target was never written through",
    );
    assert.equal(fs.existsSync(victim), true, "the victim still exists");
    // The real lock REPLACED the link (before release — after release the
    // file legitimately disappears again).
    assert.equal(fs.lstatSync(path.join(aetherDir, "run.lock")).isSymbolicLink(), false);
    lock.release();
  } finally {
    fs.rmSync(path.dirname(aetherDir), { recursive: true, force: true }); // the whole mkdtemp parent, .aether included
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Impossible-pid lock content (a corrupt-content class that PRE-FIX bypassed
// the corrupt-lock grace entirely: the pid was "readable", Node's kill
// validation threw a NON-errno TypeError before the syscall, and the old
// `code !== 'ESRCH'` rule counted that as ALIVE — the lock blocked the
// workspace forever, reported as an eternal holder).
// ---------------------------------------------------------------------------

test("IMPOSSIBLE PID: a pid beyond the kernel's representable pid space is corrupt content, never an eternal live holder", () => {
  const aetherDir = path.join(tmpDir(), ".aether");
  const lockPath = path.join(aetherDir, "run.lock");
  fs.mkdirSync(aetherDir, { recursive: true });
  for (const impossiblePid of [2147483648, 1e15]) {
    // Node's process.kill refuses such pids with a TypeError (ERR_INVALID_
    // ARG_TYPE) BEFORE the syscall: no kernel ever assigns them, so no probe
    // of them can produce liveness evidence. They are corrupt content.
    fs.writeFileSync(lockPath, `${JSON.stringify({ pid: impossiblePid, startedAt: Date.now() })}\n`);
    // FRESH: reported through the corrupt-lock grace, never probed as a
    // "holder". PRE-FIX: held:false with holderPid 1e15 — an impossible pid
    // was surfaced as a live foreign holder.
    const fresh = acquireRunLock(aetherDir);
    assert.equal(fresh.held, false, "a fresh impossible-pid lock is reported (grace window)");
    assert.equal(fresh.holderPid, undefined, "an impossible pid is corrupt content, not a live holder");
    fresh.release();
    // AGED: abandoned corrupt content — stolen after the grace. PRE-FIX:
    // the "alive" verdict blocked the workspace forever.
    const stale = new Date(Date.now() - 60_000);
    fs.utimesSync(lockPath, stale, stale);
    const aged = acquireRunLock(aetherDir);
    assert.equal(aged.held, true, `an aged impossible-pid lock (${impossiblePid}) is stolen after the grace`);
    aged.release();
  }
  fs.rmSync(path.dirname(aetherDir), { recursive: true, force: true }); // the whole mkdtemp parent, .aether included
});

// ---------------------------------------------------------------------------
// Lock-read hardening: the lock reader used a plain readFileSync — a FIFO
// planted at the kernel-owned lock path hung the acquire FOREVER (the open
// blocks waiting for a writer), an oversized lock file was read into memory
// unbounded, and a symlinked lock was FOLLOWED to probe a "live holder".
// ---------------------------------------------------------------------------

test("OVERSIZED LOCK: a lock beyond the read cap is corrupt content — bounded read, never parsed-and-probed", () => {
  const aetherDir = path.join(tmpDir(), ".aether");
  const lockPath = path.join(aetherDir, "run.lock");
  fs.mkdirSync(aetherDir, { recursive: true });
  const { execFileSync } = require("node:child_process") as typeof import("node:child_process");
  // A probeable DEAD pid inside the oversized content: PRE-FIX the whole file
  // was parsed and the dead pid stolen on the spot (held:true), proving the
  // reader consumed unbounded bytes to reach it.
  const deadPid = Number(
    String(execFileSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { timeout: 5000 })).trim(),
  );
  fs.writeFileSync(
    lockPath,
    JSON.stringify({ pid: deadPid, startedAt: Date.now(), pad: "x".repeat(5 * 1024 * 1024) }),
  );
  // FRESH: corrupt content is reported, never stolen.
  const fresh = acquireRunLock(aetherDir);
  assert.equal(fresh.held, false, "a fresh oversized lock is reported (grace window), never parsed-and-probed");
  assert.equal(fresh.holderPid, undefined);
  fresh.release();
  // AGED: abandoned and stolen.
  const stale = new Date(Date.now() - 60_000);
  fs.utimesSync(lockPath, stale, stale);
  const aged = acquireRunLock(aetherDir);
  assert.equal(aged.held, true, "an aged oversized lock is abandoned and stolen");
  aged.release();
  fs.rmSync(path.dirname(aetherDir), { recursive: true, force: true }); // the whole mkdtemp parent, .aether included
});

/**
 * Runs `acquireRunLock(aetherDir)` in a REAL child process and resolves its
 * printed verdict. The probe is a child because the defect it pins is a
 * HANG of the acquiring process itself (a FIFO at the lock path blocks the
 * open of a plain readFileSync forever); a watchdog kills a hung child so
 * the pre-fix code fails the test instead of hanging the whole runner.
 */
function acquireProbe(
  aetherDir: string,
  timeoutMs: number,
): Promise<{ code: number | null; signal: string | null; out: string; hung: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        "-e",
        `const { acquireRunLock } = await import('./src/run-lock');` +
          `const lock = acquireRunLock(${JSON.stringify(aetherDir)});` +
          `if (lock.held) { process.stdout.write('HELD\\n'); lock.release(); }` +
          `else { process.stdout.write('BLOCKED\\n'); }`,
      ],
      { cwd: path.resolve(__dirname, ".."), stdio: ["ignore", "pipe", "pipe"] },
    );
    let out = "";
    let hung = false;
    child.stdout?.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    const watchdog = setTimeout(() => {
      hung = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
    }, timeoutMs);
    child.on("error", () => {
      clearTimeout(watchdog);
      resolve({ code: null, signal: null, out, hung: true });
    });
    child.on("exit", (code, signal) => {
      clearTimeout(watchdog);
      resolve({ code, signal: signal?.toString() ?? null, out, hung });
    });
  });
}

test("FIFO LOCK: a FIFO planted at the lock path never hangs the acquire (corrupt content, reported then stolen after the grace)", { skip: process.platform === "win32" && "Windows has no FIFOs" }, async () => {
  const aetherDir = path.join(tmpDir(), ".aether");
  const lockPath = path.join(aetherDir, "run.lock");
  fs.mkdirSync(aetherDir, { recursive: true });
  // A FIFO with no writer: a plain readFileSync would block on the open
  // FOREVER (the exact kernel-hang class the file tools already refuse).
  const mkfifo = spawnSync("mkfifo", [lockPath]);
  assert.equal(mkfifo.status, 0, "the FIFO was planted at the lock path");
  try {
    // FRESH: corrupt content — the probe returns promptly, not held.
    // PRE-FIX: the probe HANGS and is watchdog-killed (hung:true, no output).
    const fresh = await acquireProbe(aetherDir, 6000);
    assert.equal(fresh.hung, false, "the acquire never hangs on a FIFO lock path");
    assert.equal(fresh.out.trim(), "BLOCKED", `a fresh FIFO lock is corrupt content: ${JSON.stringify(fresh)}`);
    // AGED: abandoned — the FIFO itself is renamed to the morgue and removed.
    const stale = new Date(Date.now() - 60_000);
    fs.utimesSync(lockPath, stale, stale);
    const aged = await acquireProbe(aetherDir, 6000);
    assert.equal(aged.hung, false, "the steal never hangs on the FIFO either");
    assert.equal(aged.out.trim(), "HELD", `an aged FIFO lock is stolen (the FIFO is renamed away): ${JSON.stringify(aged)}`);
    assert.equal(fs.existsSync(lockPath), false, "the FIFO was removed with the morgue");
    assert.equal(
      fs.readdirSync(aetherDir).some((name) => name.includes(".stale-")),
      false,
      "no morgue leftovers after the FIFO steal",
    );
  } finally {
    fs.rmSync(path.dirname(aetherDir), { recursive: true, force: true }); // the whole mkdtemp parent, .aether included
  }
});

test("SYMLINKED LOCK (live pid): a planted symlink at the kernel-owned lock path is corrupt content — never followed to probe a 'live holder'", async () => {
  const aetherDir = path.join(tmpDir(), ".aether");
  const lockPath = path.join(aetherDir, "run.lock");
  fs.mkdirSync(aetherDir, { recursive: true });
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "aether-victim-"));
  const victim = path.join(outside, "victim.json");
  // A REAL live foreign pid, written into a file OUTSIDE the aether dir that
  // the lock path is symlinked to.
  const liveHolder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { stdio: "ignore" });
  liveHolder.unref();
  await new Promise((resolve) => setTimeout(resolve, 150));
  const livePid = liveHolder.pid!;
  const victimContent = `${JSON.stringify({ pid: livePid, startedAt: Date.now() })}\n`;
  fs.writeFileSync(victim, victimContent);
  fs.symlinkSync(victim, lockPath);
  try {
    // FRESH: corrupt content — reported, never stolen, and the symlink is
    // never FOLLOWED. PRE-FIX: the reader followed the link, read the live
    // pid out of the victim file and blocked with holderPid = the live pid.
    const fresh = acquireRunLock(aetherDir);
    assert.equal(fresh.held, false, "a fresh symlinked lock is reported (grace window)");
    assert.equal(fresh.holderPid, undefined, "the symlink is never followed to probe a live holder");
    fresh.release();
    assert.equal(fs.lstatSync(lockPath).isSymbolicLink(), true, "no steal during the grace window");
    // AGED (the grace follows the symlink to the TARGET's mtime): the LINK
    // is renamed to the morgue and removed; the victim is never touched.
    const stale = new Date(Date.now() - 60_000);
    fs.utimesSync(victim, stale, stale);
    const aged = acquireRunLock(aetherDir);
    assert.equal(aged.held, true, "an aged symlinked lock is stolen (the link, never the target)");
    assert.equal(fs.existsSync(victim), true, "the victim file still exists");
    assert.equal(fs.readFileSync(victim, "utf8"), victimContent, "the victim content is untouched");
    assert.equal(fs.lstatSync(lockPath).isSymbolicLink(), false, "the lock path is now a regular file we own");
    aged.release();
  } finally {
    killSilently(liveHolder.pid);
    fs.rmSync(path.dirname(aetherDir), { recursive: true, force: true }); // the whole mkdtemp parent, .aether included
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// The documented 3-party steal-restore EEXIST race, closed to its remaining
// harm: a stealer whose probe is stale (the lock was replaced in the window
// between the liveness probe and the steal rename) renames a LIVE holder's
// lock file into the morgue; its restore attempt then hits EEXIST because a
// new winner created a fresh lock in the meantime. The old code UNLINKED the
// morgue — destroying the live holder's lock record (evidence loss) — while
// both the victim and the new winner believed they held the lock. The morgue
// must be PRESERVED as evidence (a leftover .stale-* never blocks anything),
// and a steal must never destroy a file it did not examine.
// ---------------------------------------------------------------------------

test("3-PARTY EEXIST: a steal-restore that loses to a new winner PRESERVES the live holder's morgue instead of destroying it", () => {
  const aetherDir = path.join(tmpDir(), ".aether");
  const lockPath = path.join(aetherDir, "run.lock");
  fs.mkdirSync(aetherDir, { recursive: true });
  const { execFileSync } = require("node:child_process") as typeof import("node:child_process");
  // The ORIGINAL dead holder our (stale) probe sees.
  const deadPid = Number(
    String(execFileSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { timeout: 5000 })).trim(),
  );
  // A REAL live foreign pid — the replacement holder (P3) and the new winner
  // (P4) in the interleaving below.
  const liveHolder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 8000)"], { stdio: "ignore" });
  liveHolder.unref();
  const livePid = liveHolder.pid!;
  fs.writeFileSync(lockPath, `${JSON.stringify({ pid: deadPid, startedAt: Date.now() })}\n`);

  const fsModule = realFs();
  const originalRename = fsModule.renameSync;
  const originalLink = fsModule.linkSync;
  let stealInjected = false;
  let restoreInjected = false;
  fsModule.renameSync = ((...args: Parameters<typeof fsModule.renameSync>) => {
    const [from, to] = args as [string, string];
    if (from === lockPath && String(to).includes(".stale-") && !stealInjected) {
      // Between our probe and our steal rename, the lock was REPLACED by a
      // live foreign holder (P3): the rename below takes THAT file away.
      stealInjected = true;
      fs.writeFileSync(lockPath, `${JSON.stringify({ pid: livePid, startedAt: Date.now() })}\n`);
    }
    if (String(from).includes(".stale-") && to === lockPath && !restoreInjected) {
      // PRE-FIX restore path (rename-based): between the morgue re-read and
      // the restore rename, a NEW winner (P4) created a fresh lock — the
      // pre-fix rename silently CLOBBERS it (POSIX replace) and consumes the
      // morgue, destroying the evidence.
      restoreInjected = true;
      fs.writeFileSync(lockPath, `${JSON.stringify({ pid: livePid, startedAt: Date.now() })}\n`);
    }
    return originalRename(...args);
  }) as typeof fsModule.renameSync;
  fsModule.linkSync = ((...args: Parameters<typeof fsModule.linkSync>) => {
    const [from, to] = args as [string, string];
    if (String(from).includes(".stale-") && to === lockPath && !restoreInjected) {
      // POST-FIX restore path (link-based, create-if-absent): a NEW winner
      // (P4) created a fresh lock in the window — the restore link must hit
      // EEXIST, PRESERVE the morgue, and never clobber the new winner's file.
      restoreInjected = true;
      fs.writeFileSync(lockPath, `${JSON.stringify({ pid: livePid, startedAt: Date.now() })}\n`);
    }
    return originalLink(...args);
  }) as typeof fsModule.linkSync;
  try {
    const lock = acquireRunLock(aetherDir);
    // The acquire itself honestly fails against the live replacement.
    assert.equal(lock.held, false, "the steal is lost and the live holder is reported");
    assert.equal(lock.holderPid, livePid, "the live holder is reported honestly");
    // PRE-FIX: the morgue carrying the live holder's record was UNLINKED
    // (evidence destroyed). POST-FIX: it is preserved as evidence.
    const morgues = fs.readdirSync(aetherDir).filter((name) => name.includes(".stale-"));
    assert.equal(morgues.length, 1, `exactly one preserved morgue (got ${JSON.stringify(morgues)})`);
    const preserved = JSON.parse(fs.readFileSync(path.join(aetherDir, morgues[0]), "utf8")) as { pid: number };
    assert.equal(preserved.pid, livePid, "the preserved morgue carries the live holder's record (evidence intact)");
    // The new winner's lock file at the lock path is untouched.
    const atLock = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { pid: number };
    assert.equal(atLock.pid, livePid, "the new winner's lock file was not unlinked by the losing steal");
  } finally {
    fsModule.renameSync = originalRename;
    fsModule.linkSync = originalLink;
    killSilently(liveHolder.pid);
    fs.rmSync(path.dirname(aetherDir), { recursive: true, force: true }); // the whole mkdtemp parent, .aether included
  }
});

test("RELEASE PRECISION: release unlinks only the exact lock file THIS process created — never a same-pid replacement", () => {
  const aetherDir = path.join(tmpDir(), ".aether");
  const lockPath = path.join(aetherDir, "run.lock");
  const lock = acquireRunLock(aetherDir);
  assert.equal(lock.held, true);
  // The 3-party aftermath: our live lock file is stolen away to a morgue and
  // a FORGED file carrying OUR pid (a replacement inode) is planted at the
  // lock path. PRE-FIX: release() unlinks it (the pid matched); POST-FIX:
  // the release unlinks only the inode it created.
  const morgue = `${lockPath}.stale-forged`;
  fs.renameSync(lockPath, morgue);
  fs.writeFileSync(lockPath, `${JSON.stringify({ pid: process.pid, startedAt: Date.now() })}\n`);
  lock.release();
  // The forged file must SURVIVE the release (it is not the file we created);
  // the leftover morgue (our own stolen file) never blocks anything.
  assert.equal(fs.existsSync(lockPath), true, "release did not unlink a foreign same-pid replacement");
  const stored = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { pid: number };
  assert.equal(stored.pid, process.pid, "the forged file is intact for inspection");
  assert.equal(fs.existsSync(morgue), true, "our own stolen lock record survives in the morgue");
  fs.rmSync(path.dirname(aetherDir), { recursive: true, force: true }); // the whole mkdtemp parent, .aether included
});

// ---------------------------------------------------------------------------
// Option validation: a PRESENT-but-non-finite waitTimeoutMs made the acquire
// poll FOREVER (deadline = Date.now() + NaN never passes), and a non-finite
// pollMs made Atomics.wait wait forever (a NaN timeout is an infinite wait
// in V8). A caller bug must fail loudly, never hang the acquiring process.
// ---------------------------------------------------------------------------

/**
 * Runs `acquireRunLock(aetherDir, options)` in a REAL child process and
 * resolves its printed verdict under a watchdog: the defect is a HANG of the
 * acquiring process itself, which must fail the test instead of hanging the
 * whole runner.
 */
function acquireOptionsProbe(
  aetherDir: string,
  options: Record<string, number>,
  timeoutMs: number,
): Promise<{ hung: boolean; out: string; code: number | null }> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        "-e",
        `const { acquireRunLock } = await import('./src/run-lock');` +
          `try { const lock = acquireRunLock(${JSON.stringify(aetherDir)}, ${JSON.stringify(options)});` +
          `process.stdout.write('RETURNED held=' + lock.held + '\\n'); process.exit(0); }` +
          `catch (e) { process.stdout.write('THREW ' + (e && e.message ? e.message : String(e)) + '\\n'); process.exit(2); }`,
      ],
      { cwd: path.resolve(__dirname, ".."), stdio: ["ignore", "pipe", "pipe"] },
    );
    let out = "";
    let hung = false;
    child.stdout?.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    const watchdog = setTimeout(() => {
      hung = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
    }, timeoutMs);
    child.on("error", () => {
      clearTimeout(watchdog);
      resolve({ hung: true, out, code: null });
    });
    child.on("exit", (code) => {
      clearTimeout(watchdog);
      resolve({ hung, out, code });
    });
  });
}

test("OPTIONS: a NaN waitTimeoutMs never hangs the acquire against a live holder — it fails loudly", async () => {
  const aetherDir = path.join(tmpDir(), ".aether");
  const lockPath = path.join(aetherDir, "run.lock");
  fs.mkdirSync(aetherDir, { recursive: true });
  const liveHolder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 8000)"], { stdio: "ignore" });
  liveHolder.unref();
  try {
    fs.writeFileSync(lockPath, `${JSON.stringify({ pid: liveHolder.pid, startedAt: Date.now() })}\n`);
    // PRE-FIX: the child HANGS forever polling (deadline NaN never passes)
    // and the watchdog kills it.
    const probe = await acquireOptionsProbe(aetherDir, { waitTimeoutMs: Number.NaN }, 5000);
    assert.equal(probe.hung, false, "a NaN waitTimeoutMs never hangs the acquire");
    assert.equal(probe.code, 2, `the invalid option fails loudly: ${JSON.stringify(probe)}`);
    assert.match(probe.out, /waitTimeoutMs|finite/i, "the refusal names the invalid option");
  } finally {
    killSilently(liveHolder.pid);
    fs.rmSync(path.dirname(aetherDir), { recursive: true, force: true }); // the whole mkdtemp parent, .aether included
  }
});

test("OPTIONS: non-finite pollMs and staleMs are rejected the same way (and finite negatives keep the historical clamp)", () => {
  const aetherDir = path.join(tmpDir(), ".aether");
  for (const options of [{ pollMs: Number.NaN }, { pollMs: Number.POSITIVE_INFINITY }, { staleMs: Number.NaN }] as const) {
    assert.throws(
      () => acquireRunLock(aetherDir, { ...options }),
      /run lock:|finite/i,
      `present-but-non-finite ${JSON.stringify(options)} must fail loudly`,
    );
  }
  // Finite negatives keep the documented clamp semantics (0 / fail fast).
  const clamped = acquireRunLock(aetherDir, { waitTimeoutMs: -5, pollMs: -5, staleMs: -5 });
  assert.equal(clamped.held, true, "finite negative options stay clamped, not fatal");
  clamped.release();
  fs.rmSync(path.dirname(aetherDir), { recursive: true, force: true }); // the whole mkdtemp parent, .aether included
});
