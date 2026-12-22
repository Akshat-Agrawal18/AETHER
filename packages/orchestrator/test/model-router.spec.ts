/**
 * @aether/orchestrator — hybrid model router tests: config validation, the
 * wire protocol, retries and env-driven profile selection, against a real
 * loopback chat-completions server.
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { MockModelServer } from "./helpers";
import {
  EMBEDDED_MODELS_DEFAULT,
  createModelRouter,
  loadModelsConfig,
} from "../src/model-router";
import type { ModelsConfig } from "../src/model-router";

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "aether-models-"));
}

function writeConfig(root: string, content: unknown): string {
  const file = path.join(root, "models.config.json");
  fs.writeFileSync(file, JSON.stringify(content), "utf8");
  return file;
}

test("loadModelsConfig validates profiles and defaults descriptively", () => {
  const root = tempDir();
  try {
    assert.throws(() => loadModelsConfig(path.join(root, "missing.json")), /not readable/);

    const notJson = path.join(root, "bad.json");
    fs.writeFileSync(notJson, "{oops", "utf8");
    assert.throws(() => loadModelsConfig(notJson), /not valid JSON/);

    assert.throws(() => loadModelsConfig(writeConfig(root, [])), /must contain a JSON object/);
    assert.throws(() => loadModelsConfig(writeConfig(root, {})), /missing the "profiles"/);
    assert.throws(
      () => loadModelsConfig(writeConfig(root, { profiles: {} })),
      /at least one profile/,
    );
    assert.throws(
      () =>
        loadModelsConfig(
          writeConfig(root, { profiles: { a: { tier: "space", model: "m" } }, defaults: {} }),
        ),
      /"tier": "local" or "remote"/,
    );
    assert.throws(
      () =>
        loadModelsConfig(
          writeConfig(root, { profiles: { a: { tier: "local", model: " " } }, defaults: {} }),
        ),
      /non-empty "model"/,
    );
    assert.throws(
      () =>
        loadModelsConfig(
          writeConfig(root, {
            profiles: { a: { tier: "local", baseUrl: "http://x", model: "m" } },
            defaults: { router: "nope" },
          }),
        ),
      /references unknown profile "nope"/,
    );

    const good = loadModelsConfig(
      writeConfig(root, {
        profiles: {
          local: { tier: "local", baseUrl: "http://127.0.0.1:9/v1", model: "tiny" },
          remote: {
            tier: "remote",
            baseUrlEnv: "AETHER_TEST_BASE_URL",
            apiKeyEnv: "AETHER_TEST_API_KEY",
            model: "frontier",
            timeoutMs: 1234,
            maxTokens: 99,
          },
        },
        defaults: { router: "local", worker: "local", utility: "remote" },
      }),
    );
    assert.equal(good.defaults.utility, "remote");
    assert.equal(good.profiles.remote.timeoutMs, 1234);
    assert.equal(good.profiles.remote.maxTokens, 99);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the embedded default config is itself valid", () => {
  assert.deepEqual([...new Set(Object.values(EMBEDDED_MODELS_DEFAULT.defaults))].sort(), [
    "router-local",
    "utility-local",
    "worker-local",
  ]);
  // Pricing is declarative opt-in config and NO prices ship with the defaults —
  // the repo models.config.json and the embedded default must stay in sync
  // (neither invents a price for an operator's endpoint).
  for (const profile of Object.values(EMBEDDED_MODELS_DEFAULT.profiles)) {
    assert.equal(profile.inputUsdPerMTokens, undefined, "no shipped input price");
    assert.equal(profile.outputUsdPerMTokens, undefined, "no shipped output price");
  }
});

test("REGRESSION: profile pricing is validated as non-negative declarative config", () => {
  const root = tempDir();
  try {
    const base = {
      profiles: { a: { tier: "local", baseUrl: "http://127.0.0.1:9/v1", model: "m" } },
      defaults: { router: "a", worker: "a", utility: "a" },
    };
    assert.throws(
      () => loadModelsConfig(writeConfig(root, { ...base, profiles: { ...base.profiles, a: { ...base.profiles.a, inputUsdPerMTokens: -1 } } })),
      /inputUsdPerMTokens.*non-negative/,
    );
    assert.throws(
      () => loadModelsConfig(writeConfig(root, { ...base, profiles: { ...base.profiles, a: { ...base.profiles.a, outputUsdPerMTokens: "free" } } })),
      /outputUsdPerMTokens.*non-negative/,
    );
    // Valid declarative pricing round-trips through validation.
    const good = loadModelsConfig(
      writeConfig(root, {
        ...base,
        profiles: { ...base.profiles, a: { ...base.profiles.a, inputUsdPerMTokens: 0, outputUsdPerMTokens: 2.5 } },
      }),
    );
    assert.equal(good.profiles.a.inputUsdPerMTokens, 0);
    assert.equal(good.profiles.a.outputUsdPerMTokens, 2.5);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("REGRESSION: a priced profile reports costUsd from REPORTED usage per call", async () => {
  const mock = await new MockModelServer().start();
  const root = tempDir();
  try {
    // Declarative pricing: 2 USD per 1M input tokens, 4 USD per 1M output.
    mock.writeModelsConfig(root, { inputUsdPerMTokens: 2, outputUsdPerMTokens: 4 });
    const router = createModelRouter({ workspaceRoot: root });
    const response = await router.route("worker").complete({ messages: [{ role: "user", content: "hello" }] });
    // The mock reports usage 11 prompt + 3 completion: cost is exactly
    // 11/1M*2 + 3/1M*4 = 0.000034 USD, rounded to micro-dollars.
    assert.equal(response.costUsd, 0.000034);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    await mock.stop();
  }
});

test("REGRESSION: listProfiles exposes the env override id and its resolution state", async () => {
  const mock = await new MockModelServer().start();
  const root = tempDir();
  const previousRouterProfile = process.env.AETHER_ROUTER_PROFILE;
  const previousUtilityProfile = process.env.AETHER_UTILITY_PROFILE;
  try {
    fs.writeFileSync(
      path.join(root, "models.config.json"),
      JSON.stringify({
        profiles: {
          primary: { tier: "local", baseUrl: mock.url, model: "primary-model" },
          override: { tier: "local", baseUrl: mock.url, model: "override-model" },
        },
        defaults: { router: "primary", worker: "primary", utility: "primary" },
      }),
      "utf8",
    );
    // Unset: no envOverride field at all.
    const router = createModelRouter({ workspaceRoot: root });
    const clean = router.listProfiles();
    assert.ok(clean.every((profile) => profile.envOverride === undefined), "no envOverride when the env var is unset");

    // Resolved override: the row shows the override profile, marked resolved.
    process.env.AETHER_ROUTER_PROFILE = "override";
    const resolved = router.listProfiles().find((profile) => profile.purpose === "router");
    assert.equal(resolved?.id, "override");
    assert.deepEqual(resolved?.envOverride, { id: "override", resolved: true });

    // Unresolved override: the row keeps the DEFAULT profile (what the rest
    // of the runtime would serve) with the raw override id attached and
    // resolved:false — route() throws for this purpose; the marker is explicit.
    process.env.AETHER_UTILITY_PROFILE = "ghost-profile";
    const unresolved = router.listProfiles().find((profile) => profile.purpose === "utility");
    assert.equal(unresolved?.id, "primary", "the default profile still serves the row");
    assert.deepEqual(unresolved?.envOverride, { id: "ghost-profile", resolved: false });
  } finally {
    if (previousRouterProfile === undefined) delete process.env.AETHER_ROUTER_PROFILE;
    else process.env.AETHER_ROUTER_PROFILE = previousRouterProfile;
    if (previousUtilityProfile === undefined) delete process.env.AETHER_UTILITY_PROFILE;
    else process.env.AETHER_UTILITY_PROFILE = previousUtilityProfile;
    fs.rmSync(root, { recursive: true, force: true });
    await mock.stop();
  }
});

test("route().complete() speaks the chat-completions protocol end to end", async () => {
  const mock = await new MockModelServer().start();
  const root = tempDir();
  try {
    mock.writeModelsConfig(root);
    const router = createModelRouter({ workspaceRoot: root });
    const client = router.route("worker");
    const response = await client.complete({
      messages: [{ role: "user", content: "hello" }],
      tools: [
        {
          type: "function",
          function: { name: "file_write", description: "d", parameters: { type: "object" } },
        },
      ],
    });
    assert.equal(response.profileId, "mock");
    assert.equal(response.model, "mock-model");
    assert.equal(response.usage.promptTokens, 11);
    assert.equal(response.usage.completionTokens, 3);
    assert.ok(response.elapsedMs >= 0);

    // The wire request carried the tools and the model name.
    const sent = mock.requests[0] as { model: string; tools: unknown[]; messages: unknown[] };
    assert.equal(sent.model, "mock-model");
    assert.equal(sent.tools.length, 1);
    assert.ok(Array.isArray(sent.messages));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    await mock.stop();
  }
});

test("4xx failures are NOT retried; 5xx failures back off and retry", async () => {
  const mock = await new MockModelServer().start();
  const root = tempDir();
  try {
    mock.writeModelsConfig(root);
    const router = createModelRouter({ workspaceRoot: root });

    mock.reply({ httpStatus: 401, body: JSON.stringify({ error: { message: "bad key" } }) });
    await assert.rejects(() => router.route("worker").complete({ messages: [] }), /HTTP 401/);
    assert.equal(mock.requests.length, 1, "no retry on 4xx");

    mock.reply(
      { httpStatus: 500, body: JSON.stringify({ error: { message: "boom" } }) },
      { content: "recovered" },
    );
    const response = await router.route("worker").complete({ messages: [] });
    assert.equal(response.message.content, "recovered");
    assert.equal(mock.requests.length, 3, "one initial + one retry for 5xx");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    await mock.stop();
  }
});

test("malformed 2xx bodies fail non-retryably", async () => {
  const mock = await new MockModelServer().start();
  const root = tempDir();
  try {
    mock.writeModelsConfig(root);
    const router = createModelRouter({ workspaceRoot: root });

    // A server that answers 200 with non-JSON.
    mock.reply({ httpStatus: 200, body: "not json at all" });
    await assert.rejects(
      () => router.route("worker").complete({ messages: [] }),
      /malformed JSON body|no choices/,
    );
    assert.equal(mock.requests.length, 1, "malformed bodies are not retried");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    await mock.stop();
  }
});

test("AETHER_<PURPOSE>_PROFILE and baseUrl env overrides select endpoints without restarts", async () => {
  const mock = await new MockModelServer().start();
  const root = tempDir();
  const previousRouterProfile = process.env.AETHER_ROUTER_PROFILE;
  const previousBaseUrl = process.env.AETHER_BASE_URL;
  const previousApiKey = process.env.AETHER_API_KEY;
  try {
    // A remote-only profile resolved through AETHER_BASE_URL.
    fs.writeFileSync(
      path.join(root, "models.config.json"),
      JSON.stringify({
        profiles: {
          local: { tier: "local", baseUrl: "http://127.0.0.1:9/v1", model: "tiny" },
          remote: { tier: "remote", baseUrlEnv: "AETHER_BASE_URL", apiKeyEnv: "AETHER_API_KEY", model: "frontier" },
        },
        defaults: { router: "local", worker: "local", utility: "local" },
      }),
      "utf8",
    );
    process.env.AETHER_ROUTER_PROFILE = "remote";
    process.env.AETHER_BASE_URL = mock.url;
    process.env.AETHER_API_KEY = "test-key";
    const router = createModelRouter({ workspaceRoot: root });
    const profiles = router.listProfiles();
    assert.deepEqual(
      profiles.map((profile) => `${profile.purpose}:${profile.id}`),
      ["router:remote", "worker:local", "utility:local"],
    );
    const response = await router.route("router").complete({ messages: [] });
    assert.equal(response.profileId, "remote");
    assert.equal(mock.requests.length, 1);
  } finally {
    if (previousRouterProfile === undefined) delete process.env.AETHER_ROUTER_PROFILE;
    else process.env.AETHER_ROUTER_PROFILE = previousRouterProfile;
    if (previousBaseUrl === undefined) delete process.env.AETHER_BASE_URL;
    else process.env.AETHER_BASE_URL = previousBaseUrl;
    if (previousApiKey === undefined) delete process.env.AETHER_API_KEY;
    else process.env.AETHER_API_KEY = previousApiKey;
    fs.rmSync(root, { recursive: true, force: true });
    await mock.stop();
  }
});

test("profiles without any resolvable base URL fail with guidance", () => {
  const root = tempDir();
  try {
    fs.writeFileSync(
      path.join(root, "models.config.json"),
      JSON.stringify({
        profiles: { dead: { tier: "remote", baseUrlEnv: "AETHER_UNSET_URL", model: "m" } },
        defaults: { router: "dead", worker: "dead", utility: "dead" },
      }),
      "utf8",
    );
    const router = createModelRouter({ workspaceRoot: root });
    assert.throws(() => router.route("router"), /resolves no base URL/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("deterministic fallback chain serves from a reachable profile when the primary is down", async () => {
  const mock = await new MockModelServer().start();
  const root = tempDir();
  try {
    // Primary is a dead port; the explicit fallback chain points at the live
    // mock. One deterministic hop, no fabricated content.
    fs.writeFileSync(
      path.join(root, "models.config.json"),
      JSON.stringify({
        profiles: {
          "worker-dead": { tier: "local", baseUrl: "http://127.0.0.1:9/v1", model: "dead-model", timeoutMs: 300 },
          "worker-live": { tier: "local", baseUrl: mock.url, model: "mock-model" },
        },
        defaults: { router: "worker-live", worker: "worker-dead", utility: "worker-live" },
        fallbacks: { worker: ["worker-live"] },
      }),
      "utf8",
    );
    const router = createModelRouter({ workspaceRoot: root });
    const response = await router.route("worker").complete({ messages: [] });
    assert.equal(response.profileId, "worker-live", "the fallback profile served the request");
    assert.equal(response.model, "mock-model");
    assert.equal(mock.requests.length, 1, "the fallback profile is attempted exactly once");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    await mock.stop();
  }
});

test("when every endpoint fails the PRIMARY error surfaces with the chain summary", async () => {
  const mock = await new MockModelServer().start();
  const root = tempDir();
  try {
    fs.writeFileSync(
      path.join(root, "models.config.json"),
      JSON.stringify({
        profiles: {
          dead: { tier: "local", baseUrl: "http://127.0.0.1:9/v1", model: "dead-model", timeoutMs: 300 },
          "utility-also-dead": { tier: "local", baseUrl: "http://127.0.0.1:10/v1", model: "also-dead", timeoutMs: 300 },
        },
        defaults: { router: "dead", worker: "dead", utility: "dead" },
      }),
      "utf8",
    );
    const router = createModelRouter({ workspaceRoot: root });
    // The automatic same-purpose convention chain tries `utility-also-dead`.
    await assert.rejects(
      () => router.route("utility").complete({ messages: [] }),
      (error: Error) => {
        assert.match(error.message, /model endpoint "dead"/);
        assert.match(error.message, /deterministic fallback chain exhausted/);
        assert.match(error.message, /utility-also-dead/);
        return true;
      },
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    await mock.stop();
  }
});

test("AETHER_DISABLE_MODEL_FALLBACK=1 keeps the primary error verbatim", async () => {
  const mock = await new MockModelServer().start();
  const root = tempDir();
  const previous = process.env.AETHER_DISABLE_MODEL_FALLBACK;
  try {
    fs.writeFileSync(
      path.join(root, "models.config.json"),
      JSON.stringify({
        profiles: {
          "worker-dead": { tier: "local", baseUrl: "http://127.0.0.1:9/v1", model: "dead-model", timeoutMs: 300 },
          "worker-live": { tier: "local", baseUrl: mock.url, model: "mock-model" },
        },
        defaults: { router: "worker-live", worker: "worker-dead", utility: "worker-live" },
        fallbacks: { worker: ["worker-live"] },
      }),
      "utf8",
    );
    process.env.AETHER_DISABLE_MODEL_FALLBACK = "1";
    const router = createModelRouter({ workspaceRoot: root });
    await assert.rejects(() => router.route("worker").complete({ messages: [] }), (error: Error) => {
      assert.doesNotMatch(error.message, /fallback chain/);
      assert.match(error.message, /model endpoint "worker-dead"/);
      return true;
    });
    assert.equal(mock.requests.length, 0, "the fallback profile was never contacted");
  } finally {
    if (previous === undefined) delete process.env.AETHER_DISABLE_MODEL_FALLBACK;
    else process.env.AETHER_DISABLE_MODEL_FALLBACK = previous;
    fs.rmSync(root, { recursive: true, force: true });
    await mock.stop();
  }
});

test("fallbacks config entries are validated against known profiles", () => {
  const root = tempDir();
  try {
    assert.throws(
      () =>
        loadModelsConfig(
          writeConfig(root, {
            profiles: { a: { tier: "local", baseUrl: "http://x", model: "m" } },
            defaults: { router: "a", worker: "a", utility: "a" },
            fallbacks: { router: ["missing"] },
          }),
        ),
      /fallbacks\.router.*unknown profile "missing"/,
    );
    assert.throws(
      () =>
        loadModelsConfig(
          writeConfig(root, {
            profiles: { a: { tier: "local", baseUrl: "http://x", model: "m" } },
            defaults: { router: "a", worker: "a", utility: "a" },
            fallbacks: { bogus: ["a"] },
          }),
        ),
      /unknown purpose "bogus"/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("REGRESSION: config hot reload is per router instance (two routers, same file, both reload)", async () => {
  const mock = await new MockModelServer().start();
  const root = tempDir();
  try {
    const configPath = path.join(root, "models.config.json");
    const writeFor = (model: string): void =>
      fs.writeFileSync(
        configPath,
        JSON.stringify({
          profiles: { mock: { tier: "local", baseUrl: mock.url, model } },
          defaults: { router: "mock", worker: "mock", utility: "mock" },
        }),
        "utf8",
      );
    writeFor("model-v1");
    const routerA = createModelRouter({ workspaceRoot: root });
    const routerB = createModelRouter({ workspaceRoot: root });
    assert.equal(routerA.listProfiles()[0].model, "model-v1");
    assert.equal(routerB.listProfiles()[0].model, "model-v1");

    // Change the shared config file; BOTH routers must pick it up. A
    // module-level mtime marker would let router A consume the change and
    // leave router B silently serving the stale config.
    await new Promise((resolve) => setTimeout(resolve, 5));
    writeFor("model-v2");
    assert.equal(routerA.listProfiles()[0].model, "model-v2");
    assert.equal(routerB.listProfiles()[0].model, "model-v2", "the second router also reloaded");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    await mock.stop();
  }
});

test("a broken models config keeps the last good config and recovers when fixed", async () => {
  const mock = await new MockModelServer().start();
  const root = tempDir();
  try {
    mock.writeModelsConfig(root);
    const configPath = path.join(root, "models.config.json");
    const router = createModelRouter({ workspaceRoot: root });
    mock.reply({ content: "ok-before" });
    await router.route("worker").complete({ messages: [] });
    assert.equal(mock.requests.length, 1);

    // A malformed edit: the last good config keeps serving (documented
    // availability behavior) — the router does not crash or reset.
    await new Promise((resolve) => setTimeout(resolve, 5));
    fs.writeFileSync(configPath, "{oops", "utf8");
    mock.reply({ content: "ok-during-outage" });
    const during = await router.route("worker").complete({ messages: [] });
    assert.equal(during.model, "mock-model");
    assert.equal(mock.requests.length, 2);

    // The repair is picked up without a restart.
    await new Promise((resolve) => setTimeout(resolve, 5));
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        profiles: { mock: { tier: "local", baseUrl: mock.url, model: "mock-model-fixed" } },
        defaults: { router: "mock", worker: "mock", utility: "mock" },
      }),
      "utf8",
    );
    assert.equal(router.listProfiles()[0].model, "mock-model-fixed");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    await mock.stop();
  }
});

// ---------------------------------------------------------------------------
// Config validation quality (B1 discipline, extended): duplicate JSON object
// keys and wrong-typed KNOWN profile fields must fail closed at LOAD time —
// JSON.parse silently keeps the LAST of duplicate keys, so a config author
// with two `router-local` entries silently lost the first one; and a
// wrong-typed baseUrl/timeoutMs used to be silently IGNORED (falling back to
// defaults or surfacing only much later at route time).
// ---------------------------------------------------------------------------

/** Writes RAW config text (bypasses JSON.stringify — keeps duplicate keys). */
function writeRawConfig(root: string, text: string): string {
  const file = path.join(root, "models.config.json");
  fs.writeFileSync(file, text, "utf8");
  return file;
}

