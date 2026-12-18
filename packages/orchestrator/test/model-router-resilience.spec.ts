/**
 * @aether/orchestrator — provider failure-mode resilience against a REAL
 * local `node:http` server (no test doubles, no new deps):
 *
 * - HTTP 429 is retryable and honors a bounded Retry-After (delta-seconds and
 *   HTTP-date forms; missing header falls back to the linear backoff).
 * - Response bodies are read with a hard byte cap (declared content-length
 *   AND chunked no-content-length streams) — an oversized body is a typed
 *   non-retryable failure, never an OOM.
 * - A connection reset mid-body is a clean, attributable, retryable failure.
 * - 200-with-HTML and empty-choices bodies fail non-retryably.
 * - 429 on the primary engages the deterministic fallback chain; an
 *   unresolvable fallback profile is skipped without a request.
 * - Every failure path emits LlmRequestInfo telemetry with ok:false and the
 *   attributable profileId.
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
  RESPONSE_BODY_MAX_BYTES,
  RETRY_AFTER_WAIT_CAP_MS,
  createModelRouter,
  parseRetryAfterMs,
  retryWaitMs,
} from "../src/model-router";

// ---------------------------------------------------------------------------
// Raw scripted server (full control over status, headers and body framing)
// ---------------------------------------------------------------------------

/** A scripted reply: an object with a `reply` method, or a bare handler. */
type RawRoute =
  | { reply(req: http.IncomingMessage, res: http.ServerResponse, socket: import("node:net").Socket): void }
  | ((req: http.IncomingMessage, res: http.ServerResponse, socket: import("node:net").Socket) => void);

/** A loopback server whose replies are scripted by a FIFO queue of handlers. */
class RawServer {
  readonly server: http.Server;
  /** Parsed request bodies, in arrival order. */
  readonly requests: Array<Record<string, unknown>> = [];
  private readonly queue: RawRoute[] = [];
  /** Sticky handler for requests the FIFO queue does not cover. */
  private sticky: RawRoute | undefined;
  port = 0;

  constructor() {
    this.server = http.createServer((req, res) => {
      const socket = res.socket as import("node:net").Socket;
      // The client may abort mid-reply (body cap, reset scripts) — a write
      // into a destroyed socket must never crash the test server.
      res.on("error", () => {});
      socket.on("error", () => {});
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        let parsedBody: Record<string, unknown> = {};
        try {
          parsedBody = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        } catch {
          parsedBody = {};
        }
        this.requests.push(parsedBody);
        const queued = this.queue.shift() ?? this.sticky;
        if (!queued) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end("{}");
          return;
        }
        const route = typeof queued === "function" ? queued : queued.reply;
        route(req, res, socket);
      });
    });
    this.server.on("clientError", (_err, socket) => {
      socket.destroy();
    });
  }

  /** Queues one scripted reply; returns itself for chaining. */
  on(route: RawRoute): this {
    this.queue.push(route);
    return this;
  }

  /** Sets a sticky handler used once the FIFO queue is exhausted. */
  always(route: RawRoute): this {
    this.sticky = route;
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
  return fs.mkdtempSync(path.join(os.tmpdir(), "aether-resilience-"));
}

/** A minimal well-formed chat-completions success body. */
function okBody(content = "ok"): string {
  return JSON.stringify({
    choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: { prompt_tokens: 11, completion_tokens: 3 },
  });
}

function writeConfig(root: string, profiles: Record<string, unknown>, defaults: Record<string, string>, fallbacks?: Record<string, string[]>): void {
  fs.writeFileSync(
    path.join(root, "models.config.json"),
    JSON.stringify({ profiles, defaults, ...(fallbacks ? { fallbacks } : {}) }),
    "utf8",
  );
}

/** Creates a router wired to one primary profile (plus telemetry capture). */
function buildRouter(root: string): { router: ReturnType<typeof createModelRouter>; telemetry: LlmRequestInfo[] } {
  const telemetry: LlmRequestInfo[] = [];
  const router = createModelRouter({
    workspaceRoot: root,
    onRequest: (info) => telemetry.push(info),
  });
  return { router, telemetry };
}

// ---------------------------------------------------------------------------
// Retry-After parsing and the bounded wait (pure units)
// ---------------------------------------------------------------------------

test("parseRetryAfterMs accepts delta-seconds and HTTP-dates, rejects garbage", () => {
  assert.equal(parseRetryAfterMs("120"), 120_000);
  assert.equal(parseRetryAfterMs("  7 "), 7_000);
  assert.equal(parseRetryAfterMs(null), undefined);
  assert.equal(parseRetryAfterMs(""), undefined);
  assert.equal(parseRetryAfterMs("soon"), undefined);
  // HTTP-date form: a date 60s out parses to ~60s; a past date clamps to 0.
  const future = parseRetryAfterMs(new Date(Date.now() + 60_000).toUTCString());
  assert.ok(future !== undefined && future > 58_000 && future <= 60_000, `future date parsed: ${future}`);
  assert.equal(parseRetryAfterMs(new Date(Date.now() - 60_000).toUTCString()), 0);
});

test("retryWaitMs honors Retry-After only up to the per-attempt cap, else the linear backoff", () => {
  // The cap keeps a server-requested minutes-long wait from parking the run.
  assert.equal(retryWaitMs(1, 3_600_000), RETRY_AFTER_WAIT_CAP_MS);
  assert.equal(RETRY_AFTER_WAIT_CAP_MS, 5_000, "the cap stays at ~5s per attempt");
  assert.equal(retryWaitMs(1, 1_000), 1_000);
  assert.equal(retryWaitMs(3, 0), 0);
  // Without Retry-After: the existing backoff is unchanged.
  assert.equal(retryWaitMs(1, undefined), 400);
  assert.equal(retryWaitMs(2, undefined), 800);
  assert.equal(retryWaitMs(3, undefined), 1200);
});

