import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createEngine, type Engine } from "../../src/index.js";
import { createServer } from "../../src/http/index.js";
import { buildMcpServer, callTool } from "../../src/mcp/index.js";

const args = { url: "https://x.test/" };
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

/** An engine whose crawls run until `finish` is called. */
function heldEngine() {
  const finish: Array<() => void> = [];
  const crawl = async () => ({
    crawlId: "c",
    wait: () => new Promise<void>((resolve) => finish.push(resolve)),
  });
  return { engine: { ...createEngine(), crawl } as unknown as Engine, finish };
}
async function http(engine: Engine, maxConcurrentCrawls?: number) {
  const app: FastifyInstance = await createServer({ engine, maxConcurrentCrawls });
  closers.push(() => app.close());
  return async () =>
    (await app.inject({ method: "POST", url: "/v1/crawl", payload: args })).statusCode;
}
async function mcp(engine: Engine, maxConcurrentCrawls?: number) {
  const server = await buildMcpServer({ engine, maxConcurrentCrawls });
  const client = new Client({ name: "test", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  closers.push(() => client.close());
  return async () => {
    const result = await client.callTool({ name: "crawl", arguments: args });
    return result.isError ? (result.content as Array<{ text: string }>)[0]!.text : "started";
  };
}
const REFUSED = "Too many crawls are running. Try again later.";
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe("concurrent crawl limit", () => {
  it("applies to the MCP crawl tool and frees the slot when a crawl ends", async () => {
    const { engine, finish } = heldEngine();
    const crawl = await mcp(engine, 1);
    expect([await crawl(), await crawl()]).toEqual(["started", REFUSED]);
    finish[0]!();
    await settle();
    expect(await crawl()).toBe("started");
  });

  it("counts HTTP and MCP crawls on one engine together", async () => {
    const { engine } = heldEngine();
    const [post, crawl] = [await http(engine, 2), await mcp(engine, 2)];
    expect([await post(), await crawl()]).toEqual([202, "started"]);
    expect([await post(), await crawl()]).toEqual([429, REFUSED]);
  });

  it("does not count crawls of another engine", async () => {
    const [first, second] = [await mcp(heldEngine().engine, 1), await mcp(heldEngine().engine, 1)];
    expect([await first(), await second()]).toEqual(["started", "started"]);
  });

  it("defaults to 10, also for direct callTool use, and rejects a limit below 1", async () => {
    const { engine } = heldEngine();
    const results = [];
    for (let i = 0; i < 11; i++) results.push(await callTool("crawl", args, engine));
    expect(results.filter((r) => r.isError)).toHaveLength(1);
    expect(results[10]!.isError).toBe(true);
    await expect(buildMcpServer({ engine, maxConcurrentCrawls: 0 })).rejects.toThrow(/at least 1/);
  });
});
