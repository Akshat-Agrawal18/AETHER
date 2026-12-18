/**
 * AETHER configuration — defaults, loading and validation.
 *
 * The runtime reads `<workspaceRoot>/.aether/aether.config.json` when present
 * and deep-merges it over the defaults below (objects merge per key, arrays
 * and scalars replace wholesale). All paths are resolved to absolute paths.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { findDuplicateJsonKey } from './utils';
import type { AetherConfig, EffectPolicy } from './types';

export function defaultConfig(workspaceRoot: string): AetherConfig {
  const root = path.resolve(workspaceRoot);
  const aetherDir = path.join(root, '.aether');
  const defaults: AetherConfig = {
    workspaceRoot: root,
    aetherDir,
    ledgerPath: path.join(aetherDir, 'ledger.db'),
    snapshotsGitDir: path.join(aetherDir, 'snapshots.git'),
    snapshotsRef: 'refs/aether/snapshots',
    modelsConfigPath: path.join(root, 'models.config.json'),
    effect: {
      allowedCommands: ['node', 'npm', 'npx', 'pnpm', 'bun', 'tsc', 'git', 'ls', 'cat', 'echo', 'mkdir', 'python3', 'diff', 'wc'],
      blockedPathPatterns: ['^\\.aether(?:/|$)', '^\\.git(?:/|$)'],
      allowedDomains: [],
      maxFileWriteBytes: 5 * 1024 * 1024,
      envPassthrough: ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TZ', 'NODE_ENV'],
      untrustedSourceAction: 'flag',
    },
    plugins: {
      directory: path.join(aetherDir, 'plugins'),
    },
    bioMemory: {
      compactionThreshold: 0.75,
      contextBudgetTokens: 32_768,
      keepHeadLines: 12,
      keepTailLines: 12,
    },
    worldSim: {
      enabled: true,
      commands: [],
      overlayRoot: path.join(aetherDir, 'worldsim'),
      maxLogChars: 8_000,
      keepOverlays: 2,
    },
    evolution: {
      minOccurrences: 1,
      maxCandidatesPerCycle: 4,
      maxRegressionRatio: 1.25,
      maxKeepLines: 40,
    },
    provenance: {
      enrichment: 'off',
    },
    engine: {
      maxRouterSteps: 12,
      maxWorkerTurns: 12,
      workerTokenBudget: 32_768,
      sessionTokenBudget: 200_000,
      sessionLatencyBudgetMs: 900_000,
      sessionWallClockBudgetMs: 1_800_000,
      requestTimeoutMs: 120_000,
    },
  };
  return defaults;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Deep-merges `override` onto `base`; arrays replace, objects merge recursively. */
export function mergeConfig<T>(base: T, override: unknown): T {
  if (!isPlainObject(override)) {
    return base;
  }
  const result: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) continue;
    const current = result[key];
    if (isPlainObject(current) && isPlainObject(value)) {
      result[key] = mergeConfig(current, value);
    } else {
      result[key] = value;
    }
  }
  return result as T;
}

function expectStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    throw new Error(`aether.config.json: field "${field}" must be an array of strings`);
  }
  return value as string[];
}

function expectString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`aether.config.json: field "${field}" must be a non-empty string`);
  }
  return value;
}

/**
 * Every object section of the merged config. A malformed override that
 * REPLACED a section wholesale (e.g. `"engine": null`, `"worldSim": 42`) must
 * fail closed with a descriptive validation error — not surface later as an
 * opaque `TypeError` deep inside the engine.
 */
const OBJECT_SECTIONS = ['effect', 'plugins', 'bioMemory', 'worldSim', 'evolution', 'provenance', 'engine'] as const;

/**
 * Loads the AETHER configuration for a workspace. Validation is strict and
 * descriptive: a malformed config file fails fast with a clear message.
 */
