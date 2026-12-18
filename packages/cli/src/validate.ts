/**
 * AETHER CLI — argument validation, kept byte-symmetric with the studio's
 * HTTP routes.
 *
 * The studio validates every request body with zod before the runtime is
 * touched (goal/sessionId/nodeRef/overridePrompt length bounds, maxSteps
 * 1..1000). The CLI enforces the EXACT same bounds with the EXACT same
 * message phrasing so `aether fork` and `POST /api/provenance/:id/fork`
 * reject a malformed invocation identically — same words, same semantics,
 * different transport. Validation runs BEFORE the runtime boots, so a
 * rejected argument never opens the ledger, spawns a watcher or creates a
 * session.
 *
 * Bounds (mirrored from apps/studio/src/app/api/run/route.ts):
 *   goal          1..4000 chars   nodeRef        1..200 chars
 *   sessionId     1..64 chars     overridePrompt 1..4000 chars
 *   maxSteps      integer 1..1000
 */

/** Upper bounds — one source of truth for the CLI side of the parity contract. */
export const MAX_GOAL_CHARS = 4_000;
export const MAX_SESSION_ID_CHARS = 64;
export const MAX_NODE_REF_CHARS = 200;
export const MAX_OVERRIDE_CHARS = 4_000;
export const MAX_MAX_STEPS = 1_000;

/**
 * Returns the violation message for a bounded string argument, or null when
 * valid. Message phrasing matches the studio's zod schemas exactly:
 * `<field> must be a non-empty string` / `<field> must be at most N characters`.
 */
function stringViolation(field: string, value: string, max: number): string | null {
  if (value.length === 0) return `${field} must be a non-empty string`;
  if (value.length > max) return `${field} must be at most ${max} characters`;
  return null;
}

/** `goal` bounds (POST /api/run parity). */
export function validateGoal(goal: string): string | null {
  return stringViolation("goal", goal, MAX_GOAL_CHARS);
}

/** `sessionId` bounds (URL-param parity: 1..64 characters). */
export function validateSessionId(sessionId: string): string | null {
  return stringViolation("sessionId", sessionId, MAX_SESSION_ID_CHARS);
}

/** `nodeRef` bounds (rewind + fork route parity: 1..200 characters). */
export function validateNodeRef(nodeRef: string): string | null {
  return stringViolation("nodeRef", nodeRef, MAX_NODE_REF_CHARS);
}

/** `overridePrompt` bounds (fork route parity: 1..4000 characters). */
export function validateOverridePrompt(overridePrompt: string): string | null {
  return stringViolation("overridePrompt", overridePrompt, MAX_OVERRIDE_CHARS);
}

/**
 * `maxSteps` bounds (run + fork route parity): a positive integer <= 1000.
 * Messages match the studio's zod text exactly.
 */
export function validateMaxSteps(maxSteps: number): string | null {
  if (!Number.isInteger(maxSteps)) return "maxSteps must be an integer";
  if (maxSteps < 1) return "maxSteps must be >= 1";
  if (maxSteps > MAX_MAX_STEPS) return `maxSteps must be <= ${MAX_MAX_STEPS}`;
  return null;
}
