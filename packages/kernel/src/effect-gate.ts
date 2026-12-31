/**
 * AETHER Layer 1 - the effect boundary gate.
 *
 * All tool requests are validated OUTSIDE any model prompt, before a single
 * byte of the workspace changes: paths must stay inside the workspace root and
 * away from reserved areas and blocked patterns, write payloads are size
 * limited, commands must be a non-empty argv whose argv[0] is exactly
 * allow-listed, and every token that parses as an http(s) URL must point at a
 * loopback host or an allow-listed domain. Child processes only ever receive
 * an environment sanitized down to the configured passthrough list, so no
 * credential ever leaks into a spawned command.
 *
 * Containment is a two-layer design: this gate applies the deterministic
 * LEXICAL policy (traversal, reserved-area names, blocked patterns); the
 * physical (symlink-aware) containment choke point lives in the tool layer
 * (`resolveToolPath` in ./tools), which re-validates every path immediately
 * before the filesystem operation. A symlink-based escape therefore never
 * mutates anything and surfaces as a failed result with an `error` event.
 */

import * as path from 'node:path';
import { MUTATING_TOOLS, UNTRUSTED_ARG_SOURCES, isReservedPath } from '@aether/plugin-sdk';
import type { ArgSource, EffectPolicy, ToolCallRequest } from '@aether/plugin-sdk';
import { AETHER_PATH_ESCAPE, AETHER_PATH_INVALID, AETHER_PATH_RESERVED } from './errors';

/** Built-in tools whose `args.path` names a workspace file. */
const FILE_TOOLS: ReadonlySet<string> = new Set(['file_read', 'file_write', 'file_patch', 'file_delete']);

/** Hosts that are always considered safe to reach from tool calls. */
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', '::1', 'localhost']);

/** Verdict of a gate check. */
export interface GateDecision {
  allowed: boolean;
  /** Precise denial reason; present exactly when `allowed` is false. */
  reason?: string;
  /**
   * Stable `AETHER_*` boundary code (additive) for the containment-class
   * denials - path escape, reserved target, invalid path - so the kernel can
   * carry a machine-readable code on the blocked result and the persisted
   * `tool_blocked` event exactly like the tool layer's thrown
   * KernelBoundaryErrors. Absent for policy-only denials (write budgets,
   * blocked patterns, URL hosts, command allow-list, trust lineage).
   */
  code?: string;
  /**
   * Trust-boundary crossings observed while allowing the call, e.g.
   * `untrusted:external_web -> shell_exec`. Present (non-empty) only when
   * the policy is `flag` and an untrusted source drove a high-impact tool.
   * The kernel persists these verbatim in the ledger payload so the
   * provenance WHY channel can surface them on demand.
   */
  trustFlags?: string[];
}

function deny(reason: string, code?: string): GateDecision {
  return code === undefined ? { allowed: false, reason } : { allowed: false, reason, code };
}

function allow(): GateDecision {
  return { allowed: true };
}

// Case-insensitive volumes: `.ENV` opens `.env`, so patterns must match it too.
const PATTERN_FLAGS = process.platform === 'win32' || process.platform === 'darwin' ? 'i' : '';

function compilePattern(source: string): RegExp {
  try {
    return new RegExp(source, PATTERN_FLAGS);
  } catch {
    // Not a valid regex source: fall back to a literal match so a malformed
    // pattern still blocks its literal spelling instead of being ignored.
    return new RegExp(source.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), PATTERN_FLAGS);
  }
}

function normalizeHost(host: string): string {
  return host
    .toLowerCase()
    .replace(/^\[/, '')
    .replace(/\]$/, '')
    .replace(/\.+$/, '');
}