// ---------------------------------------------------------------------------
// 429 handling against a real server
// ---------------------------------------------------------------------------

test("REGRESSION: HTTP 429 is retryable and honors a delta-seconds Retry-After, then succeeds", async () => {
  const server = await new RawServer().start();
  const root = tempDir();
  try {
    writeConfig(root, { mock: { tier: "local", baseUrl: server.url, model: "mock-model" } }, { router: "mock", worker: "mock", utility: "mock" });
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
    assert.equal(server.requests.length, 2, "one rate-limited attempt, then one retry");
    // The Retry-After of 1s was actually honored (bounded at the cap).
    assert.ok(elapsed >= 950, `waited the server-requested ~1000ms before retrying (elapsed ${elapsed}ms)`);
    assert.ok(elapsed < 5_000, `the wait stays bounded by the per-attempt cap (elapsed ${elapsed}ms)`);
    // Telemetry: the 429 attempt failed attributably; the retry succeeded.
    assert.equal(telemetry.length, 2);
    assert.ok(telemetry[0].ok === false && telemetry[0].profileId === "mock");
    assert.match(telemetry[0].error ?? "", /HTTP 429/);
    assert.ok(telemetry[1].ok === true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    await server.stop();
  }
});

test("REGRESSION: HTTP 429 honors an HTTP-date Retry-After, then succeeds", async () => {
  const server = await new RawServer().start();
  const root = tempDir();
  try {
    writeConfig(root, { mock: { tier: "local", baseUrl: server.url, model: "mock-model" } }, { router: "mock", worker: "mock", utility: "mock" });
    server
      .on((_req, res) => {
        // NOTE: toUTCString() truncates to whole seconds, so the parsed delta
        // can be up to ~1s shorter than the nominal ask — 3s out keeps the
        // truncated delta at >= 2s, safely above the 1.2s honor threshold.
        res.writeHead(429, { "content-type": "application/json", "retry-after": new Date(Date.now() + 3_000).toUTCString() });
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
    assert.equal(server.requests.length, 2);
    // The HTTP-date pointed ~2s out; the wait honors what remains of it (the
    // linear backoff alone would be ~400ms — anything ≥1.2s proves the date
    // was honored, and the cap keeps it well under the server's full ask).
    assert.ok(elapsed >= 1_200, `the HTTP-date Retry-After was honored (elapsed ${elapsed}ms)`);
    assert.ok(elapsed < 5_000, `the wait stays bounded by the per-attempt cap (elapsed ${elapsed}ms)`);
    assert.ok(telemetry[0].ok === false && telemetry[0].profileId === "mock");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    await server.stop();
  }
});

test("REGRESSION: HTTP 429 without Retry-After retries on the linear backoff (not a terminal 4xx)", async () => {
  const server = await new RawServer().start();
  const root = tempDir();
  try {
    writeConfig(root, { mock: { tier: "local", baseUrl: server.url, model: "mock-model" } }, { router: "mock", worker: "mock", utility: "mock" });
    server
      .on((_req, res) => {
        res.writeHead(429, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "slow down" } }));
      })
      .on((_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(okBody());
      });
    const { router, telemetry } = buildRouter(root);
    const response = await router.route("worker").complete({ messages: [] });

    assert.equal(response.message.content, "ok");
    assert.equal(server.requests.length, 2, "429 is retryable even without Retry-After");
    assert.ok(telemetry[0].ok === false && telemetry[0].error?.includes("no Retry-After header"));
    assert.ok(telemetry[1].ok === true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    await server.stop();
  }
});

// ---------------------------------------------------------------------------
// Bounded response bodies
// ---------------------------------------------------------------------------

test("REGRESSION: an oversized DECLARED body (content-length) fails typed and non-retryably", async () => {
  const server = await new RawServer().start();
  const root = tempDir();
  try {
    writeConfig(root, { mock: { tier: "local", baseUrl: server.url, model: "mock-model" } }, { router: "mock", worker: "mock", utility: "mock" });
    server.on((_req, res) => {
      // Declares a body far beyond the cap but sends only a fragment.
      res.writeHead(200, {
        "content-type": "application/json",
        "content-length": String(RESPONSE_BODY_MAX_BYTES + 1024 * 1024),
      });
      res.end('{"choices": [{"message"');
    });
    const { router, telemetry } = buildRouter(root);
    await assert.rejects(
      () => router.route("worker").complete({ messages: [] }),
      (error: Error) => {
        assert.match(error.message, /response body exceeds the read cap/);
        assert.match(error.message, new RegExp(`content-length ${RESPONSE_BODY_MAX_BYTES + 1024 * 1024} bytes`));
        return true;
      },
    );
    // The oversized body is NOT retried (retrying cannot shrink it)…
    assert.equal(server.requests.length, 1, "an oversized body is a non-retryable failure");
    // …and the failure is attributable in telemetry.
    assert.equal(telemetry.length, 1);
    assert.ok(telemetry[0].ok === false && telemetry[0].profileId === "mock");
    assert.match(telemetry[0].error ?? "", /exceeds the read cap/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    await server.stop();
  }
});

test("REGRESSION: an oversized CHUNKED body (no content-length) fails typed once the cap is crossed", async () => {
  const server = await new RawServer().start();
  const root = tempDir();
  try {
    writeConfig(root, { mock: { tier: "local", baseUrl: server.url, model: "mock-model" } }, { router: "mock", worker: "mock", utility: "mock" });
    server.on((_req, res) => {
      // Chunked (no content-length): the cap can only be enforced while
      // streaming — this is the never-ending-body OOM case.
      res.writeHead(200, { "content-type": "application/json" });
      const chunk = "x".repeat(64 * 1024);
      let sent = 0;
      const pump = (): void => {
        while (sent < RESPONSE_BODY_MAX_BYTES + 1024 * 1024) {
          if (res.write(chunk)) {
            sent += chunk.length;
          } else {
            res.once("drain", pump);
            return;
          }
        }
        res.end();
      };
      pump();
    });
    const { router, telemetry } = buildRouter(root);
    await assert.rejects(
      () => router.route("worker").complete({ messages: [] }),
      (error: Error) => {
        assert.match(error.message, /response body exceeds the read cap/);
        return true;
      },
    );
    assert.equal(server.requests.length, 1, "an oversized chunked body is a non-retryable failure");
    assert.ok(telemetry[0].ok === false && telemetry[0].profileId === "mock");
    assert.match(telemetry[0].error ?? "", /exceeds the read cap/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    await server.stop();
  }
});

test("REGRESSION: a connection reset mid-body is a clean attributable retryable failure", async () => {
  const server = await new RawServer().start();
  const root = tempDir();
  try {
    writeConfig(root, { mock: { tier: "local", baseUrl: server.url, model: "mock-model" } }, { router: "mock", worker: "mock", utility: "mock" });
    // Every scripted reply resets the connection mid-body: the headers and
    // a body fragment are FLUSHED first (so fetch resolves and the failure
    // lands in the body read), then the socket dies. The router must fail
    // cleanly (retry, then surface) — never hang, never crash the process.
    const resetMidBody: RawRoute = {
      reply: (_req, res, socket) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.write('{"choices": [{"mess', () => {
          // The fragment left the server — destroy AFTER the flush.
          setTimeout(() => socket.destroy(), 20);
        });
      },
    };
    server.on(resetMidBody).on(resetMidBody).on(resetMidBody);
    const { router, telemetry } = buildRouter(root);
    await assert.rejects(
      () => router.route("worker").complete({ messages: [] }),
      (error: Error) => {
        // The run ends in a clean, attributable typed failure — the reset
        // surfaces either at the body read ("connection failed while reading
        // the response body") or, when undici reuses the poisoned keep-alive
        // socket, at the next fetch ("is unreachable") — never a hang, never
        // an unattributed crash.
        assert.match(error.message, /model endpoint "mock"/);
        assert.match(error.message, /connection failed while reading the response body|is unreachable/);
        return true;
      },
    );
    // The full retry policy ran (initial attempt + 2 retries)…
    assert.equal(server.requests.length, 3);
    // …every failed attempt is ledger-able telemetry with the profile id, and
    // the mid-body reset itself was detected as a body-read failure.
    assert.equal(telemetry.length, 3);
    assert.ok(telemetry.every((info) => info.ok === false && info.profileId === "mock"));
    assert.ok(
      telemetry.some((info) => /reading the response body/.test(info.error ?? "")),
      `at least one attempt failed at the body read: ${JSON.stringify(telemetry.map((info) => info.error))}`,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    await server.stop();
  }
});

// ---------------------------------------------------------------------------
// Malformed 2xx bodies
// ---------------------------------------------------------------------------

test("REGRESSION: a 200 HTML body is a malformed-JSON failure, not retried", async () => {
  const server = await new RawServer().start();
  const root = tempDir();
  try {
    writeConfig(root, { mock: { tier: "local", baseUrl: server.url, model: "mock-model" } }, { router: "mock", worker: "mock", utility: "mock" });
    server.on((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<!DOCTYPE html><html><body><h1>gateway login page</h1></body></html>");
    });
    const { router, telemetry } = buildRouter(root);
    await assert.rejects(
      () => router.route("worker").complete({ messages: [] }),
      (error: Error) => {
        assert.match(error.message, /malformed JSON body/);
        return true;
      },
    );
    assert.equal(server.requests.length, 1, "malformed bodies are not retried");
    assert.ok(telemetry[0].ok === false && telemetry[0].profileId === "mock");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    await server.stop();
  }
});

test("REGRESSION: an empty-choices body fails non-retryably with the body preview", async () => {
  const server = await new RawServer().start();
  const root = tempDir();
  try {
    writeConfig(root, { mock: { tier: "local", baseUrl: server.url, model: "mock-model" } }, { router: "mock", worker: "mock", utility: "mock" });
    server.on((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 1 } }));
    });
    const { router, telemetry } = buildRouter(root);
    await assert.rejects(
      () => router.route("worker").complete({ messages: [] }),
      (error: Error) => {
        assert.match(error.message, /no choices/);
        return true;
      },
    );
    assert.equal(server.requests.length, 1, "an empty-choices body is not retried");
    assert.ok(telemetry[0].ok === false && telemetry[0].profileId === "mock");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    await server.stop();
  }
});

