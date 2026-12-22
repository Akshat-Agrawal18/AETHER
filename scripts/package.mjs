#!/usr/bin/env node
/**
 * AETHER — clean distribution packager.
 *
 *   node scripts/package.mjs <output.zip>
 *
 * Builds a clean, REPRODUCIBLE zip of the repository:
 *
 *   - repository files live at the ZIP ROOT (package.json, packages/, apps/,
 *     test/, scripts/, README.md, ENGINEERING-REPORT-*.md, models.config.json,
 *     tsconfig.base.json, bun.lock, .gitignore) — NO wrapping folder like
 *     `aether-v3/` around them;
 *   - build artifacts and local state are EXCLUDED: node_modules, dist, .next,
 *     .aether, workspace contents (the mount-point .gitkeep survives),
 *     *.tsbuildinfo, db, logs, .zscripts, skills, coverage, .env files, key
 *     material (*.pem), OS droppings (.DS_Store) and the other sandbox/local
 *     artifacts the repo's .gitignore already keeps out.
 *
 * Zero dependencies: the zip writer below is pure Node stdlib (a fixed-date
 * STORE-format zip — no compression needed for a source tree, fully
 * deterministic output: fixed timestamps, sorted walk, fixed permissions).
 *
 * The script SELF-VERIFIES after writing: it re-opens the zip, lists every
 * entry from its central directory and FAILS LOUDLY unless
 *   (1) package.json sits at the top level,
 *   (2) no entry is wrapped in a single root directory (e.g. aether-v3/),
 *   (3) no *.tsbuildinfo entry exists,
 *   (4) no node_modules entry exists,
 *   (5) no .aether entry exists,
 *   (6) no dist entry exists,
 *   (7) no .next entry exists,
 *   (8) no db entry exists,
 *   (9) no workspace CONTENT (beyond the .gitkeep marker) exists.
 *
 * Before writing anything it also runs a DETERMINISM SELF-CHECK: the whole
 * archive is built a second time from an independent walk and compared
 * byte-for-byte — a divergent build fails loudly instead of shipping an
 * archive that differs run-to-run (run the script twice and sha256-compare
 * to verify reproducibility end to end).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Directories (by name, at any depth) never packed. */
const EXCLUDED_DIR_NAMES = new Set([
  "node_modules",
  "dist",
  ".next",
  ".aether",
  ".git",
  ".zscripts",
  "skills",
  "db",
  "coverage",
  ".vercel",
  "out",
  "build",
  "tool-results",
  "download",
  "tests",
  "examples",
  "mini-services",
  // Editor/IDE state: not in the repo's .gitignore, but a distribution zip
  // must never carry a partner's local editor droppings either.
  ".idea",
  ".vscode",
]);

/** Top-level entries (files or dirs, by name) never packed. */
const EXCLUDED_ROOT_NAMES = new Set([
  "Caddyfile",
  "prompt",
  "workspace",
  ".claude",
  ".z-ai-config",
  "upload",
]);

/** Top-level names never packed by PREFIX (local state / env files). */
const EXCLUDED_ROOT_PREFIXES = [".env", "local-"];

/** File names (by name, at any depth) never packed. */
const EXCLUDED_FILE_NAMES = new Set([".DS_Store", "next-env.d.ts"]);

/** File-name suffixes never packed. */
const EXCLUDED_SUFFIXES = [".tsbuildinfo", ".tsbuildinfo.", ".log", ".pem"];

/** Inside the root `workspace/` mount point, ONLY this file survives. */
const WORKSPACE_KEEP_FILE = ".gitkeep";

/** Fixed DOS date/time (1980-01-01 00:00:00) — the zip epoch, deterministic. */
const DOS_TIME = 0;
const DOS_DATE = ((1980 - 1980) << 9) | (1 << 5) | 1;

/** Deterministic external attributes: 0644 files, 0755 directories. */
const EXTERNAL_ATTR_FILE = (0o100644 << 16) >>> 0;
const EXTERNAL_ATTR_DIR = (0o040755 << 16) >>> 0;

