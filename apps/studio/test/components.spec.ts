/**
 * @aether/studio — component-level DOM checks.
 *
 * Renders the REAL studio components to static markup with
 * `react-dom/server`'s renderToStaticMarkup (React is already a studio
 * dependency — this lane adds ZERO new dependencies) and asserts on the
 * produced DOM text and class names. This covers the rendering contracts the
 * smoke suite could only see through HTTP and the store/format unit tests
 * could not reach at all:
 *
 *  - the DAG's typed-relation micro-badges (dep/ver/rev) derive from the
 *    compiled edges; status dots use the exact Tailwind status classes;
 *    reverted targets render line-through;
 *  - the DiffViewer's +/− stat header counts EVERY line (even the ones its
 *    2,000-line render cap elides) and states the elision explicitly;
 *  - the Inspector renders the node header, the WHAT channel and the
 *    time-travel footer, with REWIND disabled on the last node and the
 *    placeholder when no node is selected.
 *
 * Store-driven components (LeftRail/DevDrawer) read the zustand singleton,
 * whose SERVER snapshot is pinned to the store's INITIAL state under static
 * rendering — they are covered by the smoke suite's live HTTP probes instead.
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { WHEdge, WHGraph, WHNode } from "@aether/plugin-sdk";
import { DiffViewer } from "@/components/studio/diff-viewer";
import { Inspector } from "@/components/studio/inspector";
import { ProvenanceDag } from "@/components/studio/dag";
import { CenterPane, FileLoadError } from "@/components/studio/center-pane";
import { GraphBody } from "@/components/studio/dev-drawer";
import { LeftRail, RailError } from "@/components/studio/left-rail";
import { Header, HealthStatus } from "@/components/studio/header";
import { CommandBarDialog, type CommandAction } from "@/components/studio/command-bar";

/** One minimal node, deferring to WHNode's own optionality. */
function node(overrides: Partial<WHNode> = {}): WHNode {
  return {
    id: "sess_1#step_01",
    label: "step_01",
    status: "committed",
    what: "wrote index.html",
    which: { tool: "file_write", target: "index.html", artifacts: ["index.html"] },
    how: { diff: "", exitCode: 0, symbols: [] },
    why: {},
    when: { began: "2024-01-01T00:00:00Z", completed: "2024-01-01T00:00:01Z" },
    createdAtMs: 0,
    ...overrides,
  };
}

function renderDag(nodes: WHNode[], edges?: WHEdge[], selectedNodeId: string | null = null): string {
  return renderToStaticMarkup(
    React.createElement(ProvenanceDag, {
      nodes,
      edges,
      selectedNodeId,
      onSelect: () => {},
    }),
  );
}

// ---------------------------------------------------------------------------
// DAG: relation badges, status dots, reverted line-through, a11y labels
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Pass-7 craft: tokenized elevation surfaces + explicit empty/error states
// ---------------------------------------------------------------------------

test("the DAG rides the shared surface tokens and the 2px focus ring", () => {
  const markup = renderDag([node()]);
  assert.ok(markup.includes("bg-surface-2"), "node cards ride the surface-2 token");
  assert.ok(
    markup.includes("hover:bg-surface-hover"),
    "the hover step rides the surface-hover token",
  );
  assert.ok(
    !markup.includes("#18181B") && !markup.includes("#111113") && !markup.includes("#141416") && !markup.includes("#27272A"),
    "no ad-hoc surface hexes leak into the DAG markup",
  );
  const selected = renderDag([node()], undefined, "sess_1#step_01");
  assert.ok(selected.includes("bg-surface-3"), "the selected node rides the surface-3 token");
  assert.ok(
    markup.includes("focus-visible:ring-2"),
    "the DAG node button carries the 2px focus-visible ring",
  );
});

test("every center-pane panel states its empty state explicitly (no silent blanks)", () => {
  // Initial store state: empty log, no preview file, no selected file.
  const markup = renderToStaticMarkup(React.createElement(CenterPane));
  assert.ok(markup.includes("idle · no events yet"), "the execution stream's empty state");
  assert.ok(markup.includes("No deliverable yet"), "the preview tab's empty state");
});

