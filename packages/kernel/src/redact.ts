/**
 * AETHER Layer 1 - deterministic secret redaction at ledger ingest.
 *
 * The kernel is the append-only audit trail of every observable action; an
 * enterprise trail must never PERSIST credential material that flowed
 * through a tool result, a tool error or a gate denial (e.g. a command whose
 * output echoes request headers, an API client error quoting
 * `?api_key=...`, a spawned process that prints its environment). This
 * module redacts such material BEFORE the event is hashed and appended to
 * the chain (kernel.ts applies it at every ingest point), so the ledger and
 * its WAL never contain the secret at all, and the tamper-evidence chain is
 * computed over the already-redacted bytes (verification stays intact).
 *
 * Ingest points (every one runs BEFORE the chain hash): tool outcome
 * `output` strings, thrown-error messages, gate/hook denial reasons and the
 * outcome `meta` objects (kernel.ts); the tool `args` object — a shell argv
 * or a file_write content is the most likely credential carrier — through
 * {@link redactTreeSecrets} before its `argsJson` serialization (kernel.ts);
 * and EVERY `appendEvent` payload, plus the session `goal` and snapshot
 * `label` mirror columns, at the ledger's append choke point (ledger.ts).
 * The kernel's stderr audit lines are redacted too.
 *
 * --- the pattern set (documented; replacement `[REDACTED:<kind>]`) --------
 *
 * Rules run in a FIXED order over the input; each replaces ONLY the value
 * span, leaving surrounding structure (keys, quotes, JSON shape) intact. The
 * context rules (env name, key family) run BEFORE the shape rules (sk- keys)
 * so a value is classified by its KEY first:
 *
 * 1. `bearer`   - `Bearer <tok>` (covers `Authorization: Bearer <tok>` and
 *                 the bare spelling; the header prefix survives, only the
 *                 token is redacted). Token: >= 20 chars of
 *                 `[A-Za-z0-9+/=_.-]`, starting and ending on a token
 *                 character, so sentence punctuation is never swallowed.
 * 2. `env`      - values of NAMED env vars (`AETHER_*` / `OPENAI_*` /
 *                 `ANTHROPIC_*` names carrying KEY/SECRET/TOKEN/PASSWORD),
 *                 matched by name, then the value after an explicit `=`/`:`
 *                 separator (quoted or bare).
 * 3. key-value  - JSON-ish key-value pairs for the key families
 *                 `api_key|apikey|api-key`, `token|access_token|
 *                 refresh_token|id_token`, `secret|client_secret`,
 *                 `password|passwd|pwd|passphrase` (case-insensitive):
 *                 `"api_key": "..."`, `api_key=...`, `?api_key=...`,
 *                 `&token=...` (URL values stop at `&`), YAML/INI
 *                 `password: ...`. The kind is the key family.
 * 4. long token - hex/base64 bearer-grade tokens (>= 32 chars of
 *                 `[A-Za-z0-9+/=_-]`) ONLY when adjacent to a key-like name
 *                 through an explicit `:`/`=` separator (the rule-3 families
 *                 plus `key`, `hmac`, `authorization`, `auth`, `credential`,
 *                 `jwt`, `bearer`). The explicit separator is the
 *                 false-positive guard: bare sha256 hex digests, git commit
 *                 SHAs and base64 blobs in normal tool output carry no
 *                 key-like adjacency and are NEVER mangled (pinned by tests).
 * 5. `api_key`  - bare OpenAI-style keys `sk-[A-Za-z0-9_-]{16,}` (never
 *                 embedded in a longer word - `task-123...` does not match).
 *
 * The replacement markers (`[REDACTED:bearer]`, `[REDACTED:api_key]`, ...)
 * are inert by construction: no rule can match inside a marker (the kind
 * word is always followed by `]`, never by a separator or a token span, and
 * no rule ever consumes a value span that starts with `[`), so redaction is
 * idempotent and no rule can rewrite another rule's output.
 *
 * --- determinism and allocation bounds -----------------------------------
 *
 * Deterministic: a fixed rule order, no randomness, no clock, no
 * locale-dependent casing - the same input always yields byte-identical
 * output (pinned by tests).
 *
 * Allocation-bounded: a constant number of regex passes (5), at most
 * {@link REDACT_MAX_MATCHES} replacements per call (a hostile flood beyond
 * the cap keeps its remaining text verbatim - the cap exists so the redactor
 * itself can never become the amplification vector), and every replacement
 * marker is at most 18 bytes, so the output length is bounded by
 * `input.length + REDACT_MAX_MATCHES * 17` bytes regardless of input shape.
 */

