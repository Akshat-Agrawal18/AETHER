# AETHER Enterprise Hardening — Pass 6 Engineering Report

**Input:** `aether-v5-enterprise.zip` (the green tree `ENGINEERING-REPORT-V4.md` describes after passes 4 and 5: 428-test root battery, 7 runtime tests, 115-check studio smoke, typecheck+lint clean).
**Method:** three parallel sub-agents on STRICTLY non-overlapping scopes, each in its own fully-built working tree with its own `node_modules` (Agent A: `packages/kernel`; Agent B: `packages/orchestrator` + `packages/plugins` + `packages/plugin-sdk` + `packages/runtime` + `models.config.json`; Agent C: `packages/cli` + `apps/studio` + `test/` + `scripts/` + `README.md`), followed by an independent byte-exact merge and a full verification of the merged tree by the coordinator. No file was edited by more than one agent; root manifests (`package.json`, `bun.lock`, `tsconfig.base.json`, `models.config.json`) stayed frozen; `ENGINEERING-REPORT-V4.md` is preserved unchanged and this file documents pass 6.
**Output:** `aether-v6-enterprise.zip`.

---

## 1. Defects, edge cases and gaps closed in this pass

### Agent A — Kernel locks, ledger & isolation (`packages/kernel/`)

Pass-5 remaining item **#2 (zombie-holder reap dependency) is CLOSED**, plus real crash/contention coverage and new attack-surface closures:

| # | Severity | Defect / Gap | Fix |
|---|---|---|---|
| A1 | High | **Zombie holder blocked a workspace forever**: a dead-but-unreaped holder pid still answers `kill(pid,0)`, so the run lock was held hostage until somebody reaped the zombie. | Linux `/proc/<pid>/stat` state evidence: state `Z`/`X` → the holder is DEAD (steal allowed, zero reap dependency); absent/unparsable evidence falls back to the historical pid probe. Pinned by a test that creates a REAL unreaped zombie and asserts the steal. |
| A2 | Medium | **Pid-reuse window**: a recycled pid made a stale lock look live. | Additive `startTicks` lock field (recorded from `/proc/self/stat` field 22 at publish): a live pid whose start ticks disagree with the lock is a reused pid → stale → steal; parse failure or missing field → exactly the old semantics. |
| A3 | Medium | **Impossible-pid lock was an eternal live holder**: a lock naming `{"pid":1e15}` parsed as valid content, then `process.kill` threw a non-errno `TypeError` BEFORE the syscall, which the `code !== 'ESRCH'` rule counted as ALIVE. | Pid bound `PID_PROBE_MAX = 2^31-1` → out-of-range pid is corrupt content (grace-window path); the liveness fallback now classifies EPERM→alive, ESRCH→dead, other errno→alive (historical), non-errno failure→dead. |
| A4 | Medium | **The lock read itself was attackable**: a FIFO planted at the kernel-owned lock path hung the acquire forever; an oversized lock file was read and JSON-parsed unbounded; a symlinked lock path was followed to probe a "live holder". | `readLockFile` routes through the tools layer's `readProtectedFile`: lstat regular-file guard + `O_NOFOLLOW` + `O_NONBLOCK` + fstat size cap (`LOCK_FILE_MAX_BYTES = 4096`) on the same fd. Every refusal is corrupt/absent content → grace window; nothing can hang or block the acquire. |
| A5 | Pin | **No REAL torn-crash ledger pin existed** (only simulated failing statements). | New pin: a live child appends ledger events in a tight loop, the parent SIGKILLs mid-flight; reopening runs WAL recovery; `verify().ok`, `eventCount === chainLength`, appends continue after recovery. |
| A6 | Verified | Crash/timeout resilience with REAL processes: SIGKILL mid-hold → next acquire steals immediately; 3 waiters + 1 fail-faster contention with non-overlapping hold intervals; 3-way concurrent steal with exactly one winner and honest `holderPid`; leftover `.stale-*`/`.new-*` never block; torn/0-byte lock respects the grace window then is stolen; corrupt pid 0/negative classified corrupt. | Pinned by `run-lock-hardening.spec.ts` (15 tests) + strengthened `run-lock.spec.ts`. |
| A7 | Verified | **Ledger crash-integrity**: event+chain appends are transactional in both directions; keyfile swapped after v2 rows exist → verify fails closed; v2 format marker tampered to v1 → fails closed; a wiped chain is never silently re-chained; `chainFormat` surfaces on every `verify()`/`health()` path. | `ledger-crash-integrity.spec.ts` (9 tests) + keyed-chain suite. |
| A8 | Verified | **Snapshot rewind/fork atomicity under interruption**: idempotent repeated restores (index-sealing); a crash between workspace restore and ledger append leaves an honest, recoverable state; a snapshot repo corrupted mid-rewind fails cleanly with the ledger healthy; no GC of ledger-referenced snapshots. | `snapshots-interruption.spec.ts` (4 tests) + rewind suites. |
| A9 | Verified | Tools hardening: FIFO targets answered with `O_NONBLOCK` + fd-fstat + clean ENXIO (no kernel hang), TOCTOU re-verified. | `tools-toctou.spec.ts` strengthened. |

