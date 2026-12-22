import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCrawlPageProcessor, pureCrawler } from "../../src/crawl/pureCrawler.js";
import { HostPacer } from "../../src/crawl/hostPacer.js";
import { createNullPorts } from "../../src/ports/nullPorts.js";
import type { CrawlPageJobData } from "../../src/crawl/types.js";
import {
  RobotsDisallowedError,
  ScrapeAllTiersFailedError,
  type ScrapeUrlResult,
} from "../../src/scrape/scrapeUrlCore.js";

const URL = "https://x.test/";
const page: ScrapeUrlResult = {
  finalUrl: URL,
  title: "T",
  markdown: "m",
  text: "t",
  html: '<a href="/child">c</a>',
  statusCode: 200,
  fetchedAt: "now",
  tierUsed: "static",
  attempts: [],
};
const temporary = () => new ScrapeAllTiersFailedError(URL, [], true);

/** Crawl one page whose fetches give `outcomes` in order, repeating the last. */
async function run(
  outcomes: Array<Error | ScrapeUrlResult>,
  options: { maxPageAttempts?: number; maxDepth?: number; fetchMs?: number; queueRetries?: boolean; crawlDelayMs?: number } = {},
) {
  const ports = createNullPorts();
  const starts: number[] = [];
  const scrape = async (): Promise<ScrapeUrlResult> => {
    starts.push(Date.now());
    if (options.fetchMs) await new Promise((r) => setTimeout(r, options.fetchMs));
    const outcome = outcomes[Math.min(starts.length, outcomes.length) - 1]!;
    if (outcome instanceof Error) throw outcome;
    return outcome;
  };
  const deps = { scrape, stateStore: ports.crawlStateStore, contentStore: ports.contentStore };
  const processPage = createCrawlPageProcessor(deps);
  /** Retries a rejected job like the BullMQ adapter does. */
  const addCrawlPage = async (data: CrawlPageJobData) => {
    const attempts = options.queueRetries ? Math.min(3, (data.retriesLeft ?? 2) + 1) : 1;
    for (let i = 1; ; i++) {
      try {
        return await processPage(data);
      } catch (err) {
        if (i >= attempts) throw err;
      }
    }
  };
  const crawler = pureCrawler({
    ...deps,
    queue: { addScrape: vi.fn(), addExtract: vi.fn(), addCrawlPage },
    pacer: new HostPacer(1),
    crawlDelayMs: async () => options.crawlDelayMs ?? 0,
    maxPageAttempts: options.maxPageAttempts,
  });
  const handle = await crawler.crawl(URL, {
    maxDepth: options.maxDepth ?? 0,
    maxPages: 5,
    sameDomainOnly: true,
    ignoreRobotsTxt: false,
  });
  const done = handle.wait();
  await vi.runAllTimersAsync();
  const pages = await ports.crawlStateStore.listPages(handle.crawlId);
  return { status: await done, pages, starts };
}

describe("page retry in a crawl", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 0 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("fetches again after a temporary failure, counting the page and its child once", async () => {
    const { status, pages, starts } = await run([temporary(), page], { maxDepth: 1 });
    expect(status).toMatchObject({ status: "complete", pagesTotal: 2, pagesSucceeded: 2, pagesFailed: 0 });
    expect(pages.map((p) => p.attemptCount)).toEqual([2, 1]);
    expect(starts[1]).toBeGreaterThanOrEqual(1000);
    expect(starts[1]).toBeLessThanOrEqual(1500);
  });

  it("gives up after 3 fetches with growing pauses", async () => {
    const { status, pages, starts } = await run([temporary()]);
    expect(starts).toHaveLength(3);
    expect(starts[2]! - starts[1]!).toBeGreaterThanOrEqual(2000);
    expect(starts[2]! - starts[1]!).toBeLessThanOrEqual(3000);
    expect(status).toMatchObject({ status: "failed", pagesFailed: 1, pagesPending: 0 });
    expect(pages[0]!.lastError).toBe(temporary().message);
  });

  it.each([
    ["a lasting failure", new ScrapeAllTiersFailedError(URL, [])],
    ["robots.txt", new RobotsDisallowedError(URL)],
    ["a missing browser", new Error("Headless browser not launched — call launchBrowser()")],
  ])("never fetches again after %s, even when the queue retries", async (_name, error) => {
    const { status, starts } = await run([error], { queueRetries: true });
    expect(starts).toHaveLength(1);
    expect(status.status).toBe("failed");
  });

  it("waits for the site's Crawl-delay before a retry", async () => {
    const { status, starts } = await run([temporary(), page], { crawlDelayMs: 8000, fetchMs: 500 });
    expect(starts).toEqual([0, 8500]);
    expect(status.status).toBe("complete");
  });

  it("can be turned off", async () => {
    expect((await run([temporary()], { maxPageAttempts: 1 })).starts).toHaveLength(1);
  });

  it("starts no retry more than 60 seconds after the first attempt", async () => {
    const { status, starts } = await run([temporary()], { fetchMs: 35_000 });
    expect(starts).toHaveLength(2);
    expect(status).toMatchObject({ status: "failed", pagesPending: 0 });
  });

  it.each([
    ["temporary failures first", [temporary(), new Error("db reset")]],
    ["queue failures first", [new Error("db reset"), temporary()]],
    ["two queue failures first", [new Error("db reset"), new Error("db reset"), temporary()]],
  ])("does not multiply with queue retries: %s", async (_name, errors) => {
    const { status, pages, starts } = await run(errors, { queueRetries: true });
    expect(starts).toHaveLength(3);
    expect(pages[0]!.attemptCount).toBe(3);
    expect(status).toMatchObject({ status: "failed", pagesTotal: 1, pagesPending: 0 });
  });
});
