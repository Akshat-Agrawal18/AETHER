/**
 * AETHER hot-reloadable plugin registry (Layer 2).
 *
 * Plugins are the self-evolution surface of the runtime. The registry loads
 * them from `*.plugin.{js,cjs}` modules, validates their manifests, runs
 * their lifecycle callbacks against a full `PluginContext` and aggregates
 * their kernel hooks. The watched plugin directory hot-reloads changed plugin
 * modules WITHOUT a kernel restart: on change the registry unloads the
 * affected plugin, clears the require cache, re-requires the module and
 * re-registers it, then notifies the composition root that the aggregated
 * hooks changed.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  Services,
  SYSTEM_LEDGER_SESSION_ID,
  aggregateHooks,
  createLogger,
  errorMessage,
  type AetherConfig,
  type AetherPlugin,
  type ActivePluginInfo,
  type AetherEvent,
  type EventInput,
  type KernelHooks,
  type PluginManifest,
  type PluginRegistryService,
  type ServiceContainer,
} from '@aether/plugin-sdk';

/** Options pinned by the composition root (see `@aether/runtime` contracts). */
export interface PluginRegistryOptions {
  workspaceRoot: string;
  config: AetherConfig;
  services: ServiceContainer;
  onHooksChanged?: (hooks: KernelHooks | undefined) => void;
}

interface ActiveEntry {
  plugin: AetherPlugin;
  manifest: PluginManifest;
  loadedAtMs: number;
}

const PLUGIN_FILE_PATTERN = /\.plugin\.(js|cjs)$/;
const HOT_RELOAD_DEBOUNCE_MS = 150;
/**
 * Lifecycle events are session-scoped in the ledger schema; plugin loads and
 * unloads happen outside any session, so they are attributed to the reserved
 * pseudo-session id (the canonical constant lives in the SDK so every layer
 * attributes session-less events to the same id).
 */
const SYSTEM_SESSION_ID = SYSTEM_LEDGER_SESSION_ID;

/**
 * True for a plain plugin FILENAME (a single path component that names a
 * `*.plugin.{js,cjs}` module). Watch events and directory listings only ever
 * produce basenames, but a defensive single-component check keeps a hostile
 * or platform-quirky `filename` (e.g. `../escape.plugin.cjs`) from ever being
 * joined into a path outside the plugin directory and required.
 */
export function isPluginFilename(filename: string): boolean {
  if (filename.length === 0) return false;
  if (filename === '.' || filename === '..') return false;
  if (filename.includes('/') || filename.includes('\\') || filename.includes('\0')) return false;
  return PLUGIN_FILE_PATTERN.test(filename);
}

export class PluginRegistry implements PluginRegistryService {
  private readonly workspaceRoot: string;
  private readonly config: AetherConfig;
  private readonly services: ServiceContainer;
  private readonly onHooksChanged?: (hooks: KernelHooks | undefined) => void;
  private readonly log = createLogger('plugins');
  private readonly active = new Map<string, ActiveEntry>();
  /** Plugin name → source file, for hot reloads and explicit reloads. */
  private readonly sources = new Map<string, string>();
  private watcher: fs.FSWatcher | null = null;
  private readonly pending = new Map<string, NodeJS.Timeout>();

  constructor(options: PluginRegistryOptions) {
    this.workspaceRoot = path.resolve(options.workspaceRoot);
    this.config = options.config;
    this.services = options.services;
    this.onHooksChanged = options.onHooksChanged;
  }

  // -------------------------------------------------------------------------
  // Registration lifecycle
  // -------------------------------------------------------------------------

  async registerPlugin(plugin: AetherPlugin): Promise<void> {
    const manifest = normalizeManifest(plugin);
    // Snapshot any same-name registration BEFORE unloading it: registration is
    // atomic — a new plugin whose onLoad fails must never leave the registry
    // without the plugin it replaced.
    const existing = this.active.get(manifest.name);
    if (existing) {
      await this.unload(manifest.name);
    }
    const adapted: AetherPlugin = {
      manifest,
      hooks: plugin.hooks,
      onLoad: plugin.onLoad ?? (async () => {}),
      onUnload: plugin.onUnload ?? (async () => {}),
    };
    try {
      await adapted.onLoad({
        manifest,
        services: this.services,
        workspaceRoot: this.workspaceRoot,
        config: this.config,
        log: createLogger(manifest.name),
      });
    } catch (error) {
      if (existing) {
        this.log.error(
          `onLoad of plugin "${manifest.name}" failed — rolling back to the previous registration`,
          error,
        );
        try {
          // The previous plugin's onUnload already ran, so its onLoad runs
          // again here — lifecycle symmetry, not duplication.
          await this.registerPlugin(existing.plugin);
        } catch (rollbackError) {
          this.log.error(
            `rollback of plugin "${manifest.name}" also failed — the plugin is now inactive`,
            rollbackError,
          );
        }
      }
      throw error;
    }
    this.active.set(manifest.name, { plugin: adapted, manifest, loadedAtMs: Date.now() });
    this.appendLifecycleEvent(
      'plugin_loaded',
      { name: manifest.name, version: manifest.version, capabilities: [...manifest.capabilities] },
    );
    this.fireHooksChanged();
  }

