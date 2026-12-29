# AETHER

Every step your AI agent takes is saved, so you can rewind and try again. **[See what it does and get it](https://akshat-apps.vercel.app/aether)**

A proprietary, standalone, self-evolving autonomous agent execution runtime and
local-first developer studio.

```
AETHER // RUNTIME v0.1
```

AETHER enforces deterministic state and safety **outside** the model, in four
strictly decoupled layers:

| Layer | Package | What it owns |
| --- | --- | --- |
| 1 | `packages/kernel` | Immutable kernel: append-only SQLite WAL event ledger (`.aether/ledger.db`), hidden content-addressed git snapshot engine (`.aether/snapshots.git`, ref `refs/aether/snapshots`), effect boundary gate |
| 2 | `packages/orchestrator` | Structural Router-and-Worker engine, hybrid model router (local-first chat-completions endpoints), hot-reloadable plugin registry |
| 3 | `packages/plugins` | `bio-memory` (governed self-evolution: regression-gated, versioned, auto-revertible candidates), `world-sim` (copy-on-write shadow verification gate + deterministic candidate evaluation), `provenance-ontology` (WH-graph with typed causal relations + time travel) |
| 4 | `apps/studio` + `packages/cli` | Developer Studio web UI (toggleable Developer Mode Provenance Drawer, time-travel debugger) and the `aether` CLI |

Every cross-layer dependency goes through the typed service contracts in
`packages/plugin-sdk`; the composition root in `packages/runtime` wires the
concrete implementations. No layer imports another layer's implementation at
compile time.

## Install (no setup)

Download one file and double-click it: **[Windows](https://github.com/Akshat-Agrawal18/AETHER/releases/latest/download/AETHER-Setup.exe)** · **[Mac (Apple chip)](https://github.com/Akshat-Agrawal18/AETHER/releases/latest/download/AETHER-mac-apple-silicon.dmg)** · [Mac (Intel)](https://github.com/Akshat-Agrawal18/AETHER/releases/latest/download/AETHER-mac-intel.dmg) · [Linux](https://github.com/Akshat-Agrawal18/AETHER/releases/latest/download/AETHER-linux.deb). The studio opens in your browser. It has no paid certificate, so Windows needs **More info → Run anyway** and a Mac needs **System Settings → Privacy & Security → Open Anyway**. Running a goal needs a model (see [Connect a model endpoint](#connect-a-model-endpoint)).

## Counting users

Only the installed app does this. It shows a notice first. After you have seen
it, once a day it sends a random number made on your computer, plus the word
`aether` and your system (windows, mac or linux), so the maker can count users.
Nothing else: no names, keys, files or prompts. Turn it off with **Turn it off**
on the notice or **COUNT ME** at the top of the screen, or set `DO_NOT_TRACK=1`.

## Quickstart

Requires Node.js >= 22. **bun is the canonical installer** (`bun.lock` is the
committed lockfile — there is exactly one); the npm scripts in `package.json`
are the task runner and work with either tool.

```bash
# 1) install all workspace dependencies
bun install                 # or: npm install

# 2) build every workspace (clean TypeScript compilation, in dependency order)
npm run build

# 3) run the full test suite (build + per-package units + end-to-end integration)
npm test

# 4) optional: live studio smoke test (boots next dev + exercises every API route)
npm run test:studio
```

### Launch the Developer Studio

```bash
npm run dev            # serves apps/studio on http://localhost:3000
```

The studio is a single-page console: sessions and the workspace file tree on
the left, the goal prompt + live Router→Worker execution stream + deliverable
preview (live iframe) in the center, and the Developer Mode Provenance Drawer
on the right. The DAG carries micro-badges for the typed causal relations
(`dep` / `ver` / `rev`), the WHY inspector shows argument-source lineage,
trust-boundary crossings and incoming relations.

- `CMD+K` — command bar
- `CMD+\` — toggle the Developer Mode Provenance Drawer (WH-Ontology DAG +
  WHAT / WHICH / HOW / WHY inspector + `Rewind to Here` / `Fork with Override`)
- `CMD+ENTER` — run the goal in the prompt

**Rewind/fork API symmetry.** `POST /api/provenance/:sessionId/rewind` and
`POST /api/provenance/:sessionId/fork` (`{ nodeRef, overridePrompt, maxSteps? }`)
are the dedicated time-travel mutation routes; both pre-flight exactly like
their CLI twins (`aether rewind` / `aether fork`): unknown sessions, node refs,
prefix refs, cross-session ids and snapshot-less nodes fail with the engine's
verbatim messages, and both honor the same labels (`reverted` / `forked`).
Fork bodies on `POST /api/run` keep working and accept `maxSteps` (goal bodies
too). Runs, forks and rewinds share one single-flight execution lock — a
mutation racing an in-flight run gets a `409` with the lock explanation, and
the lock is released on every error path.

### Connect a model endpoint

AETHER speaks the standard `/v1/chat/completions` protocol with any
compatible endpoint. Configure `models.config.json` (workspace root or
`.aether/models.config.json`; the repo root ships a default):

Agent file tools cannot change this file. Edits apply without a restart, except
an edit that would send an API key to a new address: that needs a restart.

**Local tier (default — zero paid tokens for high-frequency work):**

```bash
# any chat-completions server, e.g. llama.cpp:
llama-server -m <model.gguf> --port 8080
# default local profiles then hit http://127.0.0.1:8080/v1
```

Default local profiles: `qwen2.5-0.5b` (router + utility) and `gemma-4-E4B-it`
(worker) — log summarization and ontology enrichment route to the local utility
tier under the shipped defaults, so observability burns no paid tokens unless the
local utility endpoint is unreachable (the router's cross-tier fallback then
escalates) or the utility default is switched to a `*-remote` profile.

**Remote tier (frontier endpoints):**

```bash
export AETHER_BASE_URL="https://<your-endpoint>/v1"
export AETHER_API_KEY="<your-key>"
# and switch defaults to the *-remote profiles in models.config.json,
# or export AETHER_ROUTER_PROFILE=router-remote etc.
```

Env overrides: `AETHER_BASE_URL`, `AETHER_API_KEY`, `AETHER_LOCAL_API_KEY`,
`AETHER_ROUTER_PROFILE`, `AETHER_WORKER_PROFILE`, `AETHER_UTILITY_PROFILE`,
`AETHER_MODELS_CONFIG`, `AETHER_WORKSPACE`, `AETHER_DISABLE_MODEL_FALLBACK`.

When the primary endpoint of a purpose is unreachable after its retries, the
router walks a **deterministic fallback chain** — the explicit `fallbacks`
mapping in `models.config.json` first, then the automatic same-purpose
cross-tier convention — one attempt per fallback profile. A profile that
resolves no base URL (e.g. a remote profile without `AETHER_BASE_URL`) is
skipped. When every real endpoint fails, the primary's error surfaces
verbatim with the chain summary: the run fails honestly. Set
`AETHER_DISABLE_MODEL_FALLBACK=1` to opt out.

### Use the CLI

```bash
node packages/cli/dist/bin/aether.js --help   # or: npm run aether -- --help

aether run "Build a dark landing page"         # headless run with live event log
aether status                                  # kernel health + ledger chain format + plugins
aether sessions                                # recorded sessions
aether dev inspect <sessionId> [--pretty]       # compiled WH-Ontology graph (JSON)
aether rewind <sessionId> step_02              # time-travel rewind
aether fork <sessionId> step_02 "Use a sky-blue header" [--max-steps 6]
aether sleep                                   # offline sleep consolidation
```

`aether status` prints a `ledger` line with the kernel's live chain verdict —
`v1 · ok · unkeyed` for the default unkeyed sha256 chain, `v2 · ok ·
keyfile` / `v2 · ok · env key` once a keyed (HMAC) chain is provisioned,
`unknown` for an invalid marker, and `FAILED (N errors)` in rose the moment
the append-only ledger stops verifying (a v2 chain whose key material is gone
names `key missing` — restore `<ledger dir>/ledger.key` or
`AETHER_LEDGER_HMAC_KEY`). The studio's `GET /api/health` payload carries the
same report (`ledgerIntegrity`, including `chainFormat`) — both surfaces read
it read-only from the kernel's `health()`.

**Failed-verdict exit semantics**: `aether status` exits **4** when the ledger
verify verdict is FAILED — distinct from exit 3 (workspace run lock held by
another aether process) and exit 1 (command failure) — so automation branches
without scraping stdout. The studio's `/api/health` answers the same verdict
as `ok: false` with a `ledger` detail object (`chainFormat`, `errorCount`,
`errors`) while the HTTP status stays **200**: the studio *process* is alive
(liveness), the verdict lives in the body (the health route returns 503 only
when the runtime cannot bootstrap at all).

**CLI exit codes**: `0` success; `1` command failure — engine run failed,
validation rejected the arguments (same bounds and messages as the studio's
400s), unknown session/node; `3` workspace run lock held by another aether
process (the studio's mutating routes answer the same conflict with 409 and
the identical message); `4` ledger chain verify verdict FAILED (the studio
twin: health `ok:false`).

`aether fork` honors `--max-steps` (bounds the re-run's router budget) and
labels the parent session `forked`; `aether rewind` labels it `reverted` —
session status, provenance node status and the workspace tree always agree.

`aether sleep` runs governed self-evolution: failure clusters become versioned
**candidates** in the ledger registry; world-sim's deterministic evaluator
replays them before anything durable is written, and the report lists every
`promoted` / `rejected` / `reverted` candidate with its reason and the active
mechanism versions.

The CLI operates on `$AETHER_WORKSPACE` or the current directory by default
(`--workspace <dir>` overrides, accepted before or after the subcommand). All
runtime state lives in `<workspace>/.aether/`: `ledger.db`, `snapshots.git`,
`AGENTS.md`, `skills/`. The studio defaults its workspace to `<repo>/workspace`
(override with `AETHER_WORKSPACE`).

### Ledger chain security: keyed (v2) chains and key provisioning

The ledger's tamper-evidence comes in two chain formats (a per-chain marker in
`ledger_metadata`): `v1` — unkeyed sha256 (the default, detects any in-database
rewrite, but a tamperer with direct DB write access who also repairs the
`sqlite_sequence` anchor could rebuild a consistent chain) — and `v2` —
HMAC-SHA256 over a length-prefixed canonical form, where the key never lives
in the database, so rewriting events AND repairing the sequence anchor still
fails verification without the secret.

Provisioning a keyed ledger (the kernel's existing API; no CLI command
writes key material): either put the raw secret in `AETHER_LEDGER_HMAC_KEY`,
or create `<ledger dir>/ledger.key` (0600) next to `ledger.db` BEFORE the
ledger's first event — a fresh ledger adopts keyed mode at genesis. Key
material is never read or echoed by any operator surface; `aether status`
only reports its EXISTENCE (`keyfile` / `env key` / `key missing`).

**Known residual — v1 → v2 migration**: the kernel refuses, by design, to
enable keyed mode on a ledger that already carries v1 rows (re-hashing
existing history under a fresh key is indistinguishable from a full-chain
rewrite by an attacker). There is no public kernel API to re-key an existing
v1 ledger, so no CLI/studio surface can offer a migration command today. The
kernel API such a command would need: an explicit, operator-invoked
`SqliteLedger.rekey(hmacKey)` that (a) verifies the v1 chain first, (b)
re-hashes every chain entry under the new key in ONE transaction, (c) stamps
the v2 format marker atomically, (d) refuses on any verify failure — and, for
key rotation on already-v2 ledgers, the same primitive accepting the CURRENT
key. Until that exists: verify v1 ledgers unkeyed, or start a fresh keyed
ledger (a new workspace) and treat the old one as read-only evidence.

## Packaging a distribution

```
node scripts/package.mjs ../aether-dist.zip
```

Builds a clean, **reproducible** distribution zip of the repository and
self-verifies it: repo files sit at the **zip root** (no wrapping
`aether-v3/` folder), `package.json` is top-level, and no `node_modules/`,
`dist/`, `.next/`, `.aether/`, `db/`, workspace contents or `*.tsbuildinfo`
files are included — the script fails loudly if any of those invariants is
violated. Reproducibility is checked from inside: before writing anything the
script builds the whole archive a second time from an independent walk and
compares it byte-for-byte, refusing to emit a non-reproducible zip; running
the script twice and comparing sha256 digests verifies it end to end. The
studio's `tsconfig.json` keeps `"incremental": false`, so builds never
regenerate `tsconfig.tsbuildinfo` into the tree.

## Preview policy (hidden build artifacts)

`/api/workspace/tree` hides generated build output (`dist/`, `.next/`,
`node_modules/`, `db/`, `.aether/`, ...) and, by default, `/api/preview`
**refuses those same paths** (403 `{ error: string }`) — what the tree hides,
preview never serves. Set `AETHER_PREVIEW_ALLOW_HIDDEN=1` to restore the old
FILES-tab reachability (fetching built artifacts through the preview route);
reserved areas (`.aether/`, `.git/`) and `node_modules/` stay forbidden even
under the opt-in. The rule list lives in one shared module
(`apps/studio/src/lib/preview-policy.ts`) so the two routes can never drift.

Containment is enforced lexically on the URL segments, after symlink
resolution, and against the same shared list at both stages — so
URL-encoding tricks cannot bypass it: a `%2F` inside one catch-all segment
(`/api/preview/dist%2Fartifact.txt`) decodes to a segment *containing* a
separator, which the lexical check cannot see, but the after-resolution
re-check still refuses it (403, in both flag states); double-encoded
(`%252F`) and unicode dot look-alikes resolve to literal odd filenames and
are contained as 404s; NUL bytes, `.`/`..`, absolute paths, Windows
separators and symlink escapes (plain or into reserved areas) are all
rejected with clean 403s. Every one of these forms is pinned by the studio
smoke suite.

## What the test suites verify

`npm test` builds every workspace, runs the per-package unit suites and the
root end-to-end suite (`test/integration.spec.ts`), which boots the real
kernel + orchestrator + plugins through a scripted loopback chat-completions
server and asserts:

1. A multi-step website task (index.html, styles.css, script.js) executes
   through Router → Workers with world-sim shadow verification, and the
   normal run result carries **no raw tool logs, diffs or provenance blobs**
   (zero-bloat output).
2. `.aether/ledger.db` and `.aether/snapshots.git` recorded every step — with
   **zero extra model tokens** spent on ledger/provenance observability
   (compiling the WH graph twice adds no model calls and is byte-identical).
3. The Developer Mode API surface (`provenance.compile`) builds the
   WH-Ontology JSON-LD graph (IntentEdge → CausalEdges, deterministic symbol
   extraction) lazily, on demand.
4. `rewind` deterministically rolls back the files created after the target
   step on disk (downstream nodes marked `reverted`; re-rewinding reports no
   spurious changes), and rewinding a step created AFTER a rewind never
   resurrects already-reverted files (snapshot/HEAD consistency). `fork`
   re-runs from that exact state with the developer's corrective constraint
   injected into the new session's goal, linked to the parent session and
   origin node, honoring `--max-steps`. Rewound sessions are labeled
   `reverted`, forked parents `forked` — and every mutating effect carries a
   zero-token **argument-to-effect source lineage** (`user_prompt`,
   `workspace_file`, `tool_output`, `external_web`, `memory`) surfaced in
   the WHY channel. The compiled graph carries **typed causal relations**
   (`triggered_by`, `depends_on`, `mutates`, `verifies`, `rolls_back`) on
   every edge. Run-but-failed mutations land as `failed` nodes, never
   `committed`.
5. **Security boundaries**: `..`/absolute/reserved paths, oversized writes,
   non-allow-listed commands, non-loopback URL tokens and symlink escapes are
   all denied with the reason recorded; unknown sessions, node refs,
   prefix refs and cross-session node ids are rejected by provenance and
   fork. **Trust boundaries**: untrusted argument sources (`tool_output`,
   `external_web`) driving high-impact effects are recorded as
   trust-boundary crossings in the ledger and the WHY channel under the
   default `flag` policy, and denied outright under
   `effect.untrustedSourceAction: "deny"`.
6. The built CLI drives the runtime end-to-end, and the self-evolution loop
   closes: a failing step → `aether sleep` → distilled heuristics appear in
   the NEXT run's worker system prompts.
7. **Governed self-evolution**: candidates are proposed, replay-verified and
   versioned; a compaction-rule candidate without a recorded fixture corpus
   is rejected (unfalsifiable = unpromotable), one with a corpus passes
   deterministic invariants + a regression gate before materializing as
   `.aether/evolution/rules.json`, and a later re-evaluation that regresses
   auto-reverts the mechanism to the last known-good version.
8. **Operator-surface honesty**: `aether status` surfaces the live chain
   format, verify verdict and key provisioning — a tampered ledger exits 4
   and renders `FAILED (N errors)` in rose; a keyed (v2) ledger names its
   provisioning (`keyfile` / `env key` / `key missing`). The studio's
   `/api/health` flips to `ok:false` with a `ledger` detail object on the
   same verdict. The CLI↔studio parity contract (validation bounds and
   messages, unknown-session/node pre-flights, lock 409/exit-3, budget
   renderings) is pinned head-to-head on both surfaces.

`npm run test:studio` additionally boots the real studio (`next dev`) against
a temp workspace and exercises every HTTP route the UI depends on — health
(including the tampered-ledger `ok:false` + `ledger` detail honesty),
sessions, models (with live loopback reachability verdicts), workspace tree,
SSE runs, provenance compilation, rewind, fork, deliverable preview —
including traversal, encoded-path, reserved-area, symlink-escape and
symlink-into-reserved-area attempts (directory and file-shaped links alike),
plus double-URL-encoded (`%252F`, `%252e`), backslash-separator, mid-path
`..%2f` and absolute-path spellings
against `/api/preview`, plus the execution boundaries: single-flight runs
(409 while a run is in flight), pre-flight fork validation (404), the 4 MiB
text-preview cap (413) and the 2,000-entry workspace tree cap.

## Architecture notes

- **The router physically cannot touch files or shell.** Its tool registry
  contains only `plan_task`, `dispatch_worker`, `finalize`. Workers are
  ephemeral: fresh context per subtask (goal + scoped tool schemas + target
  file contents only), torn down on completion or failure.
- **Every mutation is snapshotted before it happens** in a hidden git object
  store (`GIT_DIR=.aether/snapshots.git`, `GIT_WORK_TREE=.`); the user's own
  git history stays untouched. Rewind restores content-addressed states in
  milliseconds.
- **Provenance capture is zero-token.** What/Which/How/Why/When are recorded
  by the runtime into SQLite during normal execution; the WH-Ontology DAG is
  compiled lazily only when Developer Mode is toggled. Natural-language
  `Why` synthesis is optional and routes to the local utility tier. Every
  compiled edge carries a typed causal relation.
- **Self-evolution is governed, not raw.** Failure signal may only reach the
  durable mechanisms (AGENTS.md, skills, compaction rules) through versioned
  candidates that passed world-sim's deterministic replay evaluation; a
  regressing candidate auto-reverts to the last known-good version. The
  immutable kernel is never an evolution target. Episodic ledger state and
  durable mechanisms are strictly separated, so noisy sessions cannot
  corrupt long-term heuristics.
- **Plugins hot-reload.** Drop a `*.plugin.cjs` in `<workspace>/.aether/plugins`
  and the registry reloads it without a kernel restart.