/** Kinds carried by the replacement markers (closed set). */
export type RedactionKind = 'bearer' | 'api_key' | 'token' | 'secret' | 'password' | 'env';

/**
 * Maximum replacements per `redactSecrets` call. Realistic secret-bearing
 * content is nowhere near this; the cap only bounds the pathological case
 * (a crafted flood of tiny key-value pairs) so the redactor can never
 * amplify its input.
 */
export const REDACT_MAX_MATCHES = 4096;

/** Replacement marker for a redacted span of the given kind. */
function marker(kind: RedactionKind): string {
  return `[REDACTED:${kind}]`;
}

// --- key vocabularies (rules 4 and 5) ---------------------------------------

/**
 * Key families of rule 4 (any-length values). Longest alternatives first so
 * `access_token` wins over its `token` suffix.
 */
const KEY_VALUE_KEYWORDS = [
  'access[_-]?token',
  'refresh[_-]?token',
  'id[_-]?token',
  'client[_-]?secret',
  'api[_-]?key',
  'apikey',
  'passphrase',
  'password',
  'passwd',
  'pwd',
  'secret',
  'token',
] as const;

/** Rule-5-only extra key-like words (>= 32-char token adjacency). */
const LONG_TOKEN_EXTRA_KEYWORDS = ['authorization', 'credential', 'bearer', 'hmac', 'auth', 'jwt', 'key'] as const;

/** Resolves a matched keyword to its marker kind. */
function kindForKeyword(keyword: string): RedactionKind {
  if (keyword.startsWith('api')) return 'api_key';
  if (keyword.endsWith('token') || keyword === 'jwt' || keyword === 'auth') return 'token';
  if (keyword === 'authorization' || keyword === 'bearer') return 'bearer';
  if (/pass|^pwd/.test(keyword)) return 'password';
  return 'secret'; // secret, client_secret, key, hmac, credential
}

/**
 * Left boundary shared by the key rules: the key word must not be directly
 * preceded by an alphanumeric (whole words and `_`/`-`-compounds such as
 * `hmac_key` match; a DIGIT-adjacent tail never does). `?`/`&`/`{"` prefixes
 * - `?api_key=`, `&token=`, `"api_key":` - are legitimate key spellings and
 * match too.
 */
const WORD_BOUND_LEFT = '(?<![A-Za-z0-9])';

/** Rule 4: key-value pairs with any-length values (quoted or bare). */
const KEY_VALUE_PATTERN = new RegExp(
  WORD_BOUND_LEFT +
    `["']?(${[...KEY_VALUE_KEYWORDS].join('|')})["']?` +
    `\\s*[:=]\\s*` +
    // The quoted alternatives carry a `(?![)` guard: a value that STARTS with
    // `[` is never consumed, which is what keeps the redaction markers
    // inert against rule re-entry (a `AETHER_API_KEY: "[REDACTED:env]"`
    // text must not re-trigger the `KEY:` keyword of this rule).
    `(?:"(?!\\[)([^"]*)"|'(?!\\[)([^']*)'|([^\\s"';,&}\\[\\]<>]+))`,
  'gi',
);

/**
 * Rule 5: bearer-grade long tokens (>= 32 chars of `[A-Za-z0-9+/=_-]`)
 * adjacent to a key-like name through an explicit `:`/`=` separator. That
 * separator is the false-positive guard: prose like `sha256 <digest>`,
 * `commit <sha>`, `hash <hex>` never carries one of these key words, so
 * digests and SHAs pass through unmangled.
 */
const LONG_TOKEN_PATTERN = new RegExp(
  WORD_BOUND_LEFT +
    `["']?(${[...KEY_VALUE_KEYWORDS, ...LONG_TOKEN_EXTRA_KEYWORDS].join('|')})["']?` +
    `\\s*[:=]\\s*` +
    `["']?([A-Za-z0-9+/=_-]{32,})`,
  'gi',
);

