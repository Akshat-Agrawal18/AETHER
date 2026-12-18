/**
 * `aether dev inspect <sessionId>` — compile and print the WH-Ontology graph of
 * a session. `--enrich local` adds the zero-observability narrative via the
 * local utility tier; `--pretty` indents the JSON.
 */

import { color } from "../output";
import { withRuntime } from "../runtime";
import { validateSessionId } from "../validate";

export interface InspectOptions {
  workspace: string;
  sessionId: string;
  enrich?: "off" | "local";
  pretty?: boolean;
}

export async function runInspect(options: InspectOptions): Promise<number> {
  // Studio parity: GET /api/provenance/:id rejects malformed session ids
  // before compiling anything; the CLI does the same before the runtime boots.
  const violation = validateSessionId(options.sessionId);
  if (violation) {
    process.stderr.write(`${color("rose", "error")} · ${violation}\n`);
    return 1;
  }
  return withRuntime(options.workspace, undefined, async (runtime) => {
    if (!runtime.ledger.getSession(options.sessionId)) {
      process.stderr.write(
        `${color("rose", "error")} · unknown session: ${options.sessionId}\n`,
      );
      return 1;
    }
    const graph = await runtime.provenance.compile(options.sessionId, {
      enrichment: options.enrich === "local" ? "local" : "off",
    });
    process.stdout.write(`${JSON.stringify(graph, null, options.pretty ? 2 : undefined)}\n`);
    return 0;
  });
}