/**
 * CRC-32 (IEEE 802.3, zip's polynomial 0xEDB88320) with the classic 256-entry
 * table — pure stdlib, no zlib version dependency.
 */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ buffer[i]) & 0xff];
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** One zip entry, STORE method (no compression), UTF-8 name. */
export function zipEntry(name, data, isDir) {
  const nameBytes = Buffer.from(name, "utf8");
  const crc = crc32(data);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0); // local file header signature
  local.writeUInt16LE(20, 4); // version needed (2.0)
  local.writeUInt16LE(0x0800, 6); // flags: UTF-8 name
  local.writeUInt16LE(0, 8); // method: stored
  local.writeUInt16LE(DOS_TIME, 10);
  local.writeUInt16LE(DOS_DATE, 12);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(data.length, 18); // compressed size
  local.writeUInt32LE(data.length, 22); // uncompressed size
  local.writeUInt16LE(nameBytes.length, 26);
  local.writeUInt16LE(0, 28); // extra field length
  return {
    name,
    crc,
    data,
    local: Buffer.concat([local, nameBytes, data]),
    centralHead: () => {
      const head = Buffer.alloc(46);
      head.writeUInt32LE(0x02014b50, 0); // central directory header signature
      head.writeUInt16LE(20, 4); // version made by
      head.writeUInt16LE(20, 6); // version needed
      head.writeUInt16LE(0x0800, 8); // flags: UTF-8 name
      head.writeUInt16LE(0, 10); // method: stored
      head.writeUInt16LE(DOS_TIME, 12);
      head.writeUInt16LE(DOS_DATE, 14);
      head.writeUInt32LE(crc, 16);
      head.writeUInt32LE(data.length, 20);
      head.writeUInt32LE(data.length, 24);
      head.writeUInt16LE(nameBytes.length, 28);
      head.writeUInt16LE(0, 30); // extra
      head.writeUInt16LE(0, 32); // comment
      head.writeUInt16LE(0, 34); // disk number
      head.writeUInt16LE(0, 36); // internal attrs
      head.writeUInt32LE(isDir ? EXTERNAL_ATTR_DIR : EXTERNAL_ATTR_FILE, 38);
      head.writeUInt32LE(0, 42); // relative offset (patched by the writer)
      return head;
    },
    nameBytes,
  };
}

/** Collects the deterministic, sorted list of files to pack (repo-relative). */
export function collectFiles(repoRoot, excludeOutput) {
  const files = [];
  /** Depth-first walk; entries are visited in sorted order at every level. */
  const walk = (absDir, relDir, depth) => {
    let dirents;
    try {
      dirents = fs.readdirSync(absDir, { withFileTypes: true });
    } catch (error) {
      throw new Error(`cannot list ${relDir || "."}: ${error.message}`);
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const dirent of dirents) {
      const name = dirent.name;
      const rel = relDir ? `${relDir}/${name}` : name;
      if (excludeOutput && path.join(absDir, name) === excludeOutput) continue;
      if (depth === 0) {
        // Top-level exclusions: local/sandbox state and the workspace mount
        // point's CONTENTS (the .gitkeep marker itself survives below).
        if (EXCLUDED_ROOT_PREFIXES.some((prefix) => name.startsWith(prefix))) continue;
        if (EXCLUDED_ROOT_NAMES.has(name)) {
          if (name === "workspace" && fs.statSync(path.join(absDir, name)).isDirectory()) {
            const keep = path.join(absDir, name, WORKSPACE_KEEP_FILE);
            if (fs.existsSync(keep)) files.push(`workspace/${WORKSPACE_KEEP_FILE}`);
          }
          continue;
        }
      }
      // Symlinks are NEVER packed (a distribution zip must be portable: no
      // absolute links, no links into node_modules, no dangling targets).
      if (dirent.isSymbolicLink()) continue;
      if (dirent.isDirectory()) {
        if (EXCLUDED_DIR_NAMES.has(name)) continue;
        walk(path.join(absDir, name), rel, depth + 1);
        continue;
      }
      if (!dirent.isFile()) continue;
      // Env files hold secrets at ANY depth (apps/studio/.env.local).
      if (EXCLUDED_FILE_NAMES.has(name) || name.startsWith(".env")) continue;
      if (EXCLUDED_SUFFIXES.some((suffix) => name.includes(suffix))) continue;
      files.push(rel);
    }
  };
  walk(repoRoot, "", 0);
  return files;
}

