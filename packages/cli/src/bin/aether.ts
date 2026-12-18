#!/usr/bin/env node
/**
 * aether — AETHER runtime command line client.
 *
 * Layer 4 entry point. Every command boots the runtime for its workspace
 * (per-command `--workspace`, global `aether --workspace <dir>`, else
 * AETHER_WORKSPACE, else the current directory) and resolves to a
 * zero/non-zero exit code. Pure typographic output: no logos, no art — mono
 * columnar text with truecolor accents.
 */

import { Command } from "commander";
import { runRun } from "../commands/run";
import { runSleep } from "../commands/sleep";
import { runSessions } from "../commands/sessions";
import { runInspect } from "../commands/inspect";
import { runRewind } from "../commands/rewind";
import { runFork } from "../commands/fork";
import { runStatus, LEDGER_FAILED_HELP_NOTE } from "../commands/status";
import { LOCK_HELP_NOTE } from "../lock";
import { MAX_MAX_STEPS } from "../validate";

export const CLI_NAME = "aether";
/** Printed verbatim by `aether --version`. */
export const CLI_VERSION_OUTPUT = `${CLI_NAME} 0.1.0 // AETHER RUNTIME`;

const WORKSPACE_FLAG = "--workspace <dir>";
const WORKSPACE_DESCRIPTION = "workspace root (defaults to AETHER_WORKSPACE or the current directory)";

/**
 * `--max-steps` parsing with the studio's exact bounds: a positive integer
 * between 1 and 1000. Fractional and scientific forms (`3.5`, `1e3`) are
 * rejected instead of being silently floored by `parseInt`, and the ceiling
 * mirrors POST /api/run's zod schema so `--max-steps 100000` fails here the
 * same way a studio client would.
 */
function parseStepCount(value: string): number {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`invalid --max-steps value: ${value} (maxSteps must be an integer)`);
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (parsed < 1) {
    throw new Error(`invalid --max-steps value: ${value} (maxSteps must be >= 1)`);
  }
  if (parsed > MAX_MAX_STEPS) {
    throw new Error(`invalid --max-steps value: ${value} (maxSteps must be <= ${MAX_MAX_STEPS})`);
  }
  return parsed;
}

/**
 * Builds the full commander program (exported for tests — never runs argv
 * here). `--workspace` is accepted BOTH globally (`aether --workspace X
 * run ...`) and per command (`aether run ... --workspace X`), so the natural
 * spellings both work.
 */
export function createProgram(): Command {
  const program = new Command();
  program
    .name(CLI_NAME)
    .version(CLI_VERSION_OUTPUT)
    .description("AETHER runtime — standalone, self-evolving agent runtime")
    .option(WORKSPACE_FLAG, WORKSPACE_DESCRIPTION);

  // `--workspace` may be captured by the root program (before OR after the
  // subcommand name) or by the subcommand's own parser — accept both.
  const workspaceOf = (options: { workspace?: string }): string =>
    options.workspace ??
    program.opts<{ workspace?: string }>().workspace ??
    process.env.AETHER_WORKSPACE ??
    process.cwd();

  program
    .command("run <goal>")
    .description(`run a goal through the router-and-worker engine (${LOCK_HELP_NOTE})`)
    .option(WORKSPACE_FLAG, WORKSPACE_DESCRIPTION)
    .option("--max-steps <n>", "maximum number of router steps", parseStepCount)
    .option("--disable-worldsim", "disable world-sim shadow verification", false)
    .option("--json", "print the run result as JSON instead of the event log", false)
    .action(
      async (
        goal: string,
        options: { workspace?: string; maxSteps?: number; disableWorldSim: boolean; json: boolean },
      ) => {
        process.exitCode = await runRun({
          workspace: workspaceOf(options),
          goal,
          maxSteps: options.maxSteps,
          disableWorldSim: options.disableWorldSim,
          json: options.json,
        });
      },
    );

  program
    .command("sleep")
    .description(`run offline sleep consolidation (skills + AGENTS.md) (${LOCK_HELP_NOTE})`)
    .option(WORKSPACE_FLAG, WORKSPACE_DESCRIPTION)
    .action(async (options: { workspace?: string }) => {
      process.exitCode = await runSleep({ workspace: workspaceOf(options) });
    });

  program
    .command("sessions")
    .description("list recorded sessions")
    .option(WORKSPACE_FLAG, WORKSPACE_DESCRIPTION)
    .action(async (options: { workspace?: string }) => {
      process.exitCode = await runSessions({ workspace: workspaceOf(options) });
    });

  const dev = program
    .command("dev")
    .description("developer tools (provenance inspection)");
  dev
    .command("inspect <sessionId>")
    .description("print the compiled WH-Ontology graph of a session")
    .option(WORKSPACE_FLAG, WORKSPACE_DESCRIPTION)
    .option("--enrich <mode>", "provenance enrichment: off | local", "off")
    .option("--pretty", "indent the JSON output", false)
    .action(
      async (
        sessionId: string,
        options: { workspace?: string; enrich: string; pretty: boolean },
      ) => {
        process.exitCode = await runInspect({
          workspace: workspaceOf(options),
          sessionId,
          enrich: options.enrich === "local" ? "local" : "off",
          pretty: options.pretty,
        });
      },
    );

  program
    .command("rewind <sessionId> <nodeRef>")
    .description(`restore the workspace to the state at a provenance node (${LOCK_HELP_NOTE})`)
    .option(WORKSPACE_FLAG, WORKSPACE_DESCRIPTION)
    .action(async (sessionId: string, nodeRef: string, options: { workspace?: string }) => {
      process.exitCode = await runRewind({ workspace: workspaceOf(options), sessionId, nodeRef });
    });

  program
    .command("fork <sessionId> <nodeRef> <overridePrompt>")
    .description(`time-travel fork: rewind to a node, inject a constraint, re-run (${LOCK_HELP_NOTE})`)
    .option(WORKSPACE_FLAG, WORKSPACE_DESCRIPTION)
    .option("--max-steps <n>", "maximum number of router steps", parseStepCount)
    .action(
      async (
        sessionId: string,
        nodeRef: string,
        overridePrompt: string,
        options: { workspace?: string; maxSteps?: number },
      ) => {
        process.exitCode = await runFork({
          workspace: workspaceOf(options),
          sessionId,
          nodeRef,
          overridePrompt,
          maxSteps: options.maxSteps,
        });
      },
    );

  program
    .command("status")
    .description(
      `show runtime health: workspace, ledger (chain format + verify verdict + key provisioning), sessions, snapshot, plugins (${LEDGER_FAILED_HELP_NOTE})`,
    )
    .option(WORKSPACE_FLAG, WORKSPACE_DESCRIPTION)
    .action(async (options: { workspace?: string }) => {
      process.exitCode = await runStatus({ workspace: workspaceOf(options) });
    });

  return program;
}

/** Parses argv (full [node, script, ...args]) and runs the matched command. */
export async function main(argv: string[]): Promise<void> {
  const program = createProgram();
  await program.parseAsync(argv);
}

if (typeof require !== "undefined" && require.main === module) {
  main(process.argv).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`error · ${message}\n`);
    process.exitCode = 1;
  });
}
