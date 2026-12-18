/**
 * AETHER structural router capability registry.
 *
 * The persistent router's ONLY tools are the three planning tools below. The
 * router physically has no filesystem or shell tool: the engine never executes
 * anything but plan/dispatch/finalize on its behalf, so the router can only
 * plan and dispatch, never mutate the workspace.
 *
 * The JSON helpers here are shared by the engine for both router and worker
 * tool arguments, plus the structured-text fallback for models without
 * function calling.
 */

import { newTaskId, truncateTail } from '@aether/plugin-sdk';
import type { ChatToolCall, TaskId, ToolSchema } from '@aether/plugin-sdk';
import { WORKER_TOOL_SCHEMAS } from '@aether/plugin-sdk';

// ---------------------------------------------------------------------------
// Router tool schemas
// ---------------------------------------------------------------------------

const PLAN_TASK_SCHEMA: ToolSchema = {
  type: 'function',
  function: {
    name: 'plan_task',
    description:
      'Decompose the goal into an ordered list of small, verifiable subtasks. Each subtask runs in one ephemeral worker with its own isolated context.',
    parameters: {
      type: 'object',
      properties: {
        subtasks: {
          type: 'array',
          description: 'Ordered subtasks, executed by dispatch_worker one at a time.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Stable subtask id; assigned as task_NN when omitted.' },
              goal: { type: 'string', description: 'Small, verifiable goal for exactly one worker.' },
              targetFiles: {
                type: 'array',
                items: { type: 'string' },
                description: 'Workspace-relative files the subtask will read or create.',
              },
              tools: {
                type: 'array',
                items: { type: 'string' },
                description:
                  'Tool allow-list for the worker. Any subset of file_read, file_write, file_patch, file_delete, shell_exec. Defaults to the four file tools.',
              },
            },
            required: ['goal'],
            additionalProperties: false,
          },
        },
      },
      required: ['subtasks'],
      additionalProperties: false,
    },
  },
};

const DISPATCH_WORKER_SCHEMA: ToolSchema = {
  type: 'function',
  function: {
    name: 'dispatch_worker',
    description: 'Spawn an ephemeral worker for one planned subtask and wait for its outcome.',
    parameters: {
      type: 'object',
      properties: {
        subtaskId: { type: 'string', description: 'The subtask id from plan_task, e.g. task_01.' },
      },
      required: ['subtaskId'],
      additionalProperties: false,
    },
  },
};

const FINALIZE_SCHEMA: ToolSchema = {
  type: 'function',
  function: {
    name: 'finalize',
    description: 'End the run with a concise summary. Call once every planned subtask has been dispatched.',
    parameters: {
      type: 'object',
      properties: {
        summary: { type: 'string', description: 'Concise summary of what the run accomplished.' },
      },
      required: ['summary'],
      additionalProperties: false,
    },
  },
};

/** The complete capability registry of the persistent router. */
export const ROUTER_TOOLS: ToolSchema[] = [PLAN_TASK_SCHEMA, DISPATCH_WORKER_SCHEMA, FINALIZE_SCHEMA];

export const ROUTER_TOOL_NAMES: readonly string[] = ROUTER_TOOLS.map((tool) => tool.function.name);

// ---------------------------------------------------------------------------
// Worker tool scoping
// ---------------------------------------------------------------------------

/** Every kernel-provided worker tool name. */
export const WORKER_TOOL_NAMES: readonly string[] = WORKER_TOOL_SCHEMAS.map((tool) => tool.function.name);

/** Default worker scope when a subtask declares no tools: the four file tools. */
export const DEFAULT_WORKER_TOOLS: readonly string[] = [
  'file_read',
  'file_write',
  'file_patch',
  'file_delete',
];

// ---------------------------------------------------------------------------
// Subtask normalization
// ---------------------------------------------------------------------------

/**
 * Hard caps on model-generated plan content. Plan payloads are untrusted
 * model output that flows into worker prompts: the subtask goal lands
 * VERBATIM in the worker system prompt (which compaction must preserve
 * byte-identical), and target files each contribute a priming section. Without
 * these caps a single oversized plan permanently inflates every model call of
 * the workers that run it — token bloat no downstream budget can undo.
 */
export const MAX_SUBTASKS_PER_PLAN = 32;
/** A subtask goal is capped (with an explicit truncation marker for the model). */
export const MAX_SUBTASK_GOAL_CHARS = 2000;
/** Priming sections are per-file; the count is capped, keeping plan order. */
export const MAX_TARGET_FILES_PER_SUBTASK = 16;

/** A normalized, engine-owned subtask. */
export interface RouterSubtask {
  id: TaskId;
  goal: string;
  targetFiles: string[];
  tools: string[];
}

/**
 * Validates and normalizes a `plan_task` payload. Throws a `PlanError` with a
 * model-readable message when the plan is unusable; the engine feeds that
 * message back to the router as a tool result.
 */
export class PlanError extends Error {}

