import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { BadResponse, ReplayPage } from "./replayFixtures.js";

export type Reply = BadResponse["reply"];

export interface ReplayServer {
  pageUrl: (name: string) => string;
  /** Base URL of the OpenAI-compatible endpoint; `model` picks the reply. */
  llmBaseUrl: string;
  close: () => Promise<void>;
}

/** Serves the fixture pages and an OpenAI-compatible endpoint that replays
 * stored replies, so the real fetcher and extraction adapter are exercised. */
export async function startReplayServer(
  pages: ReplayPage[],
  replies: Map<string, Reply>,
): Promise<ReplayServer> {
  const server = createServer((req, res) => {
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        const reply = replies.get((JSON.parse(body) as { model: string }).model);
        if (reply === undefined) return json(404, { error: "no stored reply" });
        if (typeof reply === "object" && "status" in reply) {
          return json(reply.status, { error: "stored provider error" });
        }
        if (typeof reply === "object" && "noToolCall" in reply) {
          return json(200, { choices: [{ message: { content: "Sorry." } }] });
        }
        json(200, {
          choices: [
            {
              message: {
                tool_calls: [
                  {
                    function: {
                      name: "record_extraction",
                      arguments:
                        typeof reply === "string" ? reply : JSON.stringify(reply),
                    },
                  },
                ],
              },
            },
          ],
        });
      });
      return;
    }
    const page = pages.find((p) => req.url === `/pages/${p.name}`);
    res.writeHead(page ? 200 : 404, { "Content-Type": "text/html; charset=utf-8" });
    res.end(page?.html ?? "not found");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    pageUrl: (name) => `${origin}/pages/${name}`,
    llmBaseUrl: `${origin}/v1`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
