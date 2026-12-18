/**
 * `aether sessions` — columnar table of every recorded session.
 */

import { color, fmtTokens, toneForStatus, truncate } from "../output";
import { withRuntime } from "../runtime";

export interface SessionsOptions {
  workspace: string;
}

const GOAL_WIDTH = 60;

export async function runSessions(options: SessionsOptions): Promise<number> {
  return withRuntime(options.workspace, undefined, async (runtime) => {
    const sessions = runtime.engine.listSessions();
    if (sessions.length === 0) {
      process.stdout.write(`${color("zinc", "no sessions recorded")}\n`);
      return 0;
    }
    process.stdout.write(
      `${color("zinc", "sessionId".padEnd(14))} ${color("zinc", "status".padEnd(11))} ${color(
        "zinc",
        "steps".padStart(5),
      )} ${color("zinc", "tokens".padStart(10))}  ${color("zinc", "goal")}\n`,
    );
    for (const session of sessions) {
      const status = color(toneForStatus(session.status), session.status.padEnd(11));
      const steps = String(session.stepCount).padStart(5);
      const tokens = fmtTokens(session.tokenTotal).padStart(10);
      const goal = truncate(session.goal, GOAL_WIDTH);
      process.stdout.write(
        `${session.sessionId.padEnd(14)} ${status} ${steps} ${tokens}  ${goal}\n`,
      );
    }
    return 0;
  });
}
