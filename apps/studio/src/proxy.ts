import { NextResponse, type NextRequest } from "next/server";

/**
 * The studio API has no login and can run shell commands, so it only answers
 * requests addressed to a loopback name (blocks DNS rebinding) and, for
 * mutations, sent by the studio's own origin (blocks CSRF). Extra host names
 * can be listed in AETHER_STUDIO_ALLOWED_HOSTS (comma separated).
 */
export function proxy(request: NextRequest): NextResponse {
  const host = request.headers.get("host") ?? "";
  const name = host.replace(/:\d*$/, "").toLowerCase();
  const extra = (process.env.AETHER_STUDIO_ALLOWED_HOSTS ?? "")
    .split(",")
    .map((entry) => entry.trim().toLowerCase());
  const allowed =
    name === "localhost" || name === "127.0.0.1" || name === "[::1]" || (name !== "" && extra.includes(name));
  if (!allowed) {
    return NextResponse.json({ error: "forbidden host" }, { status: 403 });
  }
  const origin = request.headers.get("origin");
  if (request.method !== "GET" && request.method !== "HEAD" && origin !== null) {
    if (!URL.canParse(origin) || new URL(origin).host !== host.toLowerCase()) {
      return NextResponse.json({ error: "cross-origin request refused" }, { status: 403 });
    }
  }
  return NextResponse.next();
}

export const config = { matcher: "/api/:path*" };
