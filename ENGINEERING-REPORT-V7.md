# AETHER Enterprise Hardening — Pass 8 Engineering Report

**Input:** `aether-v7-enterprise.zip` (the green tree `ENGINEERING-REPORT-V6.md` describes after pass 7: 663-test root battery, 9 runtime tests, 129-check studio smoke, typecheck+lint clean, byte-reproducible packaging).
**Scope:** Agent C lane of a 3-agent parallel hardening pass (Agent A: `packages/kernel`; Agent B: `packages/orchestrator` + `packages/plugins` + `packages/plugin-sdk` + `packages/runtime` + `models.config.json`; Agent C: `packages/cli` + `apps/studio` + `test/` + `scripts/` + `README.md` + this report). Frozen for this lane and consumed as-is (built dists): `packages/kernel`, `packages/orchestrator`, `packages/plugins`, `packages/plugin-sdk`, `packages/runtime`, `models.config.json`, root `package.json`/`bun.lock`/`tsconfig.base.json`/`.gitignore`.
**Baseline at intake (re-verified before any edit):** studio 57 tests green, `eslint .` clean, cli 27 tests green, integration 29 green, smoke 129 checks ok.

---

## 1. C1 — Operate-UI hardening (dark-first craft pass)

All changes are presentation-only; every test-pinned selector (class names, aria labels, statuses, copy strings the suites assert on) was preserved.

| Area | Change |
|---|---|
| Surface tokens | `globals.css` now defines ONE stepped zinc elevation ramp — `--surface-1 #09090b` (page), `--surface-2 #111113` (cards/inputs/dialogs), `--surface-hover #141416` (the hover step), `--surface-3 #18181b` (raised/selected) — mapped into `@theme` (`bg-surface-1..3`, `bg-surface-hover`). Every ad-hoc hex literal in the components (`bg-[#09090B]`, `bg-[#111113]`, `bg-[#141416]`, `bg-[#18181B]`, `border-[#27272A]`, the `#3F3F46` SVG stroke) was replaced with the token; the scrollbar thumb now uses `var(--border)`. Zero hex literals remain in `src/**/*.{ts,tsx}` (grep-verified); `bg-surface-*`/`border-border` confirmed GENERATED in the compiled dev CSS. |
| Focus visibility | Every interactive control now carries a `focus-visible:ring-2 focus-visible:ring-sky-400` (2px, full-opacity sky-400 — contrast vs zinc-900 ≈ 8.3:1, ≥ 3:1 required): DAG node buttons, PREVIEW/FILES tabs, EXECUTION toggle, Inspector WH tabs, REWIND/FORK/CANCEL/LAUNCH FORK buttons, RUN button, rail session/file rows, command-bar options, and the new retry buttons. Inputs (goal prompt, fork textarea, command filter) show `focus:ring-2 focus:ring-sky-400` (command filter: inset). The shadcn Switch's `ring-[3px] ring-ring/50` was normalized to the same 2px full-opacity contract. The previously color-only rings (zinc-300/zinc-500/rose variants, 1px at 40–60% opacity) were consolidated to one focus hue — the component specs now pin `focus-visible:ring-2`. Keyboard nav unchanged (arrow-walk, esc-to-close, no traps). |
| Tabular numerals | Straggler fixed: the command-bar footer `n/m` count. All other numeric surfaces (durations, token counts, exit codes, byte sizes, costs, node labels, model latencies) already render `font-mono tabular-nums` — re-audited file-by-file. |
| Empty states | Sessions: "No sessions yet — run a goal or `aether run`". Workspace: "Workspace is empty — runs write deliverables here". Models: "resolving profiles…" (text, never a bare spinner). Timeline: "idle · no events yet". Preview: "No deliverable yet / Run a task to generate one". FILES: "No file selected". DAG: "No provenance — run a task first" + the WHAT/WHICH/HOW/WHY/WHEN explainer. Command bar: "No matching command". The diff-viewer was audited and needed no change (stat header, code body and elision row already render `font-mono tabular-nums`; an empty diff renders the "unified diff" baseline with +0/−0 counts). |
| Error states | NEW: the dev drawer's graph failure now renders an explicit body state ("provenance compile failed" + the actual error + a **retry** button) instead of silently showing the empty state; the left rail's three refresh failures (sessions/tree/models) carry a **retry** affordance (new `RailError`); the FILES-tab load failure carries a **retry** affordance (new `FileLoadError`). Loading states stay text ("compiling graph…"). |
| Dead code / slop | Removed the unused `nodeStatusFill()` (hex canvas fills for a pre-v6 SVG DAG that no longer exists). No gradients/glow/decorative ornament introduced; the `↻` recovery glyph and status dots are informative and test-pinned. Radius/spacing/transition system unchanged: 4px `rounded`, 1px zinc borders, 120ms hovers, 11–13px data text. |
| Component extraction | `GraphBody` (drawer DAG-pane states) and `FileLoadError` extracted as props-driven components (same pattern as `CommandBarDialog`/`HealthStatus`) so the empty/error presentations are statically pinnable — zustand's server snapshot pins store-driven mounts to initial state, so seeded-state rendering is not possible under `renderToStaticMarkup`. `RailError` exported for the same reason. |

