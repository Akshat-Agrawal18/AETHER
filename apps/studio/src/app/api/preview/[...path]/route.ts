import * as fs from "node:fs/promises";
import * as path from "node:path";
import { NextResponse } from "next/server";
import { realpathWithin } from "@aether/plugin-sdk";
import { RESERVED_WORKSPACE_DIRS, refusedWorkspaceDirs } from "@/lib/preview-policy";
import { getRuntime, publicError } from "@/lib/aether-server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MIME: Record<string, string> = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  json: "application/json; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  ico: "image/x-icon",
  avif: "image/avif",
  txt: "text/plain; charset=utf-8",
  md: "text/markdown; charset=utf-8",
};

/** The shared visibility policy — see lib/preview-policy.ts for the tiers. */
const RESERVED_SEGMENTS = new Set(RESERVED_WORKSPACE_DIRS);

const TEXT_EXTENSIONS = new Set([
  "html", "htm", "css", "js", "mjs", "json", "svg", "txt", "md",
]);

/** Extensions whose MIME type is known-binary (never sniffed, never UTF-8-decoded). */
const BINARY_EXTENSIONS = new Set(["png", "jpg", "jpeg", "webp", "gif", "ico", "avif", "db", "sqlite", "woff", "woff2", "ttf", "eot", "pdf", "zip", "gz"]);

/** Text files above this size are refused (413) instead of being buffered whole. */
const TEXT_FILE_MAX_BYTES = 4 * 1024 * 1024;
/** Hard cap for non-text files too: never buffer an unbounded binary. */
const BINARY_FILE_MAX_BYTES = 64 * 1024 * 1024;
/** Bytes of the file head examined by the binary sniff for unknown extensions. */
const SNIFF_BYTES = 8_192;

export function contentTypeFor(fileName: string): string {
  const ext = fileName.includes(".") ? fileName.slice(fileName.lastIndexOf(".") + 1) : "";
  return MIME[ext] ?? "application/octet-stream";
}

function extensionOf(fileName: string): string {
  return fileName.includes(".") ? fileName.slice(fileName.lastIndexOf(".") + 1).toLowerCase() : "";
}

/** True when the file head contains a NUL byte — the classic binary tell. */
async function sniffsBinary(target: string): Promise<boolean> {
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(target, "r");
    const buffer = Buffer.alloc(SNIFF_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, SNIFF_BYTES, 0);
    return buffer.subarray(0, bytesRead).includes(0);
  } catch {
    // Unreadable head: treat as binary so it is never UTF-8-decoded.
    return true;
  } finally {
    await handle?.close().catch(() => {});
  }
}

interface FileClass {
  /** utf-8 text response (TEXT_FILE_MAX_BYTES cap) vs raw bytes (binary cap). */
  binary: boolean;
  contentType: string;
}

/**
 * Extension first, sniff second: known text extensions are served as text;
 * known binary extensions are served raw with their MIME type; UNKNOWN
 * extensions are sniffed for a NUL byte in the first 8 KiB so a binary saved
 * without a telling extension is never UTF-8-decoded (and never shipped to
 * the client's FILES tab as a multi-megabyte garbage string).
 */
async function classifyFile(target: string): Promise<FileClass> {
  const fileName = path.basename(target);
  const ext = extensionOf(fileName);
  if (TEXT_EXTENSIONS.has(ext)) {
    return { binary: false, contentType: contentTypeFor(fileName) };
  }
  if (BINARY_EXTENSIONS.has(ext)) {
    return { binary: true, contentType: contentTypeFor(fileName) };
  }
  const binary = await sniffsBinary(target);
  return { binary, contentType: binary ? "application/octet-stream" : "text/plain; charset=utf-8" };
}

