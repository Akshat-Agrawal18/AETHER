/**
 * Structural contracts for the sibling layer implementations.
 *
 * The composition root deliberately does NOT import the concrete packages at
 * compile time: it requires them at runtime and casts to these interfaces.
 * This keeps every layer strictly decoupled — `@aether/kernel`,
 * `@aether/orchestrator` and `@aether/plugins` can be built in parallel and
 * are only coupled through `@aether/plugin-sdk`.
 */

import type {
  AetherConfig,
  AetherPlugin,
  EngineEvent,
  EngineService,
  EventBus,
  KernelHooks,
  LedgerStore,
  LlmRequestInfo,
  ModelRouterService,
  ProvenanceService,
  ServiceContainer,
  SleepResult,
  SnapshotStore,
  ToolExecutor,
} from '@aether/plugin-sdk';

// --- @aether/kernel ----------------------------------------------------------

export interface KernelHealth {
  workspaceRoot: string;
  ledgerEvents: number;
  sessions: number;
  lastSnapshotSha: string | null;
}

export interface KernelLike extends ToolExecutor {
  ledger: LedgerStore;
  snapshots: SnapshotStore;
  setHooks(hooks: KernelHooks | undefined): void;
  health(): KernelHealth;
  /**
   * Releases the kernel's resources (the SQLite ledger connection with a WAL
   * checkpoint). Optional: older/fake kernels without it are tolerated, but
   * the composition root calls it on `shutdown()` so a released runtime never
   * leaks the database handle. Idempotent per the kernel's own contract.
   */
  close?(): void;
}

export type KernelModule = {
  Kernel: new (options: { workspaceRoot: string; config: AetherConfig }) => KernelLike;
};

// --- @aether/orchestrator ----------------------------------------------------

export interface EngineOptions {
  workspaceRoot: string;
  config: AetherConfig;
  tools: ToolExecutor;
  ledger: LedgerStore;
  snapshots: SnapshotStore;
  models: ModelRouterService;
  hooksProvider: () => KernelHooks | undefined;
  events: EventBus<EngineEvent>;
}

export interface RegistryOptions {
  workspaceRoot: string;
  config: AetherConfig;
  services: ServiceContainer;
  onHooksChanged?: (hooks: KernelHooks | undefined) => void;
}

export type OrchestratorModule = {
  createModelRouter(options: {
    workspaceRoot: string;
    configPath?: string;
    /** Per-attempt routing telemetry (primary + fallback chain). */
    onRequest?: (info: LlmRequestInfo) => void;
  }): ModelRouterService;
  RouterWorkerEngine: new (options: EngineOptions) => EngineService;
  PluginRegistry: new (options: RegistryOptions) => import('@aether/plugin-sdk').PluginRegistryService;
  /** The reserved pseudo-session id under which lifecycle events are ledgered. */
  pluginLifecycleSessionId(): string;
};

// --- @aether/plugins ---------------------------------------------------------

export type PluginsModule = {
  createCorePlugins(): AetherPlugin[];
  createProvenanceService(options: {
    ledger: LedgerStore;
    snapshots: SnapshotStore;
    models: ModelRouterService;
    workspaceRoot: string;
    config: AetherConfig;
  }): ProvenanceService;
  runSleepConsolidation(options: {
    ledger: LedgerStore;
    models: ModelRouterService;
    workspaceRoot: string;
    config: AetherConfig;
  }): Promise<SleepResult>;
};
