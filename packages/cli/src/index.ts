/**
 * @aether/cli — public library surface.
 *
 * The package.json `main`/`types` point here so `import ... from "@aether/cli"`
 * resolves instead of 404-ing on a non-existent entry. The CLI's real entry
 * point is the `bin` (dist/bin/aether.js); this module re-exports the command
 * entry points and the program builder for programmatic use.
 */

export { CLI_NAME, CLI_VERSION_OUTPUT, createProgram, main } from "./bin/aether";
export { runRun } from "./commands/run";
export { runSleep } from "./commands/sleep";
export { runSessions } from "./commands/sessions";
export { runInspect } from "./commands/inspect";
export { runRewind } from "./commands/rewind";
export { runFork } from "./commands/fork";
export { runStatus, LEDGER_VERIFY_FAILED_EXIT_CODE, LEDGER_FAILED_HELP_NOTE, ledgerKeyProvisioning, renderLedgerLine } from "./commands/status";
export type { LedgerKeyProvisioning } from "./commands/status";
export {
  LOCKED_EXIT_CODE,
  LOCK_CONFLICT_MESSAGE,
  LOCK_HELP_NOTE,
  lockConflictMessage,
  runUnderWorkspaceLock,
  workspaceAetherDir,
} from "./lock";
export { withRuntime } from "./runtime";
