/**
 * @aether/plugin-sdk — service container, event bus, plugin definition and
 * hook aggregation tests.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { ServiceContainer, Services, serviceKey } from "../src/container";
import { EventBus } from "../src/events";
import { aggregateHooks, createLogger, definePlugin } from "../src/plugin";
import type { EffectDecision, KernelHooks } from "../src/types";

test("ServiceContainer registers, resolves, replaces and reports names", () => {
  const container = new ServiceContainer();
  const key = serviceKey<{ n: number }>("test.svc");
  assert.equal(container.has(key), false);
  assert.throws(() => container.resolve(key), /Service not registered: test.svc/);
  assert.equal(container.tryResolve(key), undefined);

  container.register(key, { n: 1 });
  assert.equal(container.has(key), true);
  assert.equal(container.resolve(key).n, 1);
  assert.deepEqual(container.names(), ["test.svc"]);

  container.register(key, { n: 2 });
  assert.equal(container.resolve(key).n, 2, "re-registration replaces");
});

test("ServiceContainer isolates listener failures and supports unsubscribe", () => {
  const container = new ServiceContainer();
  const seen: string[] = [];
  const off = container.onRegister((name) => {
    seen.push(name);
    throw new Error("listener explosion");
  });
  const key = serviceKey<unknown>("x");
  container.register(key, 1); // throwing listener must not break registration
  assert.deepEqual(seen, ["x"]);
  assert.equal(container.resolve(key), 1);
  off();
  container.register(serviceKey<unknown>("y"), 2);
  assert.deepEqual(seen, ["x"]);
});

test("ServiceContainer exposes the canonical Aether service keys", () => {
  const names = Object.values(Services).map((key) => key.name);
  assert.equal(new Set(names).size, names.length, "service key names are unique");
  for (const expected of ["config", "ledger", "snapshots", "tools", "models", "engine", "plugins", "provenance"]) {
    assert.ok(names.includes(expected), `missing service key: ${expected}`);
  }
});

test("EventBus delivers to subscribers and isolates failures", () => {
  const bus = new EventBus<number>();
  const received: number[] = [];
  bus.on((value) => received.push(value));
  bus.on(() => {
    throw new Error("broken subscriber");
  });
  const late = bus.on((value) => received.push(value * 10));
  bus.emit(1);
  assert.deepEqual(received, [1, 10]);
  assert.equal(bus.listenerCount(), 3);
  late();
  bus.emit(2);
  assert.deepEqual(received, [1, 10, 2], "unsubscribed listener no longer receives events");
  bus.clear();
  assert.equal(bus.listenerCount(), 0);
});

test("EventBus.off removes a specific listener", () => {
  const bus = new EventBus<string>();
  const seen: string[] = [];
  const listener = (value: string) => seen.push(value);
  bus.on(listener);
  bus.off(listener);
  bus.emit("x");
  assert.deepEqual(seen, []);
});

test("definePlugin defaults lifecycle callbacks to no-ops", async () => {
  const plugin = definePlugin({
    manifest: { name: "t", version: "1.0.0", description: "", capabilities: [] },
  });
  await plugin.onLoad({
    manifest: plugin.manifest,
    services: new ServiceContainer(),
    workspaceRoot: "/tmp",
    config: {} as never,
    log: createLogger("t"),
  });
  await plugin.onUnload();
  assert.equal(plugin.hooks, undefined);
});

test("aggregateHooks: first onEffect denial wins, throwing hooks fail closed", async () => {
  const order: string[] = [];
  const hooks: KernelHooks[] = [
    {
      onEffect: async () => {
        order.push("a");
        return { allow: true } satisfies EffectDecision;
      },
    },
    {
      onEffect: async () => {
        order.push("b");
        return { allow: false, reason: "second denies" };
      },
    },
    {
      onEffect: async () => {
        order.push("c");
        return { allow: true } satisfies EffectDecision;
      },
    },
  ];
  const aggregated = aggregateHooks(hooks);
  assert.ok(aggregated?.onEffect);
  const decision = await aggregated!.onEffect({
    tool: "file_write",
    args: {},
    sessionId: "s",
    workspaceRoot: "/tmp",
  });
  assert.equal(decision.allow, false);
  assert.deepEqual(order, ["a", "b"], "evaluation stops at the first denial");

  const throwing: KernelHooks[] = [
    {
      onEffect: async () => {
        throw new Error("sandbox broken");
      },
    },
  ];
  const failClosed = await aggregateHooks(throwing)!.onEffect({
    tool: "file_write",
    args: {},
    sessionId: "s",
    workspaceRoot: "/tmp",
  });
  assert.equal(failClosed.allow, false);
  assert.match(failClosed.reason ?? "", /fail closed/);
});

test("aggregateHooks: onEvent fans out to all hooks with isolated failures", async () => {
  const seen: string[] = [];
  const hooks: KernelHooks[] = [
    { onEvent: (event) => void seen.push(`a:${event.kind}`) },
    {
      onEvent: () => {
        throw new Error("observer down");
      },
    },
    { onEvent: (event) => void seen.push(`c:${event.kind}`) },
  ];
  await aggregateHooks(hooks)!.onEvent({
    eventId: "e",
    sessionId: "s",
    timestampMs: 0,
    kind: "tool_call",
  });
  assert.deepEqual(seen, ["a:tool_call", "c:tool_call"]);
});

test("aggregateHooks: onWorkerContext chains snapshots and skips failures", async () => {
  const hooks: KernelHooks[] = [
    {
      onWorkerContext: async (ctx) => ({ ...ctx, tokensUsed: ctx.tokensUsed - 100 }),
    },
    {
      onWorkerContext: async () => {
        throw new Error("compactor down");
      },
    },
    {
      onWorkerContext: async (ctx) => ({ ...ctx, tokensUsed: Math.floor(ctx.tokensUsed / 2) }),
    },
  ];
  const result = await aggregateHooks(hooks)!.onWorkerContext({
    sessionId: "s",
    workerId: "w",
    goal: "g",
    messages: [],
    tokenBudget: 1000,
    tokensUsed: 900,
  });
  assert.equal(result.tokensUsed, 400, "900 - 100 = 800, halved = 400");
});

test("aggregateHooks returns undefined for an empty hook list", () => {
  assert.equal(aggregateHooks([]), undefined);
});

test("REGRESSION (fuzz): an onEffect hook returning a malformed decision fails CLOSED, never silently allows", async () => {
  // A garbage return (a forgotten return, a string, an object without a
  // boolean allow) used to fall through the aggregator as an implicit ALLOW —
  // a fail-OPEN hole in the mutating-effect trust boundary.
  const garbage: unknown[] = [undefined, null, 42, "allow", {}, { allow: "yes" }, { allow: 1 }];
  for (const reply of garbage) {
    const hooks: KernelHooks[] = [{ onEffect: async () => reply as unknown as EffectDecision }];
    const aggregated = aggregateHooks(hooks);
    assert.ok(aggregated?.onEffect, "onEffect aggregated");
    const decision = await aggregated.onEffect({
      tool: "file_write",
      args: {},
      sessionId: "s",
      workspaceRoot: "/tmp",
    });
    assert.equal(decision.allow, false, `garbage decision ${JSON.stringify(reply)} must fail closed`);
    assert.match(decision.reason ?? "", /malformed decision \(fail closed\)/);
  }
});

test("aggregateHooks: a well-formed allow decision from every hook still allows the effect", async () => {
  const hooks: KernelHooks[] = [
    { onEffect: async () => ({ allow: true } satisfies EffectDecision) },
    { onEffect: async () => ({ allow: true } satisfies EffectDecision) },
  ];
  const decision = await aggregateHooks(hooks)!.onEffect({
    tool: "file_write",
    args: {},
    sessionId: "s",
    workspaceRoot: "/tmp",
  });
  assert.deepEqual(decision, { allow: true });
});
