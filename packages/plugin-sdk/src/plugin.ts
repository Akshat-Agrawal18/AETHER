/**
 * AETHER plugin framework — plugin definition, lifecycle context, and hook
 * aggregation. Plugins are the self-evolution surface of the runtime: they
 * are loaded by the registry (which can hot-reload them from disk without
 * restarting the kernel) and receive a `PluginContext` with every core
 * service.
 *
 * The type declarations (PluginManifest, PluginContext, AetherPlugin, Logger)
 * live in ./types so that service contracts can reference them without a
 * module cycle.
 */

import type { ServiceContainer } from './container';
import type {
  AetherConfig,
  AetherEvent,
  AetherPlugin,
  EffectDecision,
  KernelHooks,
  Logger,
  MutatingEffectRequest,
  PluginContext,
  PluginManifest,
  WorkerContextSnapshot,
} from './types';
import { errorMessage } from './utils';

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------

/** Scoped console logger, e.g. `[aether:world-sim] ...`. */
export function createLogger(scope: string): Logger {
  const prefix = `[aether:${scope}]`;
  return {
    debug: (message, data) => (data === undefined ? console.debug(prefix, message) : console.debug(prefix, message, data)),
    info: (message, data) => (data === undefined ? console.info(prefix, message) : console.info(prefix, message, data)),
    warn: (message, data) => (data === undefined ? console.warn(prefix, message) : console.warn(prefix, message, data)),
    error: (message, data) => (data === undefined ? console.error(prefix, message) : console.error(prefix, message, data)),
  };
}

// ---------------------------------------------------------------------------
// Plugin definition
// ---------------------------------------------------------------------------

export interface PluginDefinition {
  manifest: PluginManifest;
  hooks?: KernelHooks;
  onLoad?: (ctx: PluginContext) => Promise<void> | void;
  onUnload?: () => Promise<void> | void;
}

/** Declares a plugin. Both lifecycle callbacks default to no-ops. */
export function definePlugin(definition: PluginDefinition): AetherPlugin {
  const { manifest, hooks, onLoad, onUnload } = definition;
  return {
    manifest,
    hooks,
    onLoad: async (ctx: PluginContext) => {
      if (onLoad) await onLoad(ctx);
    },
    onUnload: async () => {
      if (onUnload) await onUnload();
    },
  };
}

// ---------------------------------------------------------------------------
// Hook aggregation
// ---------------------------------------------------------------------------

/**
 * True when `value` is a well-formed `WorkerContextSnapshot`: an object
 * whose `messages` array carries only entries shaped like `ChatMessage`s
 * (string `role`, string `content`, and — when present — an array of
 * well-formed tool calls). A snapshot that merely has an ARRAY `messages`
 * field of garbage entries used to pass the shape guard and crash the engine
 * later with an opaque `TypeError` (reading `content` of `null`), so both the
 * aggregator and the engine validate the ENTRIES, not just the array.
 */
export function isValidWorkerContextSnapshot(value: unknown): value is WorkerContextSnapshot {
  if (typeof value !== 'object' || value === null) return false;
  const messages = (value as { messages?: unknown }).messages;
  if (!Array.isArray(messages)) return false;
  for (const message of messages) {
    if (typeof message !== 'object' || message === null) return false;
    const candidate = message as {
      role?: unknown;
      content?: unknown;
      toolCalls?: unknown;
    };
    if (typeof candidate.role !== 'string') return false;
    if (typeof candidate.content !== 'string') return false;
    if (candidate.toolCalls !== undefined) {
      if (!Array.isArray(candidate.toolCalls)) return false;
      for (const call of candidate.toolCalls) {
        // Tool calls ride the wire verbatim: a garbage entry would surface as
        // a malformed request body, not a typed failure.
        const fn = typeof call === 'object' && call !== null ? (call as { function?: unknown }).function : undefined;
        const name = typeof fn === 'object' && fn !== null ? (fn as { name?: unknown }).name : undefined;
        const args = typeof fn === 'object' && fn !== null ? (fn as { arguments?: unknown }).arguments : undefined;
        if (typeof name !== 'string' || name.length === 0) return false;
        if (typeof args !== 'string') return false;
      }
    }
  }
  return true;
}

