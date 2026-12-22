/**
 * AETHER composition root.
 *
 * `bootstrapRuntime` is the single place where the four layers meet: it
 * constructs the kernel (Layer 1), the model router + router-and-worker engine
 * + plugin registry (Layer 2), loads the self-evolving core plugins
 * (Layer 3) and hands a fully wired runtime to the studio API routes and the
 * CLI (Layer 4). Sibling packages are required at runtime through the
 * structural contracts in `./contracts` so no layer ever imports another
 * layer's implementation at compile time.
 */

import {
  EventBus,
  ServiceContainer,
  Services,
  createLogger,
  errorMessage,
  loadConfig,
  truncateTail,
  type AetherConfig,
  type EngineEvent,
  type EngineService,
  type KernelHooks,
  type LedgerStore,
  type ModelRouterService,
  type PluginRegistryService,
  type ProvenanceService,
  type SleepResult,
  type SnapshotStore,
  type ToolExecutor,
} from '@aether/plugin-sdk';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { KernelHealth, KernelLike, KernelModule, OrchestratorModule, PluginsModule } from './contracts';

export interface BootstrapOptions {
  /** Explicit aether.config.json path (defaults to `<workspace>/.aether/aether.config.json`). */
  configPath?: string;
  /** Explicit models.config.json path (defaults to the workspace resolution order). */
  modelsConfigPath?: string;
  /** Recovery escape hatch: disables world-sim shadow verification. */
  disableWorldSim?: boolean;
}

export interface AetherRuntime {
  workspaceRoot: string;
  config: AetherConfig;
  container: ServiceContainer;
  events: EventBus<EngineEvent>;
  kernel: KernelLike;
  ledger: LedgerStore;
  snapshots: SnapshotStore;
  models: ModelRouterService;
  registry: PluginRegistryService;
  engine: EngineService;
  provenance: ProvenanceService;
  /** Offline sleep consolidation (`aether sleep`). */
  runSleep(): Promise<SleepResult>;
  shutdown(): void;
}

/**
 * Boots the AETHER runtime for a workspace. All plugin registrations are
 * awaited, so once the returned promise resolves the kernel hooks are live
 * and the engine is ready to run. The ledger database and the hidden snapshot
 * repository are created on demand.
 */
