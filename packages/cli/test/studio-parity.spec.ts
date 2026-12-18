/**
 * @aether/cli — CLI ↔ Studio rewind/fork PARITY pins.
 *
 * `aether rewind` / `aether fork` and
 * `POST /api/provenance/:id/rewind` / `POST /api/provenance/:id/fork` (plus
 * the fork body on POST /api/run) are the same runtime behind two transports:
 * they must reject exactly the same malformed input, with the same bound
 * VALUES and the same message WORDS, before any lock is taken or runtime is
 * booted. This spec pins that contract from the CLI side:
 *
 *  - the CLI's validate.ts constants are read out of the STUDIO's single
 *    source of truth (`apps/studio/src/lib/aether-server.ts` — every studio
 *    route schema imports its constants) and asserted equal;
 *  - the boundary values themselves pass on both sides (exactly AT the bound
 *    is legal, bound+1 is rejected with the exact phrasing);
 *  - the rewind/fork COMMANDS reject out-of-bounds arguments with exit 1
 *    BEFORE the workspace lock or the runtime is touched (no `.aether`
 *    materializes in a fresh workspace);
 *  - the shared lock-conflict and unknown-session messages are byte-identical
 *    on both surfaces (textual pins against the studio route sources).
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { runRewind } from "../src/commands/rewind";
import { runFork } from "../src/commands/fork";
import { LOCK_CONFLICT_MESSAGE } from "../src/lock";
import {
  MAX_GOAL_CHARS,
  MAX_MAX_STEPS,
  MAX_NODE_REF_CHARS,
  MAX_OVERRIDE_CHARS,
  MAX_SESSION_ID_CHARS,
  validateGoal,
  validateMaxSteps,
  validateNodeRef,
  validateOverridePrompt,
  validateSessionId,
} from "../src/validate";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

function studioSource(relative: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, "apps", "studio", "src", relative), "utf8");
}

/** The studio's single source of truth for the shared bounds. */
const STUDIO_SERVER = studioSource("lib/aether-server.ts");
const STUDIO_REWIND_ROUTE = studioSource(path.join("app/api/provenance/[sessionId]/rewind/route.ts"));
const STUDIO_FORK_ROUTE = studioSource(path.join("app/api/provenance/[sessionId]/fork/route.ts"));
const STUDIO_RUN_ROUTE = studioSource("app/api/run/route.ts");

/** Reads `export const <name> = <number>` out of the studio server module. */
function studioConstant(name: string): number {
  const match = STUDIO_SERVER.match(new RegExp(`export const ${name} = ([0-9_]+)`));
  assert.ok(match, `the studio server still exports ${name}`);
  return Number(match[1].replace(/_/g, ""));
}

// ---------------------------------------------------------------------------
// Bound parity: same VALUES on both surfaces
// ---------------------------------------------------------------------------

test("the CLI's argument bounds equal the studio route bounds (one parity table)", () => {
  assert.equal(MAX_SESSION_ID_CHARS, studioConstant("MAX_SESSION_ID_CHARS"), "sessionId ceiling");
  assert.equal(MAX_NODE_REF_CHARS, studioConstant("MAX_NODE_REF_CHARS"), "nodeRef ceiling");
  assert.equal(MAX_OVERRIDE_CHARS, studioConstant("MAX_OVERRIDE_CHARS"), "overridePrompt ceiling");
  assert.equal(MAX_GOAL_CHARS, studioConstant("MAX_GOAL_CHARS"), "goal ceiling");
  assert.equal(MAX_MAX_STEPS, studioConstant("MAX_MAX_STEPS"), "maxSteps ceiling");
  // The concrete numbers the enterprise contract promises: pinned literally.
  assert.equal(MAX_SESSION_ID_CHARS, 64);
  assert.equal(MAX_NODE_REF_CHARS, 200);
  assert.equal(MAX_OVERRIDE_CHARS, 4000);
  assert.equal(MAX_GOAL_CHARS, 4000);
  assert.equal(MAX_MAX_STEPS, 1000);
});