/**
 * Rule 3: NAMED environment variables whose values are secrets. Matched by
 * the env var NAME (AETHER_/OPENAI_/ANTHROPIC_ + a KEY/SECRET/TOKEN/PASSWORD
 * bearing name), then the value after an explicit `=`/`:` separator (quoted
 * or bare). Case-sensitive: env names are upper-case by convention.
 */
const ENV_VALUE_PATTERN =
  /(?<![A-Za-z0-9])((?:AETHER|OPENAI|ANTHROPIC)_[A-Z0-9_]*(?:KEY|SECRET|TOKEN|PASSWORD)[A-Z0-9_]*)\s*[:=]\s*(?:"(?!\[)([^"]*)"|'(?!\[)([^']*)'|([^\s"';,&}[\]]+))/g;

/** Rule 1: `Bearer <tok>` — case-insensitive, token >= 20 chars. */
const BEARER_PATTERN = /\bBearer\s+([A-Za-z0-9][A-Za-z0-9+/=_.-]{18,}[A-Za-z0-9=])/gi;

/** Rule 2: OpenAI-style `sk-` keys, never embedded in a longer word. */
const SK_KEY_PATTERN = /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{16,}/g;

/**
 * Redacts credential material from `input`, deterministically and with
 * bounded allocations. Never throws; content without a rule match is
 * returned byte-identically (benign content - sha256 digests, git SHAs,
 * base64 blobs - is never mangled; pinned by tests). Returns the input
 * unchanged for non-string inputs coerced through `String()` only when the
 * input is not a string at all.
 */
// Secrets recognisable by shape alone, with no key name beside them.
const SHAPE_PATTERN =
  /-----BEGIN [A-Z ]{0,30}PRIVATE KEY-----[\s\S]{0,8192}?-----END [A-Z ]{0,30}PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9]{30,255}|github_pat_[A-Za-z0-9_]{30,255}|AKIA[0-9A-Z]{16}|AIza[A-Za-z0-9_-]{35}|xox[abprs]-[A-Za-z0-9-]{10,255}|eyJ[A-Za-z0-9_-]{8,2048}\.[A-Za-z0-9_-]{4,4096}\.[A-Za-z0-9_-]{8,1024})/g;
