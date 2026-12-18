/**
 * Seeds the default studio workspace with one deterministic demo run (router
 * plan -> three workers -> finalize) against a throwaway loopback
 * chat-completions server, so the Developer Provenance drawer has real nodes,
 * diffs and rewind targets to show without any real model endpoint.
 *
 *   npx tsx scripts/seed-demo-workspace.ts   # defaults to <repo>/workspace
 *   npx tsx scripts/seed-demo-workspace.ts /path/to/workspace
 *
 * Containment + idempotency: an EMPTY or whitespace-only target argument falls
 * back to the default workspace (never `path.join(repo, "")` == the repo root,
 * which would plant a models.config.json and a .aether ledger into the repo
 * itself); a workspace that already carries the demo session is left alone —
 * re-running the script is a no-op that exits 0.
 */

import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as path from "node:path";
import { bootstrapRuntime } from "@aether/runtime";

const REPO_ROOT = path.resolve(__dirname, "..");
const DEMO_GOAL = "Build a dark, typographic landing page for the runtime";

// Containment: only a non-empty target is honored, and it is resolved to an
// absolute normalized path. `""` (and pure whitespace) must NOT become the
// repo root via path.join(REPO_ROOT, "").
const targetArg = process.argv[2]?.trim();
const WORKSPACE = targetArg && targetArg.length > 0 ? path.resolve(targetArg) : path.join(REPO_ROOT, "workspace");

const HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>AETHER // RUNTIME</title>
  <link rel="stylesheet" href="styles.css">
</head>
<body>
  <main>
    <h1>AETHER // RUNTIME</h1>
    <p>A self-evolving autonomous agent execution runtime.</p>
    <p class="meta">router plans · workers build · world-sim verifies · provenance remembers</p>
  </main>
  <script src="script.js"></script>
</body>
</html>
`;

interface Reply {
  content?: string;
  toolCalls?: Array<{ name: string; arguments: unknown }>;
}

async function main(): Promise<void> {
  fs.mkdirSync(WORKSPACE, { recursive: true });

  // Idempotency probe FIRST — before the mock server starts and before
  // models.config.json is touched: a workspace that already carries the demo
  // session (and its deliverable) keeps its existing configuration, and the
  // script converges to a no-op instead of piling up duplicate sessions.
  const probe = await bootstrapRuntime(WORKSPACE);
  const alreadySeeded =
    probe.engine.listSessions().some((session) => session.goal === DEMO_GOAL) &&
    fs.existsSync(path.join(WORKSPACE, "index.html"));
  probe.shutdown();
  if (alreadySeeded) {
    process.stdout.write(`already seeded ${WORKSPACE} — nothing to do\n`);
    return;
  }

  const queue: Reply[] = [];
  const server = http.createServer((req, res) => {
    // A client that hangs up mid-body surfaces as a stream error; swallow it
    // instead of letting an unhandled 'error' event kill the seeder.
    req.on("error", () => {});
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      try {
        void JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "malformed request body" } }));
        return;
      }
      const reply = queue.shift();
      if (!reply) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "script exhausted" } }));
        return;
      }
      const toolCalls = (reply.toolCalls ?? []).map((entry, index) => ({
        id: `call_${index}`,
        type: "function",
        function: { name: entry.name, arguments: JSON.stringify(entry.arguments ?? {}) },
      }));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                role: "assistant",
                content: reply.content ?? "",
                ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
              },
              finish_reason: toolCalls.length > 0 ? "tool_calls" : "stop",
            },
          ],
          usage: { prompt_tokens: 24, completion_tokens: 12 },
        }),
      );
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  fs.writeFileSync(
    path.join(WORKSPACE, "models.config.json"),
    JSON.stringify({
      profiles: { loopback: { tier: "local", baseUrl: `http://127.0.0.1:${port}/v1`, model: "loopback-demo" } },
      defaults: { router: "loopback", worker: "loopback", utility: "loopback" },
    }),
    "utf8",
  );

  const subtasks = [
    { id: "task_01", goal: "write index.html", targetFiles: ["index.html"], tools: ["file_write"] },
    { id: "task_02", goal: "write styles.css", targetFiles: ["styles.css"], tools: ["file_write"] },
    { id: "task_03", goal: "write script.js", targetFiles: ["script.js"], tools: ["file_write"] },
  ];
  const files: Record<string, { path: string; content: string }> = {
    "write index.html": { path: "index.html", content: HTML },
    "write styles.css": {
      path: "styles.css",
      content: [
        "* { box-sizing: border-box; }",
        "body {",
        "  margin: 0;",
        "  min-height: 100vh;",
        "  display: grid;",
        "  place-items: center;",
        "  background: #09090b;",
        "  color: #fafafa;",
        "  font-family: ui-sans-serif, system-ui, sans-serif;",
        "}",
        "main { text-align: center; }",
        "h1 { letter-spacing: -0.02em; font-size: 2rem; margin: 0 0 0.5rem; }",
        "p { color: #a1a1aa; margin: 0.25rem 0; }",
        ".meta { font-family: ui-monospace, monospace; font-size: 0.75rem; color: #71717a; }",
        "",
      ].join("\n"),
    },
    "write script.js": {
      path: "script.js",
      content: ["document.addEventListener('DOMContentLoaded', () => {", "  console.log('aether: deliverable ready');", "});", ""].join("\n"),
    },
  };

  queue.push({ toolCalls: [{ name: "plan_task", arguments: { subtasks } }] });
  for (const subtask of subtasks) {
    queue.push({ toolCalls: [{ name: "dispatch_worker", arguments: { subtaskId: subtask.id } }] });
    queue.push({ toolCalls: [{ name: "file_write", arguments: files[subtask.goal] }] });
    queue.push({ content: `${subtask.goal} done` });
  }
  queue.push({ toolCalls: [{ name: "finalize", arguments: { summary: "demo landing page built" } }] });

  const runtime = await bootstrapRuntime(WORKSPACE);
  try {
    const result = await runtime.engine.run(DEMO_GOAL);
    if (result.status !== "completed") {
      throw new Error(`demo run failed: ${result.error ?? result.summary}`);
    }
    const graph = await runtime.provenance.compile(result.sessionId);
    process.stdout.write(`seeded ${WORKSPACE}\n`);
    process.stdout.write(`  session  ${result.sessionId}\n`);
    process.stdout.write(`  steps    ${graph.nodes.map((node) => node.label).join(", ")}\n`);
    process.stdout.write(`  files    ${result.steps.flatMap((step) => step.files).join(", ")}\n`);
  } finally {
    runtime.shutdown();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`seed failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