export async function bootstrapRuntime(workspaceRootInput: string, options: BootstrapOptions = {}): Promise<AetherRuntime> {
  const log = createLogger('runtime');
  const config = loadConfig(workspaceRootInput, options.configPath);
  if (options.disableWorldSim) {
    config.worldSim.enabled = false;
  }
  if (options.modelsConfigPath) config.modelsConfigPath = path.resolve(options.modelsConfigPath);

  const container = new ServiceContainer();
  const events = new EventBus<EngineEvent>();
  container.register(Services.Config, config);
  container.register(Services.Workspace, { root: config.workspaceRoot });
  container.register(Services.Events, events);

  // --- Layer 1: immutable kernel -------------------------------------------
  const { Kernel } = require('@aether/kernel') as KernelModule;
  const kernel: KernelLike = new Kernel({ workspaceRoot: config.workspaceRoot, config });
  container.register(Services.Tools, kernel);
  container.register(Services.Ledger, kernel.ledger);
  container.register(Services.Snapshots, kernel.snapshots);

  // --- Layer 2: model router, plugin registry, router-and-worker engine ----
  const orchestrator = require('@aether/orchestrator') as OrchestratorModule;
  // Config precedence for the models file: the explicit bootstrap option, then
  // aether.config.json's `modelsConfigPath` (when the declared file actually
  // exists — an absent declared path must NOT hard-fail the boot, the router's
  // documented resolution order applies), then the router's own resolution
  // (env var, workspace models.config.json, .aether/models.config.json,
  // embedded default). Before this, the config-file field was silently
  // dropped: only the bootstrap OPTION ever reached the router.
  const modelsConfigPath =
    options.modelsConfigPath ??
    (fs.existsSync(config.modelsConfigPath) ? config.modelsConfigPath : undefined);
  const models = orchestrator.createModelRouter({
    workspaceRoot: config.workspaceRoot,
    configPath: modelsConfigPath,
    // Per-ATTEMPT routing telemetry, ledgered under the reserved system
    // pseudo-session: every profile tried (primary + fallback chain), with
    // its outcome and cost. Without this, a request that SUCCEEDED via a
    // fallback left no record that the primary failed — the routing decision
    // (model chosen, chain walked) was not auditable. The engine's own
    // llm_request events stay session-scoped and attribute the final serving
    // endpoint; these attempt records are the complementary chain trace.
    onRequest: (info) => {
      try {
        kernel.ledger.appendEvent({
          sessionId: orchestrator.pluginLifecycleSessionId(),
          kind: 'llm_request',
          toolName: 'model_router',
          payload: {
            phase: 'attempt',
            purpose: info.purpose,
            profileId: info.profileId,
            model: info.model,
            ok: info.ok,
            // 1-based attempt index within the endpoint's retry policy — the
            // audit trail can now say WHICH retry of WHICH profile failed.
            ...(info.attempt !== undefined ? { attempt: info.attempt } : {}),
            elapsedMs: info.elapsedMs,
            promptTokens: info.promptTokens,
            completionTokens: info.completionTokens,
            ...(info.error !== undefined ? { error: truncateTail(info.error, 2000) } : {}),
          },
        });
      } catch {
        // Telemetry must never break the request path (the router's own
        // emitTelemetry also isolates listener failures).
      }
    },
  });
  container.register(Services.Models, models);

  const registry = new orchestrator.PluginRegistry({
    workspaceRoot: config.workspaceRoot,
    config,
    services: container,
    onHooksChanged: (hooks) => kernel.setHooks(hooks),
  });
  container.register(Services.Plugins, registry);

  // --- Layer 3: self-evolving core plugins ---------------------------------
  const pluginsModule = require('@aether/plugins') as PluginsModule;
  for (const plugin of pluginsModule.createCorePlugins()) {
    await registry.registerPlugin(plugin);
  }
  if (fs.existsSync(config.plugins.directory)) {
    await registry
      .loadDirectory(config.plugins.directory)
      .then((names) => {
        if (names.length > 0) log.info(`loaded external plugins: ${names.join(', ')}`);
      })
      .catch((error: unknown) => {
        log.warn(`plugin directory load failed: ${errorMessage(error)}`);
      });
  }
  registry.startWatch();

  kernel.setHooks(registry.aggregateHooks());

  const engine: EngineService = new orchestrator.RouterWorkerEngine({
    workspaceRoot: config.workspaceRoot,
    config,
    tools: kernel,
    ledger: kernel.ledger,
    snapshots: kernel.snapshots,
    models,
    hooksProvider: () => registry.aggregateHooks(),
    events,
  });
  container.register(Services.Engine, engine);

  // --- Provenance + sleep services -----------------------------------------
  const provenance = pluginsModule.createProvenanceService({
    ledger: kernel.ledger,
    snapshots: kernel.snapshots,
    models,
    workspaceRoot: config.workspaceRoot,
    config,
  });
  container.register(Services.Provenance, provenance);

  const runSleep = () =>
    pluginsModule.runSleepConsolidation({
      ledger: kernel.ledger,
      models,
      workspaceRoot: config.workspaceRoot,
      config,
    });

  return {
    workspaceRoot: config.workspaceRoot,
    config,
    container,
    events,
    kernel,
    ledger: kernel.ledger,
    snapshots: kernel.snapshots,
    models,
    registry,
    engine,
    provenance,
    runSleep,
    shutdown() {
      registry.stopWatch();
      events.clear();
      // Resource release: the kernel owns the SQLite ledger handle and must
      // be closed with the runtime — a leaked handle keeps the database file
      // locked and defeats the WAL checkpoint the ledger performs on close.
      // Idempotent (the kernel's own contract), so a caller that closes the
      // ledger afterwards stays safe.
      kernel.close?.();
    },
  };
}

/** Kernel health accessor for the studio /health endpoint and `aether status`. */
export function runtimeHealth(runtime: AetherRuntime): KernelHealth & { plugins: string[]; aetherDir: string } {
  return {
    ...runtime.kernel.health(),
    plugins: runtime.registry.getActive().map((entry) => entry.manifest.name),
    aetherDir: runtime.config.aetherDir,
  };
}