/**
 * Aggregates plugin hooks into a single `KernelHooks`:
 *
 * - `onEffect`         — hooks run in order; the first denial wins. A hook
 *                        that throws fails closed (denied), so a broken
 *                        sandbox can never let a mutation through.
 * - `onEvent`          — all hooks observe the event, errors isolated per hook.
 * - `onWorkerContext`   — hooks chain (each receives the previous snapshot);
 *                        a failing hook is skipped, never aborts the chain.
 */
export function aggregateHooks(hooksList: KernelHooks[]): KernelHooks | undefined {
  // Tolerate nullish entries (a hooks array may contain undefined slots).
  const all = hooksList.filter((hooks): hooks is KernelHooks => Boolean(hooks));
  const withEffect = all.filter((h): h is Required<Pick<KernelHooks, 'onEffect'>> & KernelHooks => typeof h.onEffect === 'function');
  const withEvent = all.filter((h): h is Required<Pick<KernelHooks, 'onEvent'>> & KernelHooks => typeof h.onEvent === 'function');
  const withWorkerContext = all.filter(
    (h): h is Required<Pick<KernelHooks, 'onWorkerContext'>> & KernelHooks => typeof h.onWorkerContext === 'function',
  );

  if (withEffect.length === 0 && withEvent.length === 0 && withWorkerContext.length === 0) {
    return undefined;
  }

  const aggregated: KernelHooks = {};

  if (withEffect.length > 0) {
    aggregated.onEffect = async (req: MutatingEffectRequest): Promise<EffectDecision> => {
      for (const hook of withEffect) {
        let decision: EffectDecision;
        try {
          decision = await hook.onEffect(req);
        } catch (error) {
          return { allow: false, reason: `effect gate hook error (fail closed): ${errorMessage(error)}` };
        }
        // Shape guard, fail CLOSED: a hook that returned something that is not
        // a well-formed decision (undefined, a string, an object without a
        // boolean `allow`) must never silently ALLOW a mutating effect — a
        // garbage return used to fall through here as an implicit allow, the
        // fail-open side of the trust boundary the kernel's own falsy-decision
        // handling already denies.
        if (decision === null || typeof decision !== 'object' || typeof decision.allow !== 'boolean') {
          let preview: string;
          try {
            preview = JSON.stringify(decision) ?? String(decision);
          } catch {
            preview = '(unserializable decision)';
          }
          return {
            allow: false,
            reason: `effect gate hook returned a malformed decision (fail closed): ${preview}`,
          };
        }
        if (decision.allow === false) {
          return decision;
        }
      }
      return { allow: true };
    };
  }

  if (withEvent.length > 0) {
    aggregated.onEvent = async (event: AetherEvent): Promise<void> => {
      for (const hook of withEvent) {
        try {
          await hook.onEvent(event);
        } catch (error) {
          // eslint-disable-next-line no-console
          console.error('[aether:hooks] onEvent hook error:', error);
        }
      }
    };
  }

  if (withWorkerContext.length > 0) {
    aggregated.onWorkerContext = async (ctx: WorkerContextSnapshot): Promise<WorkerContextSnapshot> => {
      let current = ctx;
      for (const hook of withWorkerContext) {
        try {
          const next = await hook.onWorkerContext(current);
          // Shape guard: only a WELL-FORMED snapshot may advance the chain. A
          // hook that returned undefined (a forgotten return), a garbage
          // object, or a snapshot whose messages array carries non-message
          // entries is a NO-OP — the last valid snapshot survives, so one
          // broken plugin can never poison the hooks that follow it or hand
          // the engine a malformed context.
          if (isValidWorkerContextSnapshot(next)) {
            current = next;
          }
        } catch (error) {
          // eslint-disable-next-line no-console
          console.error('[aether:hooks] onWorkerContext hook error:', error);
        }
      }
      return current;
    };
  }

  return aggregated;
}
