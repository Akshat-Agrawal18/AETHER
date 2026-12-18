/**
 * AETHER studio — shared workspace visibility policy.
 *
 * ONE list drives BOTH workspace surfaces, so they can never diverge again:
 *
 * - GET /api/workspace/tree SKIPS every directory named here at any depth
 *   (the left rail never lists these);
 * - GET /api/preview/[...path] REFUSES (403) any path that touches them,
 *   lexically AND after symlink resolution — whatever the tree hides, the
 *   preview does not serve.
 *
 * Before this module the two routes kept two separate lists in two files:
 * the tree hid `dist/`, `.next/`, `db/` and `.zscripts/` while the preview
 * still served them (a deliberate FILES-tab affordance that turned into a
 * policy hole the moment workspaces carried anything outside `.aether`).
 *
 * `AETHER_PREVIEW_ALLOW_HIDDEN=1` restores the OLD preview reachability for
 * the hidden-but-unreserved entries (build artifacts, caches, local
 * databases) for operators who want the FILES tab to fetch artifacts; the
 * RESERVED subset below is never served, with or without the flag — those
 * are the kernel's own state, the dependency tree and the VCS data.
 */

/**
 * Directory names hidden from the workspace tree (at ANY depth) and refused
 * by the preview route by default. This ONE array is the single source of
 * truth for both routes.
 */
export const HIDDEN_WORKSPACE_DIRS: readonly string[] = [
  ".aether",
  "node_modules",
  ".git",
  ".next",
  "dist",
  ".zscripts",
  "db",
];

/**
 * Subset of `HIDDEN_WORKSPACE_DIRS` that `/api/preview` refuses even when
 * `AETHER_PREVIEW_ALLOW_HIDDEN=1` opted in to serving hidden artifacts:
 * kernel state (`.aether`), dependencies (`node_modules`) and VCS data
 * (`.git`) never leave the workspace through the preview endpoint.
 */
export const RESERVED_WORKSPACE_DIRS: readonly string[] = [".aether", "node_modules", ".git"];

/**
 * True when `AETHER_PREVIEW_ALLOW_HIDDEN=1` restored the old reachability
 * for hidden-but-unreserved directories (tree visibility is unaffected —
 * the tree always hides the whole list above).
 */
export function previewAllowsHidden(): boolean {
  return process.env.AETHER_PREVIEW_ALLOW_HIDDEN === "1";
}

/**
 * The directory names the preview route refuses right now: the full hidden
 * list by default; the reserved subset when the operator opted in with
 * `AETHER_PREVIEW_ALLOW_HIDDEN=1`.
 */
export function refusedWorkspaceDirs(): readonly string[] {
  return previewAllowsHidden() ? RESERVED_WORKSPACE_DIRS : HIDDEN_WORKSPACE_DIRS;
}