// ---------------------------------------------------------------------------
// 5xx retries and fallback chains under 429
// ---------------------------------------------------------------------------

test("REGRESSION: a 5xx-then-success sequence retries and both attempts are attributable", async () => {
  const server = await new RawServer().start();
  const root = tempDir();
  try {
    writeConfig(root, { mock: { tier: "local", baseUrl: server.url, model: "mock-model" } }, { router: "mock", worker: "mock", utility: "mock" });
    server
      .on((_req, res) => {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "overloaded" } }));
      })
      .on((_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(okBody());
      });
    const { router, telemetry } = buildRouter(root);
    const response = await router.route("worker").complete({ messages: [] });
    assert.equal(response.message.content, "ok");
    assert.equal(server.requests.length, 2);
    assert.ok(telemetry[0].ok === false && telemetry[0].error?.includes("HTTP 503"));
    assert.ok(telemetry[1].ok === true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    await server.stop();
  }
});

test("REGRESSION: a persistent 429 on the primary engages the deterministic fallback chain", async () => {
  const server = await new RawServer().start();
  const root = tempDir();
  try {
    // Primary is the rate-limiting server; the fallback is a live profile on
    // the same server (distinguished by model name in the request body).
    writeConfig(
      root,
      {
        "worker-limited": { tier: "local", baseUrl: server.url, model: "limited-model", timeoutMs: 5_000 },
        "worker-live": { tier: "local", baseUrl: server.url, model: "live-model" },
      },
      { router: "worker-live", worker: "worker-limited", utility: "worker-live" },
      { worker: ["worker-live"] },
    );
    // Both profiles live on the same server; the reply is scripted per
    // REQUEST BODY (the model name distinguishes them): the primary is always
    // rate-limited, the fallback always serves. The sticky handler covers the
    // primary's full retry policy plus the fallback's single attempt.
    server.always((_req, res) => {
      const last = server.requests[server.requests.length - 1];
      const model = typeof last?.model === "string" ? last.model : "";
      if (model === "limited-model") {
        res.writeHead(429, { "content-type": "application/json", "retry-after": "0" });
        res.end(JSON.stringify({ error: { message: "quota exhausted" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(okBody("served by fallback"));
    });
    const { router, telemetry } = buildRouter(root);
    const response = await router.route("worker").complete({ messages: [] });

    assert.equal(response.profileId, "worker-live", "the fallback profile served the request");
    assert.equal(response.message.content, "served by fallback");
    // The primary burned its FULL retry policy (3 attempts, Retry-After 0)
    // before the chain was walked — exactly one attempt on the fallback.
    assert.equal(server.requests.length, 4);
    const limited = telemetry.filter((info) => info.profileId === "worker-limited");
    const live = telemetry.filter((info) => info.profileId === "worker-live");
    assert.equal(limited.length, 3);
    assert.ok(limited.every((info) => info.ok === false && /HTTP 429/.test(info.error ?? "")));
    assert.equal(live.length, 1);
    assert.ok(live[0].ok === true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    await server.stop();
  }
});

test("REGRESSION: an unresolvable fallback profile is skipped without a single request", async () => {
  const server = await new RawServer().start();
  const root = tempDir();
  try {
    // Primary: dead port. Chain: an unresolvable remote (no base URL env is
    // set), then the live profile. Only the live one is contacted.
    writeConfig(
      root,
      {
        dead: { tier: "local", baseUrl: "http://127.0.0.1:9/v1", model: "dead-model", timeoutMs: 300 },
        "utility-remote-unresolvable": { tier: "remote", baseUrlEnv: "AETHER_RESILIENCE_UNSET_URL", model: "unresolvable" },
        "utility-live": { tier: "local", baseUrl: server.url, model: "live-model" },
      },
      { router: "utility-live", worker: "utility-live", utility: "dead" },
      { utility: ["utility-remote-unresolvable", "utility-live"] },
    );
    server.on((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(okBody("served after skip"));
    });
    const { router, telemetry } = buildRouter(root);
    const response = await router.route("utility").complete({ messages: [] });

    assert.equal(response.profileId, "utility-live");
    assert.equal(response.message.content, "served after skip");
    // The unresolvable profile never issued a request and never emitted
    // telemetry — it is skipped, not failed.
    assert.ok(
      telemetry.every((info) => info.profileId !== "utility-remote-unresolvable"),
      "the unresolvable fallback never reached the request layer",
    );
    assert.ok(telemetry.some((info) => info.profileId === "dead" && info.ok === false));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    await server.stop();
  }
});

// ---------------------------------------------------------------------------
// Cost accounting without reported usage (estimate fallback)
// ---------------------------------------------------------------------------

test("REGRESSION: costUsd falls back to token ESTIMATES when the endpoint reports no usage", async () => {
  const server = await new RawServer().start();
  const root = tempDir();
  try {
    writeConfig(
      root,
      { mock: { tier: "local", baseUrl: server.url, model: "mock-model", inputUsdPerMTokens: 100, outputUsdPerMTokens: 400 } },
      { router: "mock", worker: "mock", utility: "mock" },
    );
    // A well-formed body with NO usage block: prompt/completion tokens are
    // estimated exactly like the engine's token accounting does.
    server.on((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "hi there" }, finish_reason: "stop" }] }));
    });
    const { router } = buildRouter(root);
    const messages = [{ role: "user", content: "hello world" }];
    const response = await router.route("worker").complete({ messages });
    assert.equal(response.usage?.promptTokens, 0, "the endpoint reported no usage");
    const estimatedPrompt = Math.ceil(JSON.stringify(messages).length / 4);
    const estimatedCompletion = Math.ceil("hi there".length / 4);
    assert.equal(response.costUsd, Math.round(((estimatedPrompt / 1e6) * 100 + (estimatedCompletion / 1e6) * 400) * 1e6) / 1e6);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    await server.stop();
  }
});

