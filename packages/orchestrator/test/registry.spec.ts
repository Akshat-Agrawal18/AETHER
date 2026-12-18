/**
 * @aether/orchestrator — hot-reloadable plugin registry tests: registration
 * lifecycle, directory loading, hook aggregation and filesystem-driven hot
 * reload, all against a real temp plugin directory.
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PluginRegistry, isPluginFilename } from "../src/registry";
import { ServiceContainer, Services, defaultConfig, definePlugin } from "@aether/plugin-sdk";
import type { KernelHooks } from "@aether/plugin-sdk";

function makeRegistry(hooksSeen: KernelHooks[] = []): {
  registry: PluginRegistry;
  root: string;
  services: ServiceContainer;
  ledgerEvents: () => Array<Record<string, unknown>>;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aether-registry-"));
  const config = defaultConfig(root);
  const services = new ServiceContainer();
  // A tiny ledger stand-in that captures plugin lifecycle events.
  const events: Array<Record<string, unknown>> = [];
  services.register(Services.Ledger, {
    appendEvent: (input: { kind: string; payload?: unknown }) => {
      events.push({ kind: input.kind, payload: input.payload });
    },
  } as never);
  const registry = new PluginRegistry({
    workspaceRoot: root,
    config,
    services,
    onHooksChanged: (hooks) => hooksSeen.push(hooks ?? ({} as KernelHooks)),
  });
  return {
    registry,
    root,
    services,
    ledgerEvents: () => events.map((event) => event as Record<string, unknown>),
  };
}

// A plugin module as a plain object (no SDK import: plugin files may live in
// workspaces without a resolvable node_modules chain).
const GOOD_PLUGIN = `
module.exports = {
  manifest: { name: 'sample', version: '2.0.0', description: 'd', capabilities: ['x'] },
  hooks: { onEffect: async () => ({ allow: true }) },
};
`;

test("registerPlugin runs lifecycle callbacks and records ledger events", async () => {
  const seen: KernelHooks[] = [];
  const { registry, root, ledgerEvents } = makeRegistry(seen);
  try {
    let loaded = false;
    const plugin = definePlugin({
      manifest: { name: "sample", version: "1.0.0", description: "", capabilities: ["a"] },
      onLoad: () => {
        loaded = true;
      },
    });
    await registry.registerPlugin(plugin);
    assert.equal(loaded, true);
    assert.equal(registry.getActive().length, 1);
    assert.equal(registry.getActive()[0].manifest.name, "sample");

    const lifecycle = ledgerEvents().filter((event) => event.kind === "plugin_loaded");
    assert.equal(lifecycle.length, 1);

    // Registering an invalid plugin fails descriptively.
    await assert.rejects(
      () => registry.registerPlugin({ manifest: { name: "", version: "1", description: "", capabilities: [] }, onLoad: async () => {}, onUnload: async () => {} }),
      /manifest\.name/,
    );

    await registry.unload("sample");
    assert.equal(registry.getActive().length, 0);
    assert.ok(ledgerEvents().some((event) => event.kind === "plugin_unloaded"));
    // Hooks changed notifications fired for load and unload.
    assert.ok(seen.length >= 2);
  } finally {
    await registry.stopWatch();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("loadDirectory loads *.plugin.{js,cjs} modules and rejects broken ones", async () => {
  const { registry, root } = makeRegistry();
  try {
    const dir = path.join(root, ".aether", "plugins");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "sample.plugin.cjs"), GOOD_PLUGIN, "utf8");
    fs.writeFileSync(
      path.join(dir, "broken.plugin.cjs"),
      "module.exports = { manifest: { name: 1 } };",
      "utf8",
    );
    fs.writeFileSync(path.join(dir, "ignored.txt"), "not a plugin", "utf8");

    const names = await registry.loadDirectory(dir);
    assert.deepEqual(names, ["sample"]);
    assert.equal(registry.getActive().length, 1);
  } finally {
    await registry.stopWatch();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("hot reload: a plugin file change reloads the plugin without a restart", async () => {
  const { registry, root } = makeRegistry();
  try {
    const dir = path.join(root, ".aether", "plugins");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "sample.plugin.cjs");
    fs.writeFileSync(
      file,
      `
module.exports = {
  manifest: { name: 'sample', version: '1.0.0', description: '', capabilities: [] },
  hooks: { onEffect: async () => ({ allow: true }) },
};
`,
      "utf8",
    );
    const first = await registry.loadDirectory(dir);
    assert.deepEqual(first, ["sample"]);
    assert.equal(registry.getActive()[0].manifest.version, "1.0.0");

    registry.startWatch();
    // Rewrite the plugin with a new version and a denial hook.
    fs.writeFileSync(
      file,
      `
module.exports = {
  manifest: { name: 'sample', version: '2.0.0', description: '', capabilities: [] },
  hooks: { onEffect: async () => ({ allow: false, reason: 'v2 denies everything' }) },
};
`,
      "utf8",
    );

    // Wait for the debounced watcher to reload the module.
    await waitFor(() => registry.getActive()[0]?.manifest.version === "2.0.0", 5000);
    const hooks = registry.aggregateHooks();
    const decision = await hooks?.onEffect?.({
      tool: "file_write",
      args: {},
      sessionId: "s",
      workspaceRoot: root,
    });
    assert.equal(decision?.allow, false, "the reloaded hook is live without a restart");

    // Deleting the file unloads the plugin.
    fs.rmSync(file);
    await waitFor(() => registry.getActive().length === 0, 5000);
  } finally {
    await registry.stopWatch();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("aggregateHooks combines registered plugin hooks", async () => {
  const { registry, root } = makeRegistry();
  try {
    const observed: string[] = [];
    await registry.registerPlugin(
      definePlugin({
        manifest: { name: "observer", version: "1.0.0", description: "", capabilities: [] },
        hooks: { onEvent: (event) => void observed.push(event.kind) },
      }),
    );
    const hooks = registry.aggregateHooks();
    assert.ok(hooks?.onEvent);
    await hooks!.onEvent!({ eventId: "e", sessionId: "s", timestampMs: 0, kind: "plugin_loaded" });
    assert.deepEqual(observed, ["plugin_loaded"]);
  } finally {
    await registry.stopWatch();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("reload() without a tracked source fails with guidance", async () => {
  const { registry, root } = makeRegistry();
  try {
    await assert.rejects(() => registry.reload("sample"), /no source file is tracked/);
  } finally {
    await registry.stopWatch();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("isPluginFilename accepts plain plugin basenames and rejects traversal shapes", () => {
  assert.equal(isPluginFilename("sample.plugin.cjs"), true);
  assert.equal(isPluginFilename("a.b.plugin.js"), true);
  assert.equal(isPluginFilename("../escape.plugin.cjs"), false, "no parent traversal");
  assert.equal(isPluginFilename("dir/x.plugin.cjs"), false, "no path separators");
  assert.equal(isPluginFilename("dir\\x.plugin.cjs"), false, "no windows separators");
  assert.equal(isPluginFilename("."), false);
  assert.equal(isPluginFilename(".."), false);
  assert.equal(isPluginFilename(""), false);
  assert.equal(isPluginFilename("x.plugin.cjs\0"), false, "no NUL bytes");
  assert.equal(isPluginFilename("notplugin.txt"), false, "must match the plugin pattern");
});

test("REGRESSION: a reload whose module is broken keeps the previous plugin active", async () => {
  const { registry, root } = makeRegistry();
  try {
    const dir = path.join(root, ".aether", "plugins");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "sample.plugin.cjs");
    fs.writeFileSync(file, GOOD_PLUGIN, "utf8");
    await registry.loadDirectory(dir);
    assert.equal(registry.getActive()[0].manifest.version, "2.0.0");

    // A syntactically broken rewrite: the require itself fails, so the old
    // registration is never touched.
    fs.writeFileSync(file, "module.exports = {", "utf8");
    await assert.rejects(() => registry.reload("sample"), /SyntaxError/);
    assert.equal(registry.getActive().length, 1, "the previous plugin stays registered");
    assert.equal(registry.getActive()[0].manifest.version, "2.0.0");

    // A semantically broken rewrite (invalid manifest) behaves the same.
    fs.writeFileSync(file, "module.exports = { manifest: { name: 1 } };", "utf8");
    await assert.rejects(() => registry.reload("sample"), /manifest\.name/);
    assert.equal(registry.getActive()[0].manifest.version, "2.0.0");
  } finally {
    await registry.stopWatch();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("REGRESSION: a reload whose onLoad fails rolls back to the previous registration", async () => {
  const { registry, root } = makeRegistry();
  try {
    const dir = path.join(root, ".aether", "plugins");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "sample.plugin.cjs");
    fs.writeFileSync(
      file,
      `
module.exports = {
  manifest: { name: 'sample', version: '1.0.0', description: '', capabilities: [] },
  hooks: { onEffect: async () => ({ allow: true }) },
};
`,
      "utf8",
    );
    await registry.loadDirectory(dir);
    assert.equal(registry.getActive()[0].manifest.version, "1.0.0");

    // A module that loads fine but fails at onLoad: without rollback the
    // unload already happened and the plugin would silently disappear.
    fs.writeFileSync(
      file,
      `
module.exports = {
  manifest: { name: 'sample', version: '2.0.0', description: '', capabilities: [] },
  onLoad: async () => { throw new Error('v2 onLoad exploded'); },
};
`,
      "utf8",
    );
    await assert.rejects(() => registry.reload("sample"), /v2 onLoad exploded/);
    assert.equal(registry.getActive().length, 1, "the previous plugin was restored");
    assert.equal(registry.getActive()[0].manifest.version, "1.0.0");
    // The restored plugin's hooks are live again.
    const decision = await registry.aggregateHooks()?.onEffect?.({
      tool: "file_write",
      args: {},
      sessionId: "s",
      workspaceRoot: root,
    });
    assert.equal(decision?.allow, true);
    // The source file is still tracked, so a fixed rewrite hot-reloads.
    fs.writeFileSync(file, GOOD_PLUGIN, "utf8");
    await registry.reload("sample");
    assert.equal(registry.getActive()[0].manifest.version, "2.0.0");
  } finally {
    await registry.stopWatch();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a reload that renames the plugin re-registers under the new name", async () => {
  const { registry, root } = makeRegistry();
  try {
    const dir = path.join(root, ".aether", "plugins");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "sample.plugin.cjs");
    fs.writeFileSync(file, GOOD_PLUGIN, "utf8");
    await registry.loadDirectory(dir);
    assert.ok(registry.getActive().some((entry) => entry.manifest.name === "sample"));

    // The rewritten module renames the plugin: the old registration retires.
    fs.writeFileSync(
      file,
      `
module.exports = {
  manifest: { name: 'renamed', version: '3.0.0', description: '', capabilities: [] },
};
`,
      "utf8",
    );
    await registry.reload("sample");
    assert.deepEqual(
      registry.getActive().map((entry) => entry.manifest.name),
      ["renamed"],
    );
    // The new name is the one tracked against the file now.
    await registry.reload("renamed");
    assert.deepEqual(
      registry.getActive().map((entry) => entry.manifest.name),
      ["renamed"],
    );
  } finally {
    await registry.stopWatch();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("REGRESSION: a rename-and-fail reload restores the old registration and tracking", async () => {
  const { registry, root } = makeRegistry();
  try {
    const dir = path.join(root, ".aether", "plugins");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "sample.plugin.cjs");
    fs.writeFileSync(
      file,
      `
module.exports = {
  manifest: { name: 'sample', version: '1.0.0', description: '', capabilities: [] },
  hooks: { onEffect: async () => ({ allow: true }) },
};
`,
      "utf8",
    );
    await registry.loadDirectory(dir);

    // Renamed AND broken at onLoad: the old name must come back and stay
    // tracked against the file so a fix can hot-reload.
    fs.writeFileSync(
      file,
      `
module.exports = {
  manifest: { name: 'renamed', version: '2.0.0', description: '', capabilities: [] },
  onLoad: async () => { throw new Error('renamed onLoad exploded'); },
};
`,
      "utf8",
    );
    await assert.rejects(() => registry.reload("sample"), /renamed onLoad exploded/);
    assert.deepEqual(
      registry.getActive().map((entry) => entry.manifest.name),
      ["sample"],
      "the old registration was restored",
    );
    // The file is still tracked for the old name: a fixed rewrite reloads.
    fs.writeFileSync(file, GOOD_PLUGIN, "utf8");
    await registry.reload("sample");
    assert.equal(registry.getActive()[0].manifest.version, "2.0.0");
  } finally {
    await registry.stopWatch();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail("condition not reached within timeout");
}
