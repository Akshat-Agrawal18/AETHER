/**
 * AETHER shared utilities — deterministic helpers used across all layers.
 */

import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

/** sha256 hex digest of the input. */
export function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

/**
 * Deterministic token estimate. AETHER never requires a tokenizer round-trip
 * for accounting: ~4 characters per token is stable for both code and prose
 * and keeps all observability zero-cost.
 */
export function estimateTokens(text: string): number {
  if (text.length === 0) return 0;
  return Math.ceil(text.length / 4);
}

/** Prefixed random identifier, e.g. `worker_k3f9a2b1`. */
export function randomId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

/** Ledger session id, e.g. `sess_0f3ac21b9d7e`. */
export function newSessionId(): string {
  return randomId('sess');
}

/** Ledger event id, e.g. `evt_8821ba03f4c6`. */
export function newEventId(): string {
  return randomId('evt');
}

/** Router task id, e.g. `task_01` — sequential per plan. */
export function newTaskId(index: number): string {
  return `task_${String(index).padStart(2, '0')}`;
}

/**
 * Resolves `relativePath` inside `root` and throws when the result escapes
 * the workspace (path traversal protection used by the kernel effect gate
 * and the studio preview route).
 */
export function resolveWithin(root: string, relativePath: string): string {
  const absRoot = path.resolve(root);
  const abs = path.resolve(absRoot, relativePath);
  if (abs !== absRoot && !abs.startsWith(absRoot + path.sep)) {
    throw new Error(`path escapes workspace root: ${relativePath}`);
  }
  return abs;
}

/** True when `candidate` (an already resolved path) sits inside `root` on the REAL filesystem. */
function insideRootReal(realRoot: string, candidate: string): boolean {
  return candidate === realRoot || candidate.startsWith(realRoot + path.sep);
}

/**
 * Lexical containment PLUS physical containment: like `resolveWithin`, but
 * also resolves the nearest EXISTING ancestor of the target through the real
 * filesystem (symlinks included) and rejects the path when that ancestor
 * leads outside the workspace. This is what stops a symlink planted inside
 * the workspace (e.g. `link -> /etc`) from turning `file_write link/passwd`
 * or `GET /api/preview/link/passwd` into an escape hatch.
 */
export function realpathWithin(root: string, relativePath: string): string {
  const absRoot = path.resolve(root);
  const abs = resolveWithin(absRoot, relativePath);
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(absRoot);
  } catch {
    // An unresolvable workspace root cannot contain anything.
    throw new Error(`workspace root is not resolvable: ${absRoot}`);
  }
  let probe = abs;
  const tail: string[] = [];
  // Walk up to the nearest existing ancestor, then realpath it.
  for (let guard = 0; guard < 256; guard += 1) {
    let real: string;
    try {
      real = fs.realpathSync(probe);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        throw new Error(`path is not resolvable inside the workspace: ${relativePath} (${code})`);
      }
      tail.unshift(path.basename(probe));
      const parent = path.dirname(probe);
      if (parent === probe) {
        throw new Error(`path escapes workspace root via symlink: ${relativePath}`);
      }
      probe = parent;
      continue;
    }
    if (!insideRootReal(realRoot, real)) {
      throw new Error(`path escapes workspace root via symlink: ${relativePath}`);
    }
    return tail.length === 0 ? real : path.join(real, ...tail);
  }
  throw new Error(`path is too deep to resolve inside the workspace: ${relativePath}`);
}

/** True when the relative path is inside the reserved `.aether` or `.git` areas. */
export function isReservedPath(relativePath: string): boolean {
  const normalized = path.posix.normalize(relativePath.split(path.sep).join('/'));
  const segments = normalized.split('/');
  // Case-insensitive volumes and NTFS spellings (`.GIT`, `.git::$INDEX_ALLOCATION`,
  // trailing dots/spaces) name the same directory.
  return segments.some((segment) => /^\.(aether|git)[. ]*(:.*)?$/i.test(segment));
}

/** Truncates the middle of long strings, keeping head and tail intact. */
export function truncateMiddle(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  const half = Math.floor(maxLength / 2);
  return `${text.slice(0, half)}\n… [truncated ${text.length - maxLength} chars] …\n${text.slice(text.length - half)}`;
}

/** Truncates the tail of long strings. */
export function truncateTail(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  return `${text.slice(0, maxLength)}\n… [truncated ${text.length - maxLength} chars]`;
}

