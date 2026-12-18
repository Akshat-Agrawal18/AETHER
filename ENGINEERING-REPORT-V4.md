# AETHER v4 Enterprise Hardening — Engineering Report

**Input:** `aether-v3-hardened.zip` (post-harness, fully green baseline: build, all unit tests, 16 integration tests, studio smoke, typecheck+lint)
**Method:** three parallel sub-agents on strictly non-overlapping scopes (kernel / orchestrator+plugins+sdk+runtime / cli+studio+test+scripts), followed by a full independent integration verification of the merged tree. No file was edited by more than one agent; root manifest files (`package.json`, `bun.lock`, `tsconfig.base.json`, `models.config.json`, `README.md`) were frozen.

---

## 1. Defects, edge cases and gaps closed in this pass (30 items)

### Agent A — Kernel & Ledger guarantees (`packages/kernel/`)

| # | Severity | Defect | Fix |
|---|---|---|---|
| A1 | High | `ledger.ts` `verify()` missed a **full-wipe tamper**: deleting every event+chain row (after dropping the append-only triggers) returned `ok:true` with an empty, "healthy" ledger. | `sqlite_sequence` high-water anchor check now runs unconditionally — any row removal (incl. full wipe) fails closed. |
| A2 | High | `kernel.ts` `execute()` could **reject after the effect already mutated the workspace** when the post-effect `tool_call` audit append failed (disk full / chain break) — the orchestrator then reported a successful mutation as a tool-executor error. | Snapshot-event append folded into the fail-closed guard (no mutation without its audit → `tool_blocked`); post-effect audit failure returns the honest result with `meta.auditWriteFailed:true`, logged and ledgered on the error channel. |
| A3 | Med-High | `JSON.stringify(args)` on circular/BigInt tool args threw inside `execute()` **after** the effect, skipping the audit event. | Defensive `stringifyArgs()` with a documented placeholder fallback. |
| A4 | Medium | `tools.ts`/`snapshots.ts` `diff()` read untracked files with plain `readFileSync` — a **symlink swap leaked outside-workspace file content into the provenance HOW channel**. | New `readProtectedFile()`: lstat guard (symlink → `ELOOP`) + `O_NOFOLLOW` open + fstat size cap on the same fd + read bounded to exact size. |
| A5 | Medium | `file_patch` loaded the target with **no size cap** (multi-GB read into memory). | Same protected read + `FILE_READ_MAX_BYTES` cap, clean error naming size and cap. |
| A6 | Medium | `file_write` to a **FIFO hung the synchronous kernel forever** (DoS). | `guardExistingTarget()`: lstat before every protected open; non-regular file → typed clean failure; final-component symlink → `ELOOP`. |
| A7 | Medium | Shell commands that backgrounded helpers and exited 0 left **orphaned grandchildren** in the kernel's process group. | `finish()` SIGKILLs the child's whole process group after exit (ESRCH swallowed). |
| A8 | Low-Med | Snapshot tracking `ref` reached git argv **unvalidated** (config-driven git option injection, e.g. `-d`). | `assertValidRef()` charset whitelist (no leading `-`/`/`, no `..`, no `.lock`, no control chars). |
| A9 | Low-Med | Malformed non-array `sources` in the effect gate **crashed the trust boundary check** (contract: stateless, never-throw). | `Array.isArray` guard → precise denial. |
| A10 | Low | `file_read` stat-then-read size race (file grown between stat and read bypassed the byte cap). | fstat + bounded read on the same fd. |

### Agent B — Orchestrator, plugins & cost/evolution gates