export function loadConfig(workspaceRoot: string, fileOverride?: string): AetherConfig {
  const base = defaultConfig(workspaceRoot);
  const file = fileOverride ?? path.join(base.aetherDir, 'aether.config.json');
  let override: unknown;
  if (fs.existsSync(file)) {
    let raw: string;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (error) {
      throw new Error(`aether.config.json is not readable (${file}): ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      override = JSON.parse(raw);
    } catch (error) {
      throw new Error(`aether.config.json is not valid JSON (${file}): ${error instanceof Error ? error.message : String(error)}`);
    }
    // Fail closed on duplicate JSON object keys, exactly like the models
    // config: JSON.parse silently keeps only the LAST entry of a duplicated
    // key, so an author who writes two "engine" sections (or two
    // "sessionTokenBudget" fields, or an escape-spelled
    // `"wor\u006cdSim"` + `"worldSim"` pair) loses the FIRST one's settings
    // with zero signal — the merged config then runs with defaults that were
    // never intended. Detection scans the RAW token stream (a reviver cannot
    // see the lost entry) with escapes decoded.
    const duplicate = findDuplicateJsonKey(raw);
    if (duplicate !== undefined) {
      throw new Error(
        `aether.config.json has a duplicate key "${duplicate}" (${file}) — ` +
          'JSON keeps only the last entry, so the earlier definition would be silently dropped',
      );
    }
    if (!isPlainObject(override)) {
      throw new Error(`aether.config.json must contain a JSON object (${file})`);
    }
  }
  const config = override ? mergeConfig(base, override) : base;

  // --- structural validation (fail closed, descriptive) --------------------
  // These checks run BEFORE any field is dereferenced so a wholesale section
  // replacement (null / number / string / array) or a non-string path field
  // produces an actionable error instead of a downstream TypeError.
  for (const section of OBJECT_SECTIONS) {
    if (!isPlainObject(config[section])) {
      throw new Error(`aether.config.json: section "${section}" must be an object`);
    }
  }
  for (const field of ['workspaceRoot', 'aetherDir', 'ledgerPath', 'snapshotsGitDir', 'modelsConfigPath'] as const) {
    expectString(config[field], field);
  }
  for (const [section, field] of [
    ['plugins', 'directory'],
    ['worldSim', 'overlayRoot'],
  ] as Array<[string, string]>) {
    expectString(
      (config as unknown as Record<string, Record<string, unknown>>)[section][field],
      `${section}.${field}`,
    );
  }
  expectString(config.snapshotsRef, 'snapshotsRef');

  // --- validation + normalization -----------------------------------------
  if (!path.isAbsolute(config.workspaceRoot)) config.workspaceRoot = path.resolve(workspaceRoot, config.workspaceRoot);
  config.aetherDir = path.resolve(config.workspaceRoot, config.aetherDir ?? path.join(config.workspaceRoot, '.aether'));
  config.ledgerPath = path.resolve(config.workspaceRoot, config.ledgerPath);
  config.snapshotsGitDir = path.resolve(config.workspaceRoot, config.snapshotsGitDir);
  config.plugins.directory = path.resolve(config.workspaceRoot, config.plugins.directory);
  config.worldSim.overlayRoot = path.resolve(config.workspaceRoot, config.worldSim.overlayRoot);
  if (!path.isAbsolute(config.modelsConfigPath)) {
    config.modelsConfigPath = path.resolve(config.workspaceRoot, config.modelsConfigPath);
  }
  if (config.snapshotsRef !== base.snapshotsRef && typeof config.snapshotsRef !== 'string') {
    throw new Error('aether.config.json: field "snapshotsRef" must be a string');
  }

  const effect: EffectPolicy = config.effect;
  effect.allowedCommands = expectStringArray(effect.allowedCommands, 'effect.allowedCommands');
  effect.blockedPathPatterns = expectStringArray(effect.blockedPathPatterns, 'effect.blockedPathPatterns');
  effect.allowedDomains = expectStringArray(effect.allowedDomains, 'effect.allowedDomains');
  if (!Number.isFinite(effect.maxFileWriteBytes) || effect.maxFileWriteBytes <= 0) {
    throw new Error('aether.config.json: field "effect.maxFileWriteBytes" must be a positive number');
  }
  effect.envPassthrough = expectStringArray(effect.envPassthrough, 'effect.envPassthrough');
  if (effect.untrustedSourceAction !== 'flag' && effect.untrustedSourceAction !== 'deny') {
    throw new Error('aether.config.json: field "effect.untrustedSourceAction" must be "flag" or "deny"');
  }

  const { bioMemory } = config;
  if (bioMemory.compactionThreshold <= 0 || bioMemory.compactionThreshold > 1) {
    throw new Error('aether.config.json: field "bioMemory.compactionThreshold" must be in (0, 1]');
  }
  if (!Number.isFinite(bioMemory.contextBudgetTokens) || bioMemory.contextBudgetTokens < 1024) {
    throw new Error('aether.config.json: field "bioMemory.contextBudgetTokens" must be >= 1024');
  }
  // The line-keeping parameters feed compactToolResult slicing and are the
  // incumbent baseline every evolution candidate is regression-compared
  // against — they must be positive integers (fail closed, like the engine
  // bounds), never zero, negative, fractional or stringly-typed.
  for (const field of ['keepHeadLines', 'keepTailLines'] as const) {
    if (!Number.isInteger(bioMemory[field]) || bioMemory[field] <= 0) {
      throw new Error(`aether.config.json: field "bioMemory.${field}" must be a positive integer`);
    }
  }
  config.worldSim.commands = expectStringArray(config.worldSim.commands, 'worldSim.commands');
  // The worldSim scalar knobs are overlay-hygiene parameters consumed by the
  // shadow-verification gate: `keepOverlays` feeds the overlay prune slice and
  // `maxLogChars` the verification-log truncation, so a silently accepted
  // malformed value turns into runtime misbehavior (a negative keepOverlays
  // prunes EVERY overlay including in-flight ones; a string maxLogChars
  // truncates every log to ""). Validate them like every other scalar.
  if (typeof config.worldSim.enabled !== 'boolean') {
    throw new Error('aether.config.json: field "worldSim.enabled" must be a boolean');
  }
  if (!Number.isInteger(config.worldSim.keepOverlays) || config.worldSim.keepOverlays < 0) {
    throw new Error('aether.config.json: field "worldSim.keepOverlays" must be a non-negative integer');
  }
  if (!Number.isInteger(config.worldSim.maxLogChars) || config.worldSim.maxLogChars <= 0) {
    throw new Error('aether.config.json: field "worldSim.maxLogChars" must be a positive integer');
  }
  const { evolution } = config;
  for (const field of ['minOccurrences', 'maxCandidatesPerCycle', 'maxRegressionRatio', 'maxKeepLines'] as const) {
    if (!Number.isFinite(evolution[field]) || evolution[field] <= 0) {
      throw new Error(`aether.config.json: field "evolution.${field}" must be a positive number`);
    }
  }
  if (evolution.maxKeepLines < config.bioMemory.keepHeadLines || evolution.maxKeepLines < config.bioMemory.keepTailLines) {
    throw new Error(
      'aether.config.json: field "evolution.maxKeepLines" must be >= bioMemory.keepHeadLines and bioMemory.keepTailLines',
    );
  }
  if (config.provenance.enrichment !== 'off' && config.provenance.enrichment !== 'local') {
    throw new Error('aether.config.json: field "provenance.enrichment" must be "off" or "local"');
  }
  const { engine } = config;
  for (const field of ['maxRouterSteps', 'maxWorkerTurns', 'workerTokenBudget', 'sessionTokenBudget', 'requestTimeoutMs'] as const) {
    if (!Number.isFinite(engine[field]) || engine[field] <= 0) {
      throw new Error(`aether.config.json: field "engine.${field}" must be a positive number`);
    }
  }
  if (engine.sessionLatencyBudgetMs !== undefined) {
    if (!Number.isFinite(engine.sessionLatencyBudgetMs) || engine.sessionLatencyBudgetMs <= 0) {
      throw new Error('aether.config.json: field "engine.sessionLatencyBudgetMs" must be a positive number');
    }
  }
  // The wall-clock and cost budgets are optional additive engine fields:
  // absent means the documented engine default (wall clock) / disabled stop
  // (cost); present but non-positive is a config error, never a silent zero
  // budget that would block every call.
  if (engine.sessionWallClockBudgetMs !== undefined) {
    if (!Number.isFinite(engine.sessionWallClockBudgetMs) || engine.sessionWallClockBudgetMs <= 0) {
      throw new Error('aether.config.json: field "engine.sessionWallClockBudgetMs" must be a positive number');
    }
  }
  if (engine.sessionCostBudgetUsd !== undefined) {
    if (!Number.isFinite(engine.sessionCostBudgetUsd) || engine.sessionCostBudgetUsd <= 0) {
      throw new Error('aether.config.json: field "engine.sessionCostBudgetUsd" must be a positive number');
    }
  }

  return config;
}
