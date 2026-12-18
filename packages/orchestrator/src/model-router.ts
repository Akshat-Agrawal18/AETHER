/**
 * AETHER hybrid model router (Layer 2).
 *
 * Routes the three model purposes (router / worker / utility) to endpoints
 * speaking the standard chat-completions wire protocol. High-frequency work
 * (router decisions, ephemeral workers) defaults to the local tier; remote
 * frontier endpoints are selected per purpose via profile defaults or the
 * `AETHER_<PURPOSE>_PROFILE` env overrides.
 *
 * Configuration resolution order:
 *   1. explicit `configPath`
 *   2. env `AETHER_MODELS_CONFIG`
 *   3. `<workspaceRoot>/models.config.json`
 *   4. `<workspaceRoot>/.aether/models.config.json`
 *   5. `EMBEDDED_MODELS_DEFAULT` (mirrors the repository `models.config.json`)
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { createLogger, estimateTokens, errorMessage, findDuplicateJsonKey, sleep, truncateTail } from '@aether/plugin-sdk';
import type {
  ChatCompletionRequest,
  ChatCompletionResponse,
  ChatMessage,
  ChatToolCall,
  ChatUsage,
  LlmRequestInfo,
  ModelClient,
  ModelProfileInfo,
  ModelPurpose,
  ModelRouterService,
  ModelTier,
} from '@aether/plugin-sdk';

// ---------------------------------------------------------------------------
// Configuration types
// ---------------------------------------------------------------------------

/** One models-config profile: a single chat-completions endpoint. */
export interface ModelProfileConfig {
  tier: ModelTier;
  /** Direct base URL, e.g. `http://127.0.0.1:8080/v1`. */
  baseUrl?: string;
  /** Name of the env var that carries the base URL. */
  baseUrlEnv?: string;
  model: string;
  /** Name of the env var that carries the API key (optional auth). */
  apiKeyEnv?: string;
  /** Per-profile request timeout; falls back to 120000 ms. */
  timeoutMs?: number;
  /** Per-profile default `max_tokens` when a request omits one. */
  maxTokens?: number;
  /**
   * Declarative pricing: USD per 1M prompt tokens. Optional; absent pricing
   * means the profile's calls carry no cost accounting (costUsd stays 0).
   */
  inputUsdPerMTokens?: number;
  /** Declarative pricing: USD per 1M completion tokens. */
  outputUsdPerMTokens?: number;
  /**
   * Per-profile retry policy for RETRYABLE failures (network errors, 5xx,
   * 429). Absent — the default — keeps the exact shipped semantics: the
   * initial attempt plus two retries on a linear 400 ms backoff.
   */
  retry?: RetryPolicyConfig;
}

/**
 * A per-profile retry policy for retryable failures (network errors, 5xx,
 * 429 with bounded Retry-After). All fields are validated fail-closed at
 * load time; unknown fields are rejected by name.
 */
export interface RetryPolicyConfig {
  /** Total attempts against one endpoint (initial + retries). */
  attempts: number;
  /** Base backoff in milliseconds. */
  backoffMs: number;
  /** Backoff curve; `linear` (default) waits `backoffMs * attempt`, `exponential` waits `backoffMs * 2^(attempt-1)`. */
  backoff?: 'linear' | 'exponential';
  /** Jitter fraction in [0, 1]: each computed wait shrinks by up to this fraction. Default 0 (deterministic). */
  jitter?: number;
  /** Cap on one computed backoff wait in milliseconds. Required for the `exponential` curve. */
  maxBackoffMs?: number;
}

/** models.config.json shape: endpoint profiles, purpose defaults, fallback chains. */
export interface ModelsConfig {
  profiles: Record<string, ModelProfileConfig>;
  defaults: Record<ModelPurpose, string>;
  /**
   * Deterministic per-purpose fallback chains (ordered profile ids) tried
   * when the primary endpoint is unreachable after its retries. Optional;
   * an automatic same-purpose cross-tier chain follows the explicit one.
   */
  fallbacks?: Partial<Record<ModelPurpose, string[]>>;
}

/** Repository default — mirrors `/models.config.json` (without `$comment`). */
export const EMBEDDED_MODELS_DEFAULT: ModelsConfig = deepFreeze({
  profiles: {
    'router-local': {
      tier: 'local',
      baseUrl: 'http://127.0.0.1:8080/v1',
      model: 'qwen2.5-0.5b',
      apiKeyEnv: 'AETHER_LOCAL_API_KEY',
    },
    'worker-local': {
      tier: 'local',
      baseUrl: 'http://127.0.0.1:8080/v1',
      model: 'gemma-4-E4B-it',
      apiKeyEnv: 'AETHER_LOCAL_API_KEY',
    },
    'utility-local': {
      tier: 'local',
      baseUrl: 'http://127.0.0.1:8080/v1',
      model: 'qwen2.5-0.5b',
      apiKeyEnv: 'AETHER_LOCAL_API_KEY',
    },
    'router-remote': {
      tier: 'remote',
      baseUrlEnv: 'AETHER_BASE_URL',
      apiKeyEnv: 'AETHER_API_KEY',
      model: 'aether-frontier-router',
    },
    'worker-remote': {
      tier: 'remote',
      baseUrlEnv: 'AETHER_BASE_URL',
      apiKeyEnv: 'AETHER_API_KEY',
      model: 'aether-frontier-worker',
    },
    'utility-remote': {
      tier: 'remote',
      baseUrlEnv: 'AETHER_BASE_URL',
      apiKeyEnv: 'AETHER_API_KEY',
      model: 'aether-frontier-utility',
    },
  },
  defaults: {
    router: 'router-local',
    worker: 'worker-local',
    utility: 'utility-local',
  },
  fallbacks: {
    router: ['router-remote'],
    worker: ['worker-remote'],
    utility: ['utility-remote'],
  },
});

const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
/** Initial attempt plus two retries on network errors, 5xx and 429 responses. */
const MAX_ATTEMPTS = 3;
const RETRY_BACKOFF_BASE_MS = 400;
const RESPONSE_PREVIEW_CHARS = 2000;
/**
 * Hard bound on a configured `retry.attempts`: every attempt carries the
 * per-attempt timeout (default 120 s), so the bound keeps "bounded by the
 * retry policy" a real invariant instead of a config author's arithmetic.
 */
export const MAX_RETRY_ATTEMPTS = 64;
/**
 * The resolved per-endpoint retry policy. An unset config field resolves to
 * the shipped default; `retryWaitMsFor` computes every wait from this shape.
 */
