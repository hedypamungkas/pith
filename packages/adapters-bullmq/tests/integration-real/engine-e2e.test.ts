import { describe, beforeAll, beforeEach, afterAll, it, expect } from "vitest";
import {
  createEngine,
  createNullPorts,
  createScrapeProcessor,
  createCrawlPageProcessor,
  ScrapeAllTiersFailedError,
  centsForTier,
  type ScrapeUrlResult,
} from "@use-pith/core";
import { BullMqJobQueue, runWorkers, type WorkerHandle } from "../../src/index.js";
import { redisFromEnv, type RedisHandle } from "../helpers/redis.js";

/**
 * End-to-end: `createEngine({ queue: new BullMqJobQueue(...) })` drives a crawl
 * whose page jobs run on Redis workers — the headline use case (parallel,
 * distributed crawl). The worker runs the REAL `createCrawlPageProcessor` state
 * machine (idempotency gate → markCrawlRunning → insert-children-before-success
 * → finalize) over the SAME in-memory CrawlStateStore the engine reads; only the
 * fetch is stubbed (so no HTTP server / SSRF mock is needed — the queue seam and
 * crawl state machine are what's under test here, not the fetch).
 */
function stubScrape(url: string): Promise<ScrapeUrlResult> {
  // Root links to /a and /b; leaves link nowhere. Enough `text` that nothing is thin.
  const links = url === "https://x.test/" ? ["/a", "/b"] : [];
  const html = `<main><p>${"x".repeat(250)}</p>${links
    .map((h) => `<a href="${h}">${h}</a>`)
    .join("")}</main>`;
  return Promise.resolve({
    finalUrl: url,
    title: "T",
    markdown: "# m",
    text: html,
    html,
    statusCode: 200,
    fetchedAt: "now",
    tierUsed: "static",
    attempts: [{ tier: "static", success: true }],
  });
}

describe.skipIf(!process.env.REDIS_URL)(
  "engine + BullMqJobQueue crawl E2E (real Redis)",
  () => {
    let redis: RedisHandle;

    beforeAll(async () => {
      redis = await redisFromEnv(2);
    });
    beforeEach(async () => {
      await redis.flushdb();
    });
    afterAll(async () => {
      await redis.close();
    });

    // Each case breaks once per page; the retry must finish the page without
    // adding a second row for it or its children, or counting it twice.
    it.each(["scrape", "markPageSuccess", "finalizeCrawlIfDone"] as const)(
      "retries a page whose %s failed once, without duplicate pages or counts",
      async (step) => {
        const base = createNullPorts();
        const store = base.crawlStateStore;
        const failed = new Set<unknown>();
        const failOnce = <A extends unknown[], R>(fn: (...args: A) => Promise<R>) =>
          async (...args: A): Promise<R> => {
            if (!failed.has(args[0])) {
              failed.add(args[0]);
              throw new Error("connection reset");
            }
            return fn(...args);
          };
        if (step === "markPageSuccess") {
          store.markPageSuccess = failOnce(store.markPageSuccess.bind(store));
        }
        if (step === "finalizeCrawlIfDone") {
          store.finalizeCrawlIfDone = failOnce(store.finalizeCrawlIfDone.bind(store));
        }
        const crawlPage = createCrawlPageProcessor({
          scrape: step === "scrape" ? failOnce(stubScrape) : stubScrape,
          stateStore: store,
          contentStore: base.contentStore,
        });
        const prefix = `pith-retry-${step}-${process.pid}`;
        const queue = new BullMqJobQueue(redis.connection, { concurrency: 2, prefix, backoffMs: 10 });
        const unused = async () => {
          throw new Error("not used");
        };
        const workers = runWorkers(redis.connection, {
          scrape: unused,
          crawlPage,
          extract: unused,
          concurrency: 2,
          prefix,
        });
        await Promise.all([queue.ready(), workers.ready()]);
        try {
          const engine = createEngine({ ...base, robotsResolver: { isAllowed: () => true }, queue });
          const handle = await engine.crawl("https://x.test/", { maxDepth: 1, maxPages: 10 });
          expect(await handle.wait()).toMatchObject({
            status: "complete",
            pagesTotal: 3,
            pagesSucceeded: 3,
            pagesFailed: 0,
          });
          const pages = await store.listPages(handle.crawlId);
          expect(new Set(pages.map((p) => p.url)).size).toBe(3);
          if (step !== "finalizeCrawlIfDone") {
            expect(pages.map((p) => p.attemptCount)).toEqual([2, 2, 2]);
          }
        } finally {
          await workers.close();
          await queue.close();
        }
      },
    );

    it("shares one fetch limit between page retries and job retries", async () => {
      const base = createNullPorts();
      let fetches = 0;
      const crawlPage = createCrawlPageProcessor({
        scrape: async (url) => {
          fetches += 1;
          if (fetches % 2 === 1) throw new Error("connection reset");
          throw new ScrapeAllTiersFailedError(url, [], true);
        },
        stateStore: base.crawlStateStore,
        contentStore: base.contentStore,
      });
      const prefix = `pith-shared-limit-${process.pid}`;
      const queue = new BullMqJobQueue(redis.connection, { prefix, backoffMs: 10 });
      const unused = async () => {
        throw new Error("not used");
      };
      const workers = runWorkers(redis.connection, {
        scrape: unused,
        crawlPage,
        extract: unused,
        prefix,
      });
      await Promise.all([queue.ready(), workers.ready()]);
      try {
        const engine = createEngine({ ...base, robotsResolver: { isAllowed: () => true }, queue });
        const handle = await engine.crawl("https://x.test/", { maxDepth: 0 });
        expect(await handle.wait()).toMatchObject({ status: "failed", pagesTotal: 1, pagesFailed: 1 });
        expect(fetches).toBe(3);
      } finally {
        await workers.close();
        await queue.close();
      }
    });

    it("crawls a 3-page graph through Redis workers to a terminal status", async () => {
      const base = createNullPorts();
      const processCrawlPage = createCrawlPageProcessor({
        scrape: stubScrape,
        stateStore: base.crawlStateStore,
        contentStore: base.contentStore,
        costRecorder: base.costRecorder,
      });
      const concurrency = 2;
      const prefix = `pith-e2e-${process.pid}`;
      const queue = new BullMqJobQueue(redis.connection, { concurrency, prefix });
      const workers: WorkerHandle = runWorkers(redis.connection, {
        scrape: createScrapeProcessor({
          centsForTier,
          robotsResolver: base.robotsResolver,
          costRecorder: base.costRecorder,
        }),
        crawlPage: processCrawlPage,
        extract: async () => {
          throw new Error("extract not used in this crawl E2E");
        },
        concurrency,
        prefix,
      });
      await Promise.all([queue.ready(), workers.ready()]);
      try {
        const engine = createEngine({
          crawlStateStore: base.crawlStateStore,
          contentStore: base.contentStore,
          snapshotStore: base.snapshotStore,
          costRecorder: base.costRecorder,
          robotsResolver: base.robotsResolver,
          queue,
        });
        const handle = await engine.crawl("https://x.test/", {
          maxDepth: 1,
          maxPages: 10,
          sameDomainOnly: true,
          ignoreRobotsTxt: false,
        });
        const status = await handle.wait();
        expect(status.status).toBe("complete");
        expect(status.pagesTotal).toBe(3); // root + /a + /b
        expect(status.pagesSucceeded).toBe(3);
        expect(status.pagesFailed).toBe(0);
      } finally {
        await workers.close();
        await queue.close();
      }
    });
  },
);
