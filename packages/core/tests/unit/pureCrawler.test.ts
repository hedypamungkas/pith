import { describe, it, expect, vi } from "vitest";
import { pureCrawler } from "../../src/crawl/pureCrawler.js";
import { createNullPorts } from "../../src/ports/nullPorts.js";
import type { JobQueue } from "../../src/ports/corePorts.js";
import { RobotsDisallowedError } from "../../src/fetch/robotsGuard.js";
import { BlockedHostError } from "../../src/fetch/ssrfGuard.js";

// The unit tests drive `processPage` directly; the drain loop (which uses the
// queue) isn't exercised here, so a stub satisfies the required `queue` dep.
const stubQueue = {
  addScrape: vi.fn(),
  addCrawlPage: vi.fn(),
  addExtract: vi.fn(),
} as unknown as JobQueue;

const data = {
  crawlId: "c1",
  apiKeyId: 1,
  pageId: 1,
  url: "https://x.test/",
  depth: 0,
  maxDepth: 2,
  maxPages: 5,
  sameDomainOnly: true,
  ignoreRobotsTxt: false,
};

async function seedCrawl() {
  const ports = createNullPorts();
  await ports.crawlStateStore.createCrawl({
    id: "c1",
    rootUrl: "https://x.test/",
    apiKeyId: 1,
    maxDepth: 2,
    maxPages: 5,
    sameDomainOnly: true,
    ignoreRobotsTxt: false,
  });
  return ports;
}

describe("pureCrawler.processPage", () => {
  it("is a no-op when the page is already success (idempotency gate — no re-scrape)", async () => {
    const ports = await seedCrawl();
    await ports.crawlStateStore.markPageSuccess(1, "r-old");
    const scrapeSpy = vi.fn();
    const { processPage } = pureCrawler({
      scrape: scrapeSpy,
      stateStore: ports.crawlStateStore,
      contentStore: ports.contentStore,
      queue: stubQueue,
    });
    const children = await processPage(data);
    expect(children).toEqual([]);
    expect(scrapeSpy).not.toHaveBeenCalled();
  });

  it("scrapes a pending page, inserts children before marking success, returns the children", async () => {
    const ports = await seedCrawl();
    const scrapeSpy = vi.fn().mockResolvedValue({
      markdown: "m",
      text: "t",
      html: `<main><a href="/child">c</a></main>`,
      title: "T",
      finalUrl: "https://x.test/",
      statusCode: 200,
      fetchedAt: "now",
      tierUsed: "static",
      attempts: [{ tier: "static", success: true }],
      budgetDegradation: undefined,
    });
    const { processPage } = pureCrawler({
      scrape: scrapeSpy,
      stateStore: ports.crawlStateStore,
      contentStore: ports.contentStore,
      snapshotStore: ports.snapshotStore,
      costRecorder: ports.costRecorder,
      queue: stubQueue,
    });
    const children = await processPage(data);

    expect(scrapeSpy).toHaveBeenCalledWith("https://x.test/", {
      storageState: undefined,
      skipRobotsCheck: false,
    });
    expect(await ports.crawlStateStore.getPageStatus(1)).toBe("success");
    expect(children).toHaveLength(1);
    expect(children[0]!.url).toBe("https://x.test/child");
    expect(children[0]!.pageId).toBe(2);
  });

  it("marks the page failed (terminal) on ScrapeAllTiersFailedError and returns no children", async () => {
    const ports = await seedCrawl();
    const { ScrapeAllTiersFailedError } = await import("../../src/scrape/scrapeUrlCore.js");
    const scrapeSpy = vi.fn().mockRejectedValue(
      new ScrapeAllTiersFailedError("https://x.test/", [{ tier: "static", success: false }]),
    );
    const { processPage } = pureCrawler({
      scrape: scrapeSpy,
      stateStore: ports.crawlStateStore,
      contentStore: ports.contentStore,
      queue: stubQueue,
    });
    const children = await processPage(data);
    expect(children).toEqual([]);
    expect(await ports.crawlStateStore.getPageStatus(1)).toBe("failed");
  });

  it.each([
    ["robots.txt", new RobotsDisallowedError("https://x.test/")],
    ["the SSRF guard", new BlockedHostError("x.test", "resolves to non-public address")],
  ])("fails the page and finalizes the crawl when blocked by %s", async (_name, error) => {
    const ports = await seedCrawl();
    const { processPage } = pureCrawler({
      scrape: vi.fn().mockRejectedValue(error),
      stateStore: ports.crawlStateStore,
      contentStore: ports.contentStore,
      queue: stubQueue,
    });
    expect(await processPage(data)).toEqual([]);
    expect((await ports.crawlStateStore.listPages("c1"))[0]).toMatchObject({
      status: "failed",
      lastError: error.message,
    });
    expect((await ports.crawlStateStore.getCrawlStatus("c1"))?.status).toBe("failed");
  });

  it("rethrows an infrastructure error and leaves the page pending, so the queue can retry it", async () => {
    const ports = await seedCrawl();
    const { processPage } = pureCrawler({
      scrape: vi.fn().mockRejectedValue(new Error("browser crashed")),
      stateStore: ports.crawlStateStore,
      contentStore: ports.contentStore,
      queue: stubQueue,
    });
    await expect(processPage(data)).rejects.toThrow("browser crashed");
    expect(await ports.crawlStateStore.getPageStatus(1)).toBe("pending");
  });
});
