import { describe, expect, it, vi } from "vitest";
import { createEngine, type Engine } from "../../src/index.js";
import { handleGetCrawlResults, type CrawlResults } from "../../src/handlers/index.js";
import { objectKeyForCrawlPage } from "../../src/crawl/crawlPageContentStore.js";
import { RobotsDisallowedError } from "../../src/fetch/robotsGuard.js";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";

/** A crawl whose root plus `children` pages all succeeded, with stored content. */
async function seedCrawl(engine: Engine, id: string, children: number): Promise<number[]> {
  const { crawlStateStore: store, contentStore } = engine.ports;
  const rootUrl = `https://${id.slice(0, 1)}.test/`;
  const bounds = { maxDepth: 1, maxPages: 100, sameDomainOnly: true, ignoreRobotsTxt: false };
  const root = await store.createCrawl({ id, rootUrl, apiKeyId: 0, ...bounds });
  const inserted = await store.insertDiscoveredPages(
    id,
    100,
    Array.from({ length: children }, (_, i) => ({ url: `${rootUrl}${i + 1}`, depth: 1 })),
  );
  const ids = [root, ...inserted.map((p) => p.id)];
  for (const [i, pageId] of ids.entries()) {
    await contentStore.put(objectKeyForCrawlPage(id, pageId), `${id} page ${i}`);
    await store.markPageSuccess(pageId, "r");
  }
  await store.finalizeCrawlIfDone(id);
  return ids;
}

const get = async (engine: Engine, input: unknown) =>
  (await handleGetCrawlResults(input, engine)) as CrawlResults;

describe("handleGetCrawlResults", () => {
  it("pages through every result once, 10 at a time by default", async () => {
    const engine = createEngine();
    await seedCrawl(engine, A, 11);
    const first = await get(engine, { crawlId: A });
    expect(first).toMatchObject({ crawlId: A, status: "complete", total: 12, nextOffset: 10 });
    expect(first.pages).toHaveLength(10);
    // A string offset, as an HTTP query supplies it.
    const last = await get(engine, { crawlId: A, offset: String(first.nextOffset) });
    expect(last.nextOffset).toBeNull();
    expect([...first.pages, ...last.pages].map((p) => p.markdown)).toEqual(
      Array.from({ length: 12 }, (_, i) => `${A} page ${i}`),
    );
    expect((await get(engine, { crawlId: A, offset: 99 })).pages).toEqual([]);
  });

  it("never returns another crawl's pages", async () => {
    const engine = createEngine();
    await seedCrawl(engine, A, 2);
    await seedCrawl(engine, B, 2);
    for (const [own, other] of [[A, B], [B, A]] as const) {
      const text = JSON.stringify(await get(engine, { crawlId: own, limit: 50 }));
      expect(text).toContain(`${own} page 2`);
      expect(text).not.toContain(other);
    }
  });

  it.each([
    { crawlId: "../other" },
    { crawlId: `${A}/../${B}` },
    { crawlId: A, limit: 0 },
    { crawlId: A, limit: 51 },
    { crawlId: A, limit: "abc" },
    { crawlId: A, limit: 1.5 },
    { crawlId: A, offset: -1 },
    {},
  ])("rejects invalid input %j", async (input) => {
    const engine = createEngine();
    await seedCrawl(engine, A, 0);
    expect(await handleGetCrawlResults(input, engine)).toMatchObject({ errorKind: "client" });
  });

  it("reports an unknown crawl as not found", async () => {
    expect(await handleGetCrawlResults({ crawlId: B }, createEngine())).toEqual({
      error: "Crawl not found",
      errorKind: "notFound",
    });
  });

  it("explains page failures without exposing internal error text", async () => {
    const engine = createEngine();
    const [, blocked, broken] = await seedCrawl(engine, A, 2);
    const store = engine.ports.crawlStateStore;
    const robots = new RobotsDisallowedError("https://1.test/1").message;
    // The seeded pages succeeded, and a settled page keeps its outcome.
    await store.markPagePending(blocked!);
    await store.markPagePending(broken!);
    await store.markPageFailed(blocked!, "r", robots);
    await store.markPageFailed(broken!, "r", "connect ECONNREFUSED db.internal:5432");
    const { pages } = await get(engine, { crawlId: A });
    expect(pages[1]).toMatchObject({ status: "failed", markdown: null, error: robots });
    expect(pages[2]).toMatchObject({ markdown: null, error: "The page could not be processed" });
  });

  it("decodes binary content, returns null when it is missing, and hides store errors", async () => {
    const engine = createEngine();
    const [root, child] = await seedCrawl(engine, A, 1);
    const { contentStore } = engine.ports;
    await contentStore.put(objectKeyForCrawlPage(A, root!), new TextEncoder().encode("héllo"));
    await contentStore.delete(objectKeyForCrawlPage(A, child!));
    const { pages } = await get(engine, { crawlId: A });
    expect(pages.map((p) => p.markdown)).toEqual(["héllo", null]);

    vi.spyOn(contentStore, "get").mockImplementation(() => {
      throw new Error("minio.internal is down");
    });
    expect(await handleGetCrawlResults({ crawlId: A }, engine)).toEqual({
      error: "Crawl results could not be read",
      errorKind: "upstream",
    });
  });

  it("crawl ids are random v4 UUIDs", async () => {
    const engine = createEngine();
    const ids = await Promise.all(
      Array.from({ length: 20 }, async () => (await engine.crawl("https://x.test/")).crawlId),
    );
    expect(new Set(ids).size).toBe(20);
    for (const id of ids) {
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    }
  });
});
