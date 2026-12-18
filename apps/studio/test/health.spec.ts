/**
 * @aether/studio — health payload honesty tests.
 *
 * Pins the /api/health route's decision logic through its pure builder
 * (`healthResponseBody` in lib/aether-server.ts) plus the client store's
 * consumption of the SAME payload (refreshHealth): a FAILED ledger chain
 * verify verdict flips the payload's `ok` to false and attaches a `ledger`
 * detail object with the actual verify errors, and the studio header's health
 * state turns `error` with a message that names the ledger failure — never a
 * vague "unhealthy". A healthy ledger keeps the historical payload
 * byte-identically `{ ok: true, ...health }`.
 *
 * The end-to-end form (a real tampered ledger behind the live route) is
 * covered by the studio smoke suite; this lane pins the decision logic
 * without booting a runtime.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { healthResponseBody } from "@/lib/aether-server";
import { useStudio } from "@/lib/store";

const HEALTHY_INTEGRITY = {
  ok: true,
  eventCount: 24,
  chainLength: 24,
  headHash: "a".repeat(64),
  errors: [],
  chainFormat: "v1",
};

const TAMPERED_INTEGRITY = {
  ok: false,
  eventCount: 24,
  chainLength: 23,
  headHash: "b".repeat(64),
  errors: [
    "event/chain count mismatch: 24 events vs 23 chain rows",
    "chain references missing event evt_x (seq 24)",
  ],
  chainFormat: "v1",
};

// ---------------------------------------------------------------------------
// healthResponseBody — the route's pure decision logic
// ---------------------------------------------------------------------------

test("healthResponseBody keeps the healthy payload byte-identical ({ ok: true, ...health })", () => {
  const health = {
    workspaceRoot: "/w",
    ledgerEvents: 24,
    sessions: 2,
    lastSnapshotSha: "c".repeat(40),
    ledgerIntegrity: HEALTHY_INTEGRITY,
    plugins: ["bio-memory"],
  };
  const body = healthResponseBody(health);
  assert.equal(body.ok, true);
  assert.equal("ledger" in body, false, "a healthy ledger attaches NO detail object");
  assert.deepEqual(
    Object.keys(body).sort(),
    ["ok", "plugins", "sessions", "ledgerEvents", "ledgerIntegrity", "lastSnapshotSha", "workspaceRoot"].sort(),
    "the healthy shape is exactly the historical { ok: true, ...health }",
  );
  assert.deepEqual(body.ledgerIntegrity, HEALTHY_INTEGRITY, "the kernel report is spread unchanged");
});

test("healthResponseBody flips ok:false with a ledger detail object on a FAILED verdict", () => {
  const health = {
    workspaceRoot: "/w",
    ledgerEvents: 24,
    sessions: 2,
    lastSnapshotSha: null,
    ledgerIntegrity: TAMPERED_INTEGRITY,
    plugins: ["bio-memory"],
  };
  const body = healthResponseBody(health);
  assert.equal(body.ok, false, "the payload's ok mirrors the verdict — the studio-side twin of exit 4");
  const ledger = body.ledger as { ok: boolean; chainFormat: string; errorCount: number; errors: string[] };
  assert.equal(ledger.ok, false);
  assert.equal(ledger.chainFormat, "v1");
  assert.equal(ledger.errorCount, 2);
  assert.deepEqual(ledger.errors, TAMPERED_INTEGRITY.errors, "the ACTUAL verify errors are carried");
  assert.deepEqual(body.ledgerIntegrity, TAMPERED_INTEGRITY, "the kernel report still spreads for deep diggers");
  assert.deepEqual(body.plugins, ["bio-memory"], "the rest of the health snapshot survives");
});

test("healthResponseBody is defensive about older kernels and malformed reports", () => {
  // Older kernel: no integrity report at all → the historical ok:true shape.
  const legacy = healthResponseBody({ workspaceRoot: "/w", ledgerEvents: 3 });
  assert.equal(legacy.ok, true);
  assert.equal("ledger" in legacy, false);

  // ok:true with an absent chainFormat stays healthy (nothing to fail on).
  const terse = healthResponseBody({ ledgerIntegrity: { ok: true } });
  assert.equal(terse.ok, true);

  // A failed report with missing optional fields degrades to the unknown
  // chain format and an empty error list — never a crash, never ok:true.
  const sparse = healthResponseBody({ ledgerIntegrity: { ok: false } });
  assert.equal(sparse.ok, false);
  const sparseLedger = sparse.ledger as { chainFormat: string; errorCount: number; errors: string[] };
  assert.equal(sparseLedger.chainFormat, "unknown");
  assert.equal(sparseLedger.errorCount, 0);
  assert.deepEqual(sparseLedger.errors, []);
});

// ---------------------------------------------------------------------------
// The store consumes the same payload: refreshHealth
// ---------------------------------------------------------------------------

/** Installs a fetch mock; returns the uninstall function. */
function installFetch(handler: (url: string) => Response | Promise<Response>): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return Promise.resolve(handler(url));
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("refreshHealth surfaces the ledger failure precisely (server message, not a vague 'unhealthy')", async () => {
  const restore = installFetch(() =>
    jsonResponse({
      ok: false,
      ledger: {
        ok: false,
        chainFormat: "v1",
        errorCount: 2,
        errors: TAMPERED_INTEGRITY.errors,
      },
      workspaceRoot: "/w",
    }),
  );
  try {
    await useStudio.getState().refreshHealth();
    const { health, healthError } = useStudio.getState();
    assert.equal(health, "error");
    assert.equal(
      healthError,
      "ledger verification failed (2 errors · chain v1)",
      "the header tooltip shows the actual server-side verdict",
    );
  } finally {
    restore();
    useStudio.setState({ health: "loading", healthError: null });
  }
});

test("refreshHealth stays ok on a healthy payload and errors on transport failure", async () => {
  const restore = installFetch((url) => {
    if (url === "/api/health") return jsonResponse({ ok: true, workspaceRoot: "/w" });
    throw new Error("unreachable");
  });
  try {
    await useStudio.getState().refreshHealth();
    assert.equal(useStudio.getState().health, "ok");
    assert.equal(useStudio.getState().healthError, null);
  } finally {
    restore();
    useStudio.setState({ health: "loading", healthError: null });
  }

  const failing = installFetch(() => new Response("down", { status: 503 }));
  try {
    await useStudio.getState().refreshHealth();
    assert.equal(useStudio.getState().health, "error");
    assert.match(useStudio.getState().healthError ?? "", /HTTP 503/);
  } finally {
    failing();
    useStudio.setState({ health: "loading", healthError: null });
  }
});