export interface ResolvedRetryPolicy {
  attempts: number;
  backoffMs: number;
  backoff: 'linear' | 'exponential';
  /** Undefined means "no jitter" (deterministic waits). */
  jitter?: number;
  /** Undefined means "uncapped" (only legal on the linear curve). */
  maxBackoffMs?: number;
}
/**
 * The shipped default retry policy — byte-identical to the pre-policy
 * semantics: 3 attempts, linear `400ms * attempt` backoff, no jitter, no cap
 * beyond the Retry-After cap. A profile WITHOUT a `retry` section resolves
 * to exactly this object.
 */
export const DEFAULT_RETRY_POLICY: ResolvedRetryPolicy = deepFreeze({
  attempts: MAX_ATTEMPTS,
  backoffMs: RETRY_BACKOFF_BASE_MS,
  backoff: 'linear',
});
/**
 * Fallback-chain policy: exactly one attempt per fallback profile, never
 * retried — a fallback profile's OWN configured policy applies when it is
 * the PRIMARY of its purpose, never when serving as a fallback link, so a
 * chain of N fallbacks keeps bounded latency however aggressive the
 * per-profile policies are.
 */
const SINGLE_ATTEMPT_POLICY: ResolvedRetryPolicy = deepFreeze({
  attempts: 1,
  backoffMs: RETRY_BACKOFF_BASE_MS,
  backoff: 'linear',
});
/**
 * Upper bound on a single 429 Retry-After wait, per attempt: a server asking
 * for minutes is still retried promptly (bounded by MAX_ATTEMPTS), never
 * allowed to park the run for the server's full requested delay.
 */
export const RETRY_AFTER_WAIT_CAP_MS = 5_000;
/**
 * Hard cap on one response body read. An endpoint streaming (or declaring) a
 * body beyond this is failed with a typed non-retryable error instead of
 * buffering gigabytes into memory.
 */
export const RESPONSE_BODY_MAX_BYTES = 8 * 1024 * 1024;
const MODEL_PURPOSES: readonly ModelPurpose[] = ['router', 'worker', 'utility'];

// ---------------------------------------------------------------------------
// Config loading and validation
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
  }
  return value;
}

/**
 * Loads and validates a models config file. Malformed files fail fast with
 * descriptive errors: missing `profiles` / `defaults`, non-object profiles and
 * unknown default references are all rejected. Duplicate JSON object keys
 * (which `JSON.parse` silently resolves last-wins) fail closed by name.
 */
