import test from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import { proxy } from "../src/proxy";

function status(method: string, headers: Record<string, string>): number {
  return proxy(new NextRequest("http://localhost:3000/api/run", { method, headers })).status;
}

test("proxy refuses rebound hosts and cross-origin mutations", () => {
  assert.equal(status("GET", { host: "evil.example:3000" }), 403);
  assert.equal(status("POST", { host: "localhost:3000", origin: "http://evil.example" }), 403);
  assert.equal(status("POST", { host: "localhost:3000", origin: "null" }), 403);
  assert.equal(status("POST", { host: "localhost:3000", origin: "http://localhost:3000" }), 200);
  assert.equal(status("POST", { host: "127.0.0.1:3000" }), 200);
  assert.equal(status("GET", { host: "[::1]:3000" }), 200);
});
