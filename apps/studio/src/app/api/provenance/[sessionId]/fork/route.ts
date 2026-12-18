import { NextResponse } from "next/server";
import { z } from "zod";
import {
  MAX_MAX_STEPS,
  MAX_NODE_REF_CHARS,
  MAX_OVERRIDE_CHARS,
  NODE_REF_TOO_LONG,
  OVERRIDE_TOO_LONG,
  acquireRunLock,
  acquireWorkspaceRunLock,
  getRuntime,
  invalidSessionId,
  issueMessages,
  publicError,
  releaseRunLock,
  runEventStream,
  runLockConflict,
  validateForkTarget,
} from "@/lib/aether-server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const bodySchema = z.object({
  nodeRef: z
    .string()
    .min(1, "nodeRef must be a non-empty string")
    .max(MAX_NODE_REF_CHARS, NODE_REF_TOO_LONG),
  overridePrompt: z
    .string()
    .min(1, "overridePrompt must be a non-empty string")
    .max(MAX_OVERRIDE_CHARS, OVERRIDE_TOO_LONG),
  maxSteps: z
    .number()
    .int("maxSteps must be an integer")
    .min(1, "maxSteps must be >= 1")
    .max(MAX_MAX_STEPS, `maxSteps must be <= ${MAX_MAX_STEPS}`)
    .optional(),
});

/**
 * POST /api/provenance/[sessionId]/fork — the dedicated time-travel fork
 * route, symmetric with POST /api/provenance/[sessionId]/rewind and with
 * `aether fork <sessionId> <nodeRef> <overridePrompt>`:
 *
 * - identical pre-flight validation (unknown session, empty provenance,
 *   unknown/prefix/cross-session node refs and snapshot-less nodes fail with
 *   the engine's exact messages as 404s);
 * - identical atomicity and labels — the engine rewinds to the node, reverts
 *   downstream nodes, labels the parent session `forked`, injects the
 *   corrective constraint into the new session's goal and links it to the
 *   parent + origin node;
 * - the same single-flight execution boundary (409 while any run is in
 *   flight) and the same SSE event stream as POST /api/run — plus the
 *   cross-process workspace run lock, so a CLI invocation on the same
 *   workspace gets a clean 409 naming its pid instead of interleaving
 *   snapshot restores with its effects.
 *
 * The fork body form on POST /api/run is kept working (it validates through
 * the exact same helper); the studio UI uses this route.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ sessionId: string }> },
) {
  const { sessionId } = await params;
  // URL-path session ids bypass the body schema — bound them exactly like the
  // run route's fork body (1..64 chars) before anything else runs.
  const sessionIdInvalid = invalidSessionId(sessionId);
  if (sessionIdInvalid) return sessionIdInvalid;
  let parsed: z.ZodSafeParseResult<{ nodeRef: string; overridePrompt: string; maxSteps?: number }>;
  try {
    parsed = bodySchema.safeParse(await request.json());
  } catch {
    return NextResponse.json(
      { error: "request body must be JSON: { nodeRef, overridePrompt, maxSteps? }" },
      { status: 400 },
    );
  }
  if (!parsed.success) {
    return NextResponse.json(
      { error: `invalid body: ${issueMessages(parsed.error.issues).join("; ")}` },
      { status: 400 },
    );
  }
  const { nodeRef, overridePrompt, maxSteps } = parsed.data;

  let runtime;
  try {
    runtime = await getRuntime();
  } catch (error) {
    return NextResponse.json({ error: publicError(error) }, { status: 500 });
  }

  // Pre-flight validation identical to `engine.fork()` / `aether fork`.
  const invalid = validateForkTarget(runtime, sessionId, nodeRef);
  if (invalid) return invalid;

  if (!acquireRunLock()) {
    return runLockConflict();
  }

  // Cross-process boundary: the kernel's run.lock (shared with the mutating
  // CLI commands). The stream releases BOTH locks on every exit path.
  const crossLock = acquireWorkspaceRunLock(runtime.config.aetherDir);
  if (!crossLock.held) {
    releaseRunLock();
    return runLockConflict(crossLock.holderPid);
  }

  try {
    return runEventStream(
      runtime,
      () => runtime.engine.fork(sessionId, nodeRef, overridePrompt, maxSteps !== undefined ? { maxSteps } : undefined),
      request.signal,
      crossLock,
    );
  } catch (error) {
    crossLock.release();
    releaseRunLock();
    return NextResponse.json({ error: publicError(error) }, { status: 500 });
  }
}
