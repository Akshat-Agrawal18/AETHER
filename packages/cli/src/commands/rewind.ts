/**
 * `aether rewind <sessionId> <nodeRef>` — restore the workspace to the state
 * at a provenance node and revert every step after it.
 */

import { runUnderWorkspaceLock } from "../lock";
import { color, shortSha } from "../output";
import { withRuntime } from "../runtime";
import { validateNodeRef, validateSessionId } from "../validate";

export interface RewindOptions {
  workspace: string;
  sessionId: string;
  nodeRef: string;
}

export async function runRewind(options: RewindOptions): Promise<number> {
  // Studio parity: the rewind route rejects empty/oversized sessionIds and
  // nodeRefs with a 400 before the engine is involved; the CLI enforces the
  // exact same bounds before the lock is taken and the runtime boots.
  const violation = validateSessionId(options.sessionId) ?? validateNodeRef(options.nodeRef);
  if (violation) {
    process.stderr.write(`${color("rose", "error")} · ${violation}\n`);
    return 1;
  }
  // The rewind restores the workspace and reverts ledger nodes — a mutating
  // operation that holds the cross-process run lock for its whole critical
  // section, exactly like POST /api/provenance/:id/rewind does.
  return runUnderWorkspaceLock(options.workspace, () =>
    withRuntime(options.workspace, undefined, async (runtime) => {
      // Pre-flight identical to the studio rewind route: an unknown session is
      // reported as such, never as a misleading "rewind target not found".
      if (!runtime.ledger.getSession(options.sessionId)) {
        process.stderr.write(`${color("rose", "error")} · unknown session: ${options.sessionId}\n`);
        return 1;
      }
      const result = await runtime.provenance.rewind(options.sessionId, options.nodeRef);
      process.stdout.write(`${color("emerald", "rewound")}  ${result.nodeId}\n`);
      process.stdout.write(
        `${color("zinc", "restored".padEnd(9))}  ${shortSha(result.restoredToSha)}\n`,
      );
      process.stdout.write(
        `${color("zinc", "removed".padEnd(9))}  ${
          result.removedFiles.length > 0 ? result.removedFiles.join(", ") : "none"
        }\n`,
      );
      process.stdout.write(
        `${color("zinc", "reverted".padEnd(9))}  ${
          result.revertedNodes.length > 0 ? result.revertedNodes.join(", ") : "none"
        }\n`,
      );
      process.stdout.write(
        `${color("zinc", "elapsed".padEnd(9))}  ${result.elapsedMs}ms\n`,
      );
      return 0;
    }),
  );
}
