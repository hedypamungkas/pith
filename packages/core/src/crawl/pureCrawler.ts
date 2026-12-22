import { randomUUID } from "node:crypto";
import { compilePathFilter, extractLinks, resolveInBounds } from "./linkExtractor.js";
import { objectKeyForCrawlPage } from "./crawlPageContentStore.js";
import {
  RobotsDisallowedError,
  ScrapeAllTiersFailedError,
  type ScrapeUrlResult,
} from "../scrape/scrapeUrlCore.js";
import { collectSitemapUrls } from "./sitemap.js";
import { BlockedHostError } from "../fetch/ssrfGuard.js";
import { StaticFetchError } from "../fetch/staticFetcher.js";
import type {
  CrawlStateStore,
  ContentStore,
  CostRecorder,
  SnapshotStore,
  JobQueue,
  RobotsResolver,
} from "../ports/corePorts.js";
import type { HostPacer } from "./hostPacer.js";
import type { CrawlBounds, CrawlPageJobData, CrawlStatus } from "./types.js";
import type { StorageState } from "../types.js";

/** The fetch + state + storage deps a crawl-page processor needs. Shared by the
 *  engine (which builds the in-process default) and a future remote worker
 *  (e.g. a BullMQ-backed adapter). */
export interface CrawlProcessorDeps {
  /** The fetch+content step (scrapeUrlCore, wired without cost recording — the
   *  crawler records cost itself). */
  scrape: (
    url: string,
    options: { storageState?: StorageState; skipRobotsCheck?: boolean },
  ) => Promise<ScrapeUrlResult>;
  stateStore: CrawlStateStore;
  contentStore: ContentStore;
  snapshotStore?: SnapshotStore;
  costRecorder?: CostRecorder;
  /** Per-page billing/rate/auth gate. Return an error string to fail the page,
   *  or null to allow. Default: allow all (the OSS spine has no billing). */
  preFlight?: (data: CrawlPageJobData) => Promise<string | null>;
}

/** {@link CrawlProcessorDeps} plus the queue the drain loop drives. */
export interface PureCrawlerDeps extends CrawlProcessorDeps {
  queue: JobQueue;
  /** Limits and spaces out page jobs per host. Omit for no per-host limit. */
  pacer?: HostPacer;
  /** See `RobotsResolver.crawlDelayMs`. Only used together with `pacer`. */
  crawlDelayMs?: RobotsResolver["crawlDelayMs"];
  /** See `RobotsResolver.sitemaps`. */
  sitemaps?: RobotsResolver["sitemaps"];
  /** Default {@link DEFAULT_MAX_CRAWL_PAGE_ATTEMPTS}; 1 turns page retries off. */
  maxPageAttempts?: number;
  /** Pause before the first retry of a page. Doubles each time, plus up to half
   *  again at random. Default 1 second. */
  retryBaseDelayMs?: number;
}

/** Most times one page is fetched, whatever mix of page retries and queue retries
 *  causes it. */
export const DEFAULT_MAX_CRAWL_PAGE_ATTEMPTS = 3;
const RETRY_BASE_DELAY_MS = 1_000;
/** No retry of a page starts later than this after its first attempt started. */
const MAX_RETRY_WINDOW_MS = 60_000;

/** Pages inserted per call when seeding, to stay within database parameter limits. */
const SEED_BATCH = 1000;

export interface CrawlKickoffOptions extends CrawlBounds {
  /** Also start from the pages in the site's sitemaps, as if the root page linked
   *  to them. They count towards `maxPages`. Default false. */
  sitemap?: boolean;
  apiKeyId?: number;
  authSessionId?: string;
  storageState?: StorageState;
}

export interface CrawlHandle {
  crawlId: string;
  status(): Promise<CrawlStatus | null>;
  /** Process every queued page until the crawl reaches a terminal status. A page
   *  that cannot be fetched is recorded as failed and never rejects this; it
   *  rejects only when the state store itself cannot be read or written. */
  wait(): Promise<CrawlStatus>;
}

/** The per-page processor's outcome: the child jobs it discovered (for the
 *  driver to enqueue), or [] for a no-op / terminal failure. */
type ProcessOutcome = CrawlPageJobData[];

/** Errors that are a verdict on the page itself: running the same job again gives
 *  the same answer, so the page is failed on the spot. Everything else (no
 *  browser, state store down, ...) is treated as infrastructure and rethrown, so
 *  a queue such as BullMQ can retry the job. */
function isTerminalPageError(err: unknown): err is Error {
  return (
    // No retry launches a browser, and the static tier has already been requested.
    (err instanceof Error && err.message.startsWith("Headless browser not launched")) ||
    err instanceof ScrapeAllTiersFailedError ||
    err instanceof RobotsDisallowedError ||
    err instanceof BlockedHostError ||
    err instanceof StaticFetchError
  );
}

