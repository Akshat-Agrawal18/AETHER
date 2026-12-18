import { NextResponse } from "next/server";
import { z } from "zod";
import {
  MAX_NODE_REF_CHARS,
  NODE_REF_TOO_LONG,
  acquireRunLock,
  acquireWorkspaceRunLock,
  getRuntime,
  invalidSessionId,
  issueMessages,
  publicError,
  releaseRunLock,
  runLockConflict,
} from "@/lib/aether-server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const bodySchema = z.object({
  nodeRef: z
    .string()
    .min(1, "nodeRef must be a non-empty string")
    .max(MAX_NODE_REF_CHARS, NODE_REF_TOO_LONG),
});

/**
 * Maps a rewind failure to its HTTP status: unresolvable targets (unknown
 * session, unknown or cross-session node refs, snapshot-less nodes) are 404s
 * with actionable messages; everything else is a genuine 500.
 */
function statusForError(message: string): number {
  if (
    /not found|unknown session|no provenance node|recorded no snapshot/i.test(message)
  ) {
    return 404;
  }
  return 500;
}

/**
 * POST /api/provenance/[sessionId]/rewind — atomically restores the workspace
 * to the state at `nodeRef`, reverts every downstream node, relabels the
 * session `reverted`, and returns the rewind result. Inputs are validated;
 * error payloads are sanitized (no host paths, no stack traces).
 *
 * Like the fork route, the rewind shares the studio-wide single-flight
 * boundary: rewinding while a run is in flight would interleave a snapshot
 * restore with the run's own effects, so it answers 409 instead — and it
 * holds the cross-process workspace run lock (the kernel's run.lock, shared
 * with the mutating CLI commands) for its whole critical section, so a
 * concurrent `aether run` in another process gets the same clean 409.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ sessionId: string }> },
) {
  const { sessionId } = await params;
  // URL-path session ids bypass the body schema — bound them exactly like the
  // run route's fork body (1..64 chars) before the lock is taken.
  const sessionIdInvalid = invalidSessionId(sessionId);
  if (sessionIdInvalid) return sessionIdInvalid;
  let parsed: z.ZodSafeParseResult<{ nodeRef: string }>;
  try {
    parsed = bodySchema.safeParse(await request.json());
  } catch {
    return NextResponse.json({ error: "request body must be JSON: { nodeRef }" }, { status: 400 });
  }
  if (!parsed.success) {
    return NextResponse.json(
      { error: `invalid body: ${issueMessages(parsed.error.issues).join("; ")}` },
      { status: 400 },
    );
  }
  let workspaceRoot: string | undefined;
  if (!acquireRunLock()) {
    return runLockConflict();
  }
  // Declared outside the critical section so the `finally` releases it on
  // EVERY path — including the cross-conflict return below.
  let crossLock: ReturnType<typeof acquireWorkspaceRunLock> | undefined;
  try {
    const runtime = await getRuntime();
    workspaceRoot = runtime.workspaceRoot;
    // Cross-process boundary: the kernel's run.lock, acquired AFTER the
    // in-process guard and released before it on teardown (both idempotent).
    crossLock = acquireWorkspaceRunLock(runtime.config.aetherDir);
    if (!crossLock.held) {
      return runLockConflict(crossLock.holderPid);
    }
    if (!runtime.ledger.getSession(sessionId)) {
      return NextResponse.json({ error: `unknown session: ${sessionId}` }, { status: 404 });
    }
    const result = await runtime.provenance.rewind(sessionId, parsed.data.nodeRef);
    return NextResponse.json(result);
  } catch (error) {
    const message = publicError(error, workspaceRoot);
    return NextResponse.json({ error: message }, { status: statusForError(message) });
  } finally {
    crossLock?.release();
    releaseRunLock();
  }
}
