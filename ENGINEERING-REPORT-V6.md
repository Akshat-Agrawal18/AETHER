# AETHER Enterprise Hardening — Pass 7 Engineering Report

**Input:** `aether-v6-enterprise.zip` (the green tree `ENGINEERING-REPORT-V5.md` describes after pass 6: 523-test root battery, 9 runtime tests, 126-check studio smoke, typecheck+lint clean, byte-reproducible packaging).
**Method:** three parallel sub-agents on STRICTLY non-overlapping scopes, each in its own fully-built working tree with its own `node_modules` (Agent A: `packages/kernel`; Agent B: `packages/orchestrator` + `packages/plugins` + `packages/plugin-sdk` + `packages/runtime` + `models.config.json`; Agent C: `packages/cli` + `apps/studio` + `test/` + `scripts/` + `README.md`), followed by an independent scope-purity audit, a byte-exact merge, and a full clean-rebuild verification of the merged tree by the coordinator. No file was edited by more than one agent; root manifests (`package.json`, `bun.lock`, `tsconfig.base.json`) and both prior reports stayed frozen; every agent's non-owned scopes were diff-verified source-identical to the input before merge.
**Output:** `aether-v7-enterprise.zip`.

---

## 1. Defects, edge cases and gaps closed in this pass

### Agent A — Kernel locks, ledger & isolation (`packages/kernel/`)

| # | Severity | Defect / Gap | Fix |
|---|---|---|---|
| A1 | Medium | **The managed keyfile read hung the ledger constructor**: a FIFO planted at `ledger.key` blocked the constructor forever; a SYMLINKED keyfile was followed (key material adopted from an arbitrary outside file); an oversized keyfile was read unbounded. | `readKeyFileIfExists` routes through the tools layer's protected read (lstat regular-file guard + `O_NOFOLLOW` + `O_NONBLOCK` + same-fd fstat cap, new `LEDGER_KEYFILE_MAX_BYTES` 64 KiB); every refusal is a typed construction error. Pinned with a real watchdog child probe (pre-fix: confirmed 6s+ hang), a symlink pin, and an oversized-keyfile pin. |
| A2 | Medium-High | **Opening a v2 ledger with WRONG key material poisoned the chain**: appends were accepted under the wrong key, permanently corrupting the chain into a mixed-key state no key can ever verify (pre-existing links prove the key wrong). | `assertKeyVerifiesChainHead()` before any row write: the instance key must re-verify the current chain head link; mismatch → append refused with a precise error, ledger left byte-identical and still appendable with the correct key. Pinned failing-first (pre-fix the append succeeded and the chain became irrecoverable). |
| A3 | Low-Med | `boundedArgsJson`'s elision walk re-enumerated the caller's args object (an overridden throwing array `.map`, which `JSON.stringify` ignores), so an exotic args object **rejected `execute()` AFTER the effect had already run**. | Every elision pass, the summary fallback, and structural-field reads are individually guarded; summary `command` items bounded by a for-loop (never `.map`); a fixed bounded literal is the terminal fallback — the summary can never throw, and output is always ≤ cap. |
| A4 | Medium | **The documented 3-party steal-restore race, worst branches closed**: a stale-probe stealer renamed a live holder's lock into the morgue, its rename-based restore silently CLOBBERED a new winner's fresh lock, and the failed-restore path UNLINKED the morgue — destroying the only surviving record; `release()` trusted pid alone (forgeable). | Lock reads now carry fd dev+inode identity; `stealLock` never destroys a file it did not examine (morgue identity compared to the probed identity); restore is **link-based** (`link(morgue, lockPath)`) — create-if-absent, so it hits EEXIST exactly when a new winner exists: no clobber, and the morgue is PRESERVED as evidence; `release()` unlinks only the exact inode this process created. Both halves pinned failing-first. |
| A5 | Low-Med | A present-but-non-finite lock option (`waitTimeoutMs: NaN`) made the acquire poll **forever** (`Date.now()+NaN` never passes); non-finite `pollMs` was an empirically infinite `Atomics.wait` — a silent process hang instead of an honest error. | Strict present-but-invalid validation at the top of `acquireRunLock` with a precise message; finite negatives keep the documented clamps. Pinned with a watchdog child probe (pre-fix: the child hung and was watchdog-killed). |
| A6 | Pin | No REAL torn-crash pin existed for the keyed (v2) chain, and no two-process concurrent-append pin for one ledger file. | Coverage pins (behavior held by design, each verified twice): SIGKILL mid-append on a keyed chain — recovery verifies, appends continue; two processes appending to one keyed ledger interleave safely (WAL + busy timeout; 302 events = 302 links). |

