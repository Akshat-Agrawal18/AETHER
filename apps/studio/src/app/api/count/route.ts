import { NextResponse } from "next/server";
import { countState, countUser, setCounting } from "@/lib/count";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Read the counting switch. Opening the studio is also when today is counted. */
export async function GET() {
  countUser();
  return NextResponse.json(countState());
}

export async function POST(request: Request) {
  const body = (await request.json().catch(() => null)) as { on?: unknown } | null;
  if (typeof body?.on !== "boolean") {
    return NextResponse.json({ error: "on must be true or false" }, { status: 400 });
  }
  const state = setCounting(body.on);
  countUser();
  return NextResponse.json(state);
}