// ---------------------------------------------------------------------------
// Whole-call latency accounting: a response's elapsedMs must cover the FULL
// call — the primary's retry policy AND the fallback walk — because the
// engine's cumulative sessionLatencyBudgetMs is accumulated from exactly this
// number. Reporting only the serving attempt's time silently undercounted
// every retried/fallen-over request.
// ---------------------------------------------------------------------------

test("REGRESSION: response.elapsedMs covers the primary's 429 wait and the fallback walk, not just the serving attempt", async () => {
  const server = await new RawServer().start();
  const root = tempDir();
  try {
    // Primary: one rate-limited attempt with a 1s Retry-After, then a 200 whose
    // body is malformed (non-retryable) so the chain is walked to the fallback.
    // Fallback: a live profile on the same server that serves immediately.
    writeConfig(
      root,
      {
        "worker-limited": { tier: "local", baseUrl: server.url, model: "limited-model", timeoutMs: 5_000 },
        "worker-live": { tier: "local", baseUrl: server.url, model: "live-model" },
      },
      { router: "worker-live", worker: "worker-limited", utility: "worker-live" },
      { worker: ["worker-live"] },
    );
    server.always((_req, res) => {
      const last = server.requests[server.requests.length - 1];
      const model = typeof last?.model === "string" ? last.model : "";
      if (model === "limited-model") {
        // First primary attempt: rate-limited with a 1s Retry-After.
        if (!server.requests.slice(0, -1).some((r) => r.model === "limited-model")) {
          res.writeHead(429, { "content-type": "application/json", "retry-after": "1" });
          res.end(JSON.stringify({ error: { message: "slow down" } }));
          return;
        }
        // Retry: a well-formed 2xx body whose JSON is truncated — a clean,
        // non-retryable typed failure that forces the fallback chain walk.
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"choices": [{"message"');
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(okBody("served by fallback"));
    });
    const { router, telemetry } = buildRouter(root);
    const response = await router.route("worker").complete({ messages: [] });

    assert.equal(response.profileId, "worker-live", "the fallback served the request");
    // The honest per-call latency: ~1s of honored Retry-After on the primary
    // PLUS the failed retry and the fallback attempt — the previous behavior
    // reported only the final (fallback) attempt, a few milliseconds.
    assert.ok(
      response.elapsedMs >= 950,
      `elapsedMs (${response.elapsedMs}ms) must cover the 429 Retry-After wait and the fallback walk`,
    );
    assert.ok(response.elapsedMs < 15_000, "still bounded by the retry cap");
    // Every attempt stayed attributable.
    assert.ok(telemetry.length >= 3);
    assert.ok(telemetry.every((info) => info.ok === false || info.profileId === "worker-live"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    await server.stop();
  }
});

// ---------------------------------------------------------------------------
// Malformed/truncated/empty 2xx bodies engage the deterministic fallback
// chain; a hanging endpoint is retryable-with-backoff; persistent 5xx walks
// the chain in order.
// ---------------------------------------------------------------------------

/** Replies per request-body model name: the scripted map decides per model. */
function replyByModel(
  replies: Record<string, (res: http.ServerResponse) => void>,
): (req: http.IncomingMessage, res: http.ServerResponse) => void {
  return (_req, res) => {
    const last = (globalThis as unknown as { __lastModel?: string }).__lastModel;
    void last;
    res.writeHead(500, { "content-type": "application/json" });
    res.end("{}");
  };
}
void replyByModel;

test("REGRESSION: a zero-byte 200 body is a clean typed failure and the deterministic fallback chain serves", async () => {
  const server = await new RawServer().start();
  const root = tempDir();
  try {
    writeConfig(
      root,
      {
        "worker-empty": { tier: "local", baseUrl: server.url, model: "empty-model", timeoutMs: 5_000 },
        "worker-live": { tier: "local", baseUrl: server.url, model: "live-model" },
      },
      { router: "worker-live", worker: "worker-empty", utility: "worker-live" },
      { worker: ["worker-live"] },
    );
    server.always((_req, res) => {
      const model = typeof server.requests[server.requests.length - 1]?.model === "string"
        ? (server.requests[server.requests.length - 1].model as string)
        : "";
      if (model === "empty-model") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(okBody("served by fallback"));
    });
    const { router, telemetry } = buildRouter(root);
    const response = await router.route("worker").complete({ messages: [] });

    assert.equal(response.profileId, "worker-live", "the fallback served after the empty-body failure");
    assert.equal(response.message.content, "served by fallback");
    // The zero-byte body was NOT retried on the same profile...
    const emptyAttempts = telemetry.filter((info) => info.profileId === "worker-empty");
    assert.equal(emptyAttempts.length, 1, "a zero-byte body is a non-retryable failure");
    // ...but it IS a clean typed failure, never a crash.
    assert.ok(emptyAttempts[0].ok === false);
    assert.match(emptyAttempts[0].error ?? "", /empty \(zero-byte\) body/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    await server.stop();
  }
});

test("REGRESSION: a JSON-truncated 200 body fails typed and the deterministic fallback chain serves", async () => {
  const server = await new RawServer().start();
  const root = tempDir();
  try {
    writeConfig(
      root,
      {
        "worker-trunc": { tier: "local", baseUrl: server.url, model: "trunc-model", timeoutMs: 5_000 },
        "worker-live": { tier: "local", baseUrl: server.url, model: "live-model" },
      },
      { router: "worker-live", worker: "worker-trunc", utility: "worker-live" },
      { worker: ["worker-live"] },
    );
    server.always((_req, res) => {
      const model = typeof server.requests[server.requests.length - 1]?.model === "string"
        ? (server.requests[server.requests.length - 1].model as string)
        : "";
      if (model === "trunc-model") {
        // A response cut mid-JSON (connection ended early): malformed body.
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"choices": [{"message"');
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(okBody("served by fallback"));
    });
    const { router, telemetry } = buildRouter(root);
    const response = await router.route("worker").complete({ messages: [] });

    assert.equal(response.profileId, "worker-live", "the fallback served after the truncated-JSON failure");
    const truncAttempts = telemetry.filter((info) => info.profileId === "worker-trunc");
    assert.equal(truncAttempts.length, 1, "malformed bodies are not retried on the same profile");
    assert.ok(truncAttempts[0].ok === false);
    assert.match(truncAttempts[0].error ?? "", /malformed JSON body/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    await server.stop();
  }
});

test("REGRESSION: a hanging endpoint times out per attempt — retryable, bounded, attributable, never a hang", async () => {
  const server = await new RawServer().start();
  const root = tempDir();
  try {
    writeConfig(
      root,
      { mock: { tier: "local", baseUrl: server.url, model: "mock-model", timeoutMs: 250 } },
      { router: "mock", worker: "mock", utility: "mock" },
    );
    // Accepts the request and never answers: every attempt runs into the
    // per-attempt timeout abort (the ETIMEDOUT class).
    server.always((_req, _res) => {
      /* silence */
    });
    const { router, telemetry } = buildRouter(root);
    const startedAt = Date.now();
    await assert.rejects(
      () => router.route("worker").complete({ messages: [] }),
      (error: Error) => {
        assert.match(error.message, /model endpoint "mock"/);
        assert.match(error.message, /unreachable/, "the timeout surfaces as an attributable unreachable failure");
        // Timeout-class failures are IDENTIFIED as timeouts: the operator must
        // be able to tell "endpoint slow / hung" (client-side per-attempt
        // timeout) apart from "endpoint refused / DNS" — both retryable, but
        // the remedies differ. The message must name the timeout and its
        // duration (the ETIMEDOUT class, made explicit).
        assert.match(
          error.message,
          /timed out after 250ms/,
          "a per-attempt timeout abort is classified as a timeout, with its duration",
        );
        return true;
      },
    );
    const elapsed = Date.now() - startedAt;
    assert.equal(server.requests.length, 3, "the full retry policy ran (timeout is retryable with backoff)");
    assert.ok(elapsed >= 700, `three timeout attempts and backoff elapsed (${elapsed}ms)`);
    assert.ok(elapsed < 10_000, "bounded by the retry policy, never a hang");
    assert.equal(telemetry.length, 3);
    assert.ok(telemetry.every((info) => info.ok === false && info.profileId === "mock"));
    // The classification rides the per-attempt telemetry too (auditability).
    assert.ok(
      telemetry.every((info) => /timed out after 250ms/.test(info.error ?? "")),
      `every timeout attempt's telemetry names the timeout: ${JSON.stringify(telemetry.map((info) => info.error))}`,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    await server.stop();
  }
});

test("PIN: a socket destroyed before any response byte (ECONNRESET/socket-hangup at request) is retryable and the fallback chain serves", async () => {
  const server = await new RawServer().start();
  const root = tempDir();
  try {
    // Primary: the server destroys the socket the moment the request arrives —
    // no status, no headers, no body. This is the socket-hangup / ECONNRESET
    // class at the request stage (vs the mid-body reset pinned above). The
    // fallback: a live profile on the same server.
    writeConfig(
      root,
      {
        "worker-reset": { tier: "local", baseUrl: server.url, model: "reset-model", timeoutMs: 5_000 },
        "worker-live": { tier: "local", baseUrl: server.url, model: "live-model" },
      },
      { router: "worker-live", worker: "worker-reset", utility: "worker-live" },
      { worker: ["worker-live"] },
    );
    server.always((_req, _res, socket) => {
      const model = typeof server.requests[server.requests.length - 1]?.model === "string"
        ? (server.requests[server.requests.length - 1].model as string)
        : "";
      if (model === "reset-model") {
        socket.destroy();
        return;
      }
      _res.writeHead(200, { "content-type": "application/json" });
      _res.end(okBody("served after socket hangup"));
    });
    const { router, telemetry } = buildRouter(root);
    const response = await router.route("worker").complete({ messages: [] });

    assert.equal(response.profileId, "worker-live", "the fallback served after the primary's socket resets");
    assert.equal(response.message.content, "served after socket hangup");
    // The reset is retryable-with-backoff (transient): the primary burned its
    // FULL retry policy before the chain was walked — never a terminal 4xx.
    const resetAttempts = server.requests.filter((request) => request.model === "reset-model");
    assert.equal(resetAttempts.length, 3, "a socket reset before any response byte is retried with backoff");
    const reset = telemetry.filter((info) => info.profileId === "worker-reset");
    const live = telemetry.filter((info) => info.profileId === "worker-live");
    assert.equal(reset.length, 3);
    assert.ok(reset.every((info) => info.ok === false && /is unreachable/.test(info.error ?? "")));
    assert.equal(live.length, 1);
    assert.ok(live[0].ok === true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    await server.stop();
  }
});

test("REGRESSION: persistent 5xx walks the fallback chain IN ORDER across multiple fallback profiles", async () => {
  const server = await new RawServer().start();
  const root = tempDir();
  try {
    writeConfig(
      root,
      {
        "worker-p": { tier: "local", baseUrl: server.url, model: "p-model", timeoutMs: 5_000 },
        "worker-f1": { tier: "local", baseUrl: server.url, model: "f1-model" },
        "worker-f2": { tier: "local", baseUrl: server.url, model: "f2-model" },
      },
      { router: "worker-f2", worker: "worker-p", utility: "worker-f2" },
      { worker: ["worker-f1", "worker-f2"] },
    );
    server.always((_req, res) => {
      const model = typeof server.requests[server.requests.length - 1]?.model === "string"
        ? (server.requests[server.requests.length - 1].model as string)
        : "";
      if (model === "p-model" || model === "f1-model") {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "down" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(okBody("third in the chain"));
    });
    const { router, telemetry } = buildRouter(root);
    const response = await router.route("worker").complete({ messages: [] });

    assert.equal(response.profileId, "worker-f2", "the second fallback in the chain served");
    assert.equal(response.message.content, "third in the chain");
    // The chain was walked IN ORDER: the primary burned its full retry policy
    // (5xx is retryable), then ONE attempt on f1, then one on f2.
    const models = server.requests.map((request) => request.model as string);
    assert.equal(models.filter((model) => model === "p-model").length, 3, "the primary ran its full retry policy");
    assert.ok(
      models.indexOf("f1-model") < models.indexOf("f2-model"),
      "fallback profiles are tried in chain order (f1 before f2)",
    );
    assert.equal(models.filter((model) => model === "f1-model").length, 1, "one attempt on the first fallback");
    const f1 = telemetry.filter((info) => info.profileId === "worker-f1");
    const f2 = telemetry.filter((info) => info.profileId === "worker-f2");
    assert.equal(f1.length, 1);
    assert.ok(f1[0].ok === false && /HTTP 500/.test(f1[0].error ?? ""));
    assert.equal(f2.length, 1);
    assert.ok(f2[0].ok === true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    await server.stop();
  }
});

// ---------------------------------------------------------------------------
// Enterprise-pilot gap pins: the abort actually releases the connection, a
// huge/garbage Retry-After never stalls the run, fallback chains that name the
// primary (or duplicate ids) never loop, and credentials follow config
// semantics (no Authorization header is fabricated for an unkeyed profile).
// ---------------------------------------------------------------------------

test("PIN: the per-attempt timeout ABORTS the in-flight request — the server-side socket is released, never left hanging", async () => {
  const server = await new RawServer().start();
  const root = tempDir();
  // Server-side connection tracking: every socket the client opens for a
  // timed-out attempt must be CLOSED by the client-side abort. A timeout that
  // only rejected the fetch promise without wiring the AbortController would
  // park connections on the hung endpoint until the server's own keep-alive
  // timeout (minutes) — an enterprise pilot cannot ship that.
  const sockets: import("node:net").Socket[] = [];
  let closed = 0;
  server.server.on("connection", (socket) => {
    sockets.push(socket);
    socket.on("close", () => {
      closed += 1;
    });
  });
  try {
    writeConfig(root, { mock: { tier: "local", baseUrl: server.url, model: "mock-model", timeoutMs: 200 } }, { router: "mock", worker: "mock", utility: "mock" });
    // Accepts the request and never answers: every attempt runs into the
    // per-attempt timeout abort.
    server.always((_req, _res) => {
      /* silence */
    });
    const { router, telemetry } = buildRouter(root);
    await assert.rejects(
      () => router.route("worker").complete({ messages: [] }),
      (error: Error) => {
        assert.match(error.message, /timed out after 200ms/);
        return true;
      },
    );
    assert.equal(server.requests.length, 3, "the full retry policy ran (3 timeout attempts)");
    assert.ok(sockets.length >= 3, `each timed-out attempt opened a connection (${sockets.length} sockets for 3 attempts)`);
    // Poll briefly: the close events fire as the aborts land.
    const deadline = Date.now() + 2_000;
    while (closed < sockets.length && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(
      closed,
      sockets.length,
      `every connection opened for the timed-out attempts was released server-side (closed ${closed}/${sockets.length}) — the AbortController is wired through fetch, no socket is left parked on the hung endpoint`,
    );
    assert.ok(telemetry.every((info) => info.ok === false && /timed out after 200ms/.test(info.error ?? "")));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    await server.stop();
  }
});

test("PIN: a 429 with a huge Retry-After stays bounded END TO END — the call returns in seconds, never a minute-scale stall", async () => {
  const server = await new RawServer().start();
  const root = tempDir();
  try {
    writeConfig(root, { mock: { tier: "local", baseUrl: server.url, model: "mock-model" } }, { router: "mock", worker: "mock", utility: "mock" });
    // The server asks for TWO HOURS of patience. The router must still retry
    // within the per-attempt cap (~5s), not park the run for the server's ask.
    server
      .on((_req, res) => {
        res.writeHead(429, { "content-type": "application/json", "retry-after": "7200" });
        res.end(JSON.stringify({ error: { message: "quota exhausted" } }));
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
    assert.equal(server.requests.length, 2, "one rate-limited attempt, one retry");
    // The capped wait was actually APPLIED (a regression to "ignore the
    // header" would retry in ~400ms)…
    assert.ok(elapsed >= 4_800, `the capped Retry-After wait was honored (elapsed ${elapsed}ms)`);
    // …and stayed bounded far, far below the server's 2-hour ask — the unit
    // cap is only real if it holds through the actual HTTP path.
    assert.ok(elapsed < 15_000, `no minute-scale stall (elapsed ${elapsed}ms, server asked for 7_200_000ms)`);
    // The failure telemetry names the CAPPED wait, so an operator reading the
    // audit trail is not told the run waited 2 hours.
    assert.match(telemetry[0].error ?? "", /honoring Retry-After of 5000ms/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    await server.stop();
  }
});

test("PIN: a 429 with an UNPARSEABLE Retry-After degrades to the plain linear backoff (no stall, no crash)", async () => {
  const server = await new RawServer().start();
  const root = tempDir();
  try {
    writeConfig(root, { mock: { tier: "local", baseUrl: server.url, model: "mock-model" } }, { router: "mock", worker: "mock", utility: "mock" });
    server
      .on((_req, res) => {
        // Not a delta-seconds, not an HTTP-date: garbage.
        res.writeHead(429, { "content-type": "application/json", "retry-after": "soon-ish, maybe" });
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
    assert.equal(server.requests.length, 2, "the garbage header is treated as absent: still retried");
    // The wait was the LINEAR BACKOFF (~400ms): not an instant retry (which
    // would hammer a rate-limited endpoint) and not a stall on garbage.
    assert.ok(elapsed >= 350, `the linear backoff applied (elapsed ${elapsed}ms)`);
    assert.ok(elapsed < 2_500, `no stall on an unparseable header (elapsed ${elapsed}ms)`);
    assert.ok(telemetry[0].ok === false && /HTTP 429/.test(telemetry[0].error ?? ""));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    await server.stop();
  }
});

test("PIN: a fallback chain naming the PRIMARY or duplicate ids never re-attempts them — the chain walks once and terminates", async () => {
  const server = await new RawServer().start();
  const root = tempDir();
  try {
    // The chain deliberately lists the primary FIRST and a DUPLICATE second:
    // a naive walk would re-run the primary (or the live profile twice),
    // doubling latency or looping. The de-duplicated walk must try exactly
    // the primary's own retry policy + ONE attempt on worker-live.
    writeConfig(
      root,
      {
        "worker-p": { tier: "local", baseUrl: server.url, model: "p-model", timeoutMs: 5_000 },
        "worker-live": { tier: "local", baseUrl: server.url, model: "live-model" },
      },
      { router: "worker-live", worker: "worker-p", utility: "worker-live" },
      { worker: ["worker-p", "worker-live", "worker-live"] },
    );
    server.always((_req, res) => {
      const model = typeof server.requests[server.requests.length - 1]?.model === "string"
        ? (server.requests[server.requests.length - 1].model as string)
        : "";
      if (model === "p-model") {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "down" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(okBody("served once"));
    });
    const { router, telemetry } = buildRouter(root);
    const response = await router.route("worker").complete({ messages: [] });

    assert.equal(response.profileId, "worker-live");
    assert.equal(response.message.content, "served once");
    // The primary ran exactly its own retry policy — it was NOT re-attempted
    // as a fallback link…
    const primaryAttempts = server.requests.filter((request) => request.model === "p-model");
    assert.equal(primaryAttempts.length, 3, "the primary appears in the chain but is never re-attempted through it");
    // …and the live fallback got exactly ONE attempt: neither the duplicate
    // chain entry nor the automatic same-purpose convention adds a second.
    const liveAttempts = server.requests.filter((request) => request.model === "live-model");
    assert.equal(liveAttempts.length, 1, "duplicated chain ids and the automatic convention de-duplicate");
    assert.equal(server.requests.length, 4, "the walk terminates after one bounded pass");
    const live = telemetry.filter((info) => info.profileId === "worker-live");
    assert.equal(live.length, 1);
    assert.ok(live[0].ok === true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    await server.stop();
  }
});

test("PIN: an unkeyed profile is attempted per config semantics with NO Authorization header; a keyed profile sends Bearer", async () => {
  const server = await new RawServer().start();
  const root = tempDir();
  const authorizations: Array<string | undefined> = [];
  const previousKey = process.env.AETHER_RESILIENCE_UNKEYED_TEST;
  try {
    // Capture the Authorization header of every request.
    server.always((req, res) => {
      const raw = req.headers.authorization;
      authorizations.push(Array.isArray(raw) ? raw[0] : raw);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(okBody());
    });
    // 1) No apiKeyEnv at all: auth is optional per the config contract (a
    // local llama.cpp endpoint has no credentials). The request MUST go out
    // without any Authorization header — never "Bearer undefined".
    writeConfig(
      root,
      {
        plain: { tier: "local", baseUrl: server.url, model: "plain-model" },
        keyed: { tier: "local", baseUrl: server.url, model: "keyed-model", apiKeyEnv: "AETHER_RESILIENCE_UNKEYED_TEST" },
      },
      { router: "plain", worker: "plain", utility: "plain" },
    );
    const { router } = buildRouter(root);
    const unkeyed = await router.route("worker").complete({ messages: [] });
    assert.equal(unkeyed.profileId, "plain", "an unkeyed profile is still attempted per config semantics");
    assert.equal(authorizations[0], undefined, "no Authorization header was fabricated for the unkeyed profile");

    // 2) An apiKeyEnv that resolves: exactly `Bearer <key>` — routed through
    // the purpose override so the keyed profile actually serves.
    process.env.AETHER_RESILIENCE_UNKEYED_TEST = "test-secret";
    const previousProfile = process.env.AETHER_WORKER_PROFILE;
    try {
      process.env.AETHER_WORKER_PROFILE = "keyed";
      const viaOverride = await router.route("worker").complete({ messages: [] });
      assert.equal(viaOverride.profileId, "keyed");
      assert.equal(authorizations[authorizations.length - 1], "Bearer test-secret");
    } finally {
      if (previousProfile === undefined) delete process.env.AETHER_WORKER_PROFILE;
      else process.env.AETHER_WORKER_PROFILE = previousProfile;
    }
    assert.equal(authorizations.filter((value) => value === undefined).length, 1, "only the keyed request carried credentials");
  } finally {
    if (previousKey === undefined) delete process.env.AETHER_RESILIENCE_UNKEYED_TEST;
    else process.env.AETHER_RESILIENCE_UNKEYED_TEST = previousKey;
    fs.rmSync(root, { recursive: true, force: true });
    await server.stop();
  }
});