export function loadModelsConfig(filePath: string): ModelsConfig {
  const absolute = path.resolve(filePath);
  let raw: string;
  try {
    raw = fs.readFileSync(absolute, 'utf8');
  } catch (error) {
    throw new Error(`models config is not readable (${absolute}): ${errorMessage(error)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`models config is not valid JSON (${absolute}): ${errorMessage(error)}`);
  }
  assertNoDuplicateJsonKeys(raw, absolute);
  return validateModelsConfig(parsed, absolute);
}

/**
 * Fails closed on duplicate JSON object keys: `JSON.parse` silently keeps only
 * the LAST entry of a duplicated key (the holder is overwritten BEFORE the
 * reviver ever fires for it, so a reviver cannot see the lost first entry),
 * and a config declaring two `router-local` profiles would silently drop the
 * first one's endpoint. Detection scans the RAW token stream with escapes
 * DECODED (`"pro\u0066iles"` and `"profiles"` collide like JSON.parse
 * resolves them) — the shared scanner lives in the SDK (`aether.config.json`
 * applies the same gate), so both configs classify duplicates identically.
 */
function assertNoDuplicateJsonKeys(raw: string, source: string): void {
  const duplicate = findDuplicateJsonKey(raw);
  if (duplicate !== undefined) {
    throw new Error(
      `models config has a duplicate key "${duplicate}" (${source}) — ` +
        'JSON keeps only the last entry, so the earlier definition would be silently dropped',
    );
  }
}

/** Known fields of a profile's `retry` policy object (fail-closed on any other key). */
const RETRY_POLICY_FIELDS = ['attempts', 'backoffMs', 'backoff', 'jitter', 'maxBackoffMs'] as const;

/**
 * Validates a profile's `retry` policy section. Everything fails closed with
 * the profile id, field name and a precise rule: a retry policy that is
 * silently half-applied (unknown field typo, stringly-typed number, negative
 * wait, out-of-bounds jitter) is worse than a load error, because it changes
 * how long the runtime keeps calling a failing provider.
 */
function validateRetryPolicy(value: unknown, profileId: string, source: string): RetryPolicyConfig {
  if (!isRecord(value)) {
    throw new Error(`models config profile "${profileId}" field "retry" must be an object (${source})`);
  }
  for (const key of Object.keys(value)) {
    if (!(RETRY_POLICY_FIELDS as readonly string[]).includes(key)) {
      throw new Error(
        `models config profile "${profileId}" retry field "${key}" is not recognized — ` +
          `known fields: ${RETRY_POLICY_FIELDS.join(', ')} (${source})`,
      );
    }
  }
  const attempts = value.attempts;
  if (typeof attempts !== 'number' || !Number.isInteger(attempts) || attempts < 1 || attempts > MAX_RETRY_ATTEMPTS) {
    throw new Error(
      `models config profile "${profileId}" retry field "attempts" must be an integer between 1 and ${MAX_RETRY_ATTEMPTS} (${source})`,
    );
  }
  const backoffMs = value.backoffMs;
  if (typeof backoffMs !== 'number' || !Number.isFinite(backoffMs) || backoffMs < 0) {
    throw new Error(
      `models config profile "${profileId}" retry field "backoffMs" must be a non-negative number (${source})`,
    );
  }
  const backoff = value.backoff;
  if (backoff !== undefined && backoff !== 'linear' && backoff !== 'exponential') {
    throw new Error(
      `models config profile "${profileId}" retry field "backoff" must be "linear" or "exponential" (${source})`,
    );
  }
  const jitter = value.jitter;
  if (jitter !== undefined && (typeof jitter !== 'number' || !Number.isFinite(jitter) || jitter < 0 || jitter > 1)) {
    throw new Error(
      `models config profile "${profileId}" retry field "jitter" must be a number in [0, 1] (${source})`,
    );
  }
  const maxBackoffMs = value.maxBackoffMs;
  if (maxBackoffMs !== undefined && (typeof maxBackoffMs !== 'number' || !Number.isFinite(maxBackoffMs) || maxBackoffMs < 0)) {
    throw new Error(
      `models config profile "${profileId}" retry field "maxBackoffMs" must be a non-negative number (${source})`,
    );
  }
  if (backoff === 'exponential' && maxBackoffMs === undefined) {
    throw new Error(
      `models config profile "${profileId}" retry field "backoff": "exponential" requires "maxBackoffMs" — ` +
        `an uncapped exponential curve can park a run for astronomical durations (${source})`,
    );
  }
  return {
    attempts,
    backoffMs,
    ...(backoff !== undefined ? { backoff } : {}),
    ...(jitter !== undefined ? { jitter } : {}),
    ...(maxBackoffMs !== undefined ? { maxBackoffMs } : {}),
  };
}

/** Resolves a profile's retry policy; an absent policy is the shipped default, byte-identical. */
function resolveRetryPolicy(profile: ModelProfileConfig): ResolvedRetryPolicy {
  const retry = profile.retry;
  if (retry === undefined) return DEFAULT_RETRY_POLICY;
  return {
    attempts: retry.attempts,
    backoffMs: retry.backoffMs,
    backoff: retry.backoff ?? 'linear',
    ...(retry.jitter !== undefined ? { jitter: retry.jitter } : {}),
    ...(retry.maxBackoffMs !== undefined ? { maxBackoffMs: retry.maxBackoffMs } : {}),
  };
}

/** Normalizes and validates a parsed models config; `source` is used in errors. */
function validateModelsConfig(value: unknown, source: string): ModelsConfig {
  if (!isRecord(value)) {
    throw new Error(`models config must contain a JSON object (${source})`);
  }
  const profilesRaw = value.profiles;
  if (!isRecord(profilesRaw)) {
    throw new Error(`models config is missing the "profiles" object (${source})`);
  }
  if (Object.keys(profilesRaw).length === 0) {
    throw new Error(`models config "profiles" must define at least one profile (${source})`);
  }
  const defaultsRaw = value.defaults;
  if (!isRecord(defaultsRaw)) {
    throw new Error(`models config is missing the "defaults" object (${source})`);
  }
  const profiles: Record<string, ModelProfileConfig> = {};
  for (const [id, profile] of Object.entries(profilesRaw)) {
    if (!isRecord(profile)) {
      throw new Error(`models config profile "${id}" must be an object (${source})`);
    }
    if (profile.tier !== 'local' && profile.tier !== 'remote') {
      throw new Error(`models config profile "${id}" must declare "tier": "local" or "remote" (${source})`);
    }
    if (typeof profile.model !== 'string' || profile.model.trim().length === 0) {
      throw new Error(`models config profile "${id}" must declare a non-empty "model" string (${source})`);
    }
    // Known typed fields fail closed on the wrong type instead of being
    // silently ignored: a `baseUrl: 42` used to fall through to "resolves no
    // base URL" only at route time (or a `timeoutMs: "500"` silently became
    // the 120s default) — load-time errors name the profile and the field.
    for (const field of ['baseUrl', 'baseUrlEnv', 'apiKeyEnv'] as const) {
      const value = profile[field];
      if (value === undefined) continue;
      if (typeof value !== 'string' || value.trim().length === 0) {
        throw new Error(
          `models config profile "${id}" field "${field}" must be a non-empty string (${source})`,
        );
      }
    }
    for (const field of ['timeoutMs', 'maxTokens'] as const) {
      const value = profile[field];
      if (value === undefined) continue;
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
        throw new Error(
          `models config profile "${id}" field "${field}" must be a positive number (${source})`,
        );
      }
    }
    // Pricing is declarative config: USD per 1M tokens, non-negative finite
    // numbers (0 = a free profile). Anything else fails the load descriptively
    // instead of poisoning cost accounting later.
    for (const pricingField of ['inputUsdPerMTokens', 'outputUsdPerMTokens'] as const) {
      const price = profile[pricingField];
      if (price !== undefined && (typeof price !== 'number' || !Number.isFinite(price) || price < 0)) {
        throw new Error(
          `models config profile "${id}" field "${pricingField}" must be a non-negative number (USD per 1M tokens) (${source})`,
        );
      }
    }
    // The retry policy is validated as a whole (unknown fields rejected by
    // name) — it used to be silently ignored with the rest of an unknown
    // profile field, so a configured policy never took effect.
    const retry = profile.retry !== undefined ? validateRetryPolicy(profile.retry, id, source) : undefined;
    profiles[id] = {
      tier: profile.tier,
      baseUrl: typeof profile.baseUrl === 'string' && profile.baseUrl.trim().length > 0 ? profile.baseUrl : undefined,
      baseUrlEnv: typeof profile.baseUrlEnv === 'string' && profile.baseUrlEnv.trim().length > 0 ? profile.baseUrlEnv : undefined,
      model: profile.model,
      apiKeyEnv: typeof profile.apiKeyEnv === 'string' && profile.apiKeyEnv.trim().length > 0 ? profile.apiKeyEnv : undefined,
      timeoutMs: typeof profile.timeoutMs === 'number' && Number.isFinite(profile.timeoutMs) && profile.timeoutMs > 0 ? profile.timeoutMs : undefined,
      maxTokens: typeof profile.maxTokens === 'number' && Number.isFinite(profile.maxTokens) && profile.maxTokens > 0 ? profile.maxTokens : undefined,
      inputUsdPerMTokens:
        typeof profile.inputUsdPerMTokens === 'number' && Number.isFinite(profile.inputUsdPerMTokens)
          ? profile.inputUsdPerMTokens
          : undefined,
      outputUsdPerMTokens:
        typeof profile.outputUsdPerMTokens === 'number' && Number.isFinite(profile.outputUsdPerMTokens)
          ? profile.outputUsdPerMTokens
          : undefined,
      ...(retry !== undefined ? { retry } : {}),
    };
  }
  const defaults = { router: '', worker: '', utility: '' } as Record<ModelPurpose, string>;
  for (const purpose of MODEL_PURPOSES) {
    const id = defaultsRaw[purpose];
    if (typeof id !== 'string' || id.trim().length === 0) {
      throw new Error(`models config "defaults" must map "${purpose}" to a profile id (${source})`);
    }
    if (profiles[id] === undefined) {
      throw new Error(`models config default "${purpose}" references unknown profile "${id}" (${source})`);
    }
    defaults[purpose] = id;
  }
  const fallbacks: Partial<Record<ModelPurpose, string[]>> = {};
  if (defaultsRaw.fallbacks !== undefined || value.fallbacks !== undefined) {
    const fallbacksRaw = (defaultsRaw.fallbacks ?? value.fallbacks) as unknown;
    if (!isRecord(fallbacksRaw)) {
      throw new Error(`models config "fallbacks" must be an object of purpose -> profile id arrays (${source})`);
    }
    for (const [purpose, chain] of Object.entries(fallbacksRaw)) {
      if (!MODEL_PURPOSES.includes(purpose as ModelPurpose)) {
        throw new Error(`models config "fallbacks" has an unknown purpose "${purpose}" (${source})`);
      }
      if (!Array.isArray(chain) || chain.some((entry) => typeof entry !== 'string' || entry.trim().length === 0)) {
        throw new Error(`models config "fallbacks.${purpose}" must be an array of profile id strings (${source})`);
      }
      const ids = chain as string[];
      for (const id of ids) {
        if (profiles[id] === undefined) {
          throw new Error(`models config "fallbacks.${purpose}" references unknown profile "${id}" (${source})`);
        }
      }
      fallbacks[purpose as ModelPurpose] = ids;
    }
  }
  return { profiles, defaults, ...(Object.keys(fallbacks).length > 0 ? { fallbacks } : {}) };
}

interface ResolvedConfig {
  config: ModelsConfig;
  source: string;
}

function safeMtimeMs(file: string): number | null {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

function resolveModelsConfig(workspaceRoot: string, configPath?: string): ResolvedConfig {
  if (configPath) {
    return { config: loadModelsConfig(configPath), source: path.resolve(configPath) };
  }
  const envPath = process.env.AETHER_MODELS_CONFIG;
  if (envPath && envPath.trim().length > 0) {
    return { config: loadModelsConfig(envPath), source: path.resolve(envPath) };
  }
  const candidates = [
    path.join(workspaceRoot, 'models.config.json'),
    path.join(workspaceRoot, '.aether', 'models.config.json'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return { config: loadModelsConfig(candidate), source: candidate };
    }
  }
  return { config: validateModelsConfig(EMBEDDED_MODELS_DEFAULT, 'embedded default'), source: 'embedded-default' };
}

// ---------------------------------------------------------------------------
// Endpoint resolution
// ---------------------------------------------------------------------------

interface ResolvedEndpoint {
  profileId: string;
  purpose: ModelPurpose;
  tier: ModelTier;
  baseUrl: string;
  apiKey?: string;
  model: string;
  timeoutMs: number;
  maxTokens?: number;
  /** Declarative pricing (USD per 1M tokens), mirrored from the profile. */
  inputUsdPerMTokens?: number;
  outputUsdPerMTokens?: number;
  /** The profile's resolved retry policy (default when the profile declares none). */
  retry: ResolvedRetryPolicy;
}

function purposeProfileEnv(purpose: ModelPurpose): string {
  return `AETHER_${purpose.toUpperCase()}_PROFILE`;
}

function resolveEndpoint(config: ModelsConfig, purpose: ModelPurpose): ResolvedEndpoint {
  const envProfileId = process.env[purposeProfileEnv(purpose)]?.trim();
  const profileId = envProfileId && envProfileId.length > 0 ? envProfileId : config.defaults[purpose];
  const profile = profileId ? config.profiles[profileId] : undefined;
  if (!profile) {
    const available = Object.keys(config.profiles);
    throw new Error(
      `no model profile for purpose "${purpose}"${profileId ? ` (configured: "${profileId}")` : ''}` +
        ` — available profiles: ${available.length > 0 ? available.join(', ') : '(none)'}`,
    );
  }
  let baseUrl = profile.baseUrl ?? (profile.baseUrlEnv ? process.env[profile.baseUrlEnv] : undefined);
  let apiKey = profile.apiKeyEnv ? process.env[profile.apiKeyEnv] : undefined;
  if (profile.tier === 'remote') {
    const overrideUrl = process.env.AETHER_BASE_URL;
    if (overrideUrl && overrideUrl.trim().length > 0) baseUrl = overrideUrl;
    const overrideKey = process.env.AETHER_API_KEY;
    if (overrideKey && overrideKey.trim().length > 0) apiKey = overrideKey;
  }
  if (!baseUrl) {
    throw new Error(
      `model profile "${profileId}" resolves no base URL — set "baseUrl" or the env var named by "baseUrlEnv"` +
        (profile.tier === 'remote' ? ' (or AETHER_BASE_URL)' : ''),
    );
  }
  return {
    profileId,
    purpose,
    tier: profile.tier,
    baseUrl,
    apiKey,
    model: profile.model,
    timeoutMs: profile.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    maxTokens: profile.maxTokens,
    retry: resolveRetryPolicy(profile),
    ...(profile.inputUsdPerMTokens !== undefined ? { inputUsdPerMTokens: profile.inputUsdPerMTokens } : {}),
    ...(profile.outputUsdPerMTokens !== undefined ? { outputUsdPerMTokens: profile.outputUsdPerMTokens } : {}),
  };
}

// ---------------------------------------------------------------------------
// Wire protocol mapping
// ---------------------------------------------------------------------------

/** Maps internal `ChatMessage`s onto the chat-completions wire shape. */
function toWireMessages(messages: ChatMessage[]): Array<Record<string, unknown>> {
  return messages.map((message) => {
    const wire: Record<string, unknown> = { role: message.role, content: message.content ?? '' };
    if (message.toolCalls && message.toolCalls.length > 0) {
      wire.tool_calls = message.toolCalls;
    }
    if (message.role === 'tool') {
      if (message.toolCallId !== undefined) wire.tool_call_id = message.toolCallId;
      if (message.name !== undefined) wire.name = message.name;
    }
    return wire;
  });
}

function normalizeToolCall(raw: unknown): ChatToolCall | null {
  if (!isRecord(raw)) return null;
  const fn = isRecord(raw.function) ? raw.function : {};
  const name = typeof fn.name === 'string' ? fn.name : '';
  if (name.trim().length === 0) return null;
  return {
    id: typeof raw.id === 'string' && raw.id.trim().length > 0 ? raw.id : `call_${Math.random().toString(36).slice(2, 10)}`,
    type: 'function',
    function: {
      name,
      arguments: typeof fn.arguments === 'string' ? fn.arguments : '{}',
    },
  };
}

/**
 * Normalizes a wire assistant message: tolerates `content: null`, missing
 * `tool_calls` and malformed tool-call entries.
 */
function normalizeWireMessage(raw: unknown): ChatMessage {
  const record = isRecord(raw) ? raw : {};
  const content = typeof record.content === 'string' ? record.content : '';
  const rawCalls = Array.isArray(record.tool_calls) ? record.tool_calls : [];
  const toolCalls = rawCalls
    .map((call) => normalizeToolCall(call))
    .filter((call): call is ChatToolCall => call !== null);
  if (toolCalls.length > 0) {
    return { role: 'assistant', content, toolCalls };
  }
  return { role: 'assistant', content };
}

function toCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** 4xx and malformed-2xx failures must not be retried. */
class NonRetryableError extends Error {}

interface ParsedCompletion {
  message: ChatMessage;
  finishReason?: string;
  usage: ChatUsage;
}

function parseCompletion(json: unknown): ParsedCompletion {
  const root = isRecord(json) ? json : {};
  const choices = Array.isArray(root.choices) ? root.choices : [];
  const first = isRecord(choices[0]) ? choices[0] : null;
  if (!first) {
    throw new NonRetryableError(
      `model endpoint returned no choices: ${truncateTail(safeStringify(json), RESPONSE_PREVIEW_CHARS)}`,
    );
  }
  const usageRaw = isRecord(root.usage) ? root.usage : {};
  return {
    message: normalizeWireMessage(first.message),
    finishReason: typeof first.finish_reason === 'string' ? first.finish_reason : undefined,
    usage: {
      promptTokens: toCount(usageRaw.prompt_tokens),
      completionTokens: toCount(usageRaw.completion_tokens),
    },
  };
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? 'undefined';
  } catch {
    return '(unserializable body)';
  }
}

/** Response body beyond the read cap: a typed, NON-retryable failure (retrying cannot shrink the body). */
export class ResponseBodyTooLargeError extends NonRetryableError {}

/**
 * Reads one response body with a hard byte cap. `response.text()` buffers the
 * whole body unconditionally — a huge or never-ending endpoint response could
 * OOM the process. The read is bounded two ways:
 * - a declared `content-length` beyond the cap aborts before a byte is read;
 * - the stream is consumed incrementally (chunked/no-content-length bodies
 *   included) and the connection is ABORTED the moment the cap is exceeded.
 */
async function readBodyBounded(
  response: Response,
  controller: AbortController,
  maxBytes: number = RESPONSE_BODY_MAX_BYTES,
): Promise<string> {
  const declared = Number.parseInt(response.headers.get('content-length') ?? '', 10);
  if (Number.isFinite(declared) && declared > maxBytes) {
    controller.abort();
    throw new ResponseBodyTooLargeError(
      `model endpoint response body exceeds the read cap: content-length ${declared} bytes > ${maxBytes} bytes`,
    );
  }
  if (response.body === null) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new ResponseBodyTooLargeError(
        `model endpoint response body exceeds the read cap: ${Buffer.byteLength(text, 'utf8')} bytes > ${maxBytes} bytes`,
      );
    }
    return text;
  }
  const chunks: Buffer[] = [];
  let received = 0;
  for await (const chunk of response.body) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    received += buffer.length;
    if (received > maxBytes) {
      // Release the socket: without the abort the server keeps streaming into
      // a body nobody will finish reading.
      controller.abort();
      throw new ResponseBodyTooLargeError(
        `model endpoint response body exceeds the read cap: >${received} bytes received > ${maxBytes} bytes`,
      );
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Bounded preview of an error-response body for failure messages. Never throws
 * — the error status is the message; a preview failure degrades to a marker.
 */
async function previewBodyText(response: Response, controller: AbortController): Promise<string> {
  try {
    return truncateTail(await readBodyBounded(response, controller), RESPONSE_PREVIEW_CHARS);
  } catch (error) {
    controller.abort();
    return `(response body unavailable: ${errorMessage(error)})`;
  }
}

// ---------------------------------------------------------------------------
// 429 rate limiting
// ---------------------------------------------------------------------------

/** Retryable rate-limit failure; carries the server-requested wait when parseable. */
class RateLimitedError extends Error {
  readonly retryAfterMs: number | undefined;
  constructor(message: string, retryAfterMs: number | undefined) {
    super(message);
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * Parses a `Retry-After` header: delta-seconds (`"120"`) or an HTTP-date
 * (`"Wed, 21 Oct 2015 07:28:00 GMT"`). Returns the bounded wait in
 * milliseconds, or undefined when the header is absent/unparseable. A date
 * already in the past clamps to 0 (retry immediately).
 */
export function parseRetryAfterMs(value: string | null | undefined): number | undefined {
  if (typeof value !== 'string' || value.trim().length === 0) return undefined;
  const raw = value.trim();
  if (/^\d+$/.test(raw)) {
    return Number(raw) * 1000;
  }
  const asDate = Date.parse(raw);
  if (Number.isFinite(asDate)) {
    return Math.max(0, asDate - Date.now());
  }
  return undefined;
}

/**
 * The wait before the next retry attempt under the DEFAULT policy: a parsed
 * Retry-After (capped at RETRY_AFTER_WAIT_CAP_MS so a server cannot park the
 * run) when present, otherwise the linear backoff.
 */
export function retryWaitMs(attempt: number, retryAfterMs: number | undefined): number {
  return retryWaitMsFor(DEFAULT_RETRY_POLICY, attempt, retryAfterMs);
}

/**
 * The wait before the next retry attempt under a resolved per-profile policy:
 *
 * - a parsed Retry-After (when the failure was a 429 carrying one) still takes
 *   precedence and stays capped at RETRY_AFTER_WAIT_CAP_MS — the server's own
 *   asked-for delay governs rate limiting under every policy;
 * - otherwise the policy's curve: `linear` waits `backoffMs * attempt`,
 *   `exponential` waits `backoffMs * 2^(attempt-1)`;
 * - `jitter` (fraction in [0, 1]) shrinks the computed wait by up to its full
 *   value — randomized draws keep retry storms from synchronizing — and the
 *   `maxBackoffMs` cap binds AFTER the jitter so a capped curve can never
 *   exceed the cap whatever the draw.
 *
 * `randomDouble` is injectable for deterministic tests (defaults to
 * Math.random; a jitter of undefined draws nothing).
 */
export function retryWaitMsFor(
  policy: ResolvedRetryPolicy,
  attempt: number,
  retryAfterMs: number | undefined,
  randomDouble: () => number = Math.random,
): number {
  if (retryAfterMs !== undefined) return Math.min(retryAfterMs, RETRY_AFTER_WAIT_CAP_MS);
  const base =
    policy.backoff === 'exponential'
      ? policy.backoffMs * Math.pow(2, attempt - 1)
      : policy.backoffMs * attempt;
  let wait = policy.jitter !== undefined && policy.jitter > 0 ? base * (1 - policy.jitter * randomDouble()) : base;
  if (policy.maxBackoffMs !== undefined) wait = Math.min(wait, policy.maxBackoffMs);
  return wait;
}

/**
 * Deterministic per-call USD cost from the serving profile's declarative
 * pricing: reported usage when the endpoint provides it, else the same
 * token estimates the engine uses for token accounting. Undefined when the
 * profile declares no pricing at all.
 */
function costOfCall(
  endpoint: ResolvedEndpoint,
  req: ChatCompletionRequest,
  parsed: ParsedCompletion,
): number | undefined {
  if (endpoint.inputUsdPerMTokens === undefined && endpoint.outputUsdPerMTokens === undefined) return undefined;
  let promptTokens = parsed.usage.promptTokens;
  let completionTokens = parsed.usage.completionTokens;
  if (promptTokens === 0 && completionTokens === 0) {
    promptTokens = estimateTokens(JSON.stringify(req.messages));
    completionTokens = estimateTokens(parsed.message.content ?? '');
  }
  const inputUsd = (promptTokens / 1_000_000) * (endpoint.inputUsdPerMTokens ?? 0);
  const outputUsd = (completionTokens / 1_000_000) * (endpoint.outputUsdPerMTokens ?? 0);
  return Math.round((inputUsd + outputUsd) * 1_000_000) / 1_000_000;
}

// ---------------------------------------------------------------------------
// Request execution (retries, telemetry)
// ---------------------------------------------------------------------------

async function completeAgainstEndpoint(
  endpoint: ResolvedEndpoint,
  req: ChatCompletionRequest,
  emitTelemetry: (info: LlmRequestInfo) => void,
  policy: ResolvedRetryPolicy = endpoint.retry,
): Promise<ChatCompletionResponse> {
  //
  // Network-failure taxonomy — RETRYABLE-with-backoff vs TERMINAL (decided
  // and pinned in test/model-router-resilience.spec.ts and
  // test/model-router-retry-policy.spec.ts):
  //
  //   RETRYABLE (transient; the endpoint's per-profile retry policy — attempts,
  //   backoff curve, jitter, cap — then the deterministic fallback chain):
  //     - connection refused / DNS failure / unreachable host
  //     - ECONNRESET and "socket hang up" at the request stage (a socket
  //       destroyed before any response byte)
  //     - ECONNRESET mid-body (connection died while the response body was
  //       still streaming)
  //     - the per-attempt client-side timeout (ETIMEDOUT class — the
  //       AbortController fired; identified as "timed out after Xms")
  //     - HTTP 5xx and HTTP 429 (the latter honoring a bounded Retry-After)
  //
  //   TERMINAL on the same profile (retrying cannot change the outcome; the
  //   fallback chain still walks — a different endpoint may serve):
  //     - malformed 2xx bodies: non-JSON, JSON-truncated, no choices,
  //       zero-byte
  //     - 4xx other than 429
  //     - response bodies beyond the read cap
  //
  const url = `${endpoint.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const body: Record<string, unknown> = {
    model: endpoint.model,
    messages: toWireMessages(req.messages),
    temperature: req.temperature ?? 0.2,
    stream: false,
  };
  if (req.tools && req.tools.length > 0) {
    body.tools = req.tools;
  }
  const maxTokens = req.maxTokens ?? endpoint.maxTokens;
  if (maxTokens !== undefined) {
    body.max_tokens = maxTokens;
  }
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (endpoint.apiKey) {
    headers.authorization = `Bearer ${endpoint.apiKey}`;
  }

  const telemetryBase = {
    purpose: endpoint.purpose,
    profileId: endpoint.profileId,
    model: endpoint.model,
    promptTokens: 0,
    completionTokens: 0,
  };

  for (let attempt = 1; attempt <= policy.attempts; attempt++) {
    const startedAt = Date.now();
    // One controller per attempt governs the WHOLE attempt: fetch and every
    // byte of the body read. The timeout releases an endpoint that answered
    // headers and then never finished (or never stops) sending its body.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), endpoint.timeoutMs);
    try {
      let response: Response;
      try {
        response = await fetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: controller.signal,
        });
      } catch (error) {
        // Network-level failures (refused, DNS, reset, hangup, timeout) carry
        // the endpoint identity so callers and the fallback summary stay
        // attributable. The per-attempt TIMEOUT is identified as such (with its
        // duration): "endpoint slow/hung" and "endpoint refused" are both
        // retryable, but the operator's remedies differ, and an AbortError
        // message alone ("This operation was aborted") says neither.
        const timeoutNote =
          controller.signal.aborted ? ` — timed out after ${endpoint.timeoutMs}ms` : '';
        throw new Error(
          `model endpoint "${endpoint.profileId}" is unreachable (${url})${timeoutNote}: ${errorMessage(error)}`,
        );
      }
      if (response.status >= 500) {
        // Retryable: transient server failures back off and try again.
        const text = await previewBodyText(response, controller);
        throw new Error(`model endpoint "${endpoint.profileId}" answered HTTP ${response.status} for ${url}: ${text}`);
      }
      if (response.status === 429) {
        // Rate limiting is TRANSIENT, unlike every other 4xx: honor the
        // server's Retry-After (bounded by RETRY_AFTER_WAIT_CAP_MS) instead of
        // failing the request outright, still bounded by MAX_ATTEMPTS.
        const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
        const text = await previewBodyText(response, controller);
        throw new RateLimitedError(
          `model endpoint "${endpoint.profileId}" answered HTTP 429 (rate limited) for ${url}` +
            `${retryAfterMs !== undefined ? ` — honoring Retry-After of ${Math.min(retryAfterMs, RETRY_AFTER_WAIT_CAP_MS)}ms` : ' (no Retry-After header)'}: ${text}`,
          retryAfterMs,
        );
      }
      if (response.status >= 400) {
        const text = await previewBodyText(response, controller);
        throw new NonRetryableError(`model endpoint "${endpoint.profileId}" answered HTTP ${response.status} for ${url}: ${text}`);
      }
      let rawBody: string;
      try {
        rawBody = await readBodyBounded(response, controller);
      } catch (error) {
        if (error instanceof NonRetryableError) throw error;
        // A connection that dies mid-body (reset, truncated transfer) is a
        // network-level failure: retryable, and attributable to the endpoint.
        // A timeout that fired while the body was still streaming carries the
        // same timeout identity as the request-stage failure.
        const timeoutNote =
          controller.signal.aborted ? ` (timed out after ${endpoint.timeoutMs}ms)` : '';
        throw new Error(
          `model endpoint "${endpoint.profileId}" connection failed while reading the response body${timeoutNote}: ${errorMessage(error)}`,
        );
      }
      if (rawBody.trim().length === 0) {
        // A zero-byte body is its own typed failure — never a crash, and never
        // the confusing "no choices: null" the generic parser produced for it.
        throw new NonRetryableError(
          `model endpoint "${endpoint.profileId}" returned an empty (zero-byte) body for ${url}`,
        );
      }
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawBody);
      } catch (error) {
        throw new NonRetryableError(
          `model endpoint "${endpoint.profileId}" returned a malformed JSON body (${errorMessage(error)}): ${truncateTail(rawBody, 400)}`,
        );
      }
      const parsed = parseCompletion(parsedJson);
      const costUsd = costOfCall(endpoint, req, parsed);
      const elapsedMs = Date.now() - startedAt;
      emitTelemetry({
        ...telemetryBase,
        ok: true,
        attempt,
        elapsedMs,
        promptTokens: parsed.usage.promptTokens,
        completionTokens: parsed.usage.completionTokens,
      });
      return {
        message: parsed.message,
        finishReason: parsed.finishReason,
        usage: parsed.usage,
        profileId: endpoint.profileId,
        model: endpoint.model,
        elapsedMs,
        ...(costUsd !== undefined ? { costUsd } : {}),
      };
    } catch (error) {
      const message = errorMessage(error);
      emitTelemetry({ ...telemetryBase, ok: false, attempt, elapsedMs: Date.now() - startedAt, error: message });
      if (error instanceof NonRetryableError || attempt === policy.attempts) {
        throw error;
      }
      // A 429 waits the server's bounded Retry-After; every other retryable
      // failure uses the endpoint's per-profile retry policy.
      await sleep(retryWaitMsFor(policy, attempt, error instanceof RateLimitedError ? error.retryAfterMs : undefined));
    } finally {
      clearTimeout(timer);
    }
  }
  // Unreachable: the loop either returns or throws.
  throw new Error(`model endpoint "${endpoint.profileId}" failed after ${policy.attempts} attempts`);
}

