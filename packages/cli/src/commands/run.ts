/**
 * `aether run <goal>` — run a goal through the router-and-worker engine with a
 * live one-line-per-event log, or print the run result as JSON with --json.
 */

import type { EngineEvent, RunResult } from "@aether/plugin-sdk";
import { runUnderWorkspaceLock } from "../lock";
import { color, printEventLine } from "../output";
import { withRuntime } from "../runtime";
import { validateGoal, validateMaxSteps } from "../validate";

export interface RunOptions {
  workspace: string;
  goal: string;
  maxSteps?: number;
  disableWorldSim?: boolean;
  json?: boolean;
}

export async function runRun(options: RunOptions): Promise<number> {
  // Studio parity: POST /api/run rejects empty/oversized goals and out-of-
  // bounds maxSteps with a 400 BEFORE the runtime is involved. The CLI does
  // the same here — the validation runs before the lock is taken and the
  // runtime is booted, so a rejected invocation never opens the ledger.
  const violation =
    validateGoal(options.goal) ??
    (options.maxSteps !== undefined ? validateMaxSteps(options.maxSteps) : null);
  if (violation) {
    process.stderr.write(`${color("rose", "error")} · ${violation}\n`);
    return 1;
  }
  // The lock spans the WHOLE engine operation (runtime bootstrap included):
  // a conflicted invocation never opens the ledger or starts a plugin
  // watcher, and a crashed holder is stolen atomically by the kernel's
  // dead-pid recovery.
  return runUnderWorkspaceLock(options.workspace, () =>
    withRuntime(
      options.workspace,
      { disableWorldSim: options.disableWorldSim },
      async (runtime) => {
        const collected: EngineEvent[] = [];
        const unsubscribe = runtime.events.on((event) => {
          if (options.json) {
            collected.push(event);
            return;
          }
          printEventLine(event);
        });
        let result: RunResult;
        try {
          result = await runtime.engine.run(options.goal, {
            maxSteps: options.maxSteps,
          });
        } finally {
          unsubscribe();
        }
        if (options.json) {
          process.stdout.write(`${JSON.stringify({ result, events: collected }, null, 2)}\n`);
        } else {
          const tone = result.status === "completed" ? "emerald" : "rose";
          process.stdout.write(`${color(tone, `done · ${result.sessionId} · ${result.status}`)}\n`);
        }
        return result.status === "completed" ? 0 : 1;
      },
    ),
  );
}
