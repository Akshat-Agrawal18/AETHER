import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { countState, countUser, setCounting } from "../src/lib/count";

test("counts only the installed app, after the notice, once a day, until switched off", () => {
  const sent: string[] = [];
  const send = (async (_url: unknown, init?: { body?: unknown }) => {
    sent.push(String(init?.body));
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  const fresh = () => {
    process.env.AETHER_WORKSPACE = mkdtempSync(path.join(tmpdir(), "count-"));
  };
  delete process.env.DO_NOT_TRACK;
  delete process.env.AETHER_INSTALLED;

  fresh();
  setCounting(true);
  countUser(send);
  assert.equal(countState().active, false);
  assert.equal(sent.length, 0, "not the installed app");

  process.env.AETHER_INSTALLED = "1";
  countUser(send);
  assert.equal(sent.length, 0, "notice not seen yet");
  setCounting(true);
  countUser(send);
  countUser(send);
  assert.equal(sent.length, 1, "once a day");
  assert.deepEqual(Object.keys(JSON.parse(sent[0]!)).sort(), ["id", "k", "os", "p"]);

  fresh();
  setCounting(false);
  countUser(send);
  assert.equal(sent.length, 1, "switched off");

  fresh();
  process.env.DO_NOT_TRACK = "1";
  setCounting(true);
  countUser(send);
  assert.equal(sent.length, 1, "DO_NOT_TRACK");
  delete process.env.DO_NOT_TRACK;
  delete process.env.AETHER_INSTALLED;
});
