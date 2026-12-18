import { NextResponse } from "next/server";
import { getRuntime, invalidSessionId, publicError } from "@/lib/aether-server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ sessionId: string }> },
) {
  const { sessionId } = await params;
  // URL-path session ids bypass every zod schema — bound them like the run
  // route's fork body (1..64 chars) before the runtime is consulted.
  const sessionIdInvalid = invalidSessionId(sessionId);
  if (sessionIdInvalid) return sessionIdInvalid;
  try {
    const runtime = await getRuntime();
    const session = runtime.ledger.getSession(sessionId);
    if (!session) {
      return NextResponse.json({ error: `unknown session: ${sessionId}` }, { status: 404 });
    }
    const events = runtime.ledger
      .listEvents({ sessionId })
      .slice(-200);
    const nodes = runtime.ledger.listProvenanceNodes(sessionId);
    return NextResponse.json({ session, events, nodes });
  } catch (error) {
    return NextResponse.json(
      { error: publicError(error) },
      { status: 500 },
    );
  }
}