/** Builds the zip buffer for the collected (sorted) file list. */
export function buildZip(repoRoot, files) {
  const entries = [];
  const seenDirs = new Set();
  let offset = 0;
  const chunks = [];
  // Directory entries (deterministic: every parent dir of every file, sorted).
  const dirs = new Set();
  for (const file of files) {
    const parent = path.posix.dirname(file);
    if (parent === ".") continue;
    let dir = parent;
    while (dir !== ".") {
      dirs.add(dir);
      const next = path.posix.dirname(dir);
      if (next === dir) break;
      dir = next;
    }
  }
  const allEntries = [...dirs].sort().map((dir) => ({ rel: `${dir}/`, dir: true }));
  for (const file of files) allEntries.push({ rel: file, dir: false });
  allEntries.sort((a, b) => a.rel.localeCompare(b.rel));

  for (const entry of allEntries) {
    if (entry.dir) {
      if (seenDirs.has(entry.rel)) continue;
      seenDirs.add(entry.rel);
      const zip = zipEntry(entry.rel, Buffer.alloc(0), true);
      chunks.push(zip.local);
      entries.push({ ...zip, offset });
      offset += zip.local.length;
      continue;
    }
    const data = fs.readFileSync(path.join(repoRoot, entry.rel));
    const zip = zipEntry(entry.rel, data, false);
    chunks.push(zip.local);
    entries.push({ ...zip, offset });
    offset += zip.local.length;
  }

  const central = [];
  let centralSize = 0;
  for (const entry of entries) {
    const head = entry.centralHead();
    head.writeUInt32LE(entry.offset, 42);
    central.push(head, entry.nameBytes);
    centralSize += head.length + entry.nameBytes.length;
  }
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4); // this disk
  eocd.writeUInt16LE(0, 6); // start disk
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16); // central directory offset
  eocd.writeUInt16LE(0, 20); // comment length
  return Buffer.concat([...chunks, ...central, eocd]);
}

/**
 * Parses the central directory of a zip buffer and returns the entry names —
 * the self-verification reads what a zip READER sees, not what the writer
 * believed it wrote.
 */
export function listZipEntries(buffer) {
  // Find the EOCD (scan backwards over the comment, bounded).
  let eocd = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 22 - 65536); i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("self-verification failed: no end-of-central-directory record");
  const count = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  const names = [];
  for (let i = 0; i < count; i += 1) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error(`self-verification failed: corrupt central directory at entry ${i}`);
    }
    const nameLength = buffer.readUInt16LE(offset + 28);
    names.push(buffer.subarray(offset + 46, offset + 46 + nameLength).toString("utf8"));
    const extra = buffer.readUInt16LE(offset + 30);
    const comment = buffer.readUInt16LE(offset + 32);
    offset += 46 + nameLength + extra + comment;
  }
  return names;
}