test("the FILES-tab load error renders in destructive foreground with a retry", () => {
  const markup = renderToStaticMarkup(
    React.createElement(FileLoadError, {
      error: "file too large to preview: huge.txt (5,242,880 bytes)",
      onRetry: () => {},
    }),
  );
  assert.ok(markup.includes("file too large to preview"), "the actual error renders");
  assert.ok(markup.includes("text-rose-400"), "the error renders in destructive foreground");
  const retry = markup.split("<button").find((chunk) => chunk.includes(">retry</button>"));
  assert.ok(retry, "the FILES error carries a retry affordance");
  assert.ok(retry?.includes("focus-visible:ring-2"), "the retry button carries the 2px ring");
});

test("the left rail states empty and error explicitly with retry affordances", () => {
  // Initial store state: no sessions, empty tree, unresolved models.
  const empty = renderToStaticMarkup(React.createElement(LeftRail));
  assert.ok(
    empty.includes("No sessions yet — run a goal or"),
    "the sessions empty state names the way forward",
  );
  assert.ok(empty.includes("Workspace is empty — runs write deliverables here"), "the tree empty state");
  assert.ok(empty.includes("resolving profiles…"), "the models loading state is text, never a blank");

  const failed = renderToStaticMarkup(
    React.createElement(RailError, { label: "sessions endpoint returned HTTP 500", onRetry: () => {} }),
  );
  assert.ok(
    failed.includes("refresh failed · sessions endpoint returned HTTP 500"),
    "the rail error states the failure",
  );
  const retry = failed.split("<button").find((chunk) => chunk.includes(">retry</button>"));
  assert.ok(retry, "the rail error carries a retry affordance");
  assert.ok(retry?.includes("focus-visible:ring-2"), "the retry button carries the 2px ring");
  assert.ok(
    failed.includes("text-rose-400/90"),
    "the error row stays destructive-foreground (the retry button stays zinc)",
  );
});

test("the dev drawer's graph pane states empty, loading and failure explicitly", () => {
  const empty = renderToStaticMarkup(
    React.createElement(GraphBody, {
      nodes: [],
      edges: undefined,
      selectedNodeId: null,
      loading: false,
      error: null,
      onRetry: null,
      onSelect: () => {},
    }),
  );
  assert.ok(empty.includes("No provenance — run a task first"), "the empty state renders");

  const loading = renderToStaticMarkup(
    React.createElement(GraphBody, {
      nodes: [],
      edges: undefined,
      selectedNodeId: null,
      loading: true,
      error: null,
      onRetry: null,
      onSelect: () => {},
    }),
  );
  assert.ok(loading.includes("compiling graph…"), "the loading state is text, never a bare spinner");

  const failed = renderToStaticMarkup(
    React.createElement(GraphBody, {
      nodes: [],
      edges: undefined,
      selectedNodeId: null,
      loading: false,
      error: "provenance endpoint returned HTTP 500",
      onRetry: () => {},
      onSelect: () => {},
    }),
  );
  assert.ok(failed.includes("provenance compile failed"), "the failure is stated in words");
  assert.ok(failed.includes("provenance endpoint returned HTTP 500"), "the actual error text renders");
  assert.ok(failed.includes("text-rose-400"), "the failure renders in destructive foreground");
  const retry = failed.split("<button").find((chunk) => chunk.includes(">retry</button>"));
  assert.ok(retry, "the drawer error carries a retry affordance");
  assert.ok(retry?.includes("focus-visible:ring-2"), "the retry button carries the 2px ring");

  // A failure with no session selected renders the error WITHOUT a retry
  // button (there is nothing to retry) — never a silent blank.
  const noSession = renderToStaticMarkup(
    React.createElement(GraphBody, {
      nodes: [],
      edges: undefined,
      selectedNodeId: null,
      loading: false,
      error: "provenance endpoint returned HTTP 500",
      onRetry: null,
      onSelect: () => {},
    }),
  );
  assert.ok(noSession.includes("provenance compile failed"), "the error still renders");
  assert.ok(!noSession.includes("<button"), "no retry button without a retryable session");
});

test("the command dialog rides the surface-2 token (no ad-hoc dialog hexes)", () => {
  const markup = renderToStaticMarkup(
    React.createElement(CommandBarDialog, { actions: COMMAND_ACTIONS, close: () => {} }),
  );
  assert.ok(markup.includes("bg-surface-2"), "the dialog surface rides the shared token");
  assert.ok(!markup.includes("#111113"), "no ad-hoc card hex in the dialog markup");
});

