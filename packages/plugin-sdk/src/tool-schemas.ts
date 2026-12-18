/**
 * AETHER worker tool schemas.
 *
 * These are the wire-format (function calling) descriptions of the kernel's
 * built-in tools. The structural router's capability registry deliberately
 * does NOT include them: the router can only plan and dispatch, never touch
 * the filesystem or shell. Ephemeral workers receive exactly the subset a
 * subtask declares.
 */

import type { ToolSchema } from './types';

export const FILE_READ_SCHEMA: ToolSchema = {
  type: 'function',
  function: {
    name: 'file_read',
    description: 'Read a text file from the workspace. Returns the file content (truncated for very large files).',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Workspace-relative path, e.g. "index.html".' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
};

export const FILE_WRITE_SCHEMA: ToolSchema = {
  type: 'function',
  function: {
    name: 'file_write',
    description: 'Create or overwrite a text file in the workspace with the given content. Parent directories are created automatically.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Workspace-relative path, e.g. "src/app.js".' },
        content: { type: 'string', description: 'Full file content to write.' },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
  },
};

export const FILE_PATCH_SCHEMA: ToolSchema = {
  type: 'function',
  function: {
    name: 'file_patch',
    description: 'Patch a workspace file by replacing every occurrence of an exact string. Fails when the search string is not found.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Workspace-relative path.' },
        find: { type: 'string', description: 'Exact string to find.' },
        replace: { type: 'string', description: 'Replacement string.' },
      },
      required: ['path', 'find', 'replace'],
      additionalProperties: false,
    },
  },
};

export const FILE_DELETE_SCHEMA: ToolSchema = {
  type: 'function',
  function: {
    name: 'file_delete',
    description: 'Delete a file from the workspace.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Workspace-relative path.' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
};

export const SHELL_EXEC_SCHEMA: ToolSchema = {
  type: 'function',
  function: {
    name: 'shell_exec',
    description: 'Run an allow-listed command (argv form, no shell interpolation) with the workspace as working directory. Use only for build/verification commands.',
    parameters: {
      type: 'object',
      properties: {
        command: {
          type: 'array',
          items: { type: 'string' },
          description: 'Command and arguments, e.g. ["tsc","--noEmit"]. argv[0] must be allow-listed.',
        },
        cwd: { type: 'string', description: 'Optional workspace-relative working directory.' },
        timeoutMs: { type: 'number', description: 'Optional timeout in milliseconds (default 60000, max 300000).' },
      },
      required: ['command'],
      additionalProperties: false,
    },
  },
};

/** All kernel-provided worker tools. The router capability registry omits these by design. */
export const WORKER_TOOL_SCHEMAS: ToolSchema[] = [
  FILE_READ_SCHEMA,
  FILE_WRITE_SCHEMA,
  FILE_PATCH_SCHEMA,
  FILE_DELETE_SCHEMA,
  SHELL_EXEC_SCHEMA,
];