function tryParseHttpUrl(token: string): URL | null {
  try {
    const url = new URL(token);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

/** Every network address inside one argv token, including `--flag=url` and git's `user@host:path`. */
function networkTargets(token: string): string[] {
  const scp = /^[\w.-]+@([\w-]+(?:\.[\w-]+)+):/.exec(token);
  if (scp) return [`ssh://${scp[1]}`];
  return token.match(/\b(?:https?|ssh|git|ftps?|wss?):\/\/[^\s'"`<>)]+/gi) ?? [];
}

/**
 * Deterministic effect policy enforcement for tool calls. Stateless and
 * side-effect free: the gate only decides, it never executes.
 */
export class EffectGate {
  private readonly policy: EffectPolicy;
  private readonly workspaceRoot: string;
  private readonly blockedPatterns: RegExp[];
  private readonly allowedDomains: string[];

  constructor(policy: EffectPolicy, workspaceRoot: string) {
    this.policy = policy;
    this.workspaceRoot = path.resolve(workspaceRoot);
    this.blockedPatterns = policy.blockedPathPatterns.map(compilePattern);
    this.allowedDomains = policy.allowedDomains.map((domain) => normalizeHost(domain));
  }

  /**
   * Checks a tool request against the effect policy. Every denial carries a
   * precise reason string that is surfaced verbatim to the caller and into
   * the ledger as a `tool_blocked` event. When the policy is `flag`, an
   * untrusted-to-high-impact flow is allowed but recorded in `trustFlags`.
   */
  checkTool(req: ToolCallRequest): GateDecision {
    const tool = req.tool;
    const args = req.args ?? {};
    if (FILE_TOOLS.has(tool)) {
      const pathDecision = this.checkFilePath(tool, args.path);
      if (!pathDecision.allowed) return pathDecision;
      if (tool === 'file_write') {
        const writeDecision = this.checkWritePayload(args);
        if (!writeDecision.allowed) return writeDecision;
      }
      if (tool === 'file_patch') {
        // The byte budget covers the write payload of EVERY mutating file
        // tool: routing an oversized payload through file_patch's find or
        // replace strings must not bypass maxFileWriteBytes.
        const patchDecision = this.checkPatchPayload(args);
        if (!patchDecision.allowed) return patchDecision;
      }
      return this.checkTrustBoundary(tool, req.sources);
    }
    if (tool === 'shell_exec') {
      const shellDecision = this.checkShellCommand(args);
      if (!shellDecision.allowed) return shellDecision;
      return this.checkTrustBoundary(tool, req.sources);
    }
    return allow();
  }

  /**
   * True when the host of `url` is loopback or allow-listed. URLs that do
   * not parse are not allowed.
   *
   * Host comparison happens on the WHATWG-URL canonical form: the parser
   * normalizes decimal/octal/hex IPv4 spellings (`http://2130706433/`,
   * `http://0177.0.0.1/`, `http://0x7f000001/` all become `127.0.0.1`), so an
   * encoded loopback is recognized as loopback and an encoded PRIVATE range
   * (e.g. `http://3232235521/` = 192.168.0.1) is still denied. IPv6 is
   * accepted ONLY in the canonical `::1` spelling; mapped/hex-mangled IPv6
   * forms are denied (deny-by-default for anything not literally loopback).
   */
  checkDomain(url: string): boolean {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return false;
    }
    const host = normalizeHost(parsed.hostname);
    if (LOOPBACK_HOSTS.has(host)) return true;
    return this.allowedDomains.includes(host);
  }

  /**
   * Returns a brand-new environment containing only the configured
   * passthrough variables that exist in the current process environment.
   * Credentials that are not explicitly listed never reach a child process.
   */
  sanitizeEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const key of this.policy.envPassthrough) {
      const value = process.env[key];
      if (value !== undefined) env[key] = value;
    }
    return env;
  }

  // --- trust boundary -----------------------------------------------------------

  /**
   * Argument-origin trust boundary: when untrusted sources (`tool_output`,
   * `external_web` — content the runtime observed but did not author) drive
   * a high-impact effect, the crossing is either flagged (recorded in the
   * ledger and the WHY channel) or denied outright, per policy. Unknown
   * source labels are ignored here; the kernel filters them at capture.
   * Malformed lineage metadata (a non-array `sources`) is DENIED — it must
   * never silently pass the trust boundary, and never crash the gate.
   */
  private checkTrustBoundary(tool: string, sources: ArgSource[] | undefined): GateDecision {
    if (!MUTATING_TOOLS.includes(tool)) {
      return allow();
    }
    if (sources === undefined) return allow();
    if (!Array.isArray(sources)) {
      return deny(`${tool}: "sources" must be an array of argument-source labels (got ${typeof sources})`);
    }
    if (sources.length === 0) return allow();
    const untrusted = sources.filter(
      (source): source is ArgSource => typeof source === 'string' && UNTRUSTED_ARG_SOURCES.includes(source as ArgSource),
    );
    if (untrusted.length === 0) return allow();
    const crossing = untrusted.map((source) => `untrusted:${source} -> ${tool}`).join('; ');
    if (this.policy.untrustedSourceAction === 'deny') {
      return deny(
        `${tool}: arguments carry untrusted lineage (${untrusted.join(', ')}) driving a high-impact effect — ` +
          `denied by effect.untrustedSourceAction=deny (${crossing})`,
      );
    }
    return { allowed: true, trustFlags: [`untrusted:${untrusted.sort().join(',')} -> ${tool}`] };
  }

  // --- path policy ---------------------------------------------------------------

  private checkFilePath(tool: string, rawPath: unknown): GateDecision {
    if (typeof rawPath !== 'string' || rawPath.length === 0) {
      return deny(`${tool}: "path" must be a non-empty string`, AETHER_PATH_INVALID);
    }
    const resolved = path.resolve(this.workspaceRoot, rawPath);
    if (resolved !== this.workspaceRoot && !resolved.startsWith(this.workspaceRoot + path.sep)) {
      return deny(`${tool}: path escapes workspace root: ${rawPath}`, AETHER_PATH_ESCAPE);
    }
    if (isReservedPath(rawPath)) {
      return deny(`${tool}: reserved path rejected: ${rawPath}`, AETHER_PATH_RESERVED);
    }
    const relPath = this.relativePosix(resolved);
    for (const pattern of this.blockedPatterns) {
      if (pattern.test(relPath)) {
        return deny(`${tool}: path matches blocked pattern ${pattern.source}: ${relPath}`);
      }
    }
    return allow();
  }

  private checkWritePayload(args: Record<string, unknown>): GateDecision {
    if (typeof args.content !== 'string') {
      return deny('file_write: "content" must be a string');
    }
    const byteLength = Buffer.byteLength(args.content, 'utf8');
    if (byteLength > this.policy.maxFileWriteBytes) {
      return deny(
        `file_write: content is ${byteLength} bytes and exceeds maxFileWriteBytes limit of ${this.policy.maxFileWriteBytes}`,
      );
    }
    return allow();
  }

  /**
   * file_patch's find/replace strings are write payloads too and fall under
   * the same byte budget as file_write content. Non-string values are left
   * to the tool layer, which fails them loudly (typed error, `error` event).
   */
  private checkPatchPayload(args: Record<string, unknown>): GateDecision {
    for (const field of ['find', 'replace'] as const) {
      const value = args[field];
      if (typeof value !== 'string') continue;
      const byteLength = Buffer.byteLength(value, 'utf8');
      if (byteLength > this.policy.maxFileWriteBytes) {
        return deny(
          `file_patch: "${field}" is ${byteLength} bytes and exceeds maxFileWriteBytes limit of ${this.policy.maxFileWriteBytes}`,
        );
      }
    }
    return allow();
  }

  private relativePosix(resolved: string): string {
    const rel = path.relative(this.workspaceRoot, resolved);
    return rel.length > 0 ? rel.split(path.sep).join('/') : '.';
  }

  // --- command policy -------------------------------------------------------------

  private checkShellCommand(args: Record<string, unknown>): GateDecision {
    const command = args.command;
    if (!Array.isArray(command) || command.length === 0 || command.some((token) => typeof token !== 'string')) {
      return deny('shell_exec: "command" must be a non-empty array of strings');
    }
    const argv = command as string[];
    const executable = argv[0];
    if (executable.includes('/') || executable.includes('..')) {
      return deny(`shell_exec: command must be a bare allow-listed name, got: ${executable}`);
    }
    if (!this.policy.allowedCommands.includes(executable)) {
      return deny(`shell_exec: command is not allow-listed: ${executable}`);
    }
    for (const token of argv) {
      for (const target of networkTargets(token)) {
        if (!this.checkDomain(target)) {
          return deny(`shell_exec: url host is not allow-listed: ${target} (${token})`);
        }
      }
    }
    const cwd = args.cwd;
    if (cwd !== undefined) {
      if (typeof cwd !== 'string' || cwd.length === 0) {
        return deny('shell_exec: "cwd" must be a non-empty string');
      }
      const resolvedCwd = path.resolve(this.workspaceRoot, cwd);
      if (resolvedCwd !== this.workspaceRoot && !resolvedCwd.startsWith(this.workspaceRoot + path.sep)) {
        return deny(`shell_exec: cwd escapes workspace root: ${cwd}`, AETHER_PATH_ESCAPE);
      }
    }
    const timeoutMs = args.timeoutMs;
    if (timeoutMs !== undefined) {
      if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        return deny('shell_exec: "timeoutMs" must be a positive number');
      }
    }
    return allow();
  }
}