/**
 * Build the per-page crawl processor — the single unit of work the in-process
 * queue runs inline and a BullMQ worker runs remotely. It mirrors the source
 * project's crawlPageWorker: idempotency gate → markCrawlRunning → optional
 * preFlight → incrementPageAttempt → scrape → record cost → write content +
 * snapshot → insert discovered children (BEFORE marking the parent success, so
 * a concurrent finalizer can't see zero pending) → markPageSuccess →
 * finalizeCrawlIfDone. Page-level errors (see `isTerminalPageError`) are terminal
 * page failures; other throws propagate so the queue can retry the job.
 *
 * Resume / redelivery idempotency is the getPageStatus gate: a re-driven
 * success/failed page is a no-op, never re-scraped or re-billed — so a crashed
 * worker that already finalized a page is safe to re-drive.
 */
export function createCrawlPageProcessor(
  deps: CrawlProcessorDeps,
): (data: CrawlPageJobData) => Promise<ProcessOutcome> {
  const { scrape, stateStore, contentStore, snapshotStore, costRecorder, preFlight } =
    deps;

  async function enqueueDiscoveredLinks(
    data: CrawlPageJobData,
    html: string,
    finalUrl: string,
  ): Promise<CrawlPageJobData[]> {
    if (data.depth >= data.maxDepth) return [];
    const discovered = extractLinks(html, finalUrl, {
      sameDomainOnly: data.sameDomainOnly,
      includePatterns: data.includePatterns,
      excludePatterns: data.excludePatterns,
    });
    const inserted = await stateStore.insertDiscoveredPages(
      data.crawlId,
      data.maxPages,
      discovered.map((url) => ({ url, depth: data.depth + 1 })),
    );
    return inserted.map((p) => ({
      ...data,
      pageId: p.id,
      url: p.url,
      depth: data.depth + 1,
    }));
  }

  async function processPage(data: CrawlPageJobData): Promise<ProcessOutcome> {
    // Idempotency gate — a redelivered job for an already-terminal page is a no-op.
    const existing = await stateStore.getPageStatus(data.pageId);
    if (existing === "success" || existing === "failed") return [];

    const requestId = randomUUID();
    await stateStore.markCrawlRunning(data.crawlId);

    if (preFlight) {
      const blocked = await preFlight(data);
      if (blocked) {
        await stateStore.markPageFailed(data.pageId, requestId, blocked);
        await stateStore.finalizeCrawlIfDone(data.crawlId);
        return [];
      }
    }

    await stateStore.incrementPageAttempt(data.pageId);

    let result: ScrapeUrlResult;
    try {
      result = await scrape(data.url, {
        storageState: data.storageState,
        skipRobotsCheck: data.ignoreRobotsTxt,
      });
    } catch (err) {
      if (isTerminalPageError(err)) {
        if (err instanceof ScrapeAllTiersFailedError) {
          try {
            await costRecorder?.recordAttempts(err.attempts);
          } catch {
            /* cost must never break a crawl */
          }
          // Still pending: the crawl driver sees that and runs the page again.
          if (err.retryable && (data.retriesLeft ?? 0) > 0) return [];
        }
        await stateStore.markPageFailed(data.pageId, requestId, err.message);
        await stateStore.finalizeCrawlIfDone(data.crawlId);
        return [];
      }
      throw err;
    }

    try {
      await costRecorder?.recordAttempts(result.attempts);
    } catch {
      /* never break a crawl over cost recording */
    }

    // The driver may have stopped waiting for this job and settled the page while it
    // was being fetched. The result is then too late: storing it would change a
    // finished crawl.
    const current = await stateStore.getPageStatus(data.pageId);
    if (current === "success" || current === "failed") return [];

    try {
      await contentStore.put(
        objectKeyForCrawlPage(data.crawlId, data.pageId),
        result.markdown,
      );
    } catch {
      /* content-store failure is non-fatal to the crawl state machine */
    }
    try {
      await snapshotStore?.capture({
        requestId,
        operation: "crawl_page",
        url: data.url,
        input: { crawlId: data.crawlId, pageId: data.pageId, depth: data.depth },
        tierUsed: result.tierUsed,
        statusCode: result.statusCode,
        finalUrl: result.finalUrl,
        fetchedAt: result.fetchedAt,
        attempts: result.attempts,
        body: {
          markdown: result.markdown,
          text: result.text,
          html: result.html,
          title: result.title,
        },
      });
    } catch {
      /* snapshot capture never throws (FR-10 contract) */
    }

    // Insert children BEFORE marking this page success (finalize ordering:
    // a sibling finalizing at this instant must still see pending work).
    const children = await enqueueDiscoveredLinks(data, result.html, result.finalUrl);
    await stateStore.markPageSuccess(data.pageId, requestId);
    await stateStore.finalizeCrawlIfDone(data.crawlId);
    return children;
  }

  return processPage;
}