// ---------------------------------------------------------------------------
// Deterministic fallback chains
// ---------------------------------------------------------------------------

/**
 * The deterministic fallback chain for a purpose: explicit config
 * `fallbacks[purpose]` first (in order), then the automatic same-purpose
 * cross-tier convention (profiles whose id starts with `<purpose>-`, in
 * config definition order). The primary profile and duplicates are excluded.
 * Fixed order, zero nondeterminism; `AETHER_DISABLE_MODEL_FALLBACK=1` opts
 * out entirely (the primary's error surfaces verbatim).
 */
function resolveFallbackChain(config: ModelsConfig, purpose: ModelPurpose, primaryProfileId: string): string[] {
  if (process.env.AETHER_DISABLE_MODEL_FALLBACK === '1') return [];
  const chain: string[] = [];
  const seen = new Set<string>([primaryProfileId]);
  const push = (id: string): void => {
    if (seen.has(id) || config.profiles[id] === undefined) return;
    seen.add(id);
    chain.push(id);
  };
  for (const id of config.fallbacks?.[purpose] ?? []) push(id);
  for (const id of Object.keys(config.profiles)) {
    if (id.startsWith(`${purpose}-`)) push(id);
  }
  return chain;
}

// ---------------------------------------------------------------------------
// Public factory
// ---------------------------------------------------------------------------

