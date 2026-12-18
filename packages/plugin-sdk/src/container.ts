/**
 * AETHER service container — a small, strongly-typed dependency-injection
 * container. Services are registered and resolved through branded
 * `ServiceKey`s so that every layer depends on an interface, never on an
 * implementation. Re-registration is allowed (hot-reloadable plugins may
 * replace services at runtime).
 */

import type { EventBus } from './events';
import type {
  AetherConfig,
  EngineEvent,
  EngineService,
  LedgerStore,
  ModelRouterService,
  PluginRegistryService,
  ProvenanceService,
  SnapshotStore,
  ToolExecutor,
  WorkspaceInfo,
} from './types';

/** Branded service key. The phantom `__type` field ties the key to its service type. */
export interface ServiceKey<T> {
  readonly name: string;
  readonly __type?: T;
}

export function serviceKey<T>(name: string): ServiceKey<T> {
  return { name };
}

export class ServiceContainer {
  private readonly services = new Map<string, unknown>();
  private readonly listeners = new Set<(name: string) => void>();

  /** Registers (or replaces) a service. */
  register<T>(key: ServiceKey<T>, impl: T): void {
    this.services.set(key.name, impl);
    for (const listener of [...this.listeners]) {
      try {
        listener(key.name);
      } catch {
        // Listener errors are isolated: registration must never fail.
      }
    }
  }

  /** Resolves a service; throws a descriptive error when not registered. */
  resolve<T>(key: ServiceKey<T>): T {
    if (!this.services.has(key.name)) {
      throw new Error(`Service not registered: ${key.name}`);
    }
    return this.services.get(key.name) as T;
  }

  /** Resolves a service or returns undefined when not registered. */
  tryResolve<T>(key: ServiceKey<T>): T | undefined {
    return this.services.has(key.name) ? (this.services.get(key.name) as T) : undefined;
  }

  has(key: ServiceKey<unknown>): boolean {
    return this.services.has(key.name);
  }

  /** Names of all currently registered services, in registration order. */
  names(): string[] {
    return [...this.services.keys()];
  }

  /** Subscribes to registration events; returns an unsubscribe function. */
  onRegister(listener: (name: string) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

/**
 * The reserved pseudo-session id under which the runtime ledgers events that
 * happen OUTSIDE any engine session: plugin lifecycle events, per-attempt
 * model-routing telemetry, and Layer-3 sleep model calls (bio-memory's utility
 * refinement). Keeping one canonical constant here means every layer (the
 * orchestrator registry, the plugins, the composition root) attributes
 * session-less model spend to the SAME pseudo-session instead of each
 * spelling its own copy of the literal.
 */
export const SYSTEM_LEDGER_SESSION_ID = 'aether_system';

/**
 * Canonical AETHER service keys. The composition root in `@aether/runtime`
 * registers the concrete implementations; everything else resolves through
 * these keys.
 */
export const Services = {
  Config: serviceKey<AetherConfig>('config'),
  Workspace: serviceKey<WorkspaceInfo>('workspace'),
  Tools: serviceKey<ToolExecutor>('tools'),
  Ledger: serviceKey<LedgerStore>('ledger'),
  Snapshots: serviceKey<SnapshotStore>('snapshots'),
  Models: serviceKey<ModelRouterService>('models'),
  Engine: serviceKey<EngineService>('engine'),
  Plugins: serviceKey<PluginRegistryService>('plugins'),
  Provenance: serviceKey<ProvenanceService>('provenance'),
  Events: serviceKey<EventBus<EngineEvent>>('events'),
} as const;