test("the DAG derives dep/ver/rev micro-badges from the compiled edges", () => {
  const nodes = [
    node({ id: "s#a" }),
    node({ id: "s#b" }),
    node({ id: "s#c" }),
  ];
  const edges: WHEdge[] = [
    { type: "CausalEdge", from: "s#a", to: "s#b", relation: "depends_on" },
    { type: "CausalEdge", from: "s#a", to: "s#b", relation: "verifies" },
    { type: "CausalEdge", from: "s#c", to: "s#a", relation: "rolls_back" },
  ];
  const markup = renderDag(nodes, edges);
  assert.ok(markup.includes(">dep<"), "depends_on renders the dep badge");
  assert.ok(markup.includes(">ver<"), "verifies renders the ver badge");
  assert.ok(markup.includes(">rev<"), "rolls_back renders the rev badge");
  // A node with NO incoming typed relations renders no badge text at all.
  const bare = renderDag([node()], undefined);
  assert.ok(!bare.includes(">dep<") && !bare.includes(">ver<") && !bare.includes(">rev<"));
});

test("the DAG maps node statuses to the exact status dot classes", () => {
  const markup = renderDag([
    node({ id: "s#1", status: "committed" }),
    node({ id: "s#2", status: "simulated" }),
    node({ id: "s#3", status: "reverted" }),
    node({ id: "s#4", status: "failed" }),
    // A status outside the compiled vocabulary (defensive): the DAG must
    // still render, in zinc — never crash on a malformed graph node.
    node({ id: "s#5", status: "pending" as WHNode["status"] }),
  ]);
  assert.ok(markup.includes("bg-emerald-500"), "committed dot");
  assert.ok(markup.includes("bg-amber-500"), "simulated dot");
  assert.ok(markup.includes("bg-rose-500"), "reverted/failed dot");
  assert.ok(markup.includes("bg-zinc-500"), "unknown-status dot (defensive default)");
});

test("the DAG strikes through the reverted node's target and labels nodes for a11y", () => {
  const reverted = node({ id: "s#r", status: "reverted", label: "step_02" });
  const markup = renderDag([reverted]);
  assert.ok(markup.includes("line-through"), "the reverted target is struck through");
  assert.ok(
    markup.includes('aria-label="Inspect step_02: wrote index.html"'),
    "each node button carries an inspect label",
  );
  assert.ok(markup.includes(">exit 0<"), "the exit code renders");
  assert.ok(markup.includes(">step_02<"), "the step label renders");
});

test("the DAG renders the trigger-error recovery glyph from the WHY channel", () => {
  const retried = node({ id: "s#r2", why: { triggerErrorId: "err_01" } });
  const markup = renderDag([retried]);
  assert.ok(markup.includes("recovery: retried after err_01"), "the recovery title renders");
  assert.ok(markup.includes("↻"), "the recovery glyph renders");
});

// ---------------------------------------------------------------------------
// DiffViewer: full-count stat header + bounded rendering with explicit elision
// ---------------------------------------------------------------------------

test("the DiffViewer counts +/− for EVERY line, including elided ones", () => {
  const lines: string[] = [];
  for (let i = 0; i < 2500; i += 1) lines.push("+added");
  for (let i = 0; i < 1300; i += 1) lines.push("-removed");
  const markup = renderToStaticMarkup(React.createElement(DiffViewer, { diff: lines.join("\n") }));
  // The stat header counts all 2500 additions and 1300 deletions even though
  // only 2000 lines become DOM nodes.
  assert.ok(markup.includes(">+2500</span>"), `additions counted: ${markup.slice(0, 200)}`);
  assert.ok(markup.includes(">−1300</span>"), "deletions counted");
  // The render cap elides the rest — explicitly, with the totals.
  assert.ok(markup.includes("1,800 more lines not rendered"), "the elision row states what was dropped");
  assert.ok(markup.includes("3,800 total"), "the elision row states the true total");
  // Exactly the first 2000 lines render: 2000 "+added" DOM rows, zero of the
  // 1300 "-removed" rows (they sit past the cap in this fixture).
  assert.equal(markup.split("+added").length - 1, 2000, "exactly 2000 line rows render");
  assert.equal(markup.split("-removed").length - 1, 0, "the elided deletion rows never render");
});

