/**
 * @aether/orchestrator — per-profile configurable retry policy (pass-7 work
 * item: v5 remaining item 3).
 *
 * The shipped default policy (3 attempts, linear 400 ms backoff, bounded
 * Retry-After for 429) is now CONFIGURABLE per profile in models.config.json:
 *
 *   "retry": {
 *     "attempts": 5,          // total attempts (initial + retries), 1..64
 *     "backoffMs": 250,       // base backoff, non-negative ms
 *     "backoff": "exponential", // "linear" (default) or "exponential"
 *     "jitter": 0.25,         // [0, 1] fraction, default 0 (deterministic)
 *     "maxBackoffMs": 900     // cap on one computed backoff wait
 *   }
 *
 * Failing-first pins in this file:
 * - a `retry` policy in a shipped config was previously SILENTLY IGNORED
 *   (unknown profile fields never failed the load) — the same config now
 *   changes the actual retry behavior, and malformed policies fail closed.
 * - the wait math (exponential curve, jitter bounds, cap-after-jitter) is
 *   pinned exactly with injected randomness.
 * - a badly-behaved 429 endpoint honoring Retry-After then succeeding under a
 *   custom policy, an always-5xx endpoint exhausting a custom exponential
 *   policy with monotonically increasing CAPPED gaps, and the primary-only /
 *   one-attempt-per-fallback split.
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type { AddressInfo } from "node:net";
import type { LlmRequestInfo } from "@aether/plugin-sdk";
import {
  DEFAULT_RETRY_POLICY,
  MAX_RETRY_ATTEMPTS,
  RETRY_AFTER_WAIT_CAP_MS,
  createModelRouter,
  loadModelsConfig,
  retryWaitMs,
  retryWaitMsFor,
  type ResolvedRetryPolicy,
} from "../src/model-router";

// ---------------------------------------------------------------------------
// Scripted server (status/headers/body framing, arrival timestamps)
// ---------------------------------------------------------------------------

type ScriptedReply = (req: http.IncomingMessage, res: http.ServerResponse) => void;

/** A loopback server whose replies are scripted by a FIFO queue + sticky handler. */
class ScriptedServer {
  readonly server: http.Server;
  /** Arrival timestamps (Date.now()) of every request, in order. */
  readonly arrivals: number[] = [];
  /** Parsed request bodies, in arrival order. */
  readonly requests: Array<Record<string, unknown>> = [];
  private readonly queue: ScriptedReply[] = [];
  private sticky: ScriptedReply | undefined;
  port = 0;

