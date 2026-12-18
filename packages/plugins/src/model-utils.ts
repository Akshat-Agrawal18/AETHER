/**
 * AETHER shared model-call helpers for Layer 3.
 *
 * Both consumers of the chat-completions protocol inside this package
 * (bio-memory sleep consolidation and provenance narrative enrichment) follow
 * the same discipline: at most one utility-tier request, a hard timeout, and
 * a silent deterministic fallback when the endpoint is unreachable or replies
 * with anything other than the requested JSON. These helpers keep that policy
 * in one place.
 */

/** Hard ceiling for any single utility-tier request issued by Layer 3. */
export const MODEL_CALL_TIMEOUT_MS = 30_000;

/** Narrows unknown values to plain records (never arrays or null). */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Collapses any value into a single trimmed line (model output is untrusted). */
export function oneLine(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/** Collapses to a single line and caps its length with an ellipsis marker. */
export function truncateLine(text: string, maxLength: number): string {
  const single = oneLine(text);
  if (single.length <= maxLength) return single;
  return `${single.slice(0, maxLength - 1)}…`;
}

/** Races a promise against a hard timeout; the loser rejects. */
export function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`model call timed out after ${timeoutMs}ms`)), timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

function extractBalanced(text: string, open: string, close: string): string | undefined {
  const start = text.indexOf(open);
  if (start < 0) return undefined;
  const end = text.lastIndexOf(close);
  if (end <= start) return undefined;
  return text.slice(start, end + 1);
}

/**
 * Parses a JSON array from model output. Tolerates surrounding prose by
 * falling back to the outermost bracketed substring; returns undefined when
 * no valid array can be recovered.
 */
export function parseJsonArray(text: string): unknown[] | undefined {
  const trimmed = text.trim();
  const candidates = [trimmed, extractBalanced(trimmed, '[', ']')];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const value: unknown = JSON.parse(candidate);
      if (Array.isArray(value)) return value;
    } catch {
      // try the next candidate
    }
  }
  return undefined;
}

/**
 * Parses a JSON object from model output (same tolerance as
 * `parseJsonArray`); returns undefined when no valid object is recoverable.
 */
export function parseJsonObject(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim();
  const candidates = [trimmed, extractBalanced(trimmed, '{', '}')];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const value: unknown = JSON.parse(candidate);
      if (isRecord(value)) return value;
    } catch {
      // try the next candidate
    }
  }
  return undefined;
}

/** Safely parses a JSON record from a ledger `argsJson`/`payloadJson` column. */
export function parseJsonRecord(json: string | undefined): Record<string, unknown> {
  if (!json) return {};
  try {
    const value: unknown = JSON.parse(json);
    return isRecord(value) ? value : {};
  } catch {
    return {};
  }
}
