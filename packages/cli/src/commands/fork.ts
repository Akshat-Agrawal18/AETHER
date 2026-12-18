/**
 * `aether fork <sessionId> <nodeRef> <overridePrompt>` — time-travel fork:
 * rewind to the provenance node, inject the corrective constraint, re-run with
 * a live event log (same style as `aether run`). `--max-steps` bounds the
 * re-run's router step budget (the engine contract accepts it directly).
 */

import type { RunResult } from "@aether/plugin-sdk";
import { runUnderWorkspaceLock } from "../lock";
import { color, printEventLine } from "../output";
import { withRuntime } from "../runtime";
import { validateMaxSteps, validateNodeRef, validateOverridePrompt, validateSessionId } from "../validate";

export interface ForkOptions {
  workspace: string;
  sessionId: string;
  nodeRef: string;
  overridePrompt: string;
  maxSteps?: number;
}

export async function runFork(options: ForkOptions): Promise<number> {
  // Studio parity: the fork route (and the fork body on /api/run) rejects
  // empty/oversized sessionIds, nodeRefs and overridePrompts, and maxSteps
  // outside 1..1000, with a 400 BEFORE the engine is involved. The CLI
  // enforces the exact same bounds before the lock is taken and the runtime
  // boots.
  const violation =
    validateSessionId(options.sessionId) ??
    validateNodeRef(options.nodeRef) ??
    validateOverridePrompt(options.overridePrompt) ??
    (options.maxSteps !== undefined ? validateMaxSteps(options.maxSteps) : null);
  if (violation) {
    process.stderr.write(`${color("rose", "error")} · ${violation}\n`);
    return 1;
  }
  // The fork mutates the workspace (restore + re-run): it holds the
  // cross-process run lock for the whole operation, exactly like POST
  // /api/provenance/:id/fork does on the studio side.
  return runUnderWorkspaceLock(options.workspace, () =>
    withRuntime(options.workspace, undefined, async (runtime) => {
      // Pre-flight identical to the studio fork route: an unknown session is
      // reported as such, never as "has no provenance nodes" (which would imply
      // the session exists but is empty).
      if (!runtime.ledger.getSession(options.sessionId)) {
        process.stderr.write(`${color("rose", "error")} · unknown session: ${options.sessionId}\n`);
        return 1;
      }
      const unsubscribe = runtime.events.on((event) => printEventLine(event));
      let result: RunResult;
      try {
        result = await runtime.engine.fork(
          options.sessionId,
          options.nodeRef,
          options.overridePrompt,
          options.maxSteps !== undefined ? { maxSteps: options.maxSteps } : undefined,
        );
      } finally {
        unsubscribe();
      }
      const tone = result.status === "completed" ? "emerald" : "rose";
      process.stdout.write(`${color(tone, `done · ${result.sessionId} · ${result.status}`)}\n`);
      return result.status === "completed" ? 0 : 1;
    }),
  );
}