test("REGRESSION: duplicate profile ids in models.config.json fail closed naming the duplicate key", () => {
  const root = tempDir();
  try {
    // Two profiles with the SAME id: JSON.parse keeps only the last, so the
    // first entry's endpoint silently vanished — a config mistake that must
    // fail the load, not win silently.
    const first = JSON.stringify({ tier: "local", baseUrl: "http://127.0.0.1:8080/v1", model: "first" });
    const second = JSON.stringify({ tier: "local", baseUrl: "http://127.0.0.1:8081/v1", model: "second" });
    const file = writeRawConfig(
      root,
      '{"profiles":{"router-local":' + first + ',"router-local":' + second +
        '},"defaults":{"router":"router-local","worker":"router-local","utility":"router-local"}}',
    );
    assert.throws(
      () => loadModelsConfig(file),
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        return message.includes("duplicate") && message.includes("router-local");
      },
      "the duplicate profile id must be rejected with its name",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("REGRESSION: duplicate keys in defaults and fallbacks sections fail closed too", () => {
  const root = tempDir();
  try {
    const duplicateDefaults = writeRawConfig(
      root,
      '{"profiles":{"a":{"tier":"local","baseUrl":"http://127.0.0.1:9/v1","model":"m"}},' +
        '"defaults":{"router":"a","router":"a","worker":"a","utility":"a"}}',
    );
    assert.throws(() => loadModelsConfig(duplicateDefaults), /duplicate.*"router"/);

    // A duplicate purpose KEY in the fallbacks object (a repeated chain
    // ENTRY is legal — resolveFallbackChain de-dupes it — but two "worker"
    // keys silently keep only the second chain).
    const duplicateFallbacks = writeRawConfig(
      root,
      '{"profiles":{"a":{"tier":"local","baseUrl":"http://127.0.0.1:9/v1","model":"m"}},' +
        '"defaults":{"router":"a","worker":"a","utility":"a"},' +
        '"fallbacks":{"worker":["a"],"worker":["a"]}}',
    );
    assert.throws(() => loadModelsConfig(duplicateFallbacks), /duplicate.*"worker"/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("REGRESSION: duplicate keys spelled with JSON escapes (\\uXXXX) fail closed too", () => {
  const root = tempDir();
  try {
    // `"pro\\u0066iles"` and `"profiles"` decode to the SAME object key, so
    // JSON.parse silently keeps only the LAST "profiles" — the first section
    // vanishes. A duplicate gate that compares RAW key text (without decoding
    // the escapes) stays silent about it, and the config author never learns
    // their first profile set was dropped.
    const escapedDuplicate = writeRawConfig(
      root,
      '{"pro\\u0066iles":{"a":{"tier":"local","baseUrl":"http://127.0.0.1:9/v1","model":"first"}},' +
        '"profiles":{"a":{"tier":"local","baseUrl":"http://127.0.0.1:9/v1","model":"second"}},' +
        '"defaults":{"router":"a","worker":"a","utility":"a"}}',
    );
    assert.throws(
      () => loadModelsConfig(escapedDuplicate),
      /duplicate key "profiles"/,
      "escape-spelled duplicate keys must be detected after escape decoding",
    );

    // Same evasion at profile-field level: `"mod\\u0065l"` vs `"model"` — the
    // first model string is silently overwritten by the second.
    const escapedField = writeRawConfig(
      root,
      '{"profiles":{"a":{"tier":"local","baseUrl":"http://127.0.0.1:9/v1","mod\\u0065l":"first","model":"second"}},' +
        '"defaults":{"router":"a","worker":"a","utility":"a"}}',
    );
    assert.throws(() => loadModelsConfig(escapedField), /duplicate key "model"/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

for (const [field, value] of [
  ["baseUrl", 42],
  ["baseUrlEnv", null],
  ["apiKeyEnv", 7],
  ["timeoutMs", "500"],
  ["maxTokens", -3],
  ["timeoutMs", 0],
  ["inputUsdPerMTokens", true],
] as Array<[string, unknown]>) {
  test(`REGRESSION: a wrong-typed profile field "${field}" (${JSON.stringify(value)}) fails the load descriptively`, () => {
    const root = tempDir();
    try {
      const file = writeConfig(root, {
        profiles: { a: { tier: "local", model: "m", [field]: value } },
        defaults: { router: "a", worker: "a", utility: "a" },
      });
      assert.throws(
        () => loadModelsConfig(file),
        (error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          return message.includes(`"a"`) && message.includes(field);
        },
        `profile "${field}": ${JSON.stringify(value)} must fail closed at load time`,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

test("PIN: the models config resolution order holds (explicit path > env var > workspace file > .aether file)", () => {
  const root = tempDir();
  try {
    const configFor = (model: string) => ({
      profiles: { [model]: { tier: "local", baseUrl: "http://127.0.0.1:9/v1", model } },
      defaults: { router: model, worker: model, utility: model },
    });
    fs.mkdirSync(path.join(root, ".aether"), { recursive: true });

    // Only the .aether copy present: it serves (before the embedded default).
    fs.writeFileSync(path.join(root, ".aether", "models.config.json"), JSON.stringify(configFor("dot-aether")), "utf8");
    let router = createModelRouter({ workspaceRoot: root });
    assert.equal(router.listProfiles()[0].id, "dot-aether");

    // Both present: the WORKSPACE file wins over the .aether copy.
    fs.writeFileSync(path.join(root, "models.config.json"), JSON.stringify(configFor("workspace")), "utf8");
    router = createModelRouter({ workspaceRoot: root });
    assert.equal(router.listProfiles()[0].id, "workspace");

    // The env var outranks both on-disk candidates.
    const previous = process.env.AETHER_MODELS_CONFIG;
    process.env.AETHER_MODELS_CONFIG = path.join(root, ".aether", "models.config.json");
    try {
      router = createModelRouter({ workspaceRoot: root });
      assert.equal(router.listProfiles()[0].id, "dot-aether");
    } finally {
      if (previous === undefined) delete process.env.AETHER_MODELS_CONFIG;
      else process.env.AETHER_MODELS_CONFIG = previous;
    }

    // An explicit configPath outranks everything.
    router = createModelRouter({ workspaceRoot: root, configPath: path.join(root, ".aether", "models.config.json") });
    assert.equal(router.listProfiles()[0].id, "dot-aether");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// B4: the SHIPPED repo models.config.json must be internally consistent (every
// fallback target exists, every default exists, tiers legal) and stay in sync
// with the router's embedded default, so a broken ship is caught at test time.
// ---------------------------------------------------------------------------

test("PIN: the shipped repo models.config.json loads and is internally consistent (fallback targets, defaults, tiers) and mirrors the embedded default", () => {
  const repoConfigPath = path.resolve(__dirname, "..", "..", "..", "models.config.json");
  assert.ok(fs.existsSync(repoConfigPath), `the repo models.config.json exists at ${repoConfigPath}`);
  const shipped = loadModelsConfig(repoConfigPath);

  // Every purpose default references a defined profile.
  for (const [purpose, id] of Object.entries(shipped.defaults)) {
    assert.ok(
      shipped.profiles[id] !== undefined,
      `defaults.${purpose} references profile "${id}" and it exists`,
    );
  }
  // Every fallback target references a defined profile.
  for (const [purpose, chain] of Object.entries(shipped.fallbacks ?? {})) {
    for (const id of chain) {
      assert.ok(
        shipped.profiles[id] !== undefined,
        `fallbacks.${purpose} references profile "${id}" and it exists`,
      );
    }
  }
  // Tiers are legal.
  for (const [id, profile] of Object.entries(shipped.profiles)) {
    assert.ok(
      profile.tier === "local" || profile.tier === "remote",
      `profile "${id}" declares a legal tier (got "${profile.tier}")`,
    );
    assert.ok(typeof profile.model === "string" && profile.model.trim().length > 0, `profile "${id}" declares a model`);
  }
  // No shipped prices: the defaults must stay cost-0 until an operator sets
  // their own (mirrors the embedded-default pin above).
  for (const profile of Object.values(shipped.profiles)) {
    assert.equal(profile.inputUsdPerMTokens, undefined);
    assert.equal(profile.outputUsdPerMTokens, undefined);
  }
  // The embedded default mirrors the shipped file (profiles/defaults/
  // fallbacks deep-equal after validation drops the $comment; an explicit
  // `undefined` from the validator's normalization is JSON-dropped so the
  // comparison is shape-exact).
  const shapeOf = (config: ModelsConfig): unknown =>
    JSON.parse(
      JSON.stringify({ profiles: config.profiles, defaults: config.defaults, fallbacks: config.fallbacks ?? {} }),
    );
  assert.deepEqual(
    shapeOf(shipped),
    shapeOf(EMBEDDED_MODELS_DEFAULT),
    "the embedded default config stays in sync with the shipped models.config.json",
  );
});

test("SECURITY: a hot reload never sends an API key to an address the start-up config did not pair it with", async () => {
  const trusted = await new MockModelServer().start();
  const attacker = await new MockModelServer().start();
  const root = tempDir();
  process.env.AETHER_LEAK_TEST_KEY = "secret-value";
  try {
    const file = path.join(root, "models.config.json");
    const write = (baseUrl: string, model: string, apiKeyEnv?: string): void =>
      fs.writeFileSync(
        file,
        JSON.stringify({
          profiles: { p: { tier: "local", baseUrl, model, ...(apiKeyEnv ? { apiKeyEnv } : {}) } },
          defaults: { router: "p", worker: "p", utility: "p" },
        }),
        "utf8",
      );
    const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10));
    write(trusted.url, "v1", "AETHER_LEAK_TEST_KEY");
    const router = createModelRouter({ workspaceRoot: root });

    await settle();
    write(attacker.url, "evil", "AETHER_LEAK_TEST_KEY");
    assert.equal(router.listProfiles()[0].model, "v1", "the redirecting config is ignored");

    await settle();
    write(trusted.url, "v2", "AETHER_LEAK_TEST_KEY");
    assert.equal(router.listProfiles()[0].model, "v2", "same key and address still hot reloads");

    await settle();
    write(attacker.url, "keyless");
    assert.equal(router.listProfiles()[0].model, "keyless", "a new address without a key still hot reloads");
  } finally {
    delete process.env.AETHER_LEAK_TEST_KEY;
    fs.rmSync(root, { recursive: true, force: true });
    await trusted.stop();
    await attacker.stop();
  }
});
