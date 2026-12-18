import { NextResponse } from "next/server";
import { getRuntimeHealth, healthResponseBody, publicError } from "@/lib/aether-server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const health = await getRuntimeHealth();
    // HTTP 200 in both verdict states: the status answers "is the studio
    // process alive"; the body's `ok` answers "is the ledger verifying"
    // (a FAILED verdict carries the `ledger` detail object — see
    // healthResponseBody). 503 stays reserved for a runtime that cannot
    // bootstrap at all.
    return NextResponse.json(healthResponseBody(health));
  } catch (error) {
    // Sanitized like every other route: no host paths, no stack traces.
    return NextResponse.json({ ok: false, error: publicError(error) }, { status: 503 });
  }
}