| # | Severity | Defect | Fix |
|---|---|---|---|
| B1 | High | Malformed `aether.config.json` sections (`"engine": null/42`) crashed with opaque `TypeError` instead of fail-closed validation. | Structural validation pass before any field dereference, descriptive errors. |
| B2 | Medium | A goal larger than the session token budget **still burned one full model call** (budget check only fired between calls). | Pre-flight `estimateTokens(goal) > sessionTokenBudget` guard → honest failed run, zero requests leave the engine. |
| B3 | Medium | **No cumulative latency budget** — worst case could hang a run for hours. | New optional `engine.sessionLatencyBudgetMs` (default 900 000 ms, additive config) with hard stop before each call, exact accounting, ledgered as a failed `llm_request`. |
| B4 | Medium | bio-memory's `compactionThreshold` was **dead config** — the hook only fired after the context was already over 100% budget. | Hook consulted on every worker model call; threshold policy delegated to the plugin. |
| B5 | Medium | `engine.fork()` ledger failure after workspace restore left a **silent half-reverted fork** (workspace rolled back, nodes still committed, no divergence report). | Restore-first ordering wrapped with a loud divergence report + rethrow (same discipline as `provenance.rewind`). |
| B6 | Medium | Path-form mismatch (`'./x'` vs `'x'`) broke **argument-source lineage** — an untrusted flow could be misclassified as trusted under `effect.untrustedSourceAction:'deny'`. | `lineagePathKey` normalization on read files, primed files and classification targets. |
| B7 | Medium | Hot-reload between `route()` and `complete()` mixed **old primary with new fallback chain in one in-flight request** (nondeterministic, unauditable). | Route-time config snapshot per client. |
| B8 | Medium | `aether.config.json`'s `modelsConfigPath` was parsed, resolved and then **silently ignored**. | Honored with precedence: bootstrap option → config-declared path → standard resolution. |
| B9 | Medium | `runtime.shutdown()` **leaked the kernel's SQLite handle** (file lock, no WAL checkpoint). | `KernelLike.close?()` contract + idempotent close in shutdown. |
| B10 | Low-Med | A misbehaving `onWorkerContext` hook (forgotten `return`) **poisoned the whole hook chain** for every subsequent plugin. | Shape guard — only a well-formed snapshot advances the chain. |

### Agent C — CLI/Studio parity, containment & end-to-end verification

| # | Severity | Defect | Fix |
|---|---|---|---|
| C1 | Medium | **NUL-byte path segments crashed the preview route** into a 500 with an internal error code (`ERR_INVALID_ARG_VALUE` leak). | NUL rejected lexically → clean 403, same bucket as `.`/`..`. |
| C2 | High (infra) | The smoke suite could **orphan the dev server** (EPIPE on piped output → uncaughtException → `finally` skipped → port 3217 held; the exact stale-port failure observed during this pass). | EPIPE swallow + process-level guards (SIGINT/SIGTERM/uncaught/unhandled) killing the detached process group on any exit path; verified zero orphans under `| head` truncation. |
| C3 | Medium | `/api/models` **hid env overrides pointing at unknown profiles** — the rail showed a healthy default for a purpose whose every call fails. | Override-vs-row-id disagreement detector + `envOverride` marker + amber `env: <id>?` badge in the left rail. |
| C4 | Low-Med | `token_usage` `elapsedMs` (new from Agent B) was surfaced on **neither** surface. | Both renderers append `· 413ms` (omitted when absent) — symmetric CLI/Studio. |
| C5 | Low | `worker_tool` events with explicit `ok:false` but no `exitCode` **rendered as emerald success**. | Explicit `ok:false` is authoritative on both surfaces. |
| C6 | Medium | `loadGraph` out-of-order race painted a **stale DAG over a new session selection**. | Monotonic supersession token; stale success and error resolutions dropped. |
| C7 | Low | A run/fork could start **while a rewind was still settling** (client-side). | Local guards symmetric with the rewind-in-flight guard. |
| C8 | Low | Already-aborted SSE request signals never fired the abort listener → frames buffered for a gone reader. | `closed` seeded from `signal?.aborted`. |
| C9 | Low | gif/ico/avif served as bare `application/octet-stream`. | Real MIME types. |
| C10 | – | **Unpinned parity edges**: CLI snapshot-less rewind/fork messages, `inspect`/`fork` unknown-session, seed-script idempotency/containment, and a head-to-head CLI↔engine(studio-shaped) rewind comparison (identical removedFiles/revertedNodes/relabel/on-disk state). | 3 new integration tests + probes; seed script now covered. |

