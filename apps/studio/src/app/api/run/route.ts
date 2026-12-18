import { NextResponse } from "next/server";
import { z } from "zod";
import type { AetherRuntime } from "@aether/runtime";
import {
  GOAL_TOO_LONG,
  MAX_GOAL_CHARS,
  MAX_MAX_STEPS,
  MAX_NODE_REF_CHARS,
  MAX_OVERRIDE_CHARS,
  MAX_SESSION_ID_CHARS,
  NODE_REF_TOO_LONG,
  OVERRIDE_TOO_LONG,
  SESSION_ID_TOO_LONG,
  acquireRunLock,
  acquireWorkspaceRunLock,
  getRuntime,
  issueMessages,
  publicError,
  releaseRunLock,
  runEventStream,
  runLockConflict,
  validateForkTarget,
} from "@/lib/aether-server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Upper bounds keep a single request from bloating every model prompt. */
const maxStepsSchema = z
  .number()
  .int("maxSteps must be an integer")
  .min(1, "maxSteps must be >= 1")
  .max(MAX_MAX_STEPS, `maxSteps must be <= ${MAX_MAX_STEPS}`)
  .optional();

/**
 * All request fields, each optional so ONE schema can describe both the run
 * form ({ goal }) and the fork form ({ sessionId, nodeRef, overridePrompt }) —
 * the form is selected by which keys are present, not by a zod union. A union
 * swallows `invalid_type` sub-issues (e.g. `maxSteps: 3.5` reported as a
 * bare "Invalid input"), hiding the precise field message the CLI parity
 * contract requires; a flat schema always reports the offending field.
 */
const bodySchema = z.object({
  goal: z.string().min(1, "goal must be a non-empty string").max(MAX_GOAL_CHARS, GOAL_TOO_LONG).optional(),
  sessionId: z
    .string()
    .min(1, "sessionId must be a non-empty string")
    .max(MAX_SESSION_ID_CHARS, SESSION_ID_TOO_LONG)
    .optional(),
  nodeRef: z
    .string()
    .min(1, "nodeRef must be a non-empty string")
    .max(MAX_NODE_REF_CHARS, NODE_REF_TOO_LONG)
    .optional(),
  overridePrompt: z
    .string()
    .min(1, "overridePrompt must be a non-empty string")
    .max(MAX_OVERRIDE_CHARS, OVERRIDE_TOO_LONG)
    .optional(),
  maxSteps: maxStepsSchema,
});

const BODY_SHAPE_HINT = "{ goal } or { sessionId, nodeRef, overridePrompt }";

/**
 * POST /api/run — runs a goal (or, for backward compatibility, a time-travel
 * fork body) and streams every engine event back as Server-Sent Events.
 *
 * Fork bodies are fully symmetric with the dedicated fork route
 * (POST /api/provenance/[sessionId]/fork) and with `aether fork`: they share
 * the exact same pre-flight validator, execution lock, SSE stream and engine
 * call. The studio UI uses the dedicated route; this form stays available so
 * existing clients (and the smoke suite) keep working.
 *
 * Boundaries enforced before the stream opens:
 * - malformed / oversized bodies → 400 with the precise validation message;
 * - fork bodies referencing an unknown session, node, or a snapshot-less
 *   node → 404 (structured, actionable: available step labels are listed);
 * - a run already in flight → 409 (the runtime is single-flight per studio
 *   process: interleaved runs would corrupt snapshot/provenance ordering);
 * - the workspace run lock held by ANOTHER aether process (a CLI invocation,
 *   a second studio) → 409 naming the foreign holder pid — the studio and
 *   the CLI serialize against each other on the same kernel lock file.
 */
export async function POST(request: Request) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: `request body must be JSON: ${BODY_SHAPE_HINT}` },
      { status: 400 },
    );
  }
  const parsed = bodySchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: `invalid body: expected ${BODY_SHAPE_HINT} (${
          issueMessages(parsed.error.issues).join("; ")
        })`,
      },
      { status: 400 },
    );
  }
  const { goal, sessionId, nodeRef, overridePrompt, maxSteps } = parsed.data;

  // Form selection: a `goal` key selects the run form (exactly like the old
  // zod union, whose first branch matched and stripped the fork keys);
  // otherwise the body must be a COMPLETE fork form. Shape rejections answer
  // 400 before the runtime is ever consulted.
  if (goal !== undefined) {
    let runtime: AetherRuntime;
    try {
      runtime = await getRuntime();
    } catch (error) {
      return NextResponse.json({ error: publicError(error) }, { status: 500 });
    }
    if (!acquireRunLock()) {
      return runLockConflict();
    }
    // Cross-process boundary: the kernel's run.lock serializes this studio
    // against CLI invocations (and other studio processes) on the same
    // workspace. The handle is handed to the stream, which releases BOTH
    // locks in its `finally` — every exit path included.
    const crossLock = acquireWorkspaceRunLock(runtime.config.aetherDir);
    if (!crossLock.held) {
      releaseRunLock();
      return runLockConflict(crossLock.holderPid);
    }
    try {
      return runEventStream(
        runtime,
        () => runtime.engine.run(goal, maxSteps !== undefined ? { maxSteps } : undefined),
        request.signal,
        crossLock,
      );
    } catch (error) {
      crossLock.release();
      releaseRunLock();
      return NextResponse.json({ error: publicError(error) }, { status: 500 });
    }
  }

  if (sessionId === undefined) {
    return NextResponse.json(
      { error: `invalid body: expected ${BODY_SHAPE_HINT} (neither goal nor sessionId is present)` },
      { status: 400 },
    );
  }
  if (nodeRef === undefined || overridePrompt === undefined) {
    return NextResponse.json(
      { error: `invalid body: expected ${BODY_SHAPE_HINT} (fork body needs nodeRef and overridePrompt)` },
      { status: 400 },
    );
  }

  let runtime: AetherRuntime;
  try {
    runtime = await getRuntime();
  } catch (error) {
    return NextResponse.json({ error: publicError(error) }, { status: 500 });
  }

  // Pre-flight validation for fork bodies: fail closed with a structured 404
  // instead of opening a stream that dies on the first engine error.
  // Identical to the dedicated fork route (`validateForkTarget`).
  const invalid = validateForkTarget(runtime, sessionId, nodeRef);
  if (invalid) return invalid;

  if (!acquireRunLock()) {
    return runLockConflict();
  }
  // Cross-process boundary, same as the run form above.
  const crossLock = acquireWorkspaceRunLock(runtime.config.aetherDir);
  if (!crossLock.held) {
    releaseRunLock();
    return runLockConflict(crossLock.holderPid);
  }

  try {
    return runEventStream(
      runtime,
      () =>
        runtime.engine.fork(
          sessionId,
          nodeRef,
          overridePrompt,
          maxSteps !== undefined ? { maxSteps } : undefined,
        ),
      request.signal,
      crossLock,
    );
  } catch (error) {
    crossLock.release();
    releaseRunLock();
    return NextResponse.json({ error: publicError(error) }, { status: 500 });
  }
}
