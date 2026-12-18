/**
 * `aether status` — one-glance runtime health: workspace, ledger counters,
 * last snapshot SHA and active plugins.
 *
 * Failed-verdict exit semantics: the ledger line's verdict is not a cosmetic
 * detail — a FAILED chain means the audit trail no longer verifies. `aether
 * status` therefore exits with a DISTINCT non-zero code
 * (`LEDGER_VERIFY_FAILED_EXIT_CODE`, 4) when the verify verdict is FAILED,
 * keeping exit 3 for a held workspace run lock and exit 1 for a genuine
 * command failure — a scripting operator can branch on the three without
 * parsing stdout.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { AETHER_LEDGER_HMAC_KEY_ENV, LEDGER_KEYFILE_NAME } from "@aether/kernel";
import { loadConfig } from "@aether/plugin-sdk";
import { runtimeHealth } from "@aether/runtime";
import { color, shortSha } from "../output";
import { withRuntime } from "../runtime";

export interface StatusOptions {
  workspace: string;
}

/**
 * Exit code when the ledger chain verify verdict is FAILED: distinct from
 * exit 3 (workspace run lock held by another aether process) and exit 1
 * (command failure), so automation can branch without scraping output.
 */
export const LEDGER_VERIFY_FAILED_EXIT_CODE = 4;

/** Help text appended to the status command's description. */
export const LEDGER_FAILED_HELP_NOTE = "exits 4 when the ledger verify verdict is FAILED";

/**
 * The kernel's ledger integrity report as surfaced by `health()` — read-only
 * consumption of an ADDITIVE field: `chainFormat` (v1 unkeyed / v2 keyed
 * HMAC / unknown) tells an operator whether the ledger's tamper-evidence is
 * keyed, and `ok` is the live `verify()` verdict the studio's /api/health
 * payload already spreads. The runtime's structural `KernelHealth` type
 * predates the field, so the dig is defensive — an older runtime simply
 * omits the ledger line instead of failing.
 */
interface LedgerIntegrityDigest {
  ok?: boolean;
  chainFormat?: string;
  errors?: string[];
}

/** How the keyed (v2) chain's HMAC key material is (or would be) provisioned. */
export type LedgerKeyProvisioning = "unkeyed" | "keyfile" | "env key" | "key missing";

/**
 * Read-only, key-material-safe provisioning indicator for the status line.
 * NEVER reads or prints key material — it stats the kernel-managed keyfile's
 * EXISTENCE and checks the env var's PRESENCE only, mirroring the kernel's own
 * resolution order (`hmacKey` option [unused by the CLI] →
 * `AETHER_LEDGER_HMAC_KEY` → `<ledger dir>/ledger.key`).
 *
 * Only meaningful for a boot that succeeded: a v1-with-rows ledger plus present
 * key material makes the kernel refuse construction entirely (re-keying
 * history is indistinguishable from tampering), so `aether status` never gets
 * here in that state. For a v2 ledger with no key material anywhere, the
 * kernel constructs UNKEYED and verification fails closed — "key missing"
 * tells the operator exactly what to restore.
 */
export function ledgerKeyProvisioning(
  workspaceRoot: string,
  chainFormat: string,
): LedgerKeyProvisioning {
  if (chainFormat === "v1") return "unkeyed";
  const envKey = process.env[AETHER_LEDGER_HMAC_KEY_ENV];
  if (typeof envKey === "string" && envKey.length > 0) return "env key";
  try {
    // The keyfile lives in the directory that holds the ledger database —
    // resolve it exactly like the kernel does (loadConfig → ledgerPath).
    const ledgerPath = loadConfig(workspaceRoot).ledgerPath;
    if (fs.existsSync(path.join(path.dirname(ledgerPath), LEDGER_KEYFILE_NAME))) {
      return "keyfile";
    }
  } catch {
    // Config unreadable: the provisioning state is unknowable — the caller
    // renders the verdict line regardless and never crashes on this.
  }
  return "key missing";
}

/**
 * Renders the ledger line's verdict segment:
 * `<format> · <ok|FAILED (N errors)>[ · <provisioning>]`. The verdict
 * phrasing is IDENTICAL to the pre-exit-code rendering — only the optional
 * key-provisioning suffix (v1/v2 chains only) was added. An `unknown` format
 * (invalid marker) renders no provisioning guess — the FAILED verdict
 * dominates and no honest statement about keying can be made from a broken
 * marker.
 */
export function renderLedgerLine(
  format: string,
  ok: boolean,
  errors: number,
  provisioning: LedgerKeyProvisioning | null,
): string {
  const verdict = ok ? "ok" : `FAILED (${errors} error${errors === 1 ? "" : "s"})`;
  const suffix = provisioning !== null ? ` · ${provisioning}` : "";
  return `${format} · ${verdict}${suffix}`;
}

export async function runStatus(options: StatusOptions): Promise<number> {
  return withRuntime(options.workspace, undefined, async (runtime) => {
    const health = runtimeHealth(runtime);
    process.stdout.write(`${color("zinc", "workspace".padEnd(10))}  ${health.workspaceRoot}\n`);
    process.stdout.write(`${color("zinc", "events".padEnd(10))}  ${health.ledgerEvents}\n`);
    process.stdout.write(`${color("zinc", "sessions".padEnd(10))}  ${health.sessions}\n`);
    process.stdout.write(
      `${color("zinc", "snapshot".padEnd(10))}  ${shortSha(health.lastSnapshotSha)}\n`,
    );
    let exitCode = 0;
    const integrity = (health as { ledgerIntegrity?: LedgerIntegrityDigest }).ledgerIntegrity;
    if (integrity) {
      // `chainFormat` is reported by verify() itself; an absent marker (older
      // kernel) renders as "unknown" — never a silent omission of the verdict.
      const format = integrity.chainFormat ?? "unknown";
      const provisioning =
        format === "v1" || format === "v2" ? ledgerKeyProvisioning(options.workspace, format) : null;
      const line = renderLedgerLine(format, integrity.ok !== false, integrity.errors?.length ?? 0, provisioning);
      // Enterprise-honest semantics: the verdict DRIVES the exit code — the
      // FAILED render (rose) and exit 4 fire on exactly the same condition.
      if (integrity.ok === false) {
        process.stdout.write(`${color("zinc", "ledger".padEnd(10))}  ${color("rose", line)}\n`);
        exitCode = LEDGER_VERIFY_FAILED_EXIT_CODE;
      } else {
        process.stdout.write(`${color("zinc", "ledger".padEnd(10))}  ${color("emerald", line)}\n`);
      }
    }
    process.stdout.write(
      `${color("zinc", "plugins".padEnd(10))}  ${
        health.plugins.length > 0 ? health.plugins.join(", ") : "none"
      }\n`,
    );
    return exitCode;
  });
}