**Verified-solid during the pass** (probed, held): `resolveToolPath` chokepoint containment on every fs op incl. NUL/encoded/Windows traversal; append-only DB triggers + atomic event+chain appends; tamper detection of rewrites/deletes/corruption/truncation; snapshot restore exactness incl. control-char filenames, symlink-bearing snapshots, no GC of ledger-referenced snapshots; git env scrubbing + per-invocation timeouts; router/worker context isolation (no leaks in either prompt; router cannot trigger effects); primary-error-first fallback chains; last-good hot-reload; versioned self-evolution candidates with deterministic replay falsification, registry-first promotion, materialization-failure revert and auto-revert on regression; world-sim failed shadow-verification never commits; WH provenance on demand at zero default tokens; `validateForkTarget` ↔ `engine.fork` provable equivalence; no TOCTOU between fork validation and run-lock acquisition; run lock released on all paths incl. SSE disconnect; uniform sanitized `{error: string}` payloads with no host paths.

---

## 2. Verification commands run and results (final merged tree)

| Command | Result |
|---|---|
| `npm run build` (7 packages: sdk, kernel, orchestrator, plugins, runtime, cli, studio) | PASS |
| `npm test` (root battery) | **PASS — 309/309**: plugin-sdk 47, kernel 116, orchestrator 62, plugins 47, cli 16, integration 21; 0 fail |
| `npm run test -w packages/runtime` | PASS — 6/6 (new suite) |
| `node test/studio-smoke.mjs` | PASS — 97 checks, 0 failures |
| `node test/studio-smoke.mjs \| head -30` (orphan-probe regression) | PASS — 0 orphaned processes |
| `npm run typecheck` (6 packages + `eslint .` on studio) | PASS — 0 errors |
| `ps` audit after all runs | 0 leaked next/tsx/aether processes |

Test delta: kernel 106→116, orchestrator/plugins/sdk/runtime +35 (incl. new `packages/runtime/test/`), cli 14→16, integration 18→21, studio smoke → 97 checks — **50+ new regression tests, each written failing-first** against the defect it pins. The baseline (259-test root battery) was green before this pass; the tree is strictly greener, not re-greened.

---

## 3. Top remaining enterprise-readiness items for the next cycle