/** Uniform error message extraction. */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/** Promise-based sleep. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Scans raw JSON text for the FIRST duplicate object key (any nesting level).
 * A minimal recursive-descent walk over the token stream: object member names
 * are collected per object and the first repeat aborts the walk.
 *
 * WHY a raw scan (and not a reviver): `JSON.parse` silently keeps only the
 * LAST entry of a duplicated key — the holder is overwritten BEFORE a reviver
 * ever fires for it, so no reviver can observe the lost first entry. A config
 * declaring two `engine` sections would silently drop the first one's settings.
 *
 * String escapes are DECODED before comparison: `"a\u0062"` and `"ab"` decode
 * to the same object member, so an escape-spelled duplicate must collide here
 * exactly like the plaintext spelling does for JSON.parse.
 *
 * Invalid JSON is not an error here — the caller's own `JSON.parse` produces
 * the descriptive failure for that case. Returns undefined when no duplicate
 * exists.
 */
export function findDuplicateJsonKey(raw: string): string | undefined {
  let cursor = 0;
  let duplicate: string | undefined;
  const length = raw.length;
  const skipWs = (): void => {
    while (cursor < length && /[\t\n\r ]/.test(raw[cursor])) cursor += 1;
  };
  // Scans one JSON string token and returns its DECODED value (escape forms
  // resolved), so keys compare the way JSON.parse resolves them.
  const scanString = (): string => {
    cursor += 1; // opening quote
    let out = '';
    while (cursor < length) {
      const ch = raw[cursor];
      if (ch === '\\') {
        const escape = raw[cursor + 1] ?? '';
        cursor += 2;
        if (escape === 'u') {
          const hex = raw.slice(cursor, cursor + 4);
          if (/^[0-9a-fA-F]{4}$/.test(hex)) {
            out += String.fromCharCode(Number.parseInt(hex, 16));
            cursor += 4;
          } else {
            // Malformed escape: invalid JSON — the caller's parse will say so.
            out += 'u';
          }
        } else if (escape === 'b') out += '\b';
        else if (escape === 'f') out += '\f';
        else if (escape === 'n') out += '\n';
        else if (escape === 'r') out += '\r';
        else if (escape === 't') out += '\t';
        else out += escape; // \" \\ \/ and anything else pass through
        continue;
      }
      if (ch === '"') {
        cursor += 1;
        return out;
      }
      out += ch;
      cursor += 1;
    }
    throw new Error('unterminated string');
  };
  const scanValue = (): void => {
    if (duplicate !== undefined) return;
    skipWs();
    const ch = raw[cursor];
    if (ch === '"') {
      scanString();
      return;
    }
    if (ch === '{') {
      cursor += 1;
      const seen = new Set<string>();
      skipWs();
      if (raw[cursor] === '}') {
        cursor += 1;
        return;
      }
      for (;;) {
        skipWs();
        if (raw[cursor] !== '"') throw new Error('expected object key');
        const key = scanString();
        skipWs();
        if (raw[cursor] !== ':') throw new Error('expected colon');
        cursor += 1;
        if (seen.has(key)) {
          duplicate = key;
          return;
        }
        seen.add(key);
        scanValue();
        if (duplicate !== undefined) return;
        skipWs();
        if (raw[cursor] === ',') {
          cursor += 1;
          continue;
        }
        if (raw[cursor] === '}') {
          cursor += 1;
          return;
        }
        throw new Error('expected comma or close brace');
      }
    }
    if (ch === '[') {
      cursor += 1;
      skipWs();
      if (raw[cursor] === ']') {
        cursor += 1;
        return;
      }
      for (;;) {
        scanValue();
        if (duplicate !== undefined) return;
        skipWs();
        if (raw[cursor] === ',') {
          cursor += 1;
          continue;
        }
        if (raw[cursor] === ']') {
          cursor += 1;
          return;
        }
        throw new Error('expected comma or close bracket');
      }
    }
    // Primitive token (number / true / false / null): skip to the delimiter.
    while (cursor < length && !/[\s,\]}]/.test(raw[cursor])) cursor += 1;
  };
  try {
    skipWs();
    scanValue();
  } catch {
    // Invalid JSON: not this scanner's error to report.
  }
  return duplicate;
}

/** ISO-8601 timestamp (UTC) for a millisecond epoch value. */
export function formatTimestamp(timestampMs: number): string {
  return new Date(timestampMs).toISOString();
}
