import { z } from "zod";
import type { Engine } from "../engine.js";
import type { CrawlPageDetail, CrawlStatus, PageStatus } from "../crawl/types.js";
import type { CrawlHandle } from "../crawl/pureCrawler.js";
import { objectKeyForCrawlPage } from "../crawl/crawlPageContentStore.js";
import {
  RobotsDisallowedError,
  ScrapeAllTiersFailedError,
} from "../scrape/scrapeUrlCore.js";
import { invalidRequestMessage, patternsField, urlField } from "./requestLimits.js";

export const crawlRequestSchema = z.object({
  url: urlField,
  maxDepth: z.number().int().min(0).max(10).default(2),
  maxPages: z.number().int().min(1).max(500).default(50),
  sameDomainOnly: z.boolean().default(true),
  includePatterns: patternsField.optional(),
  excludePatterns: patternsField.optional(),
  ignoreRobotsTxt: z.boolean().default(false),
  sitemap: z
    .boolean()
    .default(false)
    .describe("Also start from the pages in the site's sitemaps."),
});

export type CrawlHandlerResult =
  | { crawlId: string }
  | { error: string; errorKind: "client" | "busy" };

export const DEFAULT_MAX_CONCURRENT_CRAWLS = 10;

/** Counts the crawls a host has running, so it can refuse new ones at a limit. */
export class CrawlSlots {
  constructor(
    private readonly max: number,
    private readonly count = { active: 0 },
  ) {
    if (!(max >= 1)) throw new Error("The concurrent crawl limit must be at least 1");
  }

  /** Returns a function that frees the slot, or null when all are taken. */
  tryAcquire(): (() => void) | null {
    if (this.count.active + 1 > this.max) return null;
    this.count.active += 1;
    return () => {
      this.count.active -= 1;
    };
  }
}

const countByEngine = new WeakMap<Engine, { active: number }>();

/** Slots that share one count per engine, so an HTTP and an MCP server on the same
 *  engine cannot run more crawls together than either allows. */
export function crawlSlotsFor(engine: Engine, max = DEFAULT_MAX_CONCURRENT_CRAWLS): CrawlSlots {
  const count = countByEngine.get(engine) ?? { active: 0 };
  countByEngine.set(engine, count);
  return new CrawlSlots(max, count);
}

/** Kicks off a crawl and returns its id immediately; the crawl runs to
 *  completion in the background. Poll status via handleGetCrawlStatus. With
 *  `slots`, a crawl over the limit is refused as `busy`. */
export async function handleCrawlRequest(
  input: unknown,
  engine: Engine,
  slots?: CrawlSlots,
): Promise<CrawlHandlerResult> {
  const parsed = crawlRequestSchema.safeParse(input);
  if (!parsed.success) {
    return { error: invalidRequestMessage(parsed.error), errorKind: "client" };
  }
  const { url, maxDepth, maxPages, sameDomainOnly, includePatterns, excludePatterns, ignoreRobotsTxt, sitemap } =
    parsed.data;
  const release = slots ? slots.tryAcquire() : () => {};
  if (!release) {
    return { error: "Too many crawls are running. Try again later.", errorKind: "busy" };
  }
  let handle: CrawlHandle;
  try {
    handle = await engine.crawl(url, {
      maxDepth,
      maxPages,
      sameDomainOnly,
      includePatterns,
      excludePatterns,
      ignoreRobotsTxt,
      sitemap,
    });
  } catch (err) {
    release();
    throw err;
  }
  // Drive the crawl to completion in the background; the caller polls by crawlId.
  void handle
    .wait()
    .catch(() => {
    /* Page failures are recorded in the crawl status and never reject. This only
       fires when the state store is unavailable, and then nothing can be recorded. */
    })
    .finally(release);
  return { crawlId: handle.crawlId };
}

export async function handleGetCrawlStatus(
  crawlId: string,
  engine: Engine,
): Promise<CrawlStatus | null> {
  return engine.ports.crawlStateStore.getCrawlStatus(crawlId);
}

/** Coerced because HTTP query values arrive as strings. */
export const crawlResultsRequestSchema = z.object({
  crawlId: z.guid(),
  limit: z.coerce.number().int().min(1).max(50).default(10),
  offset: z.coerce.number().int().min(0).default(0),
});

export interface CrawlResultPage {
  url: string;
  depth: number;
  status: PageStatus;
  /** The page's Markdown. Null unless `status` is `success` and it is still stored. */
  markdown: string | null;
  /** Why the page failed. Null unless `status` is `failed`. */
  error: string | null;
}

export interface CrawlResults {
  crawlId: string;
  status: CrawlStatus["status"];
  /** Pages discovered so far. This can still grow while the crawl is running. */
  total: number;
  /** Pass as `offset` to get the next page of results; null at the end. */
  nextOffset: number | null;
  pages: CrawlResultPage[];
}

export type CrawlResultsHandlerResult =
  | CrawlResults
  | { error: string; errorKind: "client" | "notFound" | "upstream" };

/** Only messages about the page itself reach the caller. Anything else (a
 *  database or browser error) can name internal hosts, so it stays in the store. */
function publicPageError(page: CrawlPageDetail): string | null {
  if (page.status !== "failed") return null;
  const known = [
    new RobotsDisallowedError(page.url).message,
    new ScrapeAllTiersFailedError(page.url, []).message,
  ];
  return page.lastError !== null && known.includes(page.lastError)
    ? page.lastError
    : "The page could not be processed";
}

/** One page of a crawl's results. Every lookup is keyed by the crawl id, which is
 *  a random UUID and acts as the access token: no input can name another crawl's
 *  page or a storage key. */
export async function handleGetCrawlResults(
  input: unknown,
  engine: Engine,
): Promise<CrawlResultsHandlerResult> {
  const parsed = crawlResultsRequestSchema.safeParse(input);
  if (!parsed.success) {
    return { error: invalidRequestMessage(parsed.error), errorKind: "client" };
  }
  const { crawlId, limit, offset } = parsed.data;
  const { crawlStateStore, contentStore } = engine.ports;
  try {
    const crawl = await crawlStateStore.getCrawlStatus(crawlId);
    if (!crawl) return { error: "Crawl not found", errorKind: "notFound" };

    // Ids only ever grow within a crawl, so this order stays stable while new
    // pages are discovered and offsets keep pointing at the same page.
    const all = [...(await crawlStateStore.listPages(crawlId))].sort((a, b) => a.id - b.id);
    const end = offset + limit;
    const pages = await Promise.all(
      all.slice(offset, end).map(async (page): Promise<CrawlResultPage> => {
        const body =
          page.status === "success"
            ? await contentStore.get(objectKeyForCrawlPage(crawlId, page.id))
            : undefined;
        return {
          url: page.url,
          depth: page.depth,
          status: page.status,
          markdown:
            body === undefined
              ? null
              : typeof body === "string"
                ? body
                : new TextDecoder().decode(body),
          error: publicPageError(page),
        };
      }),
    );
    return {
      crawlId,
      status: crawl.status,
      total: all.length,
      nextOffset: end < all.length ? end : null,
      pages,
    };
  } catch {
    return { error: "Crawl results could not be read", errorKind: "upstream" };
  }
}