const URL_PASSWORD_PATTERN = /(:\/\/[^\s/:@]{0,128}:)(?!\[)[^\s/@]{1,256}(?=@)/g;

export function redactSecrets(input: string): string {
  if (typeof input !== 'string') return String(input);
  if (input.length === 0) return input;

  let replacements = 0;
  const overBudget = (): boolean => replacements >= REDACT_MAX_MATCHES;

  // Rule order is contractual for determinism AND for correct kind
  // classification: the context rules (env name, key family) run BEFORE the
  // shape rules (sk- keys), so a value is classified by its KEY first —
  // `OPENAI_API_KEY: "sk-..."` is an env value, not a bare sk- key.
  // Rule 1: Bearer tokens — the value span is the match suffix.
  let text = input.replace(BEARER_PATTERN, (match: string, token: string): string => {
    if (overBudget() || token.length === 0) return match;
    replacements += 1;
    return match.slice(0, match.length - token.length) + marker('bearer');
  });

  // Rule 2: env-var values. The quoted alternatives consume the value's
  // quotes, so the trailing quote is re-emitted after the marker (the
  // surrounding JSON/env line keeps its shape).
  text = text.replace(ENV_VALUE_PATTERN, (match: string, _name: string, dbl: string | undefined, single: string | undefined, bare: string | undefined): string => {
    if (overBudget()) return match;
    const value = dbl ?? single ?? bare;
    if (value === undefined || value.length === 0) return match;
    replacements += 1;
    const closing = dbl !== undefined ? '"' : single !== undefined ? "'" : '';
    return match.slice(0, match.length - value.length - closing.length) + marker('env') + closing;
  });

  // Rule 3: key-value pairs (kind from the key family).
  text = text.replace(KEY_VALUE_PATTERN, (match: string, keyword: string, dbl: string | undefined, single: string | undefined, bare: string | undefined): string => {
    if (overBudget()) return match;
    const value = dbl ?? single ?? bare;
    if (value === undefined || value.length === 0) return match;
    replacements += 1;
    const closing = dbl !== undefined ? '"' : single !== undefined ? "'" : '';
    return (
      match.slice(0, match.length - value.length - closing.length) +
      marker(kindForKeyword(keyword)) +
      closing
    );
  });

  // Rule 4: long bearer-grade tokens behind a key-like name.
  text = text.replace(LONG_TOKEN_PATTERN, (match: string, keyword: string, token: string): string => {
    if (overBudget() || token.length === 0) return match;
    replacements += 1;
    return match.slice(0, match.length - token.length) + marker(kindForKeyword(keyword));
  });

  // Rule 5: bare OpenAI-style sk- keys — the whole match is the secret.
  text = text.replace(SK_KEY_PATTERN, (match: string): string => {
    if (overBudget()) return match;
    replacements += 1;
    return marker('api_key');
  });

  // Rules 6 and 7: token shapes and passwords inside URLs.
  text = text.replace(SHAPE_PATTERN, (match: string): string => {
    if (overBudget()) return match;
    replacements += 1;
    return marker('token');
  });
  text = text.replace(URL_PASSWORD_PATTERN, (match: string, prefix: string): string => {
    if (overBudget()) return match;
    replacements += 1;
    return prefix + marker('password');
  });

  return text;
}

/**
 * Redacts every string value of a (JSON-ish) metadata object the kernel
 * returns alongside tool outcomes (e.g. `meta.command`, which can echo argv
 * tokens carrying secrets). Bounded walk (depth <= 4, <= 64 entries per
 * level) mirroring the audit elider's discipline; the object shape is
 * preserved and non-string values pass through untouched.
 */
export function redactMetaSecrets(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') {
    return redactSecrets(value);
  }
  if (depth >= 4 || value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length > 64) return value;
    return value.map((item) => redactMetaSecrets(item, depth + 1));
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > 64) return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of entries) {
    out[key] = redactMetaSecrets(item, depth + 1);
  }
  return out;
}

/**
 * Object-key vocabulary test for the tree walk: a value stored under a key
 * whose (normalized) name IS a secret-key family compound — or an env-style
 * `AETHER/OPENAI/ANTHROPIC_*KEY/SECRET/TOKEN/PASSWORD` name — is the secret
 * itself (`{"api_key": "v"}`, `{"X-Api-Key": "v"}`, `{"clientSecret": "v"}`),
 * and the walk replaces the ENTIRE value with the kind's marker. This is the
 * tree-level equivalent of the serialized string rules' `api_key: v` forms:
 * the value alone carries no in-string context, so the KEY is the context.
 *
 * Key normalization: camelCase humps and `-`/`_`/`.` separators split into
 * words, lowercased, re-joined — then the normalized key must BE or END WITH
 * a keyword compound (`apikey`, `accesstoken`, `clientsecret`, `password`,
 * `secret`, `token`, ...). Benign keys never collide: `beforeTokens` /
 * `tokenBudget` / `apiKeyEnv` end in `tokens`/`budget`/`env`, and `key` alone
 * is deliberately NOT in the strict family (`{"key": "step_01"}` survives).
 */
const KEY_NAMED_ENV_RE =
  /^((?:AETHER|OPENAI|ANTHROPIC)_[A-Z0-9_]*(?:KEY|SECRET|TOKEN|PASSWORD)[A-Z0-9_]*)$/;

function keyNamedSecretKind(key: string): RedactionKind | undefined {
  if (KEY_NAMED_ENV_RE.test(key)) return 'env';
  const normalized = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 0)
    .join('');
  if (normalized.length === 0) return undefined;
  for (const keyword of KEY_VALUE_KEYWORDS) {
    const compound = keyword.replace(/[^a-z]/g, '');
    if (normalized === compound || normalized.endsWith(compound)) {
      return kindForKeyword(keyword);
    }
  }
  return undefined;
}