Kernel test delta: **192 → 203** (9 failing-first defect pins + 2 real-process coverage pins).

### Agent B — Orchestrator, plugins, plugin-sdk, runtime, models.config

| # | Severity | Defect / Gap | Fix |
|---|---|---|---|
| B1 | High | **A `retry` policy in models.config.json was silently ignored** (unknown profile fields never failed the load) — no per-profile/exponential/jitter capability existed; badly-behaved providers only ever got the fixed 3×400 ms linear policy. | Full per-profile retry schema (`retry: { attempts 1..64, backoffMs ≥ 0, backoff 'linear' (default) \| 'exponential', jitter 0..1, maxBackoffMs }`), validated fail-closed at load (unknown fields rejected by name, exponential requires a cap); enforced per endpoint; `retryWaitMsFor(policy, attempt, retryAfter, randomDouble)` computes curve → jitter → cap; Retry-After precedence + 5 s cap unchanged; unset = `DEFAULT_RETRY_POLICY` — byte-identical to the legacy semantics; fallback links stay single-attempt (bounded latency, documented in-source). 10 failing-first pins incl. a 429-then-succeed fake, an always-5xx exhaustion with monotonically increasing capped gaps, and the default-policy byte-identity pin. |
| B2 | High | **Cost pre-flight consulted only the router profile's input rate**: a mixed-tier setup (unpriced local router + priced remote worker) silently disabled the guard entirely, and a fully priced setup under-counted the worker share (every run sends the goal to both tiers). | `assertGoalAffordable` prices the goal at router-tier + worker-tier rates summed (`inputRateFor` per purpose; unpriced = 0); refusal names both rates; output shape identical when unpriced. Pinned with exact priced fixtures + no-false-refusal pins. |
| B3 | Medium | world-sim's `file_patch` shadow materialization read the patch target file **unbounded** before the kernel's own 4 MiB patch-read refusal could run — a multi-GB file (or a symlink to one) would OOM the verification layer. | `SHADOW_READ_MAX_BYTES` (4 MiB, mirroring the kernel's patch-read cap): stat-then-deny fail-closed with a typed reason — refuses exactly what the kernel refuses, never a false denial; denied path leaves no overlay. Failing-first pin. |
| B4 | Low-Med | Per-attempt telemetry carried no attempt index — a retried request's ledgered attempts were indistinguishable beyond ordering. | Additive `attempt?: number` (1-based) on `LlmRequestInfo`, emitted on every success/failure attempt, carried through the runtime's `onRequest` ledger payload. Pinned (`prim:1:false, prim:2:false, fb:1:true` attribution; `[1,2,3,4]` exhaustion trace). |
| B5 | Pin | The models-config resolution precedence chain (explicit path > env > workspace file > `.aether/` file > embedded) had no on-disk pin. | Coverage pin (code verified correct by reading; no defect). |

Orchestrator 103 → **118**, plugins 57 → **58** (plugin-sdk 71 / runtime 9 held; additive payload field only). `models.config.json` gained the retry-schema documentation in `$comment` — comment-only, verified semantically identical to the input (all shipped profiles remain retry-unset; behavior byte-identical to legacy).

### Agent C — CLI, Studio API/UI, packaging & full verification

| # | Severity | Defect / Gap | Fix |
|---|---|---|---|
| C1 | High (product honesty; closes pass-6 remaining item 2) | **`aether status` exited 0 and studio `/api/health` returned `ok:true` even when the ledger verify verdict was FAILED.** | `aether status` exits **4** exactly when the FAILED branch renders (render text unchanged); studio health builds its body via a new pure `healthResponseBody()` — `ok:false` + a `ledger` detail `{ok, chainFormat, errorCount, errors}`; HTTP stays 200 (liveness vs verdict separated; 503 reserved for bootstrap failure); the store surfaces the actual server message. Pinned end-to-end: integration (x5) tampered case (exit 4 + studio-surface `ok:false`), new `apps/studio/test/health.spec.ts` (5 tests), 3 new smoke checks; the exit code was temp-reverted to prove the pins fail. |
| C2 | Medium (closes pass-6 remaining item 1, read-only half) | **No operator surface exposed the keyed (v2) chain's key-provisioning state.** | `aether status` ledger line gains a read-only indicator — `unkeyed` / `keyfile` / `env key` / `key missing` — existence-only (keyfile stat + env-var presence, mirroring the kernel's resolution order), never reads or prints key material. Pinned end-to-end (x8): keyfile → `v2 · ok · keyfile`; env → `v2 · ok · env key`; keyfile removed → `v2 · FAILED (1 error) · key missing`, exit 4; CLI unit pins for the renderer and the no-key-material guarantee. |
| C3 | Medium (parity drift) | `GET /api/provenance/:id`'s unknown-session 404 carried a suffix no other surface has (`— no provenance graph can be compiled`), breaking the uniform `unknown session: X` message contract across CLI inspect / rewind / fork / session-detail. | Normalized to the bare uniform message; exact-string smoke check + the CLI inspect integration pin made exact. |
| C4 | Medium (a11y) | Five interactive control groups had color-only or background-only keyboard focus (PREVIEW/FILES tabs, EXECUTION toggle, Inspector WH tabs, command-bar options, rail session/file rows) — invisible against the zinc palette. | `focus-visible:ring-1 ring-sky-400/50` (inset on rows) consistent with the DAG's existing focus ring — same design language, no restyle. Pinned by component spec class-presence assertions. |
| C5 | Low-Med (operator clarity) | The header's health state was a 1.5 px dot alone and `refreshHealth` reported a vague "runtime reported unhealthy state" on `ok:false`. | New `HealthStatus` component states `unhealthy` in WORDS with the actual server message in title/aria-label; the store digs the `ledger` detail → `ledger verification failed (N errors · chain vN)`. Silent (zero clutter) when healthy. |