/**
 * GET /api/preview/[...path] — serves a single workspace file for the
 * deliverable preview iframe. Every segment is sanitized, the resolved path is
 * prefix-checked against the workspace root, and the shared visibility
 * policy from lib/preview-policy.ts is enforced: whatever the workspace tree
 * HIDES, the preview REFUSES by default (403, both lexically on the URL
 * segments and after symlink resolution — a planted link cannot smuggle a
 * hidden directory either). `AETHER_PREVIEW_ALLOW_HIDDEN=1` restores the
 * old reachability for hidden artifacts (dist/, .next/, db/, .zscripts/);
 * the reserved areas (`.aether`, `node_modules`, `.git`) are NEVER served.
 *
 * Text/binary classification is extension-first, sniff-second: files with an
 * unknown extension are probed for a NUL byte in their first 8 KiB. Binary
 * responses carry `x-aether-binary: 1` so the client never decodes one as
 * text; sniffed text is served as `text/plain` under the same 4 MiB text cap
 * as known text extensions.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ path: string[] }> },
) {
  const segments = (await params).path ?? [];
  // NUL bytes can never appear in a real workspace filename (the kernel's
  // own tools reject them), but a %00 in the URL DECODES to one: without this
  // guard the request fell through to fs.realpathSync, which fails with
  // ERR_INVALID_ARG_VALUE and surfaced as a 500 carrying an internal error
  // code. Reject it lexically like `.`/`..` — same bucket, same clean 403.
  if (
    segments.some(
      (segment) =>
        !segment || segment === "." || segment === ".." || segment.includes("\u0000"),
    )
  ) {
    return NextResponse.json({ error: "invalid path" }, { status: 403 });
  }
  // The shared visibility list, evaluated per request (the env flag is read
  // live so operators can flip it without a restart): reserved areas always
  // 403; the remaining hidden dirs 403 unless the operator opted in.
  const refused = new Set(refusedWorkspaceDirs());
  const reservedHit = segments.find((segment) => RESERVED_SEGMENTS.has(segment));
  if (reservedHit !== undefined) {
    return NextResponse.json({ error: "forbidden path" }, { status: 403 });
  }
  const hiddenHit = segments.find((segment) => refused.has(segment));
  if (hiddenHit !== undefined) {
    // Hidden-but-unreserved, and the flag is off: the tree hides this
    // directory, so the preview refuses it too — same policy, one list.
    // The message names the entry and the escape hatch, never a host path.
    return NextResponse.json(
      {
        error:
          `hidden path: ${segments.join("/")} — the workspace tree hides "${hiddenHit}" ` +
          "(set AETHER_PREVIEW_ALLOW_HIDDEN=1 to serve hidden artifacts)",
      },
      { status: 403 },
    );
  }
  try {
    const runtime = await getRuntime();
    const root = path.resolve(runtime.workspaceRoot);
    // Physical containment: a symlink planted inside the workspace cannot
    // turn /api/preview/link/... into a read of anything outside the root.
    const contained = realpathWithin(root, segments.join("/"));
    // realpathSync keeps the caller's spelling on case-insensitive volumes
    // (`.AETHER`, 8.3 `AETHER~1`); the native realpath returns the on-disk name.
    const target = await fs.realpath(contained).catch(() => contained);
    // Reserved-after-resolution: the lexical segment check above sees the URL
    // segments (e.g. "ln"), not what they resolve to. A symlink like
    // `ln -> .aether` must not smuggle kernel-internal state (ledger.db,
    // snapshots, skills, evolution rules) through this endpoint, so the
    // resolved path is re-checked against the SAME shared policy list
    // (reserved areas always; other hidden dirs unless the operator opted in).
    const realRoot = await fs.realpath(root);
    const resolvedRel = path.relative(realRoot, target);
    const resolvedHit = resolvedRel.split(path.sep).find((segment) => refused.has(segment));
    if (
      resolvedRel.startsWith("..") ||
      path.isAbsolute(resolvedRel) ||
      resolvedHit !== undefined
    ) {
      return NextResponse.json(
        {
          error:
            resolvedHit !== undefined && !RESERVED_SEGMENTS.has(resolvedHit)
              ? `hidden path: ${segments.join("/")} (resolves into "${resolvedHit}" — ` +
                "set AETHER_PREVIEW_ALLOW_HIDDEN=1 to serve hidden artifacts)"
              : `forbidden path: ${segments.join("/")} (resolves into a reserved area)`,
        },
        { status: 403 },
      );
    }
    const stat = await fs.stat(target).catch(() => null);
    if (!stat || !stat.isFile()) {
      return NextResponse.json({ error: `not found: ${segments.join("/")}` }, { status: 404 });
    }
    const classification = await classifyFile(target);
    const maxBytes = classification.binary ? BINARY_FILE_MAX_BYTES : TEXT_FILE_MAX_BYTES;
    if (stat.size > maxBytes) {
      return NextResponse.json(
        { error: `file too large to preview: ${segments.join("/")} (${stat.size.toLocaleString("en-US")} bytes)` },
        { status: 413 },
      );
    }
    const body = classification.binary
      ? new Uint8Array(await fs.readFile(target))
      : await fs.readFile(target, "utf8");
    return new Response(body, {
      headers: {
        "content-type": classification.contentType,
        "cache-control": "no-store",
        // Workspace files are agent-written: opened directly (outside the
        // sandboxed iframe) they must not run with the studio's origin.
        "content-security-policy": "sandbox allow-scripts",
        // Authoritative text/binary verdict so the client never decodes a
        // binary as text (the extension-based guess in lib/format.ts cannot
        // know about unknown extensions).
        ...(classification.binary ? { "x-aether-binary": "1" } : {}),
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const status = message.includes("escapes workspace") || message.includes("reserved") ? 403 : 500;
    return NextResponse.json(
      { error: status === 500 ? publicError(error) : message },
      { status },
    );
  }
}
