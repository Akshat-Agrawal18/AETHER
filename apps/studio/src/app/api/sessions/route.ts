import { NextResponse } from "next/server";
import { getRuntime, publicError } from "@/lib/aether-server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const runtime = await getRuntime();
    return NextResponse.json({ sessions: runtime.engine.listSessions() });
  } catch (error) {
    return NextResponse.json(
      { error: publicError(error) },
      { status: 500 },
    );
  }
}
