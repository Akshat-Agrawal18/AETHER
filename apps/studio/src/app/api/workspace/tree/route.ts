import * as fs from "node:fs/promises";
import * as path from "node:path";
import { NextResponse } from "next/server";
import { HIDDEN_WORKSPACE_DIRS } from "@/lib/preview-policy";
import { getRuntime, publicError } from "@/lib/aether-server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_DEPTH = 8;
/** Hard entry cap: keeps the response and the left rail bounded on huge trees. */
const MAX_ENTRIES = 2_000;
/** ONE shared visibility list — see lib/preview-policy.ts (tree and preview agree by construction). */
const SKIP_DIRS = new Set(HIDDEN_WORKSPACE_DIRS);

interface TreeEntry {
  path: string;
  depth: number;
  bytes: number;
  dir: boolean;
}

/** Result of the bounded workspace walk. */
interface WalkResult {
  files: TreeEntry[];
  /** True ONLY when the entry cap actually cut the walk short. */
  truncated: boolean;
  /** Subdirectories that could not be listed (permissions, transient fs errors). */
  warnings: string[];
}

/**
 * Depth-first walk: at every level directories are listed first (alphabetically)
 * followed by files (alphabetically). Unlistable directories are reported in
 * `warnings` instead of failing the whole endpoint, and per-file stat errors
 * degrade to a zero byte count. Symlinked entries are never followed — a
 * dirent that is a symlink is neither a directory nor a file here, so a
 * planted link can neither list outside content nor read it. The walk stops
 * once `MAX_ENTRIES` entries are collected; `truncated` is set ONLY then (a
 * workspace of exactly MAX_ENTRIES entries is NOT truncated).
 */
async function walk(
  absDir: string,
  relBase: string,
  depth: number,
  out: TreeEntry[],
  state: { truncated: boolean; warnings: string[] },
): Promise<void> {
  if (out.length >= MAX_ENTRIES) {
    state.truncated = true;
    return;
  }
  let dirents: import("node:fs").Dirent[];
  try {
    dirents = await fs.readdir(absDir, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unreadable";
    state.warnings.push(`${relBase || "."} (${code})`);
    return;
  }
  const byName = (a: import("node:fs").Dirent, b: import("node:fs").Dirent) =>
    a.name.localeCompare(b.name);
  const dirs = dirents.filter((d) => d.isDirectory() && !SKIP_DIRS.has(d.name)).sort(byName);
  const files = dirents.filter((d) => d.isFile()).sort(byName);
  for (const dir of dirs) {
    if (out.length >= MAX_ENTRIES) {
      state.truncated = true;
      return;
    }
    const rel = relBase ? `${relBase}/${dir.name}` : dir.name;
    out.push({ path: rel, depth, bytes: 0, dir: true });
    if (depth + 1 <= MAX_DEPTH) {
      await walk(path.join(absDir, dir.name), rel, depth + 1, out, state);
    }
  }
  for (const file of files) {
    if (out.length >= MAX_ENTRIES) {
      state.truncated = true;
      return;
    }
    const rel = relBase ? `${relBase}/${file.name}` : file.name;
    let bytes = 0;
    try {
      bytes = (await fs.stat(path.join(absDir, file.name))).size;
    } catch {
      bytes = 0;
    }
    out.push({ path: rel, depth, bytes, dir: false });
  }
}

/**
 * GET /api/workspace/tree — the depth- and size-bounded workspace listing for
 * the left rail. `truncated` tells the UI the walk was cut at MAX_ENTRIES;
 * `warnings` lists any subdirectory that could not be read (surfaced, not
 * silently dropped).
 */
export async function GET() {
  try {
    const runtime = await getRuntime();
    const state = { truncated: false, warnings: [] as string[] };
    const files: TreeEntry[] = [];
    await walk(runtime.workspaceRoot, "", 0, files, state);
    const result: WalkResult & { root: string; maxEntries: number } = {
      root: runtime.workspaceRoot,
      files,
      truncated: state.truncated,
      warnings: state.warnings,
      maxEntries: MAX_ENTRIES,
    };
    return NextResponse.json(result);
  } catch (error) {
    return NextResponse.json(
      { error: publicError(error) },
      { status: 500 },
    );
  }
}
