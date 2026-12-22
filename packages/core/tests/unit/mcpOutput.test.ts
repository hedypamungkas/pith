import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createEngine, type Engine, type ScrapeUrlResult } from "../../src/index.js";
import { objectKeyForCrawlPage } from "../../src/crawl/crawlPageContentStore.js";
import { buildMcpServer, callTool } from "../../src/mcp/index.js";

const URL = "https://x.test/";
const page = (markdown: string): ScrapeUrlResult => ({
  finalUrl: URL,
  title: "T",
  markdown,
  text: "plain copy",
  html: "",
  statusCode: 200,
  fetchedAt: new Date().toISOString(),
  tierUsed: "static",
  attempts: [],
});
/** A real engine whose fetches return `markdown` without touching the network. */
function engineReturning(markdown: string): { engine: Engine; fetches: ReturnType<typeof vi.fn> } {
  const fetches = vi.fn(async () => page(markdown));
  const queue = { addScrape: fetches, addCrawlPage: vi.fn(), addExtract: vi.fn() };
  return { engine: createEngine({ queue }), fetches };
}
type Payload = {
  markdown: string;
  total_length: number;
  next_start_index: number | null;
  [key: string]: unknown;
};
const scrape = async (engine: Engine, args: object = {}) => {
  const r = await callTool("scrape", { url: URL, ...args }, engine);
  expect(r.isError).toBeFalsy();
  return r.structuredContent as Payload;
};

describe("MCP output size", () => {
  it("reads a long page in pieces that join up, without splitting an emoji", async () => {
    const markdown = "ab😀cd😀ef";
    const { engine } = engineReturning(markdown);
    let start: number | null = 0;
    let joined = "";
    while (start !== null) {
      const part: Payload = await scrape(engine, { max_length: 3, start_index: start });
      expect(part.total_length).toBe(markdown.length);
      expect(Buffer.from(part.markdown).toString()).toBe(part.markdown); // no lone surrogate
      joined += part.markdown;
      start = part.next_start_index;
    }
    expect(joined).toBe(markdown);
    expect((await scrape(engine, { start_index: 999 })).markdown).toBe("");
  });

  it("cuts at 50,000 characters by default and leaves out the plain-text copy", async () => {
    const result = await scrape(engineReturning("x".repeat(60_000)).engine);
    expect(result.markdown).toHaveLength(50_000);
    expect(result.next_start_index).toBe(50_000);
    expect(result).not.toHaveProperty("text");
  });

  it.each([{ max_length: 0 }, { max_length: 100_001 }, { start_index: -1 }, { max_length: "5" }])(
    "rejects %j without fetching",
    async (args) => {
      const { engine, fetches } = engineReturning("m");
      expect((await callTool("scrape", { url: URL, ...args }, engine)).isError).toBe(true);
      expect(fetches).not.toHaveBeenCalled();
    },
  );

  it("cuts each crawl result page separately", async () => {
    const engine = createEngine();
    const { crawlStateStore: store, contentStore } = engine.ports;
    const id = "11111111-1111-4111-8111-111111111111";
    const bounds = { maxDepth: 1, maxPages: 5, sameDomainOnly: true, ignoreRobotsTxt: false };
    const root = await store.createCrawl({ id, rootUrl: URL, apiKeyId: 0, ...bounds });
    const [child] = await store.insertDiscoveredPages(id, 5, [{ url: `${URL}a`, depth: 1 }]);
    await contentStore.put(objectKeyForCrawlPage(id, root), "y".repeat(6_000));
    await store.markPageSuccess(root, "r");
    await store.markPageFailed(child!.id, "r", "x");
    const read = async (args: object) =>
      (await callTool("get_crawl_results", { crawlId: id, ...args }, engine))
        .structuredContent as { pages: Payload[] };
    const { pages } = await read({});
    expect(pages[0]).toMatchObject({ total_length: 6_000, next_start_index: 5_000 });
    expect(pages[1]).toMatchObject({ status: "failed", markdown: null });
    const rest = await read({ limit: 1, start_index: 5_000 });
    expect(rest.pages[0]).toMatchObject({ markdown: "y".repeat(1_000), next_start_index: null });
  });

  it("sends each result once over the protocol, as text", async () => {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const server = await buildMcpServer({ engine: engineReturning("unique-body").engine });
    const client = new Client({ name: "test", version: "0" });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    try {
      const result = await client.callTool({ name: "scrape", arguments: { url: URL } });
      expect(JSON.stringify(result).split("unique-body")).toHaveLength(2);
      const [content] = result.content as Array<{ type: string; text: string }>;
      expect(JSON.parse(content!.text).markdown).toBe("unique-body");
      const { tools } = await client.listTools();
      const properties = tools.find((t) => t.name === "scrape")!.inputSchema.properties;
      expect(properties).toHaveProperty("max_length");
      expect(properties).toHaveProperty("freshnessTier");
    } finally {
      await client.close();
    }
  });
});

describe("freshnessTier through the scrape handler", () => {
  it("serves a repeat call from cache, and always fetches without it", async () => {
    const { engine, fetches } = engineReturning("m");
    expect(await scrape(engine)).not.toHaveProperty("fromCache", true);
    expect((await scrape(engine, { freshnessTier: "standard" })).fromCache).toBe(false);
    const hit = await scrape(engine, { freshnessTier: "standard" });
    expect(hit).toMatchObject({ fromCache: true, freshness: { slaTier: "standard" } });
    expect(fetches).toHaveBeenCalledTimes(2);
    await scrape(engine);
    expect(fetches).toHaveBeenCalledTimes(3);
  });

  it.each(["nope", "constructor", "__proto__"])("rejects unknown tier %s", async (tier) => {
    const { engine, fetches } = engineReturning("m");
    const r = await callTool("scrape", { url: URL, freshnessTier: tier }, engine);
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toContain("Unknown freshness tier");
    expect(fetches).not.toHaveBeenCalled();
  });

  it("keeps pages fetched with a session out of the shared cache", async () => {
    const { engine, fetches } = engineReturning("m");
    const session = { storageState: { cookies: [], origins: [] }, freshnessTier: "standard" };
    await engine.scrape(URL, session);
    expect(await engine.ports.freshnessCache.tryGet(URL)).toBeNull();
    await engine.scrape(URL, { freshnessTier: "standard" });
    await engine.scrape(URL, session); // must not read the public copy either
    expect(fetches).toHaveBeenCalledTimes(3);
  });
});
