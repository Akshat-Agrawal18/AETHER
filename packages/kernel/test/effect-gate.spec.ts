/**
 * @aether/kernel — effect boundary gate tests: path containment, reserved
 * areas, blocked patterns, write limits, command allow-list, URL policy, cwd
 * and timeout validation, and child-environment sanitization.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { EffectGate } from "../src/effect-gate";
import { defaultConfig } from "@aether/plugin-sdk";
import type { ToolCallRequest } from "@aether/plugin-sdk";

const ROOT = "/tmp/aether-gate-workspace";

function makeGate(overrides: Record<string, unknown> = {}): EffectGate {
  const config = defaultConfig(ROOT);
  Object.assign(config.effect, overrides);
  return new EffectGate(config.effect, ROOT);
}

function call(tool: string, args: Record<string, unknown>): ToolCallRequest {
  return { tool, args, sessionId: "sess_test" };
}

test("file tools accept workspace-relative paths", () => {
  const gate = makeGate();
  assert.deepEqual(gate.checkTool(call("file_read", { path: "index.html" })), { allowed: true });
  assert.deepEqual(gate.checkTool(call("file_write", { path: "sub/dir/app.ts", content: "x" })), {
    allowed: true,
  });
});

test("file tools reject traversal, absolute escapes and empty paths", () => {
  const gate = makeGate();
  for (const bad of ["../escape.txt", "a/../../escape.txt", "/etc/passwd", ""]) {
    const decision = gate.checkTool(call("file_write", { path: bad, content: "x" }));
    assert.equal(decision.allowed, false, `path "${bad}" must be denied`);
    assert.ok(decision.reason, "denials carry a reason");
  }
  const nonString = gate.checkTool(call("file_read", { path: 42 }));
  assert.equal(nonString.allowed, false);
});

test("file tools reject reserved .aether and .git paths at any depth", () => {
  const gate = makeGate();
  for (const reserved of [".aether/ledger.db", "sub/.git/config", ".aether", ".git"]) {
    const decision = gate.checkTool(call("file_write", { path: reserved, content: "x" }));
    assert.equal(decision.allowed, false, `reserved path "${reserved}" must be denied`);
  }
});

test("blocked path patterns reject matching relative paths", () => {
  const gate = makeGate({ blockedPathPatterns: ["^secrets/", "\\.env"] });
  assert.equal(gate.checkTool(call("file_write", { path: "secrets/key.txt", content: "x" })).allowed, false);
  assert.equal(gate.checkTool(call("file_write", { path: ".env", content: "x" })).allowed, false);
  assert.equal(gate.checkTool(call("file_write", { path: "src/.env.example", content: "x" })).allowed, false);
  assert.deepEqual(gate.checkTool(call("file_write", { path: "src/app.ts", content: "x" })), {
    allowed: true,
  });
});

test("file_write enforces the content type and byte budget", () => {
  const gate = makeGate({ maxFileWriteBytes: 10 });
  assert.equal(gate.checkTool(call("file_write", { path: "a.txt", content: 7 })).allowed, false);
  assert.equal(gate.checkTool(call("file_write", { path: "a.txt", content: "12345678" })).allowed, true);
  const tooBig = gate.checkTool(call("file_write", { path: "a.txt", content: "12345678901" }));
  assert.equal(tooBig.allowed, false);
  assert.match(tooBig.reason ?? "", /exceeds maxFileWriteBytes/);
});

test("shell_exec enforces a bare, allow-listed argv[0]", () => {
  const gate = makeGate();
  assert.deepEqual(gate.checkTool(call("shell_exec", { command: ["node", "--version"] })), {
    allowed: true,
  });
  for (const bad of [["rm", "-rf", "/"], ["/bin/rm", "-rf"], ["../node"], ["a/b/c"], []]) {
    const decision = gate.checkTool(call("shell_exec", { command: bad }));
    assert.equal(decision.allowed, false, `command [${bad.join(" ")}] must be denied`);
  }
  assert.equal(gate.checkTool(call("shell_exec", { command: "node" })).allowed, false);
  assert.equal(gate.checkTool(call("shell_exec", { command: [42] })).allowed, false);
});

test("shell_exec validates cwd and timeoutMs", () => {
  const gate = makeGate();
  assert.equal(gate.checkTool(call("shell_exec", { command: ["node"], cwd: "../outside" })).allowed, false);
  assert.equal(gate.checkTool(call("shell_exec", { command: ["node"], cwd: "sub/dir" })).allowed, true);
  assert.equal(gate.checkTool(call("shell_exec", { command: ["node"], timeoutMs: -1 })).allowed, false);
  assert.equal(gate.checkTool(call("shell_exec", { command: ["node"], timeoutMs: "soon" })).allowed, false);
  assert.equal(gate.checkTool(call("shell_exec", { command: ["node"], timeoutMs: 5000 })).allowed, true);
});

test("URL arguments must be loopback or allow-listed", () => {
  const gate = makeGate({ allowedDomains: ["api.example.com"] });
  assert.equal(
    gate.checkTool(call("shell_exec", { command: ["node", "http://127.0.0.1:8080/v1"] })).allowed,
    true,
  );
  assert.equal(
    gate.checkTool(call("shell_exec", { command: ["node", "https://api.example.com/x"] })).allowed,
    true,
  );
  const evil = gate.checkTool(call("shell_exec", { command: ["node", "https://evil.example.net/x"] }));
  assert.equal(evil.allowed, false);
  assert.match(evil.reason ?? "", /not allow-listed/);
  assert.equal(gate.checkDomain("https://localhost:3000"), true);
  assert.equal(gate.checkDomain("https://10.0.0.1"), false);
  assert.equal(gate.checkDomain("not-a-url"), false);
});

test("non-file tools pass through the gate untouched", () => {
  const gate = makeGate();
  assert.deepEqual(gate.checkTool(call("some_custom_tool", {})), { allowed: true });
});

test("sanitizeEnv passes through only the configured variables", () => {
  const gate = makeGate({ envPassthrough: ["PATH", "AETHER_OK"] });
  const previous = { ...process.env };
  try {
    process.env.PATH = "/usr/bin";
    process.env.AETHER_OK = "yes";
    process.env.SECRET_TOKEN = "leak-me";
    const env = gate.sanitizeEnv();
    assert.equal(env.PATH, "/usr/bin");
    assert.equal(env.AETHER_OK, "yes");
    assert.equal("SECRET_TOKEN" in env, false, "credentials never reach children");
  } finally {
    process.env = previous;
  }
});

// ---------------------------------------------------------------------------
// v2: argument-origin trust boundary
// ---------------------------------------------------------------------------

function sourcedCall(tool: string, args: Record<string, unknown>, sources: string[]): ToolCallRequest {
  return { tool, args, sessionId: "sess_test", sources: sources as ToolCallRequest["sources"] };
}

test("untrusted sources driving high-impact tools are FLAGGED under the default policy", () => {
  const gate = makeGate();
  // tool_output + external_web are untrusted; shell_exec and file mutations
  // are high-impact. Under `flag` the call is allowed but the crossing is
  // recorded for the ledger payload and the provenance WHY channel.
  const shell = gate.checkTool(sourcedCall("shell_exec", { command: ["node", "--check", "x.js"] }, ["user_prompt", "external_web"]));
  assert.equal(shell.allowed, true);
  assert.deepEqual(shell.trustFlags, ["untrusted:external_web -> shell_exec"]);

  const write = gate.checkTool(sourcedCall("file_write", { path: "a.txt", content: "x" }, ["user_prompt", "tool_output", "memory"]));
  assert.equal(write.allowed, true);
  assert.deepEqual(write.trustFlags, ["untrusted:tool_output -> file_write"]);

  // Trusted-only lineages never produce flags.
  const clean = gate.checkTool(sourcedCall("file_write", { path: "a.txt", content: "x" }, ["user_prompt", "workspace_file", "memory"]));
  assert.deepEqual(clean, { allowed: true });

  // Reads are not high-impact: untrusted sources reading never trip the gate.
  const read = gate.checkTool(sourcedCall("file_read", { path: "a.txt" }, ["external_web"]));
  assert.deepEqual(read, { allowed: true });

  // Unknown source labels are ignored by the trust filter.
  const bogus = gate.checkTool(sourcedCall("file_write", { path: "a.txt", content: "x" }, ["user_prompt", "garbage"]));
  assert.deepEqual(bogus, { allowed: true });
});

test("untrusted sources driving high-impact tools are DENIED under the hard policy", () => {
  const gate = makeGate({ untrustedSourceAction: "deny" });
  const shell = gate.checkTool(sourcedCall("shell_exec", { command: ["node", "--check", "x.js"] }, ["user_prompt", "external_web"]));
  assert.equal(shell.allowed, false);
  assert.match(shell.reason ?? "", /untrusted lineage \(external_web\)/);
  assert.match(shell.reason ?? "", /untrustedSourceAction=deny/);

  const patch = gate.checkTool(sourcedCall("file_patch", { path: "a.txt", find: "a", replace: "b" }, ["tool_output"]));
  assert.equal(patch.allowed, false);
  assert.match(patch.reason ?? "", /untrusted lineage \(tool_output\)/);

  // Trusted lineages are unaffected by the hard policy.
  const clean = gate.checkTool(sourcedCall("file_write", { path: "a.txt", content: "x" }, ["user_prompt", "workspace_file"]));
  assert.deepEqual(clean, { allowed: true });
});

// ---------------------------------------------------------------------------
// v2 hardening: URL host parsing against encoded IP forms
// ---------------------------------------------------------------------------

test("URL host policy: canonical loopback spellings pass, encoded private ranges are denied", () => {
  const gate = makeGate({ allowedDomains: ["api.example.com"] });
  // Loopback in any spelling that the WHATWG parser normalizes to 127.0.0.1,
  // plus the canonical IPv6 form and trailing-dot localhost.
  for (const loopback of [
    "http://127.0.0.1:8080/v1",
    "http://[::1]:8080/",
    "http://2130706433/", // decimal 127.0.0.1
    "http://0177.0.0.1/", // octal 127.0.0.1
    "http://0x7f000001/", // hex 127.0.0.1
    "http://127.1/", // abbreviated 127.0.0.1
    "http://localhost.:3000/",
  ]) {
    assert.equal(gate.checkDomain(loopback), true, `${loopback} is loopback`);
  }
  // Private/link-local/spoofed hosts in ANY spelling are denied (deny-by-default).
  for (const hostile of [
    "http://3232235521/", // decimal 192.168.0.1
    "http://10.0.0.1/",
    "http://192.168.0.1/",
    "http://172.16.0.1/",
    "http://169.254.169.254/",
    "http://[::ffff:127.0.0.1]/", // non-canonical IPv6-mapped form
    "http://0.0.0.0:8080/",
    "http://127.0.0.1.evil.com/",
  ]) {
    assert.equal(gate.checkDomain(hostile), false, `${hostile} must be denied`);
  }
  // Allow-listed domains still pass; the same matrix applies to argv tokens.
  assert.equal(gate.checkDomain("https://api.example.com/x"), true);
  const denied = gate.checkTool(call("shell_exec", { command: ["node", "http://3232235521/"] }));
  assert.equal(denied.allowed, false);
  assert.match(denied.reason ?? "", /not allow-listed/);
  const allowed = gate.checkTool(call("shell_exec", { command: ["node", "http://2130706433/v1"] }));
  assert.deepEqual(allowed, { allowed: true }, "an encoded loopback is recognized as loopback");
});

// ---------------------------------------------------------------------------
// v3 hardening: determinism — the gate is stateless, decision-identical and
// free of wall-clock or randomness in its outputs
// ---------------------------------------------------------------------------

test("gate decisions are pure: repeated checks return identical decisions", () => {
  const gate = makeGate();
  const requests: ToolCallRequest[] = [
    call("file_write", { path: "sub/app.ts", content: "x" }),
    call("file_write", { path: "../escape.txt", content: "x" }),
    call("shell_exec", { command: ["node", "http://10.0.0.1/"] }),
    call("file_read", { path: ".aether/ledger.db" }),
  ];
  for (const request of requests) {
    const first = gate.checkTool(request);
    const second = gate.checkTool(request);
    assert.deepEqual(second, first, `decision for ${request.tool} is stable`);
    assert.deepEqual(first, gate.checkTool({ ...request, args: { ...request.args } }), "no hidden state");
  }
  // The env sanitizer is equally pure.
  assert.deepEqual(gate.sanitizeEnv(), gate.sanitizeEnv());
});

// ---------------------------------------------------------------------------
// v5 hardening: malformed lineage metadata must fail closed, not pass silently
// ---------------------------------------------------------------------------

test("REGRESSION: malformed sources (non-array) on a mutating tool fail closed instead of crashing or passing", () => {
  const gate = makeGate();
  // Pre-fix: a string sources value made checkTrustBoundary THROW
  // (sources.filter is not a function); other malformed shapes failed OPEN
  // through the trust filter instead of being refused.
  const malformed = {
    tool: "file_write",
    args: { path: "a.txt", content: "x" },
    sessionId: "sess_test",
    sources: "external_web",
  } as unknown as ToolCallRequest;
  const decision = gate.checkTool(malformed);
  assert.equal(decision.allowed, false, "malformed lineage metadata must not silently pass the trust boundary");
  assert.match(decision.reason ?? "", /"sources" must be an array/);
  // Well-formed lineages are unaffected in both directions.
  assert.deepEqual(gate.checkTool(sourcedCall("file_write", { path: "a.txt", content: "x" }, ["user_prompt"])), {
    allowed: true,
  });
  const untrusted = gate.checkTool(sourcedCall("file_write", { path: "a.txt", content: "x" }, ["external_web"]));
  assert.equal(untrusted.allowed, true);
  assert.deepEqual(untrusted.trustFlags, ["untrusted:external_web -> file_write"]);
});

// ---------------------------------------------------------------------------
// v4 hardening: the write byte budget must cover file_patch payloads too
// ---------------------------------------------------------------------------

test("file_patch find/replace payloads are bounded by maxFileWriteBytes (no budget bypass)", () => {
  const gate = makeGate({ maxFileWriteBytes: 64 });
  const huge = "x".repeat(65);
  // Pre-fix, only file_write's content was budgeted: a caller could route an
  // arbitrarily large write payload through file_patch's replace string.
  const deniedFind = gate.checkTool(call("file_patch", { path: "a.txt", find: huge, replace: "y" }));
  assert.equal(deniedFind.allowed, false);
  assert.match(deniedFind.reason ?? "", /file_patch: "find" is 65 bytes and exceeds maxFileWriteBytes/);

  const deniedReplace = gate.checkTool(call("file_patch", { path: "a.txt", find: "a", replace: huge }));
  assert.equal(deniedReplace.allowed, false);
  assert.match(deniedReplace.reason ?? "", /file_patch: "replace" is 65 bytes and exceeds maxFileWriteBytes/);

  // Within the budget: allowed (type errors remain the tool layer's loud job).
  assert.deepEqual(gate.checkTool(call("file_patch", { path: "a.txt", find: "a", replace: "y".repeat(64) })), {
    allowed: true,
  });
  // Non-string payloads are not gate-denied; they fail loudly in the tool layer.
  assert.deepEqual(gate.checkTool(call("file_patch", { path: "a.txt", find: 42, replace: "y" })), {
    allowed: true,
  });
});

test("blocked patterns ignore case on case-insensitive platforms", () => {
  const gate = makeGate({ blockedPathPatterns: ["\\.env$"] });
  const insensitive = process.platform === "win32" || process.platform === "darwin";
  assert.equal(gate.checkTool(call("file_read", { path: ".ENV" })).allowed, !insensitive);
});