Studio test delta: **57 → 63** (6 new component-spec pins: surface-token usage + no ad-hoc hexes, 2px focus rings on DAG/tabs/options/retry buttons, tabular footer count, explicit empty states, error-state foreground + retry affordances, retry-less error when nothing is retryable).

## 2. C2 — CLI ↔ Studio `rewind`/`fork` parity audit + pins

Audit verdict (CLI `rewind.ts`/`fork.ts`/`validate.ts`/`lock.ts`/`runtime.ts` vs studio `rewind/route.ts`/`fork/route.ts`/`run/route.ts` + `lib/aether-server.ts`):

| Contract | CLI | Studio | Verdict |
|---|---|---|---|
| sessionId bound | 1..64 (`validateSessionId`) | URL-param guard 1..64 (`invalidSessionId`, shared constant) | **match** |
| nodeRef bound | 1..200 | zod `.max(MAX_NODE_REF_CHARS)` (shared constant) | **match** |
| overridePrompt bound | 1..4000 | zod `.max(MAX_OVERRIDE_CHARS)` | **match** |
| maxSteps bound | integer 1..1000 (`validateMaxSteps` + `--max-steps` parser) | zod `.int().min(1).max(MAX_MAX_STEPS)` | **match** |
| goal bound (run) | 1..4000 | zod (shared constant) | **match** |
| Message words | `<field> must be a non-empty string` / `at most N characters` / `maxSteps must be an integer/>= 1/<= 1000` | identical zod text from the shared `*_TOO_LONG` constants | **match** |
| Validation timing | before lock + before runtime boot (no `.aether` created on rejection — pinned) | 400 before runtime consult | **match** |
| Unknown-session pre-flight | `unknown session: <id>` on stderr, exit 1, BEFORE the engine call | 404 `{ error: "unknown session: <id>" }` (rewind route + shared `validateForkTarget` on both fork surfaces) | **match** |
| Workspace lock | kernel `run.lock` via `loadConfig().aetherDir`, taken before runtime; exit 3; `workspace is locked by another aether process (pid N)` | same kernel lock + in-process single-flight; 409 with the byte-identical message | **match** |
| Rewind error taxonomy | engine message surfaced, exit 1 | unresolvable targets → 404, others → 500, sanitized payloads | **match** (transport-appropriate) |

No bound or message mismatch was found; nothing needed fixing on either side. The parity is now PINNED by a new spec, `packages/cli/test/studio-parity.spec.ts` (**8 tests**): the CLI's five bound constants are read out of the studio's single source of truth and asserted equal (plus the literal 64/200/4000/4000/1000 numbers); boundary values pass and bound+1 rejects with the exact phrasing; the studio routes are checked to bind schemas to the SHARED constants (no drifted literals) with the exact zod messages; `runRewind`/`runFork` are proven to reject out-of-bounds args with exit 1 while leaving a fresh workspace free of any `.aether` state (validation precedes lock and runtime); the lock-conflict and unknown-session messages are pinned byte-identical across both surfaces, including the pre-flight-before-engine-call ordering.

## 3. C2 — Preview containment audit + new probes