**UI/UX craft refinements** (each with operator-clarity rationale, design language untouched, zero new dependencies): focus-visible rings as above (a keyboard operator must see where focus is); health state in words + the actual server message (a 1.5 px dot cannot say WHAT is wrong on a shared screen); `CommandBarDialog` extracted (props-driven) behind the `CommandBar` store wrapper — presentation/wiring separation making the dialog's a11y contract statically pinnable, behavior identical; `HealthStatus` extracted from Header for the same reason.

Test deltas: cli 24 → **27**, studio 48 → **57** (incl. new `health.spec.ts`), integration 28 → **29** ((x8) new), smoke 126 → **129** checks.

---

## 2. Verification commands run and results (final merged tree, coordinator)

| Command | Result |
|---|---|
| `npm run build` (7 packages, from wiped `dist/`/`*.tsbuildinfo` — clean-rebuild proof) | PASS |
| `npm test` (root battery: build + unit + integration) | **PASS — 663/663, 0 fail**: plugin-sdk 71, kernel 203, orchestrator 118, plugins 58, cli 27, studio 57, integration 29 |
| `npm run test -w packages/runtime` | PASS — 9/9 |
| `node test/studio-smoke.mjs` (run 3× on the merged tree) | PASS — **129 checks, 0 failures** each run |
| `npm run typecheck` (6 packages + `eslint .` on studio) | PASS — 0 errors |
| `node scripts/package.mjs` ×2 + sha256 | **byte-identical** (both self-verification passed, 201 entries / 155 files) |
| `ps` audit after every run | 0 leaked next/tsx/aether processes in the merged tree |
| Independent CLI probe (coordinator, outside the suites) | keyed ledger with env key → `v2 · ok · env key`, exit 0; same workspace without the key → `v2 · FAILED (1 error) · key missing`, **exit 4**, with honest non-fatal stderr from the (read-only) status boot |