test("the DiffViewer renders the file header, hunk headers and the empty-diff baseline", () => {
  const diff = [
    "diff --git a/index.html b/index.html",
    "@@ -1,1 +1,2 @@",
    "+<h1>aether</h1>",
    "-<h1>old</h1>",
  ].join("\n");
  const markup = renderToStaticMarkup(React.createElement(DiffViewer, { diff }));
  assert.ok(markup.includes("a/index.html b/index.html"), "the file header renders");
  assert.ok(markup.includes("+1"), "one addition counted");
  assert.ok(markup.includes("−1"), "one deletion counted");
  assert.ok(markup.includes("text-sky-400/70"), "hunk headers carry the sky tone");

  // An empty diff is a valid state: zero counts, the generic header, no
  // elision row (nothing to elide).
  const empty = renderToStaticMarkup(React.createElement(DiffViewer, { diff: "" }));
  assert.ok(empty.includes("unified diff"), "no file header falls back to 'unified diff'");
  assert.ok(empty.includes("+0"), "zero additions counted");
  assert.ok(empty.includes("−0"), "zero deletions counted");
  assert.ok(!empty.includes("more lines not rendered"), "nothing is elided for an empty diff");
});

// ---------------------------------------------------------------------------
// Inspector: node header, WHAT channel, time-travel footer
// ---------------------------------------------------------------------------

function graphOf(nodes: WHNode[], edges: WHEdge[] = []): WHGraph {
  return {
    "@context": {},
    "@type": "WHOntologyGraph",
    sessionId: "sess_1",
    goal: "build a landing page",
    nodes,
    edges,
  } as WHGraph;
}

test("the Inspector renders the node header, WHAT channel and the footer actions", () => {
  const selected = node({ label: "step_03", status: "committed" });
  const markup = renderToStaticMarkup(
    React.createElement(Inspector, { graph: graphOf([selected]), node: selected }),
  );
  assert.ok(markup.includes(">step_03</span>"), "the node label renders");
  assert.ok(markup.includes("text-emerald-400"), "the committed status renders emerald");
  assert.ok(markup.includes("wrote index.html"), "the WHAT line renders");
  assert.ok(markup.includes("role=\"tablist\""), "the WH channel tabs render");
  assert.ok(markup.includes("REWIND TO HERE"), "the rewind action renders");
  assert.ok(markup.includes("FORK WITH OVERRIDE"), "the fork action renders");
});

test("the Inspector disables REWIND on the last node and keeps it live earlier", () => {
  const last = node({ id: "s#step_02", label: "step_02" });
  const first = node({ id: "s#step_01", label: "step_01" });
  const graph = graphOf([first, last]);
  const lastMarkup = renderToStaticMarkup(
    React.createElement(Inspector, { graph, node: last }),
  );
  assert.ok(
    lastMarkup.includes('title="The last step has nothing after it to rewind"'),
    "the last node explains why rewind is disabled",
  );
  assert.ok(/disabled/.test(lastMarkup), "the last node's rewind button is disabled");
  const firstMarkup = renderToStaticMarkup(
    React.createElement(Inspector, { graph, node: first }),
  );
  assert.ok(!firstMarkup.includes("The last step has nothing after it to rewind"));
  assert.ok(!/REWIND TO HERE[\s\S]{0,200}?disabled/.test(firstMarkup), "an earlier node rewinds");
});

test("the Inspector renders its placeholder when no node is selected", () => {
  const markup = renderToStaticMarkup(
    React.createElement(Inspector, { graph: graphOf([]), node: undefined }),
  );
  assert.ok(
    markup.includes("Select a step in the DAG to inspect it"),
    "the empty-state placeholder renders",
  );
});

// ---------------------------------------------------------------------------
// Operator-clarity craft: keyboard focus visibility + health state in words
// ---------------------------------------------------------------------------

test("every tab-like control in the center pane carries a visible focus ring class", () => {
  // Keyboard operators must SEE where focus is: text-color-only focus states
  // are invisible against the zinc-600/700 palette. The PREVIEW/FILES tabs
  // and the EXECUTION stream toggle need a focus-visible ring like the DAG
  // nodes already have — 2px full-opacity sky, visible against zinc-900.
  const markup = renderToStaticMarkup(React.createElement(CenterPane));
  const ringedButtons = markup.split("<button").filter((chunk) => chunk.includes("focus-visible:ring-2"));
  assert.ok(
    ringedButtons.length >= 3,
    `expected the stream toggle + both tab buttons focus-ringed, found ${ringedButtons.length}`,
  );
  assert.ok(markup.includes(">PREVIEW<") && markup.includes(">FILES<"), "both tabs render");
  assert.ok(markup.includes("EXECUTION"), "the stream toggle renders");
  assert.ok(
    markup.includes('aria-label="Task goal"'),
    "the goal textarea keeps its accessible label",
  );
});