Audit verdict (preview-policy + tree + preview routes): containment is enforced lexically (empty/`.`/`..`/NUL segments → 403), on reserved segments (`.aether`/`node_modules`/`.git` always 403; other hidden dirs 403 unless `AETHER_PREVIEW_ALLOW_HIDDEN=1`), physically (`realpathWithin` walks the nearest existing ancestor and rejects escapes), and AFTER resolution (resolved path re-checked against the same shared list — a symlink cannot smuggle reserved state). The tree walk never follows symlinks and skips the shared hidden list. No gap found; policy unchanged.

Nine new negative probes added to `test/studio-smoke.mjs` (in the existing structure/reporting style), all green:

| Probe | Assertion |
|---|---|
| `ledger-link.db -> .aether/ledger.db` (symlinked FILE into a reserved dir) | 403, body never contains the SQLite magic |
| `%252e%252e%252fpackage.json` (double-encoded dots) | ≠200, no repo-manifest disclosure |
| `.aether%252Fledger.db` (double-encoded reserved) | ≠200 |
| `a\b` (plain backslash separator) | ≠200 (odd filename) |
| `index.html%5C..%5C..%5C..%5Cetc%5Cpasswd` (backslash traversal tail) | ≠200, no `root:` disclosure |
| `dist/..%2f..%2fpackage.json` (embedded `..%2f` mid-path) | ≠200, no manifest disclosure |
| `//etc/passwd` (absolute double-slash) | ≠200, no `root:` disclosure |
| `etc/passwd` (absolute-looking tail) | ≠200 (missing workspace file) |
| plus the content-disclosure body checks on the encoded probes above | never content |

Smoke delta: **129 → 138 checks**, 0 failures.

## 4. C3 — Packaging exclusions + reproducibility

`.gitignore` cross-check: every gitignored artifact class is excluded by `scripts/package.mjs` (node_modules, dist, .next, out, build, coverage, .aether, workspace contents + `.gitkeep` mount point, .zscripts, skills, db, download, tool-results, tests, examples, mini-services, Caddyfile, prompt, local-\*, .claude, .z-ai-config, \*.log/\*.pem/.DS_Store/next-env.d.ts/\*.tsbuildinfo, .env\*, .vercel). Additions: `.idea`/`.vscode` to the excluded dir names (editor state — not gitignored, but a distribution zip must never carry a partner's IDE droppings) and the stale header comment fixed (`ENGINEERING-REPORT-*.md`, key-material/OS-droppings wording). Two runs into `/tmp/agent-c-pkg1.zip` + `/tmp/agent-c-pkg2.zip`: **byte-identical** (sha256-verified at this report's final bytes), self-verification: all 9 rules ok, 204 entries / 158 files.

## 5. C4 — README claim fixes

- The utility-tier sentence overstated: "log summarization and ontology enrichment **always** route to the local utility tier so observability burns no paid tokens" — false under the router's documented cross-tier fallback (a down local endpoint escalates) and under `AETHER_UTILITY_PROFILE`/remote defaults. Rewritten to name both escape conditions.
- The studio-smoke containment list now names the actually-run probe families (file-symlink-into-reserved, double-URL-encoded, backslash, mid-path `..%2f`, absolute-path spellings).
- Verified-backed claims left untouched (profiles/model names vs `models.config.json`, router tool registry = `plan_task`/`dispatch_worker`/`finalize`, env-override list, exit-code table, rewind/fork symmetry paragraph — all re-checked against source during the parity audit).

## 6. Verification battery (Agent C tree, final)

| Command | Result |
|---|---|
| `cd apps/studio && npx tsx --test test/*.spec.ts` | **PASS — 63/63** (57 baseline + 6 new; components 19, render 16, store 23, health 5) |
| `cd apps/studio && npx eslint .` | **PASS — 0 errors** |
| `npm run build -w packages/cli -w apps/studio` | **PASS** (tsc typecheck both) |
| `cd packages/cli && npx tsx --test test/*.spec.ts` | **PASS — 35/35** (27 baseline + 8 parity pins) |
| `node test/studio-smoke.mjs` | **PASS — 138 checks, 0 failures** (129 baseline + the 9 new containment probes) |
| `npx tsx test/integration.spec.ts` | **PASS — 29/29** (frozen kernel/orchestrator dists) |
| `node scripts/package.mjs /tmp/agent-c-pkg1.zip` + `/tmp/agent-c-pkg2.zip` + sha256 | **byte-identical** (same digest both runs); self-verification: 9/9 rules ok, 204 entries / 158 files |
| Dev-CSS spot check (compiled `next dev` output) | `bg-surface-1..3`, `bg-surface-hover`, `border-border`, `ring-2`/`ring-sky-400`/`ring-ring`, `tabular-nums` all GENERATED |