/**
 * Creates the hybrid model router. Endpoints are re-resolved from the
 * environment on every `route()` call, so profile overrides (e.g.
 * `AETHER_ROUTER_PROFILE`, `AETHER_BASE_URL`) take effect without a restart.
 */
export function createModelRouter(options: {
  workspaceRoot: string;
  configPath?: string;
  onRequest?: (info: LlmRequestInfo) => void;
}): ModelRouterService & {
  route(purpose: ModelPurpose): ModelClient;
  listProfiles(): ModelProfileInfo[];
} {
  const log = createLogger('models');
  const workspaceRoot = path.resolve(options.workspaceRoot);
  const initial = resolveModelsConfig(workspaceRoot, options.configPath);
  const onRequest = options.onRequest;
  // Hot-reloadable config: the models.config.json on disk is re-read when its
  // mtime changes, so a running studio picks up endpoint changes without a
  // kernel restart. The mtime marker is scoped to THIS router instance — a
  // module-level map would let one router consume another router's reload of
  // the same file and silently skip its own. Load errors keep the last good
  // config, but are logged so a broken edit is never invisible.
  const configFileMtime = new Map<string, number | null>();
  let current: ModelsConfig = initial.config;
  // Last mtime for which a reload failure was already reported — the retry
  // semantics stay (a broken file is re-attempted on every route()), but the
  // warning is emitted once per file change, not once per call.
  let lastWarnedFailureMtime: number | null | undefined;
  const warnReloadFailure = (mtimeMs: number | null, error: unknown): void => {
    if (lastWarnedFailureMtime === mtimeMs) return;
    lastWarnedFailureMtime = mtimeMs;
    log.warn(
      `models config hot reload failed, keeping the last good config (${initial.source}): ${errorMessage(error)}`,
    );
  };
  const refreshConfig = (): void => {
    if (initial.source === 'embedded-default') return;
    let mtimeMs: number | null;
    try {
      mtimeMs = fs.statSync(initial.source).mtimeMs;
    } catch (error) {
      // Vanished: keep the last good config, but say so.
      warnReloadFailure(null, error);
      return;
    }
    if (configFileMtime.get(initial.source) === mtimeMs) return;
    try {
      const reloaded = loadModelsConfig(initial.source);
      configFileMtime.set(initial.source, mtimeMs);
      current = reloaded;
    } catch (error) {
      // Malformed: keep the last good config (documented availability
      // behavior) — reported once per file change, never silently. The
      // success marker is NOT set, so a fixed file is picked up even when
      // the repair does not bump the mtime.
      warnReloadFailure(mtimeMs, error);
    }
  };
  configFileMtime.set(initial.source, safeMtimeMs(initial.source));

  const emitTelemetry = (info: LlmRequestInfo): void => {
    if (!onRequest) return;
    try {
      onRequest(info);
    } catch {
      // Telemetry must never break the request path.
    }
  };

  const route = (purpose: ModelPurpose): ModelClient => {
    refreshConfig();
    const endpoint = resolveEndpoint(current, purpose);
    // Route-time config snapshot: one routed client serves its WHOLE request
    // lifecycle (primary endpoint + deterministic fallback chain) against the
    // config that was current when route() was called. The studio's periodic
    // listProfiles() poll can hot-reload the config between route() and
    // complete() — without the snapshot, an in-flight request would mix a
    // primary resolved from the OLD config with a fallback chain resolved
    // from the NEW one, making the routing decision record unauditable.
    // Reloads still take effect for every client routed afterwards.
    const configAtRoute = current;
    // Extended (non-contract) metadata so callers that own the same process
    // can attribute failures to a profile and model without a successful
    // round-trip.
    const client: ModelClient & {
      profileId: string;
      purpose: ModelPurpose;
      tier: string;
      baseUrl: string;
      model: string;
      timeoutMs?: number;
      maxTokens?: number;
      inputUsdPerMTokens?: number;
      outputUsdPerMTokens?: number;
    } = {
      id: endpoint.profileId,
      profileId: endpoint.profileId,
      purpose: endpoint.purpose,
      tier: endpoint.tier,
      baseUrl: endpoint.baseUrl,
      model: endpoint.model,
      timeoutMs: endpoint.timeoutMs,
      maxTokens: endpoint.maxTokens,
      ...(endpoint.inputUsdPerMTokens !== undefined ? { inputUsdPerMTokens: endpoint.inputUsdPerMTokens } : {}),
      ...(endpoint.outputUsdPerMTokens !== undefined ? { outputUsdPerMTokens: endpoint.outputUsdPerMTokens } : {}),
      complete: (req: ChatCompletionRequest) =>
        completeWithFallback(configAtRoute, purpose, endpoint, req, emitTelemetry),
    };
    return client;
  };

  const listProfiles = (): ModelProfileInfo[] => {
    refreshConfig();
    const infos: ModelProfileInfo[] = [];
    for (const purpose of MODEL_PURPOSES) {
      const envOverrideId = process.env[purposeProfileEnv(purpose)]?.trim();
      const overrideSet = envOverrideId !== undefined && envOverrideId.length > 0;
      const resolved = overrideSet && current.profiles[envOverrideId] !== undefined;
      // An UNRESOLVED override cannot serve anything (route() throws guidance
      // for it), so the row keeps showing the default profile that the rest
      // of the runtime serves — with the raw override id and its resolution
      // state attached so consumers no longer infer it from row-id
      // disagreement. A resolved override IS the serving profile.
      const profileId = resolved ? (envOverrideId as string) : current.defaults[purpose];
      const profile = current.profiles[profileId];
      if (!profile) continue;
      let baseUrl = profile.baseUrl ?? (profile.baseUrlEnv ? process.env[profile.baseUrlEnv] : undefined) ?? '';
      if (profile.tier === 'remote' && process.env.AETHER_BASE_URL && process.env.AETHER_BASE_URL.trim().length > 0) {
        baseUrl = process.env.AETHER_BASE_URL;
      }
      infos.push({
        id: profileId,
        tier: profile.tier,
        purpose,
        baseUrl,
        model: profile.model,
        ...(overrideSet
          ? { envOverride: { id: envOverrideId as string, resolved } }
          : {}),
      });
    }
    return infos;
  };

  return { route, listProfiles };
}