1. **Keyed ledger chain (HMAC anchored outside the DB)** — the current sha256 chain is unkeyed; a tamperer with direct DB write access who also repairs `sqlite_sequence` can rebuild a consistent chain. Requires a versioned chain-format migration.
2. **Cross-process single-flight for the CLI** — two concurrent `aether run` invocations boot separate runtimes on one workspace; SQLite WAL serializes writes but snapshot/provenance ordering across processes is unguarded (the studio's lock is in-process). A `flock` on `.aether/run.lock` closes it.
3. **Cumulative latency in `RunResult`/`run_done`** — the hard stop exists (900 s default) and per-call `elapsedMs` is rendered, but neither surface can yet display `Xms/900000ms`; needs an additive field in the engine result + event payload.
4. **`listProfiles()` env-override observability** — the studio currently infers unknown-profile env overrides from row-id disagreement (exact today, documented); the router should expose the raw override id + resolution state directly.
5. **Length-prefixed canonical chain form** — NUL-separated `chainEntryHash` fields are ambiguous against a writer able to inject raw NULs (kernel-internal today; JSON serialization escapes NULs).
6. **`argsJson` storage amplification** — `tool_call` events store full args (up to 5 MB per `file_write`); eliding oversized fields needs consumer coordination.
7. **Streaming `verify()`** — O(n) memory over all rows; a streaming verifier would bound memory for very long-lived ledgers.
8. **Latency budget counts model-call time only** — tool execution (shell timeouts, world-sim overlays) is bounded per-operation but not part of a session wall-clock ceiling.
9. **Engine fork message for direct API callers** — raw `engine.fork("unknown-session", …)` still says "has no provenance nodes" where CLI/studio pre-flights say "unknown session: X" (the two surfaces agree with each other).
10. **Policy call on preview reachability** — `dist/`, `.next/`, `db/` are tree-hidden but fetchable via `/api/preview` (deliberate FILES-tab design); revisit if workspaces ever carry secrets outside `.aether`.
11. **Client-side store tests** — `loadGraph` supersession and store guards are verified by inspection + smoke only (studio has no unit-test infra; deps are frozen).

**Cross-package requests adopted in this pass:** `elapsedMs` rendering (B→C), unknown-profile env-override marker (B→C), redundant manual ledger close in CLI verified harmless (B→C, idempotent), `KernelLike.close?()` contract (B, matching the kernel's existing idempotent `close()`).

**No public API was broken** — all engine/kernel/sdk changes are additive and optional (`sessionLatencyBudgetMs`, `meta.auditWriteFailed`, `envOverride`, `DEFAULT_SESSION_LATENCY_BUDGET_MS`, `KernelLike.close?()`).

---

# Pass 5 (v4.1) — Enterprise B2B readiness: isolation, deterministic budgets, provider resilience, clean packaging

**Input:** `aether-v4-enterprise.zip` (the green tree this document described after pass 4).
**Method:** identical discipline — three parallel sub-agents on strictly non-overlapping scopes (kernel / orchestrator+plugins+sdk+runtime / cli+studio+test+scripts), each in its own fully-built working tree with its own node_modules, followed by an independent merge and full verification of the merged tree. No file was edited by more than one agent; root manifests stayed frozen except `models.config.json` (Agent B, additive pricing schema) and `README.md` (Agent C, packaging/preview docs). The kernel's `acquireRunLock` contract was pre-seeded by the coordinator before the agents ran, so Agents A and C compiled against the identical signature.

## 1. Closed in this pass (the pass-4 remaining-items ledger)

| # | Pass-4 gap | Status | Where |
|---|---|---|---|
| 1 | Keyed ledger chain (HMAC anchored outside the DB) | **Closed** — versioned chain formats: `v1` (unkeyed, byte-identical default) and `v2` (HMAC-SHA256 over a length-prefixed canonical form). Key resolution: `SqliteLedgerOptions.hmacKey` (raw / `true` = managed keyfile) → `AETHER_LEDGER_HMAC_KEY` → existing `<ledger dir>/ledger.key` (auto-generated 0600). A tamperer who rewrites events AND repairs `sqlite_sequence` still fails without the secret; wrong/missing key and tampered format markers fail closed; enabling v2 on a ledger with v1 rows refuses at construction; `verify()` reports `chainFormat`. 18 tests. | kernel `ledger.ts` |
| 2 | Cross-process single-flight for the CLI | **Closed** — kernel `acquireRunLock(aetherDir)`: atomic publish (temp + `link`), live-pid block, atomic dead-holder steal (rename morgue, one winner), corrupt-lock grace window, same-process refcount reentrancy, zombie semantics documented. Adopted by CLI (run/fork/rewind/sleep, exit code 3, uniform message) and Studio (409 shape identical to the in-process lock; read commands stay lock-free on both surfaces). 16 tests + end-to-end integration test. | kernel `run-lock.ts`, cli `lock.ts`, studio `aether-server.ts` |
| 3 | Cumulative latency in `RunResult`/`run_done` | **Closed** — `latencyMs`, `latencyBudgetMs`, `wallClockMs`, `wallClockBudgetMs`, `costUsd`, `costBudgetUsd` (when configured) on the result object AND at both payload levels of `run_done`/`run_failed`; rendered `· 413ms/900000ms` and `· $0.0042/$0.50` on CLI and Studio (present-only, legacy payloads unchanged). | orchestrator `engine.ts`, cli `output.ts`, studio `format.ts` |
| 4 | `listProfiles()` env-override observability | **Closed** — rows carry `envOverride: { id, resolved }` (raw `AETHER_<PURPOSE>_PROFILE` value + resolution state); the studio badge consumes the explicit marker (inference kept as fallback). | `model-router.ts`, plugin-sdk types, studio `left-rail.tsx` |
| 5 | Length-prefixed canonical chain form | **Closed** — folded into the v2 format (no NUL separators, no field-boundary forgery). | kernel `ledger.ts` |
| 6 | `argsJson` storage amplification | **Closed** — `tool_call`/`tool_blocked` args elided above `argsJsonMaxBytes` (default 256 KiB, validated) to bounded still-valid JSON keeping structural fields (`path`, `command`); explicit `payload.argsTruncated/argsOriginalBytes/argsRetainedBytes` + `meta.argsTruncated` markers; the executed effect is never altered; unserializable args keep the historical placeholder. 6 tests incl. blocked-denial capping and multi-field collapse. | kernel `kernel.ts` |
| 7 | Streaming `verify()` | **Closed** — chain verification iterates with SQLite cursors (O(1) row memory, no materialization); same `LedgerIntegrityReport` shape, all anchors intact. 3 tests. | kernel `ledger.ts` |
| 8 | Latency budget counts model calls only | **Closed** — new `engine.sessionWallClockBudgetMs` (default 1 800 000 ms) hard-stops the whole run INCLUDING tool execution, ledgered honestly; `wallClockMs` covers `latencyMs` (pinned). | orchestrator `engine.ts` |
| 9 | Engine fork message for direct API callers | **Closed** — `engine.fork` on an unknown session now says `unknown session: X` like the CLI/Studio pre-flights. | orchestrator `engine.ts` |
| 10 | Preview reachability policy | **Closed** — one shared rule module (`preview-policy.ts`): what `workspace/tree` hides, `preview` refuses (403) by default; `AETHER_PREVIEW_ALLOW_HIDDEN=1` restores FILES-tab reachability; `.aether/`, `.git/`, `node_modules/` stay forbidden even opted-in; smoke-verified both ways. | studio `preview/[...path]`, `workspace/tree`, smoke |
| 11 | Client-side store tests | **Closed** — studio gained a real unit-test lane (`tsx --test`, zero new deps): supersession, rewind/run guards, SSE abort seeding, 409 surfacing, preview reconciliation — 34 tests, wired into the root battery. | `apps/studio/test/*`, root `package.json` |

## 2. New hardening found and closed in this pass (beyond the pass-4 ledger)

| # | Severity | Finding | Fix |
|---|---|---|---|
| P1 | High | **Mutating effects under a foreign session id executed**: `kernel.execute()` never validated that the session exists in ITS OWN ledger — a session id from another workspace (or any string) silently anchored mutations in this ledger. | Session-boundary isolation: mutating tools under an unknown session fail closed (`unknown session: X …`), nothing persisted under the foreign id; read-only probes keep the historical any-label behavior. Pinned by the new multi-tenant suite. |
| P2 | High | **HTTP 429 was a terminal 4xx**: a rate-limited primary failed the run instead of backing off (and falling over to the fallback chain). | 429 reclassified retryable with bounded `Retry-After` honoring (delta-seconds + HTTP-date, capped at 5 s/attempt); persistent 429 engages the deterministic fallback chain. 14 provider-resilience tests against a real local HTTP server. |
| P3 | High | **Unbounded response body reads**: `response.text()` could OOM the runtime on a huge or never-ending provider body. | Bounded reads: declared `content-length` precheck + incremental stream consumption with an 8 MiB cap, one AbortController per attempt covering the whole body read; typed clean failures. |
| P4 | Medium | **Cost governance was token-only**: no cumulative USD ceiling existed. | `engine.sessionCostBudgetUsd` (optional) with a pre-flight affordability check (a goal that cannot fit is refused with ZERO model requests — same discipline as the token pre-flight) and a per-call hard stop; exact USD accounting from reported usage (estimate fallback deterministic); declarative profile pricing schema (`inputUsdPerMTokens`/`outputUsdPerMTokens`, validated; NO prices invented — none shipped). |
| P5 | Medium | **Normal-path evolution noise was asserted only indirectly.** | Pinned: a normal successful run carries zero candidate text, no meta injections, no WH blobs, and zero evolution-attributable model calls. |
| P6 | Medium | **Zombie holders**: a dead-but-unreaped lock holder answers `kill(pid,0)` and would block a workspace forever. | Documented + tested reap-dependency; the atomic-steal path recovers exactly after reap (or parent death). Residual noted below. |
| P7 | Low-Med | Committed `apps/studio/tsconfig.tsbuildinfo` regenerated on every build (`incremental: true` + `noEmit: true`). | `incremental: false`, artifact removed, packaging script + `.gitignore` guarantee it never ships. |
| P8 | Low | HTTP-date `Retry-After` test could flake by up to 1 s (UTC-string truncation). | Fixture asks 3 s out; stable across repeated runs. |

**Multi-tenant isolation suite (new, kernel):** two workspaces in one process — no tool on W1 reaches W2 or its `.aether` (lexical, absolute, symlink, shell-cwd spellings); per-workspace ledger/snapshot/lock state never overlaps; concurrent interleaved effects leave both ledgers independently verifiable; a broken snapshot repo fails closed with the ledger healthy and earlier effects intact.

## 3. Verification (merged tree, final)

| Command | Result |
|---|---|
| `npm test` (build 7 packages + unit + integration, now incl. the studio suite) | **PASS — 428/428**: plugin-sdk 48, kernel 164, orchestrator 86, plugins 47, cli 24, studio 34, integration 25 |
| `npm run test -w packages/runtime` | PASS — 7/7 |
| `node test/studio-smoke.mjs` | PASS — 115 checks, 0 failures |
| `node test/studio-smoke.mjs \| head -30` (orphan probe) | PASS — 0 orphaned processes |
| `npm run typecheck` (6 packages + `eslint .` on studio) | PASS — 0 errors |
| `node scripts/package.mjs <out>.zip` | PASS — self-verified (see §4) |
| `ps` audit after all runs | 0 leaked next/tsx/aether processes |

Test delta vs pass 4: kernel 116→164 (+48), orchestrator 62→86 (+24), sdk 47→48, cli 16→24 (+8), **studio 0→34 (new suite)**, integration 21→25 (+4), runtime 6→7; smoke 97→115 checks. Root battery 309→428. Every fix is pinned by failing-first tests; the four integration tests marked (x1)–(x4) verify the CROSS-SURFACE contracts end-to-end on the merged tree only (budget fields at both payload levels + exact priced cost, CLI rendering, exit-3 cross-process single-flight).

## 4. Packaging

`node scripts/package.mjs out.zip` produces a self-verifying distribution: repo files at the zip root (no wrapping folder), `package.json` top-level, zero `node_modules`/`dist`/`.next`/`.aether`/`*.tsbuildinfo` entries; the script fails loudly if any invariant is violated. README documents packaging and the preview policy.

## 5. Remaining before an enterprise B2B design-partner pilot

1. **Keyed chain is opt-in and unwired in product surfaces** — the v2 format, key resolution and fail-closed verification are implemented and tested, but no CLI/Studio surface provisions a key yet (needs a key-management product decision: env/secret manager vs per-workspace keyfile + rotation policy).
2. **Zombie-holder reap dependency** — pid-liveness steal needs the holder reaped; a heartbeat in the lock file would remove the dependency (bounded staleness today via `staleMs` grace).
3. **Cost accounting needs real price sheets** — the schema and enforcement are exact, but pricing is declarative and none is shipped (deliberate: no invented prices).
4. **Embedded-runtime adopters must take the lock themselves** — the cross-process lock guards the shipped CLI/Studio surfaces; a partner embedding the engine in their own host process must call `acquireRunLock` (documented contract) for multi-process single-flight.
5. **Preview opt-in still serves build artifacts** — `AETHER_PREVIEW_ALLOW_HIDDEN=1` restores `dist/`/`.next/` reachability by design; a tenant carrying secrets outside `.aether` should leave it off (documented).
6. **Component-level DOM tests** — store + format logic are unit-tested now; DAG/inspector rendering remains smoke-verified.
7. **World-sim overlay workspaces** are covered by the kernel isolation suite's invariants but do not yet run in a true multi-tenant host configuration (no such host exists yet).

**Cross-package contracts adopted this pass:** `acquireRunLock` (kernel → cli/studio, pre-seeded by the coordinator), the six budget fields on `RunResult`/`run_done` (orchestrator → cli/studio, verified end-to-end by (x1)–(x3)), `ModelProfileInfo.envOverride` (orchestrator → studio, smoke-verified), pricing schema (models.config.json ↔ `EMBEDDED_MODELS_DEFAULT` kept in sync).

**No public API was broken** — every change is additive and optional (`hmacKey`, `chainFormat`, `argsJsonMaxBytes`, `sessionWallClockBudgetMs`, `sessionCostBudgetUsd`, profile pricing fields, `envOverride`, `RunResult` budget fields, `meta.argsTruncated`, CLI exit code 3, `AETHER_PREVIEW_ALLOW_HIDDEN`).