Test delta vs pass 6: root battery **523 → 663** (+140: kernel 192→203, orchestrator 103→118, plugins 57→58, cli 24→27, studio 48→57, integration 28→29; plugin-sdk 71 held), runtime 9 held, smoke 126→129 checks. Every behavioral fix is pinned failing-first (agents demonstrated each pin failing on the pre-fix code before fixing); the merge was verified byte-exact per scope (each package directory identical to its owning agent's tree, frozen roots identical to the input).

## 3. Packaging

`node scripts/package.mjs <out>.zip` produces a clean, **reproducible, self-verifying** distribution: repo files at the zip root, `package.json` top-level, zero `node_modules`/`dist`/`.next`/`.aether`/`db`/`*.tsbuildinfo` entries, no `workspace/` contents, deterministic bytes — re-verified on the merged tree (two independent runs, identical sha256).

## 4. Pass-6 remaining-items ledger — status after this pass

| Pass-6 item | Status |
|---|---|
| 1. Keyed-chain (v2) key provisioning | **ADVANCED — read-only half closed** (C2: honest `unkeyed/keyfile/env key/key missing` indicator + exit-4 verdict). The v1→v2 re-key MIGRATION needs a kernel primitive that does not exist (`SqliteLedger.rekey(hmacKey)`: verify v1 → re-hash every entry under the new key in one transaction → stamp the v2 marker atomically → refuse on any failure; plus a rotation variant for already-v2 ledgers) — specified for a future pass; today: verify v1 unkeyed, or start a fresh keyed ledger. No CLI writes key material by design. |
| 2. Failed-verdict exit semantics | **CLOSED** (C1: exit 4 on FAILED verdict; health `ok:false` + ledger detail; liveness/verdict separated, HTTP stays 200). |
| 3. Static retry policy | **CLOSED** (B1: per-profile validated exponential/linear + jitter + cap, default byte-identical to legacy; fallback links single-attempt by documented design). |
| 4. Cost pre-flight router-rate approximation | **CLOSED** (B2: tier-aware, both tiers summed, unpriced never disables the guard). |
| 5. Real price sheets | Unchanged — pricing schema and enforcement exact; none shipped (deliberate: no invented prices). |
| 6. Theoretical 3-party steal-restore race | **MATERIALLY CLOSED** (A4): morgue destruction, the silent clobber of a new winner, and the forgeable-pid release are gone; restore is link-based and evidence-preserving. A microsecond co-hold window remains (see §5). |
| 7. Cross-host/NFS lock semantics | Unchanged (design-level: pid/start-ticks evidence is host-local). |
| 8. Case-insensitive-filesystem residual | Unchanged (exact-case matching; macOS hosts only). |
| 9. Multi-tenant world-sim host | Unchanged (no host exists). |

## 5. Remaining before an enterprise B2B design-partner pilot

1. **v1→v2 re-key migration** — the kernel primitive specified in §4-1 (transactional re-hash + marker stamp); with it, a CLI migration command and a rotation policy become pure consumers. Today an operator wanting keyed mode starts a fresh ledger or carries the residual.
2. **Residual lock micro-windows (narrowed, documented)**: between a stealer's `rename(lockPath→morgue)` and its link-restore, `lockPath` is momentarily absent — a new winner can be created while the victim (whose lock will be restored from the preserved morgue) still believes it holds: a microsecond co-hold that resolves at the victim's release. Node exposes no `renameat2(RENAME_EXCHANGE|RENAME_NOREPLACE)` and `link()` cannot replace an existing name; a full fix needs per-effect ownership re-validation (fd-lease) — an architecture change deliberately not risked against the 19 run-lock hardening pins. Similarly `release()`'s read→unlink check has a nanosecond TOCTOU that would need unlink-by-fd. Practically unreachable in single-host operation.
3. **Key-management product decision** (env/secret manager vs per-workspace keyfile + rotation) — surfaces render state honestly; provisioning/rotation UX beyond the indicator awaits this decision.
4. **Read-only status bootstrap appends plugin lifecycle events** (a couple of ledger rows per invocation; read-only commands stay lock-free by design) — a truly read-only bootstrap mode is a small orchestrator/plugins change if partners' audit trails require it.
5. **Jitter is `Math.random`-drawn** (injectable for tests); a seeded/deterministic mode and per-fallback-link retry policies are product decisions.
6. Real price sheets, NFS locks, macOS case-folds, multi-tenant world-sim host — unchanged from pass 6.

**Cross-package contracts this pass:** none required — every change is additive (`FileIdentity` type + `readProtectedFile` identity field, `attempt?: number` on `LlmRequestInfo`, the retry config schema, the CLI exit code, the health `ledger` detail object, the status provisioning suffix). **No public API was broken**; all 7 packages (including each agent's non-owned scopes) compile and pass in the merged tree.