/**
 * Executes a request against the primary endpoint; when it fails after its
 * full retry policy, walks the deterministic fallback chain — one attempt
 * per fallback profile (no retries, so latency stays bounded). A fallback
 * profile that cannot even RESOLVE (e.g. a remote profile without
 * `AETHER_BASE_URL`) is skipped, not counted as a failure. When every real
 * endpoint fails, the PRIMARY's original error is rethrown verbatim with the
 * fallback attempts appended — the run still fails honestly.
 */
async function completeWithFallback(
  config: ModelsConfig,
  purpose: ModelPurpose,
  primary: ResolvedEndpoint,
  req: ChatCompletionRequest,
  emitTelemetry: (info: LlmRequestInfo) => void,
): Promise<ChatCompletionResponse> {
  // Whole-call wall clock, from the first primary attempt to the response that
  // finally serves. The response's `elapsedMs` feeds the engine's cumulative
  // sessionLatencyBudgetMs and the per-call telemetry consumers, so it must
  // cover the primary's full retry policy AND the fallback walk — reporting
  // only the final attempt's time silently undercounted every request that
  // retried or fell over (the per-attempt LlmRequestInfo records stay exact
  // and attributable to their own profiles).
  const startedAt = Date.now();
  const wholeCallMs = (): number => Math.max(0, Math.floor(Date.now() - startedAt));
  try {
    const response = await completeAgainstEndpoint(primary, req, emitTelemetry);
    return { ...response, elapsedMs: wholeCallMs() };
  } catch (primaryError) {
    const chain = resolveFallbackChain(config, purpose, primary.profileId);
    if (chain.length === 0) throw primaryError;
    const failed: string[] = [];
    for (const profileId of chain) {
      let endpoint: ResolvedEndpoint;
      try {
        endpoint = resolveEndpointForProfile(config, purpose, profileId);
      } catch {
        // Unresolvable (no base URL env set): not a real endpoint today.
        continue;
      }
      try {
        // One attempt per fallback profile (SINGLE_ATTEMPT_POLICY): the
        // fallback link's own configured retry policy deliberately does NOT
        // apply here — a chain of N fallbacks each running a full retry
        // policy would multiply worst-case latency beyond any bound.
        const response = await completeAgainstEndpoint(endpoint, req, emitTelemetry, SINGLE_ATTEMPT_POLICY);
        return { ...response, elapsedMs: wholeCallMs() };
      } catch (fallbackError) {
        failed.push(`${profileId}: ${errorMessage(fallbackError)}`);
      }
    }
    throw new Error(
      `${errorMessage(primaryError)} — deterministic fallback chain exhausted ` +
        `(${failed.length > 0 ? failed.join(' | ') : 'no resolvable fallback profile'})`,
    );
  }
}