test("exactly AT the bound is legal on both surfaces (the boundary itself passes)", () => {
  assert.equal(validateSessionId("s".repeat(64)), null);
  assert.equal(validateNodeRef("n".repeat(200)), null);
  assert.equal(validateOverridePrompt("o".repeat(4000)), null);
  assert.equal(validateGoal("g".repeat(4000)), null);
  assert.equal(validateMaxSteps(1000), null);
  assert.equal(validateMaxSteps(1), null);
});

test("bound+1 is rejected with the same words the studio's zod schemas emit", () => {
  assert.equal(validateSessionId("s".repeat(65)), "sessionId must be at most 64 characters");
  assert.equal(validateNodeRef("n".repeat(201)), "nodeRef must be at most 200 characters");
  assert.equal(validateOverridePrompt("o".repeat(4001)), "overridePrompt must be at most 4000 characters");
  assert.equal(validateGoal("g".repeat(4001)), "goal must be at most 4000 characters");
  assert.equal(validateMaxSteps(1001), "maxSteps must be <= 1000");
  assert.equal(validateMaxSteps(0), "maxSteps must be >= 1");
  assert.equal(validateMaxSteps(3.5), "maxSteps must be an integer");
});

test("the studio routes bind their schemas to the SHARED constants (no drifted literals)", () => {
  // The rewind route's nodeRef bound rides the shared constant, not a local
  // literal — this is the wiring that keeps the two surfaces in lockstep.
  for (const route of [STUDIO_REWIND_ROUTE, STUDIO_FORK_ROUTE]) {
    assert.ok(route.includes("MAX_NODE_REF_CHARS"), "the route uses the shared nodeRef constant");
    assert.ok(route.includes("NODE_REF_TOO_LONG"), "the route uses the shared too-long message");
  }
  assert.ok(STUDIO_FORK_ROUTE.includes("MAX_OVERRIDE_CHARS"), "the fork route uses the shared override constant");
  assert.ok(STUDIO_FORK_ROUTE.includes("MAX_MAX_STEPS"), "the fork route uses the shared maxSteps constant");
  assert.ok(STUDIO_RUN_ROUTE.includes("MAX_SESSION_ID_CHARS"), "the run route uses the shared sessionId constant");
  // The exact zod message phrasing both surfaces must keep emitting.
  assert.ok(STUDIO_FORK_ROUTE.includes("maxSteps must be an integer"));
  assert.ok(STUDIO_FORK_ROUTE.includes("maxSteps must be >= 1"));
  assert.ok(STUDIO_FORK_ROUTE.includes("overridePrompt must be a non-empty string"));
});

// ---------------------------------------------------------------------------
// Command-level rejections: BEFORE the lock, BEFORE the runtime
// ---------------------------------------------------------------------------

/** Captures stderr the way aether.spec.ts does (same helper, kept local). */
async function captureStderr(fn: () => Promise<number>): Promise<{ code: number; stderr: string }> {
  const chunks: string[] = [];
  const original = process.stderr.write.bind(process.stderr);
  (process.stderr as { write: unknown }).write = ((chunk: string) => {
    chunks.push(String(chunk));
    return true;
  }) as unknown;
  try {
    const code = await fn();
    return { code, stderr: chunks.join("") };
  } finally {
    (process.stderr as { write: unknown }).write = original;
  }
}

