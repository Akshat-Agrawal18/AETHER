/**
 * @aether/orchestrator — model-router forensic probes: a client handed out by
 * route() must serve its whole request lifecycle against the config that was
 * current AT ROUTE TIME, even when models.config.json hot-reloads mid-flight.
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createModelRouter } from "../src/model-router";
import { MockModelServer } from "./helpers";

function tempWorkspace(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "aether-router-forensic-"));
}

const DEAD_URL = "http://127.0.0.1:9/v1";

test("REGRESSION: route() snapshots the config — a mid-flight hot reload never mixes two configs in one request", async () => {
  const workspace = tempWorkspace();
  const configPath = path.join(workspace, "models.config.json");
  const live = await new MockModelServer().start();
  try {
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        profiles: {
          "w-dead": { tier: "local", baseUrl: DEAD_URL, model: "dead", timeoutMs: 250 },
          "w-live": { tier: "local", baseUrl: live.url, model: "live-model" },
        },
        defaults: { router: "w-live", worker: "w-dead", utility: "w-live" },
        fallbacks: { worker: ["w-live"] },
      }),
      "utf8",
    );

    const router = createModelRouter({ workspaceRoot: workspace });
    const client = router.route("worker");

    // HOT RELOAD between route() and complete(): the config on disk changes
    // the fallback chain to a different dead profile, and the mtime is forced
    // forward so the reload is guaranteed to be observed. The studio's
    // periodic listProfiles() poll (or any concurrent route()) is what
    // triggers the refresh mid-flight.
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        profiles: {
          "w-dead": { tier: "local", baseUrl: DEAD_URL, model: "dead", timeoutMs: 250 },
          "w-live": { tier: "local", baseUrl: live.url, model: "live-model" },
          "w-dead2": { tier: "local", baseUrl: DEAD_URL, model: "dead-2", timeoutMs: 250 },
        },
        defaults: { router: "w-live", worker: "w-dead", utility: "w-live" },
        fallbacks: { worker: ["w-dead2"] },
      }),
      "utf8",
    );
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(configPath, future, future);
    // The poll that observes the reload (see refreshConfig call sites).
    router.listProfiles();

    // The request was ROUTED against the old config: its deterministic
    // fallback chain must still be the old one (w-live), so it SUCCEEDS.
    const response = await client.complete({ messages: [{ role: "user", content: "hi" }] });
    assert.equal(response.profileId, "w-live", "the route-time fallback chain served the in-flight request");

    // The reload itself still applies to clients routed afterwards: the new
    // chain (w-dead2) is walked and the failure is attributed to it.
    const freshClient = router.route("worker");
    await assert.rejects(
      () => freshClient.complete({ messages: [{ role: "user", content: "hi" }] }),
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        return message.includes("w-dead2") && message.includes("deterministic fallback chain exhausted");
      },
      "a newly routed client uses the reloaded config",
    );
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    await live.stop();
  }
});