test("the Inspector's WH channel tabs carry a visible focus ring class", () => {
  const selected = node();
  const markup = renderToStaticMarkup(
    React.createElement(Inspector, { graph: graphOf([selected]), node: selected }),
  );
  const tabs = markup.split("<button").filter((chunk) => chunk.includes('role="tab"'));
  assert.equal(tabs.length, 4, "WHAT/WHICH/HOW/WHY tabs render");
  assert.ok(
    tabs.every((chunk) => chunk.includes("focus-visible:ring-2")),
    "every WH tab carries the 2px focus-visible ring",
  );
});

test("the header states an unhealthy runtime in WORDS and carries the server message", () => {
  // Healthy/loading: silent (a dot only) — zero clutter.
  const loading = renderToStaticMarkup(
    React.createElement(HealthStatus, { health: "loading", healthError: null }),
  );
  assert.ok(!loading.includes("unhealthy"), "the loading state stays silent");
  assert.ok(loading.includes('aria-label="runtime health: loading"'), "the dot's label states loading");
  assert.ok(loading.includes("bg-zinc-500"), "the loading dot is zinc");

  // ok: emerald, silent.
  const ok = renderToStaticMarkup(React.createElement(HealthStatus, { health: "ok", healthError: null }));
  assert.ok(ok.includes("bg-emerald-500"), "the healthy dot is emerald");
  assert.ok(!ok.includes("unhealthy"), "the healthy state stays silent");

  // Error: the ACTUAL server message surfaces (title + aria), and the state
  // is said in words next to the dot — a 1.5px dot alone cannot tell an
  // operator WHAT is wrong.
  const unhealthy = renderToStaticMarkup(
    React.createElement(HealthStatus, {
      health: "error",
      healthError: "ledger verification failed (2 errors · chain v1)",
    }),
  );
  assert.ok(unhealthy.includes(">unhealthy<"), "the unhealthy word renders");
  assert.ok(
    unhealthy.includes('title="ledger verification failed (2 errors · chain v1)"'),
    "the title carries the actual server message",
  );
  assert.ok(
    unhealthy.includes("runtime health: error — ledger verification failed (2 errors · chain v1)"),
    "the aria-label carries the message for screen readers",
  );
  assert.ok(unhealthy.includes("bg-rose-500"), "the dot turns rose");

  // The server-rendered Header (initial store state = loading) mounts the
  // same indicator.
  const headerMarkup = renderToStaticMarkup(React.createElement(Header));
  assert.ok(
    headerMarkup.includes('aria-label="runtime health: loading"'),
    "the header carries the health indicator",
  );
  assert.ok(headerMarkup.includes("DEV PROVENANCE"), "the drawer toggle keeps its label");
});

const COMMAND_ACTIONS: CommandAction[] = [
  { id: "run", label: "Run task…", hint: "focus prompt · ⌘↩", run: () => {} },
  { id: "dev", label: "Toggle developer mode", hint: "provenance drawer · ⌘\\", run: () => {} },
  { id: "rewind", label: "Rewind / fork a step…", hint: "time-travel drawer", run: () => {} },
];

test("the command bar dialog's option buttons carry a visible focus ring and labels", () => {
  // The dialog is props-driven (actions + close) so its presentation pins
  // statically: keyboard focus must be VISIBLE on every option, the filter
  // input keeps its accessible label, and the listbox roles stay correct.
  const markup = renderToStaticMarkup(
    React.createElement(CommandBarDialog, { actions: COMMAND_ACTIONS, close: () => {} }),
  );
  assert.ok(markup.includes('role="dialog"'), "the dialog renders");
  assert.ok(markup.includes('aria-label="Command bar"'), "the dialog is labeled");
  assert.ok(markup.includes('aria-label="Command filter"'), "the filter input keeps its label");
  const options = markup.split("<button").filter((chunk) => chunk.includes('role="option"'));
  assert.equal(options.length, 3, "every action renders as one option");
  assert.ok(
    options.every((chunk) => chunk.includes("focus-visible:ring-2")),
    "every command option carries the 2px focus-visible ring",
  );
  assert.ok(markup.includes("3/3"), "the footer count renders");
  assert.ok(
    markup.includes("tabular-nums"),
    "the footer count renders with tabular numerals",
  );
  // Store-driven mount: the wrapper stays null while closed (fresh state per
  // open is the remount contract, not a leak).
  const closed = renderToStaticMarkup(React.createElement(Header));
  assert.ok(!closed.includes("Command bar"), "sanity: the command dialog is a separate component");
});
