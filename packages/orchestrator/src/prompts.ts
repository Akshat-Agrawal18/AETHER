/**
 * AETHER engine prompts.
 *
 * The persistent router and the ephemeral workers get deliberately different
 * identities: the router may only plan and dispatch; a worker is a
 * short-lived specialist for exactly one subtask with a fresh, isolated
 * context seeded with the distilled heuristics (`.aether/AGENTS.md`) and the
 * distilled skills (`.aether/skills/*.md`) of the workspace.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { truncateTail } from '@aether/plugin-sdk';
import type { RouterSubtask } from './router-tools';

export const AGENTS_MD_MAX_CHARS = 4000;
export const SKILL_BODY_MAX_CHARS = 2000;
/**
 * Hard cap on the TOTAL distilled-skill content injected into one worker
 * system prompt. Sleep consolidation writes one skill per distinct failure
 * signature with no count bound, so without a total cap a long-lived
 * workspace would quietly inflate EVERY worker prompt (and its token bill)
 * by every skill it ever distilled.
 */
export const SKILL_TOTAL_MAX_CHARS = 8000;

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

export const ROUTER_SYSTEM_PROMPT = `You are the AETHER structural task router — the planning and dispatch layer of an autonomous agent runtime.

Your job:
1. Decompose the user's goal into an ordered list of small, verifiable subtasks with plan_task.
2. Dispatch each subtask to an ephemeral worker with dispatch_worker, one at a time, in order, and read the outcome from each tool result.
3. When every subtask has been handled, end the run with finalize and a concise summary.

Hard constraints:
- You cannot touch files or run commands — only plan and dispatch. You have no filesystem or shell tool.
- Never attempt the work yourself; all execution happens inside ephemeral workers.
- Always respond with exactly one tool call.

Tool usage:
- plan_task: subtasks is an ordered array. Each entry is { id?, goal, targetFiles?, tools? }. Keep goals small and independently verifiable. "tools" may name any subset of file_read, file_write, file_patch, file_delete, shell_exec — shell_exec only when a subtask truly needs a command; the default is the four file tools.
- dispatch_worker: takes one subtaskId from your plan and returns the worker's status, closing message, and touched files.
- finalize: ends the run with a summary of what was accomplished.`;

/** Message shown to the router when it replies without calling a tool. */
export function routerNudge(attempt: number): string {
  if (attempt <= 1) {
    return 'Plain text is not a valid response at this stage. Respond with exactly one tool call: plan_task, dispatch_worker, or finalize.';
  }
  return 'You still did not call a tool. You MUST respond with exactly one tool call now — no prose, no code, no explanations. Respond with exactly one tool call: plan_task, dispatch_worker, or finalize.';
}

// ---------------------------------------------------------------------------
// Ephemeral workers
// ---------------------------------------------------------------------------

function readTextIfExists(file: string): string | null {
  try {
    if (!fs.existsSync(file)) return null;
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function collectSkills(skillsDir: string): string[] {
  try {
    if (!fs.statSync(skillsDir).isDirectory()) return [];
  } catch {
    return [];
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(skillsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const candidates = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => {
      const raw = readTextIfExists(path.join(skillsDir, entry.name)) ?? '';
      const heading = /^#\s+(.+)$/m.exec(raw);
      const title = heading ? heading[1].trim() : entry.name.replace(/\.md$/, '');
      return `### ${title}\n${truncateTail(raw, SKILL_BODY_MAX_CHARS)}`;
    });
  // Deterministic total budget: skills are already name-sorted, so which
  // ones survive is stable across calls and workspaces.
  const skills: string[] = [];
  let used = 0;
  let dropped = 0;
  for (const candidate of candidates) {
    if (used + candidate.length <= SKILL_TOTAL_MAX_CHARS) {
      skills.push(candidate);
      used += candidate.length;
    } else {
      dropped += 1;
    }
  }
  if (dropped > 0) {
    skills.push(`… [${dropped} more distilled skill(s) not injected: system-prompt token budget]`);
  }
  return skills;
}

/**
 * Cheap presence check for the workspace's distilled memory (AGENTS.md
 * heuristics and/or skill files). The engine uses it to attribute mutating
 * effects whose inputs were shaped by `memory` (argument-to-effect lineage);
 * it mirrors exactly the conditions `buildWorkerSystemPrompt` injects.
 */
export function hasDistilledMemory(workspaceRoot: string): boolean {
  const heuristics = readTextIfExists(path.join(workspaceRoot, '.aether', 'AGENTS.md'));
  if (heuristics !== null && heuristics.trim().length > 0) return true;
  try {
    const skillsDir = path.join(workspaceRoot, '.aether', 'skills');
    if (!fs.statSync(skillsDir).isDirectory()) return false;
    return fs.readdirSync(skillsDir).some((name) => name.endsWith('.md'));
  } catch {
    return false;
  }
}

/**
 * The ephemeral worker identity: subtask goal, allowed tools, the workspace's
 * distilled heuristics and skills, and the execution discipline.
 */
export function buildWorkerSystemPrompt(subtask: RouterSubtask, workspaceRoot: string): string {
  const sections: string[] = [];
  sections.push('You are an AETHER ephemeral worker — an isolated execution agent spawned for exactly one subtask with a fresh context.');
  sections.push(`Subtask goal: ${subtask.goal}`);
  sections.push(`Allowed tools: ${subtask.tools.join(', ')}`);
  const heuristics = readTextIfExists(path.join(workspaceRoot, '.aether', 'AGENTS.md'));
  if (heuristics !== null && heuristics.trim().length > 0) {
    sections.push(`Distilled heuristics:\n${truncateTail(heuristics, AGENTS_MD_MAX_CHARS)}`);
  }
  const skills = collectSkills(path.join(workspaceRoot, '.aether', 'skills'));
  if (skills.length > 0) {
    sections.push(`Skills:\n${skills.join('\n\n')}`);
  }
  sections.push(
    'Discipline: finish quickly; prefer single decisive edits. Use the allowed tools to complete the subtask, then reply with a short closing message without any tool call.',
  );
  return sections.join('\n\n');
}

/** One target-file section of the worker's initial user message. */
export interface TargetFileSection {
  path: string;
  /** Present when the file existed and was read successfully. */
  content?: string;
  existed: boolean;
  validPath: boolean;
}

/**
 * The worker's initial user message: the subtask goal plus the target-file
 * state (existing files embedded with their content, missing files stated as
 * "to be created").
 */
export function buildWorkerGoalMessage(subtask: RouterSubtask, targetFileSections: TargetFileSection[]): string {
  const sections: string[] = [`Subtask: ${subtask.goal}`];
  if (targetFileSections.length > 0) {
    const blocks = targetFileSections.map((file) => {
      if (!file.validPath) {
        return `- ${file.path} (invalid workspace path)`;
      }
      if (!file.existed) {
        return `- ${file.path} (to be created)`;
      }
      return `--- ${file.path} ---\n${file.content ?? '(unreadable)'}`;
    });
    sections.push(`Target files:\n${blocks.join('\n')}`);
  }
  sections.push('Complete the subtask now using the allowed tools, then reply with a short closing message without any tool call.');
  return sections.join('\n\n');
}