/**
 * The crawl orchestration, decoupled from BullMQ/Redis/Postgres. The drain loop
 * drives `queue.addCrawlPage` one batch at a time — up to `queue.concurrency`
 * pages processed concurrently per batch (the `pending` frontier itself is
 * unbounded) — and pushes the discovered children back. The default in-process
 * queue runs the processor inline, so at `concurrency` 1 (undefined) this is the
 * original deterministic sequential crawl; a real runner sets `concurrency`
 * higher for parallelism and runs each job on a worker.
 *
 * The batch is drained with `Promise.allSettled` (not `Promise.all`): one page
 * rejecting must not abort the batch and orphan its siblings. A rejection here
 * means the queue has given up on the job (its retries, if any, are spent, or the
 * wait for it timed out), so the page is recorded as failed and the crawl carries
 * on. That way a crawl always reaches a terminal status.
 */

/** Resolve the crawl drain batch size: `undefined`/0/negative/NaN/fractional → 1
 *  (sequential), so a misconfigured `concurrency` can't hang the loop on
 *  `pending.splice(0, 0)` forever. */
function drainBatchSize(concurrency: number | undefined): number {
  const n = Math.floor(concurrency ?? 1);
  return n >= 1 ? n : 1;
}
export function pureCrawler(deps: PureCrawlerDeps) {
  const { stateStore, queue, pacer, crawlDelayMs } = deps;
  const processPage = createCrawlPageProcessor(deps);
  const maxAttempts = Math.max(
    1,
    Math.floor(deps.maxPageAttempts ?? DEFAULT_MAX_CRAWL_PAGE_ATTEMPTS) || 1,
  );
  const retryBaseDelayMs = deps.retryBaseDelayMs ?? RETRY_BASE_DELAY_MS;

  /** Queue one page job once its host may be requested again. */
  async function paceJob(
    data: CrawlPageJobData,
    job: () => Promise<CrawlPageJobData[]>,
  ): Promise<CrawlPageJobData[]> {
    if (!pacer || !URL.canParse(data.url)) return job();
    let delayMs = 0;
    if (!data.ignoreRobotsTxt) {
      try {
        delayMs = (await crawlDelayMs?.(data.url)) ?? 0;
      } catch {
        /* a delay hint must never fail a page */
      }
    }
    return pacer.run(new URL(data.url).host, delayMs, job);
  }

  /** How often the page has been fetched, including retries by the queue. */
  async function attemptsMade(data: CrawlPageJobData): Promise<number> {
    const pages = await stateStore.listPages(data.crawlId);
    return pages.find((p) => p.id === data.pageId)?.attemptCount ?? maxAttempts;
  }

  /** Run one page job, and run it again while it fails for a temporary reason.
   *  Each run takes its own turn at the host. */
  async function drivePage(data: CrawlPageJobData): Promise<CrawlPageJobData[]> {
    let firstStart: number | undefined;
    let retriesLeft = maxAttempts - 1;
    for (let retry = 0; ; retry++) {
      const outcome = await paceJob(data, async () => {
        firstStart ??= Date.now();
        // Checked here because the wait for the host can be long.
        if (Date.now() - firstStart > MAX_RETRY_WINDOW_MS) return [];
        return queue.addCrawlPage({ ...data, retriesLeft });
      });
      if (retriesLeft === 0 && retry === 0) return outcome;
      if (outcome.length > 0 || (await stateStore.getPageStatus(data.pageId)) !== "pending") {
        return outcome;
      }
      const delayMs = retryBaseDelayMs * 2 ** retry * (1 + Math.random() / 2);
      const attempts = Math.max(retry + 1, await attemptsMade(data));
      const elapsedMs = Date.now() - (firstStart ?? Date.now());
      if (attempts >= maxAttempts || elapsedMs + delayMs > MAX_RETRY_WINDOW_MS) {
        await failPendingPage(data.pageId, new ScrapeAllTiersFailedError(data.url, []));
        return [];
      }
      retriesLeft = maxAttempts - attempts - 1;
      await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
    }
  }

  /** Insert the site's sitemap pages at depth 1 and return their jobs. */
  async function seedFromSitemaps(rootJob: CrawlPageJobData): Promise<CrawlPageJobData[]> {
    const { crawlId, url: rootUrl, maxPages } = rootJob;
    if (rootJob.maxDepth < 1 || !URL.canParse(rootUrl)) return [];
    let listed: string[] = [];
    try {
      listed = (await deps.sitemaps?.(rootUrl)) ?? [];
    } catch {
      /* fall back to the usual location */
    }
    const root = resolveInBounds(rootUrl, rootUrl, { sameDomainOnly: true });
    const allowsPath = compilePathFilter(rootJob);
    const urls = await collectSitemapUrls(
      listed.length > 0 ? listed : [new URL("/sitemap.xml", rootUrl).href],
      maxPages - 1, // the root page takes one
      (location) => {
        const url = URL.canParse(location)
          ? resolveInBounds(location, rootUrl, rootJob, allowsPath)
          : null;
        return url === root ? null : url;
      },
    );
    const jobs: CrawlPageJobData[] = [];
    for (let i = 0; i < urls.length; i += SEED_BATCH) {
      const inserted = await stateStore.insertDiscoveredPages(
        crawlId,
        maxPages,
        urls.slice(i, i + SEED_BATCH).map((url) => ({ url, depth: 1 })),
      );
      jobs.push(...inserted.map((p) => ({ ...rootJob, pageId: p.id, url: p.url, depth: 1 })));
    }
    return jobs;
  }

  /** Record a page whose job the queue gave up on. Only a still-pending page is
   *  touched: the job may have stored its outcome before it rejected. */
  async function failPendingPage(pageId: number, reason: unknown): Promise<void> {
    if ((await stateStore.getPageStatus(pageId)) !== "pending") return;
    const message = reason instanceof Error ? reason.message : String(reason);
    await stateStore.markPageFailed(pageId, randomUUID(), message);
  }

  async function crawl(rootUrl: string, opts: CrawlKickoffOptions): Promise<CrawlHandle> {
    const crawlId = randomUUID();
    const rootPageId = await stateStore.createCrawl({
      id: crawlId,
      rootUrl,
      apiKeyId: opts.apiKeyId ?? 0,
      authSessionId: opts.authSessionId,
      maxDepth: opts.maxDepth,
      maxPages: opts.maxPages,
      sameDomainOnly: opts.sameDomainOnly,
      includePatterns: opts.includePatterns,
      excludePatterns: opts.excludePatterns,
      ignoreRobotsTxt: opts.ignoreRobotsTxt,
    });
    const rootJob: CrawlPageJobData = {
      crawlId,
      apiKeyId: opts.apiKeyId ?? 0,
      authSessionId: opts.authSessionId,
      pageId: rootPageId,
      url: rootUrl,
      depth: 0,
      maxDepth: opts.maxDepth,
      maxPages: opts.maxPages,
      sameDomainOnly: opts.sameDomainOnly,
      includePatterns: opts.includePatterns,
      excludePatterns: opts.excludePatterns,
      ignoreRobotsTxt: opts.ignoreRobotsTxt,
      storageState: opts.storageState,
    };
    return {
      crawlId,
      status: () => stateStore.getCrawlStatus(crawlId),
      wait: async (): Promise<CrawlStatus> => {
        const n = drainBatchSize(queue.concurrency);
        const pending: CrawlPageJobData[] = [rootJob];
        const driven = new Set<number>();
        // Before the root runs, so that its links cannot take all of maxPages.
        if (opts.sitemap) pending.push(...(await seedFromSitemaps(rootJob)));
        for (;;) {
          while (pending.length > 0) {
            const batch = pending.splice(0, n);
            for (const data of batch) driven.add(data.pageId);
            const settled = await Promise.allSettled(batch.map(drivePage));
            for (const [i, result] of settled.entries()) {
              if (result.status === "fulfilled") {
                pending.push(...result.value);
              } else {
                await failPendingPage(batch[i]!.pageId, result.reason);
              }
            }
          }
          const status = await stateStore.getCrawlStatus(crawlId);
          if (!status) throw new Error(`Crawl ${crawlId} vanished mid-run`);
          if (status.pagesPending === 0 && status.status !== "running") return status;
          // A job that broke after inserting its children never returned them.
          // Pick those pages up from the store, or they would stay pending and
          // block finalization. Each page is driven at most once.
          const findOrphans = async () =>
            (await stateStore.listPages(crawlId)).filter(
              (p) => p.status === "pending" && !driven.has(p.id),
            );
          let orphans = await findOrphans();
          if (orphans.length === 0) {
            const finalized = await stateStore.finalizeCrawlIfDone(crawlId);
            // A late job can add pages just before the crawl is finalized.
            if (!finalized) orphans = await findOrphans();
            if (orphans.length === 0) {
              return (await stateStore.getCrawlStatus(crawlId)) ?? status;
            }
          }
          pending.push(
            ...orphans.map((p) => ({
              ...rootJob,
              pageId: p.id,
              url: p.url,
              depth: p.depth,
            })),
          );
        }
      },
    };
  }

  return { crawl, processPage };
}