  async loadDirectory(dir: string): Promise<string[]> {
    const absoluteDir = path.resolve(dir);
    if (!fs.existsSync(absoluteDir)) {
      return [];
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(absoluteDir, { withFileTypes: true });
    } catch (error) {
      this.log.error(`failed to read plugin directory ${absoluteDir}`, error);
      return [];
    }
    const names: string[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !PLUGIN_FILE_PATTERN.test(entry.name)) {
        continue;
      }
      const file = path.join(absoluteDir, entry.name);
      try {
        const plugin = this.requirePlugin(file);
        await this.registerPlugin(plugin);
        if (!names.includes(plugin.manifest.name)) {
          names.push(plugin.manifest.name);
        }
        this.sources.set(plugin.manifest.name, file);
      } catch (error) {
        this.log.error(`failed to load plugin file ${file}: ${errorMessage(error)}`);
      }
    }
    return names;
  }

  async reload(name: string): Promise<void> {
    const file = this.sources.get(name);
    if (!file) {
      throw new Error(`cannot reload plugin "${name}": no source file is tracked for it`);
    }
    // Snapshot the previous registration BEFORE mutating anything. For a
    // same-name reload, registerPlugin is atomic on its own; for a RENAME the
    // old name is unloaded before the new one loads, so this path must restore
    // the old registration when the new one fails.
    const previous = this.active.get(name);
    const plugin = this.requirePlugin(file);
    const renamed = plugin.manifest.name !== name;
    try {
      if (renamed) {
        // The rewritten module renamed the plugin — retire the old registration.
        this.sources.delete(name);
        await this.unload(name);
      }
      await this.registerPlugin(plugin);
    } catch (error) {
      this.log.error(`reload of plugin "${name}" failed`, error);
      if (renamed && previous) {
        try {
          await this.registerPlugin(previous.plugin);
        } catch (rollbackError) {
          this.log.error(
            `rollback of plugin "${name}" also failed — the plugin is now inactive`,
            rollbackError,
          );
        }
        // Keep tracking the file for this name so a future fix hot-reloads it.
        this.sources.set(name, file);
      }
      throw error;
    }
    this.sources.delete(name);
    this.sources.set(plugin.manifest.name, file);
  }

  async unload(name: string): Promise<void> {
    const entry = this.active.get(name);
    if (!entry) {
      return;
    }
    try {
      await entry.plugin.onUnload();
    } catch (error) {
      this.log.error(`plugin "${name}" onUnload failed`, error);
    }
    this.active.delete(name);
    this.appendLifecycleEvent(
      'plugin_unloaded',
      { name: entry.manifest.name, version: entry.manifest.version },
    );
    this.fireHooksChanged();
  }

  aggregateHooks(): KernelHooks | undefined {
    const hooksList = [...this.active.values()]
      .map((entry) => entry.plugin.hooks)
      .filter((hooks): hooks is KernelHooks => Boolean(hooks));
    return aggregateHooks(hooksList);
  }

  getActive(): ActivePluginInfo[] {
    return [...this.active.values()].map((entry) => ({
      manifest: entry.manifest,
      loadedAtMs: entry.loadedAtMs,
    }));
  }

  // -------------------------------------------------------------------------
  // Directory watching (hot reload without a kernel restart)
  // -------------------------------------------------------------------------

  startWatch(): void {
    this.stopWatch();
    const dir = path.resolve(this.config.plugins.directory);
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (error) {
      this.log.error(`failed to create plugin directory ${dir}`, error);
      return;
    }
    try {
      this.watcher = fs.watch(dir, (_eventType, filename) => this.onWatchEvent(dir, filename));
      this.watcher.on('error', (error) => this.log.error(`plugin directory watcher error (${dir})`, error));
    } catch (error) {
      this.log.error(`failed to watch plugin directory ${dir}`, error);
      this.watcher = null;
    }
  }

  stopWatch(): void {
    if (this.watcher !== null) {
      try {
        this.watcher.close();
      } catch {
        // The watcher was already closed.
      }
      this.watcher = null;
    }
    for (const timer of this.pending.values()) {
      clearTimeout(timer);
    }
    this.pending.clear();
  }

  private onWatchEvent(dir: string, filename: string | null): void {
    try {
      if (!filename || !isPluginFilename(filename)) {
        return;
      }
      const previous = this.pending.get(filename);
      if (previous) {
        clearTimeout(previous);
      }
      this.pending.set(
        filename,
        setTimeout(() => {
          this.pending.delete(filename);
          this.handleWatchedFile(path.join(dir, filename)).catch((error) => {
            this.log.error(`plugin hot reload failed for ${filename}`, error);
          });
        }, HOT_RELOAD_DEBOUNCE_MS),
      );
    } catch (error) {
      this.log.error('plugin watch listener error', error);
    }
  }

  private async handleWatchedFile(file: string): Promise<void> {
    if (!fs.existsSync(file)) {
      // Deleted: unload the plugin that came from this file.
      const name = this.nameForFile(file);
      if (name !== null) {
        this.sources.delete(name);
        await this.unload(name);
      }
      return;
    }
    const existing = this.nameForFile(file);
    if (existing !== null) {
      await this.reload(existing);
      return;
    }
    const plugin = this.requirePlugin(file);
    await this.registerPlugin(plugin);
    this.sources.set(plugin.manifest.name, file);
  }

  private nameForFile(file: string): string | null {
    for (const [name, source] of this.sources) {
      if (source === file) {
        return name;
      }
    }
    return null;
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  /**
   * Requires a plugin module freshly: the resolved path is dropped from the
   * require cache first so re-requires always execute the current file. The
   * path must be absolute and match the plugin file pattern — require() would
   * otherwise resolve a relative path against THIS module, not the caller.
   */
  private requirePlugin(file: string): AetherPlugin {
    if (!path.isAbsolute(file)) {
      throw new Error(`plugin module path must be absolute: ${file}`);
    }
    if (!PLUGIN_FILE_PATTERN.test(path.basename(file))) {
      throw new Error(`plugin module must match *.plugin.js or *.plugin.cjs: ${file}`);
    }
    const absolute = path.resolve(file);
    delete require.cache[absolute];
    const mod: unknown = require(absolute);
    const candidate = ((mod as { default?: unknown } | null)?.default ?? mod) as AetherPlugin;
    normalizeManifest(candidate);
    return candidate;
  }

  private appendLifecycleEvent(kind: 'plugin_loaded' | 'plugin_unloaded', payload: Record<string, unknown>): void {
    const ledger = this.services.tryResolve(Services.Ledger);
    if (!ledger) {
      return;
    }
    const input: EventInput = { sessionId: SYSTEM_SESSION_ID, kind, payload };
    try {
      ledger.appendEvent(input);
    } catch (error) {
      this.log.error(`failed to append "${kind}" ledger event`, error);
    }
  }

  private fireHooksChanged(): void {
    try {
      this.onHooksChanged?.(this.aggregateHooks());
    } catch (error) {
      this.log.error('onHooksChanged callback failed', error);
    }
  }
}

