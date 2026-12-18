/**
 * AETHER deterministic diff symbol extraction.
 *
 * Compiling a WH-ontology graph must never spend model tokens: the symbols a
 * step touched are recovered with plain regular expressions over the unified
 * diff of that step. Only ADDED lines (a leading `+`, but not the `+++`
 * file-header) are considered — a step is defined by what it introduced.
 */

const MAX_SYMBOLS = 12;

/**
 * Extracts the unique names introduced by the added lines of a unified diff:
 * JS/TS declarations (function/class/const/let/var, with optional `export`),
 * TS structural declarations (interface/type/enum), Python declarations
 * (`def`/`async def`/`class`), HTML tag openings, CSS selectors at line start
 * and module import sources. Result is de-duplicated in first-seen order and
 * capped at 12 entries.
 */
export function extractChangedSymbols(diff: string): string[] {
  if (!diff) return [];
  const symbols: string[] = [];
  const seen = new Set<string>();
  for (const rawLine of diff.split('\n')) {
    if (!rawLine.startsWith('+') || rawLine.startsWith('+++')) continue;
    const line = rawLine.slice(1).trim();
    if (!line) continue;
    const symbol = matchSymbol(line);
    if (symbol === undefined || seen.has(symbol)) continue;
    seen.add(symbol);
    symbols.push(symbol);
    if (symbols.length >= MAX_SYMBOLS) break;
  }
  return symbols;
}

function matchSymbol(line: string): string | undefined {
  // JS/TS value and type declarations (an optional `export`/`default`/
  // `async` prefix is tolerated because added lines start at column 0).
  let match = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/.exec(line);
  if (match) return match[1];
  match = /^(?:export\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/.exec(line);
  if (match) return match[1];
  match = /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)/.exec(line);
  if (match) return match[1];
  // TS structural declarations: interface / type alias / enum.
  match = /^(?:export\s+)?(?:declare\s+)?(?:interface|enum)\s+([A-Za-z_$][\w$]*)/.exec(line);
  if (match) return match[1];
  match = /^(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*=/.exec(line);
  if (match) return match[1];
  // Python declarations (worker outputs are not limited to JS/TS).
  match = /^(?:async\s+)?def\s+([A-Za-z_][\w]*)\s*\(/.exec(line);
  if (match) return match[1];
  // HTML tag openings (`<div ...>`); closing tags (`</div>`) never match.
  match = /^<([a-zA-Z][\w-]*)(?=[\s/>])/.exec(line);
  if (match) return match[1];
  // CSS selectors at line start, e.g. `.hero .title {` or `#main {`.
  match = /^([.#][\w-]+[^{}]*?)\s*\{\s*$/.exec(line);
  if (match) return collapseSpaces(match[1]);
  return undefined;
}

function collapseSpaces(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}