/**
 * Redacts every string value of an ARBITRARY audit-bound JSON tree — the tool
 * `args` object before its `argsJson` serialization, and any `appendEvent`
 * payload — with no width/depth caps on the realistic shapes:
 *
 * - Arrays and PLAIN objects (prototype `Object.prototype` or `null` — exactly
 *   the shapes the audit serializer stores structurally) are COPIED with
 *   every string value run through {@link redactSecrets}; keys, numbers,
 *   booleans and null pass through untouched, so benign trees serialize
 *   byte-identically (pinned by tests). A new object is always returned —
 *   the caller's `args` object is never mutated.
 * - A non-empty STRING value stored under a secret-named key
 *   (`{"api_key": "v"}`) is replaced ENTIRELY by the kind's marker — the
 *   serialized string rules only see `api_key: v` adjacency, which per-value
 *   walking would lose, so the key supplies the context (see
 *   {@link keyNamedSecretKind} for the exact key vocabulary and the benign
 *   keys that never collide).
 * - Exotic objects (Date, Map, class instances — anything the JSON layer
 *   serializes through its own rules) are returned as-is to preserve their
 *   serialized shape; their enumerable string properties are the same
 *   tolerated-exotic class the audit elider documents.
 * - TRUE cycles are detected (ancestor WeakSet) and cut by returning the
 *   original subtree: the outer audit serializer then fails to its own
 *   no-secret fallback (`"tool args were not JSON-serializable"` /
 *   `String(payload)`), so nothing from the cyclic branch is ever stored.
 *   Diamond references (one object under two keys) are walked per reference
 *   and redacted in both positions.
 * - A hostile enumeration (a getter or iterator that throws — re-entrancy
 *   the serializer itself tolerates) returns the original subtree unchanged;
 *   the serializer's own elision/summary fallbacks then bound what is stored.
 *
 * Deterministic and never-throwing. The walk is linear in the input (the same
 * cost class as the `JSON.stringify` the audit serializer already runs over
 * the same tree), and each string's replacement count is bounded by
 * {@link REDACT_MAX_MATCHES}.
 */
export function redactTreeSecrets(value: unknown, ancestors?: WeakSet<object>): unknown {
  if (typeof value === 'string') {
    return redactSecrets(value);
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  // Only shapes the JSON layer stores structurally are walked: everything
  // else keeps its shape (and its serializer-defined fate).
  if (Array.isArray(value)) {
    const seen = ancestors ?? new WeakSet<object>();
    if (seen.has(value)) return value;
    seen.add(value);
    try {
      // Manual loop on purpose: an args-controlled `.map` may throw (the
      // exact regression class the audit elider's summary guard exists for).
      const items: unknown[] = [];
      for (const item of value) {
        items.push(redactTreeSecrets(item, seen));
      }
      // Preserve own enumerable NON-INDEX properties (a hostile `.map`
      // override rides along): JSON.stringify ignores them for arrays, but
      // the audit elision walk reads them — a walk that "cleaned" the array
      // would silently make the elision succeed where it historically failed
      // and fell to the bounded summary. The REDACTED items stay; the
      // non-index markers keep failing downstream exactly as before. A
      // hostile getter here throws and the original subtree is returned
      // (the tolerated exotic class).
      const source = value as unknown as Record<string, unknown>;
      const target = items as unknown as Record<string, unknown>;
      for (const key of Object.keys(value)) {
        if (/^(0|[1-9]\d*)$/.test(key)) continue; // index props: keep the redacted items
        target[key] = source[key];
      }
      return items;
    } catch {
      return value;
    } finally {
      seen.delete(value);
    }
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    return value; // exotic object: shape preserved (see the doc above)
  }
  const seen = ancestors ?? new WeakSet<object>();
  if (seen.has(value)) return value;
  seen.add(value);
  try {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      // Key-named full-value redaction: the key IS the secret context.
      const namedKind = keyNamedSecretKind(key);
      if (namedKind !== undefined && typeof item === 'string' && item.length > 0) {
        out[key] = marker(namedKind);
        continue;
      }
      out[key] = redactTreeSecrets(item, seen);
    }
    return out;
  } catch {
    return value;
  } finally {
    seen.delete(value);
  }
}