  constructor() {
    this.server = http.createServer((req, res) => {
      res.on("error", () => {});
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        this.arrivals.push(Date.now());
        let parsedBody: Record<string, unknown> = {};
        try {
          parsedBody = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        } catch {
          parsedBody = {};
        }
        this.requests.push(parsedBody);
        const handler = this.queue.shift() ?? this.sticky;
        if (!handler) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end("{}");
          return;
        }
        handler(req, res);
      });
    });
    this.server.on("clientError", (_err, socket) => {
      socket.destroy();
    });
  }

  /** Queues one scripted reply. */
  on(reply: ScriptedReply): this {
    this.queue.push(reply);
    return this;
  }

  /** Sets the sticky handler used once the FIFO queue is exhausted. */
  always(reply: ScriptedReply): this {
    this.sticky = reply;
    return this;
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}/v1`;
  }

  start(): Promise<this> {
    return new Promise((resolve) => {
      this.server.listen(0, "127.0.0.1", () => {
        this.port = (this.server.address() as AddressInfo).port;
        resolve(this);
      });
    });
  }

  stop(): Promise<void> {
    return new Promise((resolve) => this.server.close(() => resolve()));
  }
}

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "aether-retry-"));
}

/** A minimal well-formed chat-completions success body. */
function okBody(content = "ok"): string {
  return JSON.stringify({
    choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: { prompt_tokens: 11, completion_tokens: 3 },
  });
}

function writeConfig(root: string, profiles: Record<string, unknown>, fallbacks?: Record<string, string[]>): void {
  const ids = Object.keys(profiles);
  const defaults = { router: ids[0], worker: ids[0], utility: ids[0] };
  fs.writeFileSync(
    path.join(root, "models.config.json"),
    JSON.stringify({ profiles, defaults, ...(fallbacks ? { fallbacks } : {}) }),
    "utf8",
  );
}

function buildRouter(root: string): { router: ReturnType<typeof createModelRouter>; telemetry: LlmRequestInfo[] } {
  const telemetry: LlmRequestInfo[] = [];
  const router = createModelRouter({ workspaceRoot: root, onRequest: (info) => telemetry.push(info) });
  return { router, telemetry };
}

// ---------------------------------------------------------------------------
// Pure wait math (deterministic; randomness injected)
// ---------------------------------------------------------------------------

test("the DEFAULT unset retry policy is byte-identical to the legacy linear backoff", () => {
  assert.equal(DEFAULT_RETRY_POLICY.attempts, 3, "the shipped default stays 3 attempts");
  assert.equal(DEFAULT_RETRY_POLICY.backoff, "linear", "the shipped default stays linear");
  assert.equal(DEFAULT_RETRY_POLICY.jitter, undefined, "no jitter by default");
  for (const attempt of [1, 2, 3]) {
    assert.equal(retryWaitMsFor(DEFAULT_RETRY_POLICY, attempt, undefined), retryWaitMs(attempt, undefined));
    assert.equal(retryWaitMsFor(DEFAULT_RETRY_POLICY, attempt, undefined), 400 * attempt);
  }
  // A Retry-After keeps precedence and the same per-attempt cap under ANY policy.
  const custom: ResolvedRetryPolicy = {
    attempts: 4,
    backoffMs: 250,
    backoff: "exponential",
    jitter: 0.5,
    maxBackoffMs: 900,
  };
  assert.equal(retryWaitMsFor(custom, 2, RETRY_AFTER_WAIT_CAP_MS * 1000), RETRY_AFTER_WAIT_CAP_MS);
  assert.equal(retryWaitMsFor(custom, 2, 1000), 1000);
  assert.equal(retryWaitMsFor(custom, 2, 0), 0);
});

test("an exponential backoff curve grows 2^attempt and maxBackoffMs caps it", () => {
  const policy: ResolvedRetryPolicy = { attempts: 4, backoffMs: 250, backoff: "exponential", maxBackoffMs: 900 };
  assert.equal(retryWaitMsFor(policy, 1, undefined), 250);
  assert.equal(retryWaitMsFor(policy, 2, undefined), 500);
  assert.equal(retryWaitMsFor(policy, 3, undefined), 900, "1000ms base is capped at maxBackoffMs");
  assert.equal(retryWaitMsFor(policy, 4, undefined), 900, "2000ms base is capped at maxBackoffMs");
});

test("jitter scales the wait within [base*(1-jitter), base], and the cap binds AFTER jitter", () => {
  const uncapped: ResolvedRetryPolicy = { attempts: 2, backoffMs: 400, jitter: 0.25 };
  // randomDouble()=1 shrinks the full jitter fraction; =0 keeps the base.
  assert.equal(retryWaitMsFor(uncapped, 2, undefined, () => 0), 800);
  assert.equal(retryWaitMsFor(uncapped, 2, undefined, () => 1), 600);
  assert.equal(retryWaitMsFor(uncapped, 2, undefined, () => 0.5), 700);
  // The cap binds the JITTERED wait, so a cap below the base clips everything.
  const capped: ResolvedRetryPolicy = { attempts: 2, backoffMs: 400, jitter: 0.25, maxBackoffMs: 300 };
  for (const draw of [0, 0.5, 1]) {
    assert.equal(retryWaitMsFor(capped, 2, undefined, () => draw), 300);
  }
});

// ---------------------------------------------------------------------------
// Validation: malformed retry policies fail closed at load time
// ---------------------------------------------------------------------------

test("a valid retry policy loads; unknown retry fields fail closed naming the field", () => {
  const root = tempDir();
  const file = path.join(root, "models.config.json");
  try {
    const base = { tier: "local", baseUrl: "http://127.0.0.1:9/v1", model: "m" };
    fs.writeFileSync(
      file,
      JSON.stringify({
        profiles: {
          a: { ...base, retry: { attempts: 5, backoffMs: 250, backoff: "exponential", jitter: 0.25, maxBackoffMs: 900 } },
        },
        defaults: { router: "a", worker: "a", utility: "a" },
      }),
      "utf8",
    );
    const config = loadModelsConfig(file);
    assert.equal(config.profiles.a.retry?.attempts, 5);
    assert.equal(config.profiles.a.retry?.backoff, "exponential");
    assert.equal(config.profiles.a.retry?.maxBackoffMs, 900);

    // Unknown field inside retry: the whole policy is rejected, not silently
    // half-applied (a typo like "attempt" or "backoffMS" must never pass).
    fs.writeFileSync(
      file,
      JSON.stringify({
        profiles: { a: { ...base, retry: { attempts: 3, backoffMs: 400, nope: 1 } } },
        defaults: { router: "a", worker: "a", utility: "a" },
      }),
      "utf8",
    );
    assert.throws(() => loadModelsConfig(file), /retry field "nope" is not recognized/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("REGRESSION: invalid retry values fail closed (types, bounds, exponential-without-cap)", () => {
  const root = tempDir();
  const file = path.join(root, "models.config.json");
  const base = { tier: "local", baseUrl: "http://127.0.0.1:9/v1", model: "m" };
  const write = (retry: unknown): void => {
    fs.writeFileSync(
      file,
      JSON.stringify({
        profiles: { a: { ...base, ...(retry === undefined ? {} : { retry }) } },
        defaults: { router: "a", worker: "a", utility: "a" },
      }),
      "utf8",
    );
  };
  try {
    const cases: Array<[unknown, RegExp]> = [
      [null, /field "retry" must be an object/],
      [42, /field "retry" must be an object/],
      ["3", /field "retry" must be an object/],
      [[], /field "retry" must be an object/],
      [{ backoffMs: 400 }, /retry field "attempts" must be an integer between 1 and 64/],
      [{ attempts: 3 }, /retry field "backoffMs" must be a non-negative number/],
      [{ attempts: 0, backoffMs: 400 }, /retry field "attempts" must be an integer between 1 and 64/],
      [{ attempts: -1, backoffMs: 400 }, /retry field "attempts" must be an integer between 1 and 64/],
      [{ attempts: 1.5, backoffMs: 400 }, /retry field "attempts" must be an integer between 1 and 64/],
      [{ attempts: "3", backoffMs: 400 }, /retry field "attempts" must be an integer between 1 and 64/],
      [{ attempts: MAX_RETRY_ATTEMPTS + 1, backoffMs: 400 }, /retry field "attempts" must be an integer between 1 and 64/],
      [{ attempts: 3, backoffMs: -1 }, /retry field "backoffMs" must be a non-negative number/],
      [{ attempts: 3, backoffMs: "400" }, /retry field "backoffMs" must be a non-negative number/],
      [{ attempts: 3, backoffMs: Number.NaN }, /retry field "backoffMs" must be a non-negative number/],
      [{ attempts: 3, backoffMs: 400, jitter: 1.5 }, /retry field "jitter" must be a number in \[0, 1\]/],
      [{ attempts: 3, backoffMs: 400, jitter: -0.1 }, /retry field "jitter" must be a number in \[0, 1\]/],
      [{ attempts: 3, backoffMs: 400, jitter: "half" }, /retry field "jitter" must be a number in \[0, 1\]/],
      [{ attempts: 3, backoffMs: 400, maxBackoffMs: -1 }, /retry field "maxBackoffMs" must be a non-negative number/],
      [{ attempts: 3, backoffMs: 400, backoff: "aggressive" }, /retry field "backoff" must be "linear" or "exponential"/],
      [
        { attempts: 3, backoffMs: 400, backoff: "exponential" },
        /"exponential" requires "maxBackoffMs" — an uncapped exponential curve/,
      ],
    ];
    for (const [retry, pattern] of cases) {
      write(retry);
      assert.throws(() => loadModelsConfig(file), pattern, `retry=${JSON.stringify(retry) ?? String(retry)} must fail closed`);
    }
    // Boundary-legitimate values load fine: attempts 1 and the hard cap, a zero
    // backoff, full jitter, and an explicit linear curve.
    for (const retry of [
      { attempts: 1, backoffMs: 0 },
      { attempts: MAX_RETRY_ATTEMPTS, backoffMs: 400, jitter: 1, maxBackoffMs: 0 },
      { attempts: 3, backoffMs: 400, backoff: "linear" },
    ]) {
      write(retry);
      const config = loadModelsConfig(file);
      assert.equal(config.profiles.a.retry?.attempts, retry.attempts);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Behavioral pins against a real local HTTP server
// ---------------------------------------------------------------------------

test("REGRESSION: a retry policy is HONORED, not silently ignored — attempts:1 makes the first 429 terminal", async () => {
  const server = await new ScriptedServer().start();
  const root = tempDir();
  try {
    writeConfig(root, { mock: { tier: "local", baseUrl: server.url, model: "mock-model", retry: { attempts: 1, backoffMs: 10 } } });
    server.on((_req, res) => {
      res.writeHead(429, { "content-type": "application/json", "retry-after": "1" });
      res.end(JSON.stringify({ error: { message: "slow down" } }));
    });
    const { router, telemetry } = buildRouter(root);
    await assert.rejects(() => router.route("worker").complete({ messages: [] }), /HTTP 429/);
    // Before this pass the retry object was ignored: the default policy would
    // have RETRIED the 429 (3 requests). One attempt means one request.
    assert.equal(server.requests.length, 1, "attempts: 1 means the first failure is terminal");
    assert.equal(telemetry.length, 1);
    assert.equal(telemetry[0].attempt, 1, "the failed attempt is attributed with its 1-based attempt index");
    assert.ok(telemetry[0].ok === false && telemetry[0].profileId === "mock");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    await server.stop();
  }
});

test("REGRESSION: a badly-behaved 429 endpoint with Retry-After then succeeds under a custom policy", async () => {
  const server = await new ScriptedServer().start();
  const root = tempDir();
  try {
    writeConfig(root, {
      mock: {
        tier: "local",
        baseUrl: server.url,
        model: "mock-model",
        // A deliberately wrong-looking policy: the server's Retry-After (1s)
        // must still take precedence over the 1500ms linear backoff.
        retry: { attempts: 2, backoffMs: 1500 },
      },
    });
    server
      .on((_req, res) => {
        res.writeHead(429, { "content-type": "application/json", "retry-after": "1" });
        res.end(JSON.stringify({ error: { message: "slow down" } }));
      })
      .on((_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(okBody());
      });
    const { router, telemetry } = buildRouter(root);
    const startedAt = Date.now();
    const response = await router.route("worker").complete({ messages: [] });
    const elapsed = Date.now() - startedAt;

    assert.equal(response.message.content, "ok");
    assert.equal(server.requests.length, 2, "one rate-limited attempt, then exactly one retry under attempts: 2");
    // Retry-After (1000ms) was honored, bounded by the per-attempt cap.
    assert.ok(elapsed >= 950, `the server-requested ~1000ms wait was honored (elapsed ${elapsed}ms)`);
    assert.ok(elapsed < 5_000, `the wait stays bounded by the per-attempt cap (elapsed ${elapsed}ms)`);
    assert.equal(telemetry.length, 2);
    assert.equal(telemetry[0].attempt, 1);
    assert.ok(telemetry[0].ok === false && telemetry[0].error?.includes("HTTP 429"));
    assert.equal(telemetry[1].attempt, 2);
    assert.ok(telemetry[1].ok === true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    await server.stop();
  }
});

test("REGRESSION: always-5xx exhausts a custom exponential policy with monotonically increasing CAPPED gaps", async () => {
  const server = await new ScriptedServer().start();
  const root = tempDir();
  try {
    writeConfig(root, {
      mock: {
        tier: "local",
        baseUrl: server.url,
        model: "mock-model",
        // Expected waits: 250, 500, then 1000 -> capped at 900.
        retry: { attempts: 4, backoffMs: 250, backoff: "exponential", maxBackoffMs: 900 },
      },
    });
    server.always((_req, res) => {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "boom" } }));
    });
    const { router, telemetry } = buildRouter(root);
    const startedAt = Date.now();
    await assert.rejects(() => router.route("worker").complete({ messages: [] }), /HTTP 500/);
    const elapsed = Date.now() - startedAt;

    assert.equal(server.requests.length, 4, "the custom policy's 4 attempts ran exactly (was 3 when ignored)");
    const [g1, g2, g3] = [1, 2, 3].map((i) => server.arrivals[i] - server.arrivals[i - 1]);
    // Bounded from below by the computed wait (minus timer slop) and above by
    // a generous scheduling envelope; the exponential curve is strictly
    // increasing until the cap flattens it at 900.
    assert.ok(g1 >= 240 && g1 <= 1400, `gap after attempt 1 ≈ 250ms (got ${g1}ms)`);
    assert.ok(g2 >= 480 && g2 <= 1600, `gap after attempt 2 ≈ 500ms (got ${g2}ms)`);
    assert.ok(g3 >= 880 && g3 <= 2000, `gap after attempt 3 capped ≈ 900ms (got ${g3}ms)`);
    assert.ok(g2 > g1, "gaps increase monotonically");
    assert.ok(g3 > g2, "gaps increase monotonically up to the cap");
    assert.ok(elapsed >= 250 + 500 + 900 && elapsed < 8_000, `the whole exhaustion is bounded (elapsed ${elapsed}ms)`);
    // Every failed attempt is attributable with its attempt index.
    assert.equal(telemetry.length, 4);
    assert.deepEqual(telemetry.map((info) => info.attempt), [1, 2, 3, 4]);
    assert.ok(telemetry.every((info) => info.ok === false && info.profileId === "mock"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    await server.stop();
  }
});

test("REGRESSION: unset retry keeps the exact shipped default (3 attempts, linear 400/800 gaps)", async () => {
  const server = await new ScriptedServer().start();
  const root = tempDir();
  try {
    writeConfig(root, { mock: { tier: "local", baseUrl: server.url, model: "mock-model" } });
    server.always((_req, res) => {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "boom" } }));
    });
    const { router, telemetry } = buildRouter(root);
    await assert.rejects(() => router.route("worker").complete({ messages: [] }), /HTTP 500/);
    assert.equal(server.requests.length, 3, "the default policy: initial attempt + two retries");
    const [g1, g2] = [1, 2].map((i) => server.arrivals[i] - server.arrivals[i - 1]);
    assert.ok(g1 >= 380 && g1 <= 1200, `first backoff ≈ 400ms linear (got ${g1}ms)`);
    assert.ok(g2 >= 780 && g2 <= 1800, `second backoff ≈ 800ms linear (got ${g2}ms)`);
    assert.deepEqual(telemetry.map((info) => info.attempt), [1, 2, 3]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    await server.stop();
  }
});

test("REGRESSION: the policy applies to the PRIMARY endpoint; fallback profiles stay one-attempt (bounded latency)", async () => {
  const primary = await new ScriptedServer().start();
  const fallback = await new ScriptedServer().start();
  const root = tempDir();
  try {
    writeConfig(
      root,
      {
        prim: {
          tier: "local",
          baseUrl: primary.url,
          model: "prim-model",
          retry: { attempts: 2, backoffMs: 50 },
        },
        fb: { tier: "local", baseUrl: fallback.url, model: "fb-model" },
      },
      undefined,
    );
    // Rewrite defaults so both purposes resolve; only the worker walk matters.
    fs.writeFileSync(
      path.join(root, "models.config.json"),
      JSON.stringify({
        profiles: {
          prim: { tier: "local", baseUrl: primary.url, model: "prim-model", retry: { attempts: 2, backoffMs: 50 } },
          fb: { tier: "local", baseUrl: fallback.url, model: "fb-model" },
        },
        defaults: { router: "prim", worker: "prim", utility: "prim" },
        fallbacks: { worker: ["fb"] },
      }),
      "utf8",
    );
    primary.always((_req, res) => {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "boom" } }));
    });
    fallback.always((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(okBody());
    });
    const { router, telemetry } = buildRouter(root);
    const response = await router.route("worker").complete({ messages: [] });

    assert.equal(response.profileId, "fb", "the fallback served the request");
    assert.equal(primary.requests.length, 2, "the primary burned exactly its configured 2 attempts");
    assert.equal(fallback.requests.length, 1, "a fallback profile stays single-attempt regardless of policy");
    assert.deepEqual(
      telemetry.map((info) => `${info.profileId}:${info.attempt}:${info.ok}`),
      ["prim:1:false", "prim:2:false", "fb:1:true"],
      "per-attempt attribution records profile, attempt index and outcome",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    await primary.stop();
    await fallback.stop();
  }
});