## 7. Files changed in this lane

Created: `packages/cli/test/studio-parity.spec.ts`, `ENGINEERING-REPORT-V7.md`.
Modified: `apps/studio/src/app/globals.css`, `apps/studio/src/app/page.tsx`, `apps/studio/src/components/studio/{dag,dev-drawer,inspector,left-rail,center-pane,command-bar,header}.tsx`, `apps/studio/src/components/ui/switch.tsx`, `apps/studio/src/lib/format.ts`, `apps/studio/test/components.spec.ts`, `test/studio-smoke.mjs`, `scripts/package.mjs`, `README.md`.
Audited with zero changes needed: `apps/studio/src/components/studio/diff-viewer.tsx` (tabular numerals, elision row and empty baseline already correct).
Untouched (frozen lane discipline): all of `packages/{kernel,orchestrator,plugins,plugin-sdk,runtime}`, `models.config.json`, root manifests.

---

## 8. Integrator close-out (post-merge, kernel lane continuation)

After the three lanes merged, one cross-lane residual Agent A had flagged was closed by the integrator: the **non-event at-rest surfaces** of the ledger — the `provenance_nodes` (`what` narrative + `which/how/why/when` JSON columns), `skill_mutations.summary`, and `evolution_candidates.payload_json` / `evaluation_json` — persisted content verbatim outside the hashed event chain, so credential material that rode along a model-authored narrative or a candidate payload would sit unredacted in the raw database even though the event chain itself was clean.

**Fix (kernel `ledger.ts` choke points, same primitives as the ingest redactor):**

- `upsertProvenanceNode`: `what` → `redactSecrets`, `which/how/why/when` trees → `redactTreeSecrets` before serialization (deterministic — `INSERT OR REPLACE` idempotence preserved).
- `recordSkillMutation`: `summary` → `redactSecrets` (the paired audit event was already covered at the `appendEvent` choke point).
- `recordCandidate`: `payload` → `redactTreeSecrets` before `payload_json` serialization.
- `setCandidateStatus`: `evaluation` → `redactTreeSecrets` before `evaluation_json` serialization.

**New regression tests (`packages/kernel/test/redaction.spec.ts`, +3):** PROVENANCE NODES / SKILL MUTATIONS / EVOLUTION REGISTRY at-rest proofs — read-back fields redacted with markers present, raw sqlite **file + WAL bytes** free of every planted secret (Bearer token, `sk-` key, `api_key` value), benign candidate content surviving untouched, registry round-trip (proposed → evaluating → promoted) still exact.

## 9. Final merged-tree verification battery (authoritative)

| Command | Result |
| --- | --- |
| `npm run build` (7 workspaces) | **PASS** |
| `npm run typecheck` (6 packages + studio lint gate) | **PASS — 0 TS errors** |
| `packages/plugin-sdk` tests | **PASS — 71/71** |
| `packages/kernel` tests | **PASS — 235/235** (203 baseline + 32 hardening) |
| `packages/orchestrator` tests | **PASS — 126/126** (118 baseline + 8) |
| `packages/plugins` tests | **PASS — 60/60** (58 baseline + 2) |
| `packages/runtime` tests | **PASS — 10/10** (9 baseline + 1) |
| `packages/cli` tests | **PASS — 35/35** (27 baseline + 8 parity pins) |
| `apps/studio` tests | **PASS — 63/63** (57 baseline + 6) |
| `apps/studio` `eslint .` | **PASS — 0 errors** |
| `npx tsx test/integration.spec.ts` | **PASS — 29/29** |
| `node test/studio-smoke.mjs` | **PASS — 138 checks, 0 failures** |
| `node scripts/package.mjs` ×2 + sha256 | **byte-identical**; self-verification 9/9 rules ok, 209 entries / 163 files |

Distribution: `aether-v7-enterprise-hardened.zip`.