test("aether rewind rejects out-of-bounds session ids / node refs before the runtime boots", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "aether-cli-parity-"));
  try {
    const longSession = await captureStderr(() =>
      runRewind({ workspace, sessionId: "s".repeat(65), nodeRef: "step_01" }),
    );
    assert.equal(longSession.code, 1, "validation rejection exits 1");
    assert.match(longSession.stderr, /sessionId must be at most 64 characters/);

    const longNodeRef = await captureStderr(() =>
      runRewind({ workspace, sessionId: "sess_1", nodeRef: "n".repeat(201) }),
    );
    assert.equal(longNodeRef.code, 1);
    assert.match(longNodeRef.stderr, /nodeRef must be at most 200 characters/);

    // Nothing was rejected late enough to touch the workspace: no lock was
    // taken, no runtime booted, no `.aether` materialized.
    assert.equal(
      fs.existsSync(path.join(workspace, ".aether")),
      false,
      "a rejected argument never creates runtime state",
    );
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("aether fork rejects out-of-bounds args on every fork-only bound before the runtime boots", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "aether-cli-parity-"));
  try {
    const longNodeRef = await captureStderr(() =>
      runFork({
        workspace,
        sessionId: "sess_1",
        nodeRef: "n".repeat(MAX_NODE_REF_CHARS + 1),
        overridePrompt: "make it sky",
      }),
    );
    assert.equal(longNodeRef.code, 1);
    assert.match(longNodeRef.stderr, /nodeRef must be at most 200 characters/);

    const emptyOverride = await captureStderr(() =>
      runFork({ workspace, sessionId: "sess_1", nodeRef: "step_01", overridePrompt: "" }),
    );
    assert.equal(emptyOverride.code, 1);
    assert.match(emptyOverride.stderr, /overridePrompt must be a non-empty string/);

    const longOverride = await captureStderr(() =>
      runFork({
        workspace,
        sessionId: "sess_1",
        nodeRef: "step_01",
        overridePrompt: "o".repeat(MAX_OVERRIDE_CHARS + 1),
      }),
    );
    assert.equal(longOverride.code, 1);
    assert.match(longOverride.stderr, /overridePrompt must be at most 4000 characters/);

    const overSteps = await captureStderr(() =>
      runFork({
        workspace,
        sessionId: "sess_1",
        nodeRef: "step_01",
        overridePrompt: "x",
        maxSteps: MAX_MAX_STEPS + 1,
      }),
    );
    assert.equal(overSteps.code, 1);
    assert.match(overSteps.stderr, /maxSteps must be <= 1000/);

    assert.equal(
      fs.existsSync(path.join(workspace, ".aether")),
      false,
      "no rejected fork argument ever creates runtime state",
    );
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Message parity: lock conflicts and the unknown-session pre-flight
// ---------------------------------------------------------------------------

test("the lock-conflict message is byte-identical on both surfaces", () => {
  // The studio's runLockConflict emits the same uniform message the CLI's
  // exit-3 path prints — pinned textually so a unilateral reword on either
  // side fails THIS test, not a partner's automation. (The studio composes it
  // inside a template literal with the holder pid appended, so the CLI's
  // plain message must appear as an exact substring of the studio source.)
  assert.ok(
    STUDIO_SERVER.includes(LOCK_CONFLICT_MESSAGE),
    "the studio carries the CLI's exact lock-conflict message",
  );
  assert.ok(
    STUDIO_SERVER.includes("(pid ${holderPid})"),
    "the studio names the holder pid the same way",
  );
});

test("the unknown-session pre-flight message and its ordering match on both surfaces", () => {
  // Both rewind and fork pre-flight an unknown session AFTER validation and
  // BEFORE the engine call, reporting `unknown session: <id>` — the same
  // words the studio routes answer 404 with.
  const rewindSource = fs.readFileSync(
    path.join(REPO_ROOT, "packages", "cli", "src", "commands", "rewind.ts"),
    "utf8",
  );
  const forkSource = fs.readFileSync(
    path.join(REPO_ROOT, "packages", "cli", "src", "commands", "fork.ts"),
    "utf8",
  );
  for (const source of [rewindSource, forkSource]) {
    assert.ok(
      source.includes("unknown session: ${options.sessionId}"),
      "the CLI reports unknown sessions with the shared message",
    );
    // Pre-flight happens BEFORE the engine call (never a misleading
    // "rewind target not found" for a session that does not exist).
    const preflight = source.indexOf("getSession(options.sessionId)");
    const engineCall = source.includes("runtime.provenance.rewind")
      ? source.indexOf("runtime.provenance.rewind")
      : source.indexOf("runtime.engine.fork");
    assert.ok(preflight >= 0 && engineCall >= 0 && preflight < engineCall);
  }
  assert.ok(
    STUDIO_REWIND_ROUTE.includes("unknown session: ${sessionId}") ||
      STUDIO_SERVER.includes("unknown session: ${sessionId}"),
    "the studio rewind route carries the same unknown-session message",
  );
  assert.ok(
    STUDIO_SERVER.includes("unknown session: ${sessionId}"),
    "the studio's shared fork pre-flight carries the same message",
  );
});