/** Validates a plugin manifest; throws descriptively on invalid input. */
function normalizeManifest(plugin: AetherPlugin): PluginManifest {
  if (typeof plugin !== 'object' || plugin === null) {
    throw new Error('plugin must be an object');
  }
  const { manifest } = plugin;
  if (typeof manifest !== 'object' || manifest === null) {
    throw new Error('plugin.manifest must be an object');
  }
  const name = typeof manifest.name === 'string' ? manifest.name.trim() : '';
  if (name.length === 0) {
    throw new Error('plugin.manifest.name must be a non-empty string');
  }
  const version = typeof manifest.version === 'string' ? manifest.version.trim() : '';
  if (version.length === 0) {
    throw new Error(`plugin.manifest.version of "${name}" must be a non-empty string`);
  }
  return {
    name,
    version,
    description: typeof manifest.description === 'string' ? manifest.description : '',
    capabilities: Array.isArray(manifest.capabilities)
      ? manifest.capabilities.filter((capability): capability is string => typeof capability === 'string')
      : [],
  };
}

/** Re-exported for observability consumers that need the pseudo session id. */
export function pluginLifecycleSessionId(): string {
  return SYSTEM_SESSION_ID;
}

/** Type-only re-export so callers can reference the ledger event input shape. */
export type { AetherEvent };