export function normalizePlan(raw: unknown): RouterSubtask[] {
  if (!Array.isArray(raw)) {
    throw new PlanError('"subtasks" must be an array of subtask objects');
  }
  if (raw.length > MAX_SUBTASKS_PER_PLAN) {
    throw new PlanError(
      `"subtasks" exceeds the maximum of ${MAX_SUBTASKS_PER_PLAN} entries (${raw.length}) — ` +
        'plan fewer, independently verifiable subtasks',
    );
  }
  const subtasks: RouterSubtask[] = [];
  const seenIds = new Set<string>();
  for (const entry of raw) {
    const position = subtasks.length + 1;
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new PlanError(`subtask ${position} must be an object with a "goal" string`);
    }
    const record = entry as Record<string, unknown>;
    const goal = typeof record.goal === 'string' ? record.goal.trim() : '';
    if (goal.length === 0) {
      throw new PlanError(`subtask ${position} is missing a non-empty "goal" string`);
    }
    const id =
      typeof record.id === 'string' && record.id.trim().length > 0 ? record.id.trim() : newTaskId(subtasks.length + 1);
    if (seenIds.has(id)) {
      // A duplicate id would silently REPLACE an earlier subtask in the
      // engine's subtask map, losing its goal without any signal. Reject the
      // whole plan so the router re-plans with unique ids.
      throw new PlanError(
        `subtask ${position} reuses id "${id}" (already used by an earlier subtask) — subtask ids must be unique`,
      );
    }
    seenIds.add(id);
    const targetFiles = (
      Array.isArray(record.targetFiles)
        ? record.targetFiles.filter((file): file is string => typeof file === 'string' && file.trim().length > 0)
        : []
    ).slice(0, MAX_TARGET_FILES_PER_SUBTASK);
    const tools = Array.isArray(record.tools)
      ? record.tools.filter(
          (tool): tool is string => typeof tool === 'string' && WORKER_TOOL_NAMES.includes(tool),
        )
      : [];
    subtasks.push({
      id,
      goal: truncateTail(goal, MAX_SUBTASK_GOAL_CHARS),
      targetFiles,
      tools: tools.length > 0 ? tools : [...DEFAULT_WORKER_TOOLS],
    });
  }
  if (subtasks.length === 0) {
    throw new PlanError('"subtasks" must contain at least one subtask');
  }
  return subtasks;
}

// ---------------------------------------------------------------------------
// Tolerant JSON parsing
// ---------------------------------------------------------------------------

function stripCodeFences(text: string): string {
  let candidate = text.trim();
  if (candidate.startsWith('```')) {
    candidate = candidate.replace(/^```[^\n]*\n?/, '');
    if (candidate.endsWith('```')) {
      candidate = candidate.slice(0, -3);
    }
    candidate = candidate.trim();
  }
  return candidate;
}

/**
 * Parses a JSON object, tolerating surrounding prose and code fences. Throws
 * when no JSON object can be recovered — the caller then asks the model to
 * retry.
 */
export function parseJsonObject(text: string): Record<string, unknown> {
  let candidate = stripCodeFences(text ?? '');
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start === -1 || end <= start) {
      throw new Error('no JSON object found');
    }
    parsed = JSON.parse(candidate.slice(start, end + 1));
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('parsed JSON is not an object');
  }
  return parsed as Record<string, unknown>;
}

/** Parses a model tool-call `arguments` string; throws on unusable input. */
export function parseToolArguments(raw: string): Record<string, unknown> {
  return parseJsonObject(raw ?? '');
}

/**
 * Structured fallback for models without function calling: detects a fenced
 * code block containing a JSON object of shape `{ "tool": "...", "args": {} }`
 * in an otherwise plain-text assistant message.
 */
export function parseStructuredToolCall(content: string): { tool: string; args: Record<string, unknown> } | null {
  if (typeof content !== 'string' || content.length === 0) return null;
  for (const match of content.matchAll(/```[^\n]*\n([\s\S]*?)```/g)) {
    try {
      const parsed = parseJsonObject(match[1]);
      if (typeof parsed.tool === 'string' && parsed.tool.trim().length > 0) {
        if (typeof parsed.args === 'object' && parsed.args !== null && !Array.isArray(parsed.args)) {
          return { tool: parsed.tool.trim(), args: parsed.args as Record<string, unknown> };
        }
      }
    } catch {
      // Try the next fenced block.
    }
  }
  return null;
}

/** The event-payload projection of a subtask. */
export function projectSubtask(subtask: RouterSubtask): { id: string; goal: string; targetFiles: string[]; tools: string[] } {
  return { id: subtask.id, goal: subtask.goal, targetFiles: [...subtask.targetFiles], tools: [...subtask.tools] };
}

/** Best-effort target label for a tool call (path or argv[0]). */
export function toolTarget(args: Record<string, unknown>): string | null {
  if (typeof args.path === 'string' && args.path.length > 0) return args.path;
  if (Array.isArray(args.command) && typeof args.command[0] === 'string') return args.command[0];
  return null;
}

/** Builds a `role: 'tool'` result message correlated with `call`. */
export function toolResultMessage(call: ChatToolCall, content: string): import('@aether/plugin-sdk').ChatMessage {
  return { role: 'tool', toolCallId: call.id, name: call.function.name, content };
}
