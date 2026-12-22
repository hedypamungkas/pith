import { describe, it, expect, vi } from "vitest";
import { pureCrawler, createCrawlPageProcessor } from "../../src/crawl/pureCrawler.js";
import { createNullPorts } from "../../src/ports/nullPorts.js";
import type { JobQueue } from "../../src/ports/corePorts.js";
import type { ScrapeUrlResult } from "../../src/scrape/scrapeUrlCore.js";
import type { CrawlPageJobData } from "../../src/crawl/types.js";

/** A scrape stub that builds a link graph broad enough that a concurrent batch
 *  has several pages each discovering children: root `/` → /a,/b,/c; `/a` →
 *  /a/1,/a/2; `/b` → /b/1; `/c` and all leaves link nowhere. Returns enough `text`
 *  that nothing is thin (the crawler itself does no escalation — it just consumes
 *  the result). At maxDepth 2 this is a 7-page crawl. */
function fakeScrape(url: string): Promise<ScrapeUrlResult> {
  const links = url.endsWith("/")
    ? ["/a", "/b", "/c"]
    : url.endsWith("/a")
      ? ["/a/1", "/a/2"]
      : url.endsWith("/b")
        ? ["/b/1"]
        : [];
  const html = `<main><p>${"x".repeat(250)}</p>${links
    .map((h) => `<a href="${h}">${h}</a>`)
    .join("")}</main>`;
  return Promise.resolve({
    finalUrl: url,
    title: "T",
    markdown: "m",
    text: html,
    html,
    statusCode: 200,
    fetchedAt: "now",
    tierUsed: "static",
    attempts: [{ tier: "static", success: true }],
  });
}

/** An in-process queue that runs the REAL crawl-page processor inline but
 *  advertises `concurrency > 1`, so the drain loop batches its frontier — the
 *  configuration a real runner would use. */
function makeConcurrentQueue(
  processor: (data: CrawlPageJobData) => Promise<CrawlPageJobData[]>,
  concurrency: number,
): { queue: JobQueue; addCrawlPage: ReturnType<typeof vi.fn> } {
  const addCrawlPage = vi.fn((d: CrawlPageJobData) => processor(d));
  return {
    queue: {
      addScrape: vi.fn(),
      addCrawlPage,
      addExtract: vi.fn(),
      concurrency,
    },
    addCrawlPage,
  };
}