Documented residual (not fixed — design-level): in a 3-party steal-restore race where the restore rename hits EEXIST, two processes can briefly both believe they hold the lock; recovers at the older holder's release; a real fix needs an fd-lease protocol. Cross-host (NFS) lock semantics remain per-host.

### Agent B — Orchestrator, plugins, plugin-sdk, runtime, models.config

| # | Severity | Defect / Gap | Fix |
|---|---|---|---|
| B1 | Medium | **Timeout-class network failures were unclassified and indistinguishable** from refused/DNS in both the error and the per-attempt telemetry (no duration anywhere). | Timeout identified with duration at BOTH stages (request-stage fetch failure and mid-body read failure): `— timed out after Xms`; network-failure taxonomy documented in-source (retryable-with-backoff: ETIMEDOUT/ECONNRESET/socket-hangup/429/5xx vs terminal: malformed body/4xx/oversized). Strengthened failing-first against a real hanging HTTP server. |
| B2 | Low-Med | **Escape-spelled duplicate JSON keys evaded the models-config duplicate gate**: `"pro\u0066iles"` + `"profiles"` decode to the same key, `JSON.parse` silently keeps the last (the first profile set vanishes), but raw-text comparison missed it. | Shared escape-decoding scanner exported as `findDuplicateJsonKey(raw)` from the SDK and imported by the model router (local scanner removed), so both configs classify duplicates identically. |
| B3 | Medium | **`aether.config.json` duplicate keys were silently last-wins** — two `engine` sections or escape-spelled `"wor\u006cdSim"`+`"worldSim"` dropped the first definition and ran with unintended defaults, zero signal. | Same fail-closed gate in `loadConfig` with a descriptive error naming the duplicated key; read failures and parse failures are now separated. |
| B4 | Pin | "compaction fires BEFORE over budget" was pinned only indirectly. | Explicit threshold-band pin: 900/1000 tokens (0.75 < 0.9 ≤ 1.0) → compaction fires, tokens reduce, ledgered with `beforeTokens: 900`. |
| B5 | Pin | Socket destroyed before any response byte (vs the pinned mid-body reset) had no pin. | PIN: retryable-with-backoff, fallback chain serves, per-attempt telemetry attributable. |
| B6 | Verified | End-to-end plugin/evolution guarantees, each verified by its actually-running tests: world-sim **failed shadow-verification never commits** and passing candidates promote deterministically; **concurrent evaluation overlays never collide and are never pruned mid-flight**; rejected/crashed evaluations leave no leaked overlay workspace; the overlay can never mutate the real workspace or its `.aether`; `disableWorldSim` disables shadow runs with zero residual calls; bio-memory compaction-hook fires before the context is over budget and consolidation preserves order/dedup; bio-memory sleep utility calls are ledgered honestly under the reserved pseudo-session (token-accounted, estimate fallback, dead endpoint → failed event, quiet sleep → zero calls); **auto-revert restores the prior promoted version byte-exactly** (`rules.json` identical to v1's original bytes, registry active record = v1's candidate, versions monotonic `[1,2,3]`, next = 4) and a regressing version never survives the gate; a NORMAL successful run performs zero evolution-attributable model calls (zero-bloat) with zero candidate text, zero meta injections, zero WH blobs; router/worker context isolation holds; malformed hook returns are shape-guarded (garbage entries are a no-op, `onEffect` fails CLOSED on malformed decisions); external plugin directory load failure is isolated (warn, boot continues); modelsConfigPath precedence honored; `shutdown()` closes the kernel idempotently; plugin lifecycle events ledgered under the canonical pseudo-session; models.config validation covers duplicate profile ids, unknown default/fallback refs, typed fields and non-negative pricing. | 71 sdk + 103 orchestrator + 57 plugins + 9 runtime tests in the agent tree. |

