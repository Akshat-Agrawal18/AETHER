/**
 * Integration-suite helpers: the scripted loopback chat-completions server
 * (mirrors the orchestrator test helper, kept local so the root suite has no
 * package-internal imports) and small types.
 */

import * as http from "node:http";
import type { AddressInfo } from "node:net";

export interface MockReply {
  content?: string;
  toolCalls?: Array<{ name: string; arguments: unknown }>;
}

export interface MockServer {
  url: string;
  requests: Array<Record<string, unknown>>;
  reply(...replies: MockReply[]): void;
  stop(): Promise<void>;
}

export async function startMockServer(): Promise<MockServer> {
  const requests: Array<Record<string, unknown>> = [];
  const queue: MockReply[] = [];
  const server = http.createServer((req, res) => {
    // A client that hangs up mid-body surfaces as a stream error; swallow it
    // instead of letting an unhandled 'error' event take the suite down.
    req.on("error", () => {});
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      // Only chat-completions POSTs consume the script; anything else (e.g. a
      // reachability probe) gets a plain 200.
      if (req.method !== "POST") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      requests.push(body);
      const reply = queue.shift() ?? { content: "done" };
      const toolCalls = (reply.toolCalls ?? []).map((entry, index) => ({
        id: `call_${index}`,
        type: "function",
        function: {
          name: entry.name,
          arguments:
            typeof entry.arguments === "string" ? entry.arguments : JSON.stringify(entry.arguments ?? {}),
        },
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
          usage: { prompt_tokens: 10, completion_tokens: 4 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    reply: (...replies: MockReply[]) => {
      queue.push(...replies);
    },
    stop: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}