/** Resolves a specific profile id for a purpose (fallback resolution). */
function resolveEndpointForProfile(
  config: ModelsConfig,
  purpose: ModelPurpose,
  profileId: string,
): ResolvedEndpoint {
  const profile = config.profiles[profileId];
  if (!profile) {
    throw new Error(`unknown fallback profile "${profileId}" for purpose "${purpose}"`);
  }
  let baseUrl = profile.baseUrl ?? (profile.baseUrlEnv ? process.env[profile.baseUrlEnv] : undefined);
  let apiKey = profile.apiKeyEnv ? process.env[profile.apiKeyEnv] : undefined;
  if (profile.tier === 'remote') {
    const overrideUrl = process.env.AETHER_BASE_URL;
    if (overrideUrl && overrideUrl.trim().length > 0) baseUrl = overrideUrl;
    const overrideKey = process.env.AETHER_API_KEY;
    if (overrideKey && overrideKey.trim().length > 0) apiKey = overrideKey;
  }
  if (!baseUrl) {
    throw new Error(`model profile "${profileId}" resolves no base URL`);
  }
  return {
    profileId,
    purpose,
    tier: profile.tier,
    baseUrl,
    apiKey,
    model: profile.model,
    timeoutMs: profile.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    maxTokens: profile.maxTokens,
    retry: resolveRetryPolicy(profile),
    ...(profile.inputUsdPerMTokens !== undefined ? { inputUsdPerMTokens: profile.inputUsdPerMTokens } : {}),
    ...(profile.outputUsdPerMTokens !== undefined ? { outputUsdPerMTokens: profile.outputUsdPerMTokens } : {}),
  };
}
