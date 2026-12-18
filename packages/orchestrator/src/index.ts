/**
 * @aether/orchestrator — AETHER Layer 2.
 *
 * Structural Router-and-Worker engine, hybrid model router (local
 * chat-completions endpoints first, remote frontier endpoints via env), and
 * the hot-reloadable plugin registry.
 */

export { RouterWorkerEngine, DEFAULT_SESSION_LATENCY_BUDGET_MS, DEFAULT_SESSION_WALL_CLOCK_BUDGET_MS } from './engine';
export type { RouterWorkerEngineOptions } from './engine';

export {
  createModelRouter,
  loadModelsConfig,
  EMBEDDED_MODELS_DEFAULT,
  parseRetryAfterMs,
  retryWaitMs,
  RETRY_AFTER_WAIT_CAP_MS,
  RESPONSE_BODY_MAX_BYTES,
  ResponseBodyTooLargeError,
} from './model-router';
export type { ModelProfileConfig, ModelsConfig } from './model-router';

export { PluginRegistry, pluginLifecycleSessionId, isPluginFilename } from './registry';
export type { PluginRegistryOptions } from './registry';

export {
  ROUTER_TOOLS,
  ROUTER_TOOL_NAMES,
  WORKER_TOOL_NAMES,
  DEFAULT_WORKER_TOOLS,
  MAX_SUBTASKS_PER_PLAN,
  MAX_SUBTASK_GOAL_CHARS,
  MAX_TARGET_FILES_PER_SUBTASK,
  normalizePlan,
  parseJsonObject,
  parseToolArguments,
  parseStructuredToolCall,
  projectSubtask,
  toolTarget,
  toolResultMessage,
} from './router-tools';
export { PlanError } from './router-tools';
export type { RouterSubtask } from './router-tools';

export {
  ROUTER_SYSTEM_PROMPT,
  routerNudge,
  buildWorkerSystemPrompt,
  buildWorkerGoalMessage,
  AGENTS_MD_MAX_CHARS,
  SKILL_BODY_MAX_CHARS,
  SKILL_TOTAL_MAX_CHARS,
} from './prompts';
export type { TargetFileSection } from './prompts';
