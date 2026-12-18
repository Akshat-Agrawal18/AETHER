import { NextResponse } from "next/server";
import { getRuntime, publicError } from "@/lib/aether-server";
import type { ModelProfileInfo } from "@aether/plugin-sdk";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Per-endpoint reachability verdict surfaced to the studio UI. */
type ModelStatus = "reachable" | "unreachable" | "unknown";

/** The env-override marker surfaced to the studio UI (amber left-rail badge). */
export interface EnvOverrideStatus {
  id: string;
  resolved: boolean;
}

export interface ModelProfileStatus extends ModelProfileInfo {
  status: ModelStatus;
  latencyMs?: number;
  /**
   * Present when the purpose's env override (`AETHER_<PURPOSE>_PROFILE`) is
   * in effect. Unresolved (`resolved: false`) means it names a profile the
   * router cannot resolve — every call of that purpose will fail with "no
   * model profile for purpose ..." while this row shows the fallback
   * default. Resolved overrides deviate from models.config.json's default
   * (informational, still amber). Surfaced by /api/models so the rail
   * tells the truth.
   */
  envOverride?: EnvOverrideStatus;
}

/**
 * Resolves the env-override marker for one profile row, DEFENSIVELY so this
 * tree compiles and behaves both before and after the router's rows carry
 * the marker natively:
 *
 * - when the listProfiles() row carries `envOverride: { id, resolved }`
 *   (the router's raw override + resolution state), it is AUTHORITATIVE —
 *   passed through verbatim;
 * - legacy rows carry nothing: the marker is INFERRED exactly as before (an
 *   override id that disagrees with the row's id names a profile the router
 *   does not know — `route()` throws guidance for it while `listProfiles()`
 *   silently shows the default). The inference stays exact for legacy rows;
 *   the row marker, when present, wins.
 *
 * Takes the row as `unknown` (never a type import of the router's contract)
 * and reads it field-by-field; a malformed marker falls back to inference.
 */
export function resolveEnvOverride(row: unknown, envOverrideId: string | undefined): EnvOverrideStatus | undefined {
  const record = typeof row === "object" && row !== null ? (row as Record<string, unknown>) : {};
  const marker = record.envOverride;
  if (typeof marker === "object" && marker !== null) {
    const parsed = marker as Record<string, unknown>;
    if (typeof parsed.id === "string" && parsed.id.length > 0) {
      return { id: parsed.id, resolved: parsed.resolved === true };
    }
  }
  const rowId = typeof record.id === "string" ? record.id : undefined;
  if (envOverrideId === undefined || envOverrideId === rowId) return undefined;
  return { id: envOverrideId, resolved: false };
}

/**
 * The router's documented env-override convention (AETHER_ROUTER_PROFILE,
 * AETHER_WORKER_PROFILE, AETHER_UTILITY_PROFILE). `listProfiles()` honors an
 * override when the profile EXISTS (the row then shows the override's id);
 * an override that disagrees with the row's id therefore names a profile the
 * router does not know — exactly the case `route()` throws for.
 */
function envOverrideProfileId(purpose: ModelProfileInfo["purpose"]): string | undefined {
  const value = process.env[`AETHER_${purpose.toUpperCase()}_PROFILE`]?.trim();
  return value && value.length > 0 ? value : undefined;
}

/** Probe result cache (5s TTL): repeated polls never re-hit the endpoint. */
const PROBE_TTL_MS = 5_000;
const PROBE_TIMEOUT_MS = 1_500;
const probeCache = new Map<string, { status: ModelStatus; latencyMs: number; checkedAtMs: number }>();

/** True for loopback hosts only (localhost / 127.0.0.1 / ::1) over http(s). */
function isLoopback(baseUrl: string): boolean {
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    const host = url.hostname.replace(/^\[|\]$/g, ""); // bracketed IPv6
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "0.0.0.0";
  } catch {
    return false;
  }
}

/** Probes one endpoint with a hard timeout; any HTTP answer means up. */
async function probeEndpoint(baseUrl: string): Promise<{ status: ModelStatus; latencyMs: number }> {
  const cached = probeCache.get(baseUrl);
  if (cached && Date.now() - cached.checkedAtMs < PROBE_TTL_MS) {
    return { status: cached.status, latencyMs: cached.latencyMs };
  }
  const startedAt = Date.now();
  try {
    await fetch(`${baseUrl.replace(/\/+$/, "")}/models`, {
      method: "GET",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      cache: "no-store",
    });
    // Any HTTP status (404/401 included) proves a live endpoint.
    const result = { status: "reachable" as ModelStatus, latencyMs: Date.now() - startedAt };
    probeCache.set(baseUrl, { ...result, checkedAtMs: Date.now() });
    return result;
  } catch {
    const result = { status: "unreachable" as ModelStatus, latencyMs: Date.now() - startedAt };
    probeCache.set(baseUrl, { ...result, checkedAtMs: Date.now() });
    return result;
  }
}

/**
 * GET /api/models — the resolved model profiles per purpose plus a live
 * reachability verdict. Only genuinely LOOPBACK base URLs are probed (a
 * GET /models with a 1.5s timeout, cached for 5s); everything else — remote
 * endpoints, or a "local"-tier profile misconfigured to point at a non-
 * loopback host — is reported as `unknown`, because probing it would leak a
 * request to the network and possibly cost tokens.
 */
export async function GET() {
  try {
    const runtime = await getRuntime();
    const profiles = runtime.models.listProfiles();
    const enriched = await Promise.all(
      profiles.map(async (profile): Promise<ModelProfileStatus> => {
        // Row marker first (the router's raw override state), inference
        // fallback for legacy rows — see resolveEnvOverride above.
        const envOverride = resolveEnvOverride(profile, envOverrideProfileId(profile.purpose));
        if (profile.tier !== "local" || !isLoopback(profile.baseUrl)) {
          return { ...profile, status: "unknown" as ModelStatus, ...(envOverride ? { envOverride } : {}) };
        }
        const { status, latencyMs } = await probeEndpoint(profile.baseUrl);
        return { ...profile, status, latencyMs, ...(envOverride ? { envOverride } : {}) };
      }),
    );
    return NextResponse.json({ profiles: enriched });
  } catch (error) {
    return NextResponse.json(
      { error: publicError(error) },
      { status: 500 },
    );
  }
}
