import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { makePglite, type PgliteHandle } from "../helpers/pglite.js";
import { PgCrawlStateStore } from "../../src/crawlStateStore.js";

let h: PgliteHandle;
beforeEach(async () => {
  h = await makePglite();
});
afterEach(async () => {
  await h.close();
});

const bounds = {
  maxDepth: 2,
  maxPages: 5,
  sameDomainOnly: true,
  ignoreRobotsTxt: false,
};

// Contract parity with @use-pith/core's InMemoryCrawlStateStore
// (packages/core/tests/unit/crawlStateStore.test.ts). Same behaviors, real SQL
// via PGlite — no container.
describe("PgCrawlStateStore (contract parity)", () => {
  it("keeps a finished crawl unchanged when a job ends late", async () => {
    const s = new PgCrawlStateStore(h.client);
    const root = await s.createCrawl({ id: "c1", rootUrl: "https://x.test/", apiKeyId: 1, ...bounds });
    await s.markCrawlRunning("c1");
    await s.markPageFailed(root, "r1", "timed out");
    await s.finalizeCrawlIfDone("c1");

    await s.markPageSuccess(root, "r2");
    expect(await s.insertDiscoveredPages("c1", 5, [{ url: "https://x.test/a", depth: 1 }])).toEqual([]);
    expect(await s.getCrawlStatus("c1")).toMatchObject({
      status: "failed",
      pagesTotal: 1,
      pagesFailed: 1,
      pagesSucceeded: 0,
    });
    const [page] = await s.listPages("c1");
    expect(page).toMatchObject({ requestId: "r1", lastError: "timed out" });
  });

  it("createCrawl returns a pending root page and a queued job", async () => {
    const s = new PgCrawlStateStore(h.client);
    const rootId = await s.createCrawl({
      id: "c1",
      rootUrl: "https://x.test/",
      apiKeyId: 1,
      ...bounds,
    });
    expect(await s.getPageStatus(rootId)).toBe("pending");
    expect((await s.getCrawlStatus("c1"))!.status).toBe("queued");
  });

  it("transitions queued→running→complete", async () => {
    const s = new PgCrawlStateStore(h.client);
    const rootId = await s.createCrawl({
      id: "c1",
      rootUrl: "https://x.test/",
      apiKeyId: 1,
      ...bounds,
    });
    await s.markCrawlRunning("c1");
    expect((await s.getCrawlStatus("c1"))!.status).toBe("running");
    await s.markPageSuccess(rootId, "r1");
    await s.finalizeCrawlIfDone("c1");
    const st = await s.getCrawlStatus("c1");
    expect(st!.status).toBe("complete");
    expect(st!.pagesSucceeded).toBe(1);
  });

  it("insertDiscoveredPages dedups by url and enforces maxPages", async () => {
    const s = new PgCrawlStateStore(h.client);
    await s.createCrawl({
      id: "c1",
      rootUrl: "https://x.test/",
      apiKeyId: 1,
      ...bounds,
      maxPages: 3,
    });
    // root counts as 1 -> capacity for 2 more out of these 4 (one dup, one over cap)
    const inserted = await s.insertDiscoveredPages("c1", 3, [
      { url: "https://x.test/a", depth: 1 },
      { url: "https://x.test/a", depth: 1 },
      { url: "https://x.test/b", depth: 1 },
      { url: "https://x.test/c", depth: 1 },
    ]);
    expect(inserted).toHaveLength(2);
    expect((await s.getPageCounts("c1")).total).toBe(3);
  });

  it("finalize -> failed when every page failed", async () => {
    const s = new PgCrawlStateStore(h.client);
    const rootId = await s.createCrawl({
      id: "c1",
      rootUrl: "https://x.test/",
      apiKeyId: 1,
      ...bounds,
    });
    await s.markPageFailed(rootId, "r1", "boom");
    await s.finalizeCrawlIfDone("c1");
    expect((await s.getCrawlStatus("c1"))!.status).toBe("failed");
  });

  it("finalize -> partial when some succeed and some fail", async () => {
    const s = new PgCrawlStateStore(h.client);
    const rootId = await s.createCrawl({
      id: "c1",
      rootUrl: "https://x.test/",
      apiKeyId: 1,
      ...bounds,
    });
    const child = await s.insertDiscoveredPages("c1", 5, [
      { url: "https://x.test/a", depth: 1 },
    ]);
    await s.markPageSuccess(rootId, "r1");
    await s.markPageFailed(child[0]!.id, "r2", "boom");
    await s.finalizeCrawlIfDone("c1");
    expect((await s.getCrawlStatus("c1"))!.status).toBe("partial");
  });

  it("treats paused pages as outstanding (does not finalize)", async () => {
    const s = new PgCrawlStateStore(h.client);
    const rootId = await s.createCrawl({
      id: "c1",
      rootUrl: "https://x.test/",
      apiKeyId: 1,
      ...bounds,
    });
    await s.markPagePaused(rootId, "r1", "needs reauth");
    expect(await s.finalizeCrawlIfDone("c1")).toBe(false);
    expect((await s.getCrawlStatus("c1"))!.status).toBe("queued");
  });

  it("listPausedPages returns paused pages for the matching session only", async () => {
    const s = new PgCrawlStateStore(h.client);
    const rootId = await s.createCrawl({
      id: "c1",
      rootUrl: "https://x.test/",
      apiKeyId: 1,
      authSessionId: "sess1",
      ...bounds,
    });
    await s.markPagePaused(rootId, "r1", "needs reauth");
    expect(await s.listPausedPages("sess1")).toHaveLength(1);
    expect(await s.listPausedPages("other")).toHaveLength(0);
  });

  it("listPages returns page details ordered by discovery", async () => {
    const s = new PgCrawlStateStore(h.client);
    const rootId = await s.createCrawl({
      id: "c1",
      rootUrl: "https://x.test/",
      apiKeyId: 1,
      ...bounds,
    });
    await s.insertDiscoveredPages("c1", 5, [
      { url: "https://x.test/a", depth: 1 },
    ]);
    await s.markPageSuccess(rootId, "r1");
    const pages = await s.listPages("c1");
    expect(pages).toHaveLength(2);
    expect(pages[0]!.url).toBe("https://x.test/");
    expect(pages[0]!.status).toBe("success");
    expect(pages[0]!.requestId).toBe("r1");
    expect(pages[0]!.completedAt).toBeInstanceOf(Date);
  });

  it("markPagePending resumes a paused page (paused→pending) and clears its error", async () => {
    const s = new PgCrawlStateStore(h.client);
    const rootId = await s.createCrawl({
      id: "c1",
      rootUrl: "https://x.test/",
      apiKeyId: 1,
      ...bounds,
    });
    await s.markPagePaused(rootId, "r1", "needs reauth");
    expect(await s.getPageStatus(rootId)).toBe("paused");
    expect(await s.finalizeCrawlIfDone("c1")).toBe(false); // paused is outstanding
    await s.markPagePending(rootId);
    expect(await s.getPageStatus(rootId)).toBe("pending");
    const page = (await s.listPages("c1")).find((p) => p.id === rootId)!;
    expect(page.status).toBe("pending");
    expect(page.lastError).toBeNull(); // cleared on resume
    expect(await s.finalizeCrawlIfDone("c1")).toBe(false); // now pending > 0
  });

  it("incrementPageAttempt bumps attemptCount", async () => {
    const s = new PgCrawlStateStore(h.client);
    const rootId = await s.createCrawl({
      id: "c1",
      rootUrl: "https://x.test/",
      apiKeyId: 1,
      ...bounds,
    });
    await s.incrementPageAttempt(rootId);
    await s.incrementPageAttempt(rootId);
    const page = (await s.listPages("c1")).find((p) => p.id === rootId)!;
    expect(page.attemptCount).toBe(2);
  });

  it("listPausedPages round-trips array bounds (include/exclude patterns)", async () => {
    const s = new PgCrawlStateStore(h.client);
    const rootId = await s.createCrawl({
      id: "c1",
      rootUrl: "https://x.test/",
      apiKeyId: 1,
      authSessionId: "sess1",
      ...bounds,
      includePatterns: ["/docs/*", "/api/*"],
      excludePatterns: ["/private/*"],
    });
    await s.markPagePaused(rootId, "r1", "needs reauth");
    const paused = await s.listPausedPages("sess1");
    expect(paused).toHaveLength(1);
    expect(paused[0]!.includePatterns).toEqual(["/docs/*", "/api/*"]);
    expect(paused[0]!.excludePatterns).toEqual(["/private/*"]);
  });

  it("returns false / null for an unknown crawl", async () => {
    const s = new PgCrawlStateStore(h.client);
    expect(await s.finalizeCrawlIfDone("nope")).toBe(false);
    expect(await s.getCrawlStatus("nope")).toBeNull();
    expect(await s.getPageStatus(999999)).toBeNull();
  });

  it("listPages orders batch-discovered pages deterministically (insertion order)", async () => {
    const s = new PgCrawlStateStore(h.client);
    await s.createCrawl({
      id: "c1",
      rootUrl: "https://x.test/",
      apiKeyId: 1,
      ...bounds,
      maxPages: 10,
    });
    // One insertDiscoveredPages call → all three share the same discovered_at
    // (now()); the `, id` tiebreaker keeps them in insertion order.
    await s.insertDiscoveredPages("c1", 10, [
      { url: "https://x.test/a", depth: 1 },
      { url: "https://x.test/b", depth: 1 },
      { url: "https://x.test/c", depth: 1 },
    ]);
    const pages = await s.listPages("c1");
    expect(pages.map((p) => p.url)).toEqual([
      "https://x.test/",
      "https://x.test/a",
      "https://x.test/b",
      "https://x.test/c",
    ]);
  });
});
