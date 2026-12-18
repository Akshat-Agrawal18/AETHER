/**
 * `aether sleep` — offline sleep consolidation: distills the ledger into
 * skills, rewrites AGENTS.md, and reports what changed. v2: candidates are
 * regression-gated before promotion; the report shows every evaluation
 * outcome and the active mechanism versions.
 */

import { runUnderWorkspaceLock } from "../lock";
import { color } from "../output";
import { withRuntime } from "../runtime";

export interface SleepOptions {
  workspace: string;
}

const STATUS_TONE: Record<string, "emerald" | "rose" | "amber"> = {
  promoted: "emerald",
  rejected: "rose",
  reverted: "amber",
};

export async function runSleep(options: SleepOptions): Promise<number> {
  // Sleep MUTATES the workspace (writes skills/, rewrites AGENTS.md) — it
  // holds the cross-process run lock like every other mutating command, so a
  // consolidation can never interleave with a concurrent run's effects.
  return runUnderWorkspaceLock(options.workspace, () =>
    withRuntime(options.workspace, undefined, async (runtime) => {
      const result = await runtime.runSleep();
      process.stdout.write(`${color("emerald", "sleep · consolidation complete")}\n`);
      if (result.skillsWritten.length > 0) {
        process.stdout.write(`${color("zinc", "skills")}\n`);
        for (const skill of result.skillsWritten) {
          process.stdout.write(`  ${skill}\n`);
        }
      } else {
        process.stdout.write(`${color("zinc", "skills      none written")}\n`);
      }
      process.stdout.write(`${color("zinc", "agents      ")}${color("sky", result.agentsMdPath)}\n`);
      process.stdout.write(
        `${color("zinc", "heuristics  ")}${color("amber", String(result.heuristics.length))}\n`,
      );
      process.stdout.write(`${color("zinc", "events      ")}${result.consideredEvents} considered\n`);
      if (result.candidates.length > 0) {
        process.stdout.write(`${color("zinc", "candidates")}\n`);
        for (const candidate of result.candidates) {
          const tone = STATUS_TONE[candidate.status] ?? "zinc";
          process.stdout.write(
            `  ${color(tone, candidate.status.padEnd(9))} ${candidate.key} v${candidate.version} · ${candidate.reason}\n`,
          );
        }
      } else {
        process.stdout.write(`${color("zinc", "candidates  none proposed")}\n`);
      }
      if (result.activeVersions.length > 0) {
        const active = result.activeVersions
          .map((entry) => `${entry.key} v${entry.version}`)
          .join(", ");
        process.stdout.write(`${color("zinc", "active      ")}${color("sky", active)}\n`);
      }
      return 0;
    }),
  );
}
