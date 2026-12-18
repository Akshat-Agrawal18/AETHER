import { NextResponse } from "next/server";
import { getRuntime, invalidSessionId, publicError } from "@/lib/aether-server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ sessionId: string }> },
) {
  const { sessionId } = await params;
  // URL-path session ids bypass every zod schema — bound them like the run
  // route's fork body (1..64 chars) before the runtime is consulted.
  const sessionIdInvalid = invalidSessionId(sessionId);
  if (sessionIdInvalid) return sessionIdInvalid;
  const enrichParam = new URL(request.url).searchParams.get("enrich");
  const enrichment = enrichParam === "local" ? "local" : "off";
  let workspaceRoot: string | undefined;
  try {
    const runtime = await getRuntime();
    workspaceRoot = runtime.workspaceRoot;
    if (!runtime.ledger.getSession(sessionId)) {
      // Byte-identical to every other surface's unknown-session message
      // (`aether dev inspect`, the rewind/fork routes, the session-detail
      // route): the 404 status already says no graph can be compiled.
      return NextResponse.json({ error: `unknown session: ${sessionId}` }, { status: 404 });
    }
    const graph = await runtime.provenance.compile(sessionId, { enrichment });
    return NextResponse.json(graph);
  } catch (error) {
    return NextResponse.json(
      { error: publicError(error, workspaceRoot) },
      { status: 500 },
    );
  }
}