describe("pureCrawler drain loop (concurrency-parametrized queue)", () => {
  it("processes a broadening frontier in batches (concurrency>1) and still reaches a correct terminal state", async () => {
    const ports = createNullPorts();
    const processor = createCrawlPageProcessor({
      scrape: fakeScrape,
      stateStore: ports.crawlStateStore,
      contentStore: ports.contentStore,
    });
    const { queue, addCrawlPage } = makeConcurrentQueue(processor, 4);
    const { crawl } = pureCrawler({
      scrape: fakeScrape,
      stateStore: ports.crawlStateStore,
      contentStore: ports.contentStore,
      queue,
    });

    const handle = await crawl("https://x.test/", {
      maxDepth: 2,
      maxPages: 20,
      sameDomainOnly: true,
      ignoreRobotsTxt: false,
    });
    const status = await handle.wait();

    // 7 pages (root + /a + /b + /c + /a/1 + /a/2 + /b/1), all succeeded. Batch 2
    // holds /a,/b,/c with /a and /b BOTH returning non-empty children at once —
    // so the flatten + pending.push path is exercised under real concurrency,
    // and no child is double-counted or lost (serialized insert + finalize).
    expect(status.status).toBe("complete");
    expect(status.pagesTotal).toBe(7);
    expect(status.pagesSucceeded).toBe(7);
    expect(status.pagesFailed).toBe(0);
    // Every page went through the queue exactly once (no inline bypass, no
    // duplicate enqueue of the same pageId — 7 calls for 7 distinct pages).
    expect(addCrawlPage).toHaveBeenCalledTimes(7);
  });

  it("with concurrency 1 the drain is sequential (parity with the original in-process crawl)", async () => {
    const ports = createNullPorts();
    const processor = createCrawlPageProcessor({
      scrape: fakeScrape,
      stateStore: ports.crawlStateStore,
      contentStore: ports.contentStore,
    });
    const { queue } = makeConcurrentQueue(processor, 1);
    const { crawl } = pureCrawler({
      scrape: fakeScrape,
      stateStore: ports.crawlStateStore,
      contentStore: ports.contentStore,
      queue,
    });
    const status = await (
      await crawl("https://x.test/", {
        maxDepth: 2,
        maxPages: 20,
        sameDomainOnly: true,
        ignoreRobotsTxt: false,
      })
    ).wait();
    expect(status.pagesTotal).toBe(7);
    expect(status.status).toBe("complete");
  });

  it("clamps an invalid concurrency to 1 (no infinite hang on splice(0,0))", async () => {
    const ports = createNullPorts();
    const processor = createCrawlPageProcessor({
      scrape: fakeScrape,
      stateStore: ports.crawlStateStore,
      contentStore: ports.contentStore,
    });
    // concurrency 0 would make `splice(0,0)` a no-op and hang forever; the drain
    // loop must clamp it to 1.
    const { queue } = makeConcurrentQueue(processor, 0);
    const { crawl } = pureCrawler({
      scrape: fakeScrape,
      stateStore: ports.crawlStateStore,
      contentStore: ports.contentStore,
      queue,
    });
    const status = await (
      await crawl("https://x.test/", {
        maxDepth: 2,
        maxPages: 20,
        sameDomainOnly: true,
        ignoreRobotsTxt: false,
      })
    ).wait();
    expect(status.pagesTotal).toBe(7);
    expect(status.status).toBe("complete");
  });

  const bounds = {
    maxDepth: 2,
    maxPages: 20,
    sameDomainOnly: true,
    ignoreRobotsTxt: false,
  };

  it.each([1, 4])(
    "records rejected page jobs as failed, keeps crawling and finalizes (concurrency %i)",
    async (concurrency) => {
      const ports = createNullPorts();
      // Two siblings fail with an infrastructure error; the rest must still run.
      const flakyScrape = (url: string): Promise<ScrapeUrlResult> =>
        url.endsWith("/b") || url.endsWith("/c")
          ? Promise.reject(new Error(`boom:${url}`))
          : fakeScrape(url);
      const deps = {
        scrape: flakyScrape,
        stateStore: ports.crawlStateStore,
        contentStore: ports.contentStore,
      };
      const { queue } = makeConcurrentQueue(createCrawlPageProcessor(deps), concurrency);
      const handle = await pureCrawler({ ...deps, queue }).crawl("https://x.test/", bounds);
      const status = await handle.wait();

      // root, /a, /a/1, /a/2 succeed; /b and /c fail.
      expect(status).toMatchObject({
        status: "partial",
        pagesTotal: 6,
        pagesSucceeded: 4,
        pagesFailed: 2,
        pagesPending: 0,
      });
      const pages = await ports.crawlStateStore.listPages(handle.crawlId);
      expect(pages.find((p) => p.url.endsWith("/b"))?.lastError).toMatch(/boom:/);
    },
  );

  it("recovers children whose parent job rejected after inserting them", async () => {
    const ports = createNullPorts();
    const store = ports.crawlStateStore;
    vi.spyOn(store, "markPageSuccess").mockImplementationOnce(async () => {
      throw new Error("connection reset");
    });
    const deps = { scrape: fakeScrape, stateStore: store, contentStore: ports.contentStore };
    const { queue, addCrawlPage } = makeConcurrentQueue(createCrawlPageProcessor(deps), 4);
    const status = await (
      await pureCrawler({ ...deps, queue }).crawl("https://x.test/", bounds)
    ).wait();

    // The root failed, but its 3 children and their 3 children were still crawled.
    expect(status).toMatchObject({
      status: "partial",
      pagesTotal: 7,
      pagesSucceeded: 6,
      pagesFailed: 1,
      pagesPending: 0,
    });
    expect(addCrawlPage).toHaveBeenCalledTimes(7);
  });

  it("recovers children when a redelivered job is a no-op (worker died after storing the page)", async () => {
    const ports = createNullPorts();
    const deps = {
      scrape: fakeScrape,
      stateStore: ports.crawlStateStore,
      contentStore: ports.contentStore,
    };
    const processor = createCrawlPageProcessor(deps);
    let first = true;
    const { queue } = makeConcurrentQueue(async (d) => {
      if (first) {
        first = false;
        await processor(d); // result lost with the worker
      }
      return processor(d);
    }, 1);
    const status = await (
      await pureCrawler({ ...deps, queue }).crawl("https://x.test/", bounds)
    ).wait();
    expect(status).toMatchObject({ status: "complete", pagesTotal: 7, pagesSucceeded: 7 });
  });

  it("does not overwrite a success the job stored before it rejected", async () => {
    const ports = createNullPorts();
    const store = ports.crawlStateStore;
    vi.spyOn(store, "finalizeCrawlIfDone").mockRejectedValueOnce(new Error("reset"));
    const deps = { scrape: fakeScrape, stateStore: store, contentStore: ports.contentStore };
    const { queue } = makeConcurrentQueue(createCrawlPageProcessor(deps), 1);
    const status = await (
      await pureCrawler({ ...deps, queue }).crawl("https://x.test/", bounds)
    ).wait();
    expect(status).toMatchObject({ status: "complete", pagesSucceeded: 7 });
  });

  it("rejects wait() when the failure cannot be recorded in the state store", async () => {
    const ports = createNullPorts();
    const store = ports.crawlStateStore;
    const down = () => Promise.reject(new Error("store down"));
    vi.spyOn(store, "markCrawlRunning").mockImplementation(down);
    vi.spyOn(store, "markPageFailed").mockImplementation(down);
    const deps = { scrape: fakeScrape, stateStore: store, contentStore: ports.contentStore };
    const { queue } = makeConcurrentQueue(createCrawlPageProcessor(deps), 1);
    const handle = await pureCrawler({ ...deps, queue }).crawl("https://x.test/", bounds);
    await expect(handle.wait()).rejects.toThrow("store down");
  });
});