### Agent C — CLI, Studio API/UI, packaging & full verification

| # | Severity | Defect / Gap | Fix |
|---|---|---|---|
| C1 | Medium | **`aether status` and studio `/api/health` did not surface the ledger chain format or live verify verdict** — a partner could not see v1/v2/tamper state on either surface. | `aether status` renders `ledger v1 · ok` / `v1 · FAILED (N errors)` / `unknown` (read-only consumption of the kernel's additive `chainFormat`); studio health payload verified by smoke. Pinned end-to-end by integration (x5) including the rose tampered render. |
| C2 | Medium (CI/tooling) | **`scripts/package.mjs` ran `main()` unconditionally** — any importer (test runner, automation) hit the usage check and got `process.exitCode = 1`, poisoning the importing process. | Direct-run guard via `import.meta.url === pathToFileURL(process.argv[1]).href`; CLI behavior identical. Pinned failing-first by integration (x6). |
| C3 | Low-Med (coverage) | The packager's exclusion walk, determinism and bloat invariants had ZERO battery coverage. | Two new integration tests: (x6) adversarial mini-repo walk (exact 8-file set: file-named-`db` packable, `db/` dir excluded, symlinks/.env/local-/Caddyfile/node_modules/dist/.next/.aether/skills/coverage/tool-results/tests/out dropped, workspace marker kept); (x7) end-to-end two-process byte-identical zip + sha256 + bloat invariants. |
| C4 | Medium (infra) | Packaging reproducibility was asserted but not enforced in the script. | Determinism self-check: a second independent walk + byte-compare before the write fails loudly on divergence (fixed DOS timestamps, sorted walk, fixed permissions — the zip is byte-identical across runs and machines). |
| C5 | Medium | Defensive SSE tail event diverged from the engine's real `run_done` budget shape (legacy consumers could not rely on it). | Tail event mirrors the engine's shape: budget fields flat + nested `data.result`, present-only, non-finite dropped. |
| C6 | Verified | **Preview containment hardened and pinned for encoded spellings**: `%2F` inside one catch-all segment (hidden+reserved+traversal), double-encoded `%252F`, unicode fullwidth dots — in BOTH flag states; `.aether/`, `.git/`, `node_modules/` stay forbidden even opted-in. | +9 smoke checks (inherited) + 2 new for the provenance `enrich` param (the route's only previously-unexercised branch). |
| C7 | Closed (pass-5 item #6) | **Component-level DOM tests** (pass-5 remaining): store + format logic were unit-tested; DAG/inspector rendering was smoke-verified only. | New `apps/studio/test/components.spec.ts` — 9 tests via `renderToStaticMarkup`, zero new deps (DAG badges/status dots/line-through/recovery glyph, DiffViewer counts + elision, Inspector footer/REWIND-disabled/placeholder). Studio unit lane 34→48. |
| C8 | Verified | Studio API contract completeness across all 10 routes: uniform sanitized `{error: string}` payloads, no host paths, zod bounds matching CLI, validation before runtime work, 409 lock-shape parity with CLI exit-3, SSE abort propagation, CLI↔Studio unknown-session/rewind/fork message parity. | smoke (126 checks) + integration battery + studio unit lane. |

---

## 2. Verification commands run and results (final merged tree, coordinator)

| Command | Result |
|---|---|
| `npm run build` (7 packages: sdk, kernel, orchestrator, plugins, runtime, cli, studio) | PASS |
| `npm test` (root battery: build + unit + integration) | **PASS — 523/523, 0 fail**: plugin-sdk 71, kernel 192, orchestrator 103, plugins 57, cli 24, studio 48, integration 28 |
| `npm run test -w packages/runtime` | PASS — 9/9 |
| `node test/studio-smoke.mjs` | PASS — **126 checks, 0 failures** |
| `node test/studio-smoke.mjs \| head -30` (orphan-probe regression) | PASS — 0 orphaned processes |
| `npm run typecheck` (6 packages + `eslint .` on studio) | PASS — 0 errors |
| `node scripts/package.mjs` ×2 + sha256 | **byte-identical** output; self-verification passed |
| `ps` audit after all runs | 0 leaked next/tsx/aether processes |

Test delta vs pass 5: root battery **428 → 523** (+95: kernel 164→192, plugin-sdk 48→71, orchestrator 86→103, plugins 47→57, studio 34→48, integration 25→28; cli 24 held), runtime 7→9, smoke 115→126 checks. Every fix is pinned by a failing-first test; the merge was verified byte-exact per scope (each package directory identical to its owning agent's tree).

## 3. Packaging

`node scripts/package.mjs <out>.zip` produces a clean, **reproducible, self-verifying** distribution: repo files at the zip root, `package.json` top-level, zero `node_modules`/`dist`/`.next`/`.aether`/`db`/`*.tsbuildinfo` entries, no `workspace/` contents, deterministic bytes (fixed timestamps, sorted walk) — now enforced by an in-script determinism self-check and pinned by integration tests (x6)/(x7) and the two-run sha256 comparison above.

## 4. Pass-5 remaining-items ledger — status after this pass

| Pass-5 item | Status |
|---|---|
| 2. Zombie-holder reap dependency | **CLOSED** — `/proc` state evidence (A1) removes the reap dependency entirely. |
| 6. Component-level DOM tests | **CLOSED** — `components.spec.ts` (C7), zero new dependencies. |
| 11 remaining (#1 keyed-chain provisioning, #3 price sheets, #4 embedded-runtime lock, #5 preview opt-in artifacts, #7 multi-tenant host) | Unchanged or advanced only where noted below — they need product decisions or hosts that do not exist yet. |

## 5. Remaining before an enterprise B2B design-partner pilot

1. **Keyed-chain (v2) key provisioning** — both surfaces now RENDER the chain format and verdict (C1), but no CLI/Studio surface provisions an HMAC key yet; needs the key-management product decision (env/secret manager vs per-workspace keyfile + rotation policy).
2. **Failed-verdict exit semantics** — `aether status` exits 0 and `/api/health` returns `ok:true` even when the ledger verdict renders FAILED (visible on both surfaces); a dedicated exit code is a deliberate product decision to make.
3. **Static retry policy** — 3 attempts / linear 400 ms backoff per profile plus bounded `Retry-After` for 429; no per-profile or exponential-with-jitter policy for badly-behaved providers.
4. **Cost pre-flight approximates with the router profile's input rate** — a worker-tier-aware estimate would be tighter for mixed-tier setups.
5. **Real price sheets** — pricing schema and enforcement are exact; none shipped (deliberate: no invented prices).
6. **Theoretical 3-party steal-restore race** — microseconds-wide; a real fix needs an fd-lease protocol (design change).
7. **Cross-host/NFS lock semantics** — pid-liveness and start-ticks are per-host evidence.
8. **Case-insensitive-filesystem residual** — hidden/reserved name matching is exact-case (Linux-symmetric; macOS hosts only).
9. **Multi-tenant world-sim host configuration** and evolution-text semantic dedup polish — no multi-tenant host exists yet.

**Cross-package contracts this pass:** none required — every change is additive and optional (`startTicks` lock field, `findDuplicateJsonKey` SDK export, `chainFormat` rendered from the existing payload, packaging determinism guard, smoke/integration pins).

**No public API was broken.**