/** The self-verification contract — every rule fails the build loudly. */
function verifyZip(buffer, output) {
  const names = listZipEntries(buffer);
  const problems = [];
  const files = names.filter((name) => !name.endsWith("/"));

  // (1) package.json at the top level.
  if (!files.includes("package.json")) {
    problems.push("package.json is not at the top level of the archive");
  }
  // (2) no single wrapping root directory (e.g. aether-v3/).
  const roots = new Set(names.map((name) => name.split("/")[0]));
  if (roots.size === 1) {
    problems.push(`the archive is wrapped in a single root directory ("${[...roots][0]}/")`);
  }
  const wrapped = names.filter((name) => /^aether-v\d+\/|^\.\.?\//.test(name));
  if (wrapped.length > 0) {
    problems.push(`wrapped entries present: ${wrapped.slice(0, 3).join(", ")}`);
  }
  // (3) no *.tsbuildinfo.
  const tsbuildinfo = names.filter((name) => name.includes(".tsbuildinfo"));
  if (tsbuildinfo.length > 0) {
    problems.push(`stale *.tsbuildinfo entries present: ${tsbuildinfo.slice(0, 3).join(", ")}`);
  }
  // (4) no node_modules.
  const nodeModules = names.filter((name) => name.split("/").includes("node_modules"));
  if (nodeModules.length > 0) {
    problems.push(`node_modules entries present: ${nodeModules.slice(0, 3).join(", ")}`);
  }
  // (5) no .aether.
  const aether = names.filter((name) => name.split("/").includes(".aether"));
  if (aether.length > 0) {
    problems.push(`.aether entries present: ${aether.slice(0, 3).join(", ")}`);
  }
  // (6) no dist.
  const dist = names.filter((name) => name.split("/").includes("dist"));
  if (dist.length > 0) {
    problems.push(`dist entries present: ${dist.slice(0, 3).join(", ")}`);
  }
  // (7) no .next (studio build output).
  const nextEntries = names.filter((name) => name.split("/").includes(".next"));
  if (nextEntries.length > 0) {
    problems.push(`.next entries present: ${nextEntries.slice(0, 3).join(", ")}`);
  }
  // (8) no db directories (local database state) — directory semantics, matching
  // the collector: a file NAMED "db" is packable, anything under a db/
  // directory (or a db/ directory entry itself) is not.
  const dbEntries = names.filter((name) => {
    const parts = name.split("/");
    return parts.slice(0, -1).includes("db") || (name.endsWith("/") && parts.includes("db"));
  });
  if (dbEntries.length > 0) {
    problems.push(`db entries present: ${dbEntries.slice(0, 3).join(", ")}`);
  }
  // (9) no workspace CONTENTS beyond the .gitkeep mount-point marker.
  const workspaceContents = files.filter(
    (name) => name.startsWith("workspace/") && name !== "workspace/.gitkeep",
  );
  if (workspaceContents.length > 0) {
    problems.push(`workspace contents present: ${workspaceContents.slice(0, 3).join(", ")}`);
  }

  const rootFiles = files.filter((name) => !name.includes("/")).sort();
  console.log(`package: self-verification of ${path.basename(output)}:`);
  console.log(`  entries            ${names.length} (${files.length} files)`);
  console.log(`  top-level entries  ${[...roots].sort().join(", ")}`);
  console.log(`  top-level files    ${rootFiles.join(", ")}`);
  for (const rule of [
    `package.json at top level: ${files.includes("package.json") ? "ok" : "MISSING"}`,
    `no wrapping root dir: ${roots.size > 1 ? "ok" : "FAIL"}`,
    `no *.tsbuildinfo: ${tsbuildinfo.length === 0 ? "ok" : `${tsbuildinfo.length} found`}`,
    `no node_modules: ${nodeModules.length === 0 ? "ok" : `${nodeModules.length} found`}`,
    `no .aether: ${aether.length === 0 ? "ok" : `${aether.length} found`}`,
    `no dist: ${dist.length === 0 ? "ok" : `${dist.length} found`}`,
    `no .next: ${nextEntries.length === 0 ? "ok" : `${nextEntries.length} found`}`,
    `no db: ${dbEntries.length === 0 ? "ok" : `${dbEntries.length} found`}`,
    `no workspace contents: ${workspaceContents.length === 0 ? "ok" : `${workspaceContents.length} found`}`,
    `byte-reproducible build: ok`,
  ]) {
    console.log(`  ${rule}`);
  }
  if (problems.length > 0) {
    for (const problem of problems) {
      console.error(`package: SELF-VERIFICATION FAILED — ${problem}`);
    }
    process.exitCode = 1;
    return;
  }
  console.log(`package: self-verification passed (${names.length} entries, ${files.length} files)`);
}

function main() {
  const output = process.argv[2];
  if (!output || process.argv.length > 3) {
    console.error("usage: node scripts/package.mjs <output.zip>");
    process.exitCode = 1;
    return;
  }
  const outputAbs = path.resolve(output);
  const relativeToRoot = path.relative(REPO_ROOT, outputAbs);
  // An output INSIDE the repo would be walked by the collector — exclude it
  // explicitly (the recommended location is outside the repo anyway).
  const excludeOutput =
    relativeToRoot && !relativeToRoot.startsWith("..") && !path.isAbsolute(relativeToRoot)
      ? outputAbs
      : null;

  const files = collectFiles(REPO_ROOT, excludeOutput);
  if (files.length === 0) {
    console.error("package: REFUSING to write an empty archive — collectFiles found nothing");
    process.exitCode = 1;
    return;
  }
  const buffer = buildZip(REPO_ROOT, files);
  // DETERMINISM SELF-CHECK: build the ENTIRE archive a second time from an
  // independent walk and compare byte-for-byte BEFORE anything is written.
  // The writer is deterministic by construction (fixed DOS timestamps, sorted
  // walk, sorted entries, STORE method, fixed permissions) — this pins it:
  // any divergence (an unsorted iteration, env-dependent bytes, or a file
  // changing under the walk) fails LOUDLY instead of shipping a distribution
  // that differs run-to-run. `Buffer.equals` is constant-time-equivalent over
  // the same length; a divergent length fails it immediately.
  const repeatBuffer = buildZip(REPO_ROOT, collectFiles(REPO_ROOT, excludeOutput));
  if (!buffer.equals(repeatBuffer)) {
    console.error(
      "package: DETERMINISM SELF-CHECK FAILED — two builds of the same tree differ; " +
        "refusing to write a non-reproducible archive",
    );
    process.exitCode = 1;
    return;
  }
  fs.mkdirSync(path.dirname(outputAbs), { recursive: true });
  fs.writeFileSync(outputAbs, buffer);
  console.log(`package: wrote ${outputAbs} (${buffer.length.toLocaleString("en-US")} bytes, ${files.length} files)`);
  verifyZip(buffer, outputAbs);
}

// Direct-run guard: `main()` only runs when this file is the invoked program
// (`node scripts/package.mjs out.zip`), never when the module is IMPORTED by
// the test battery for its pure exported functions — an unconditional call
// ran the usage check under the test runner (no argv[2]) and set
// process.exitCode = 1, poisoning the importing process.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
