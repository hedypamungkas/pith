import { createRequire } from "node:module";
import { ROBOTS_USER_AGENT_TOKEN } from "../fetch/userAgent.js";
import { fetchBounded } from "./boundedFetch.js";

// Loaded through createRequire for the reason given in fetch/robotsGuard.ts.
const robotsParser = createRequire(import.meta.url)("robots-parser") as (
  url: string,
  contents: string,
) => { getCrawlDelay(userAgent?: string): number | undefined };

const CACHE_TTL_MS = 3_600_000; // 1 hour, the same as the robots resolver
const MAX_CACHED_ORIGINS = 1000;
const MAX_ROBOTS_BYTES = 512 * 1024; // RFC 9309 asks for at least 500 KiB
const DEFAULT_MAX_CRAWL_DELAY_MS = 10_000;

export interface RobotsHintsOptions {
  /** A longer `Crawl-delay` is shortened to this, so one site cannot hold a crawl
   *  up for hours. Default 10 seconds. */
  maxCrawlDelayMs?: number;
}

export interface RobotsHints {
  /** The site's `Crawl-delay` for Pith in milliseconds, or 0. Never rejects. */
  crawlDelayMs(url: string): Promise<number>;
}

/** Reads the parts of robots.txt that guide a crawl rather than forbid pages.
 *  `createRobotsResolver()` remains the one that decides what may be fetched. */
export function createRobotsHints(options: RobotsHintsOptions = {}): RobotsHints {
  const maxDelay = options.maxCrawlDelayMs ?? DEFAULT_MAX_CRAWL_DELAY_MS;
  const cache = new Map<string, { at: number; delayMs: Promise<number> }>();

  async function load(origin: string): Promise<number> {
    const url = `${origin}/robots.txt`;
    const body = await fetchBounded(url, MAX_ROBOTS_BYTES);
    if (!body) return 0;
    const seconds = robotsParser(url, body.toString("utf8")).getCrawlDelay(
      ROBOTS_USER_AGENT_TOKEN,
    );
    return seconds !== undefined && seconds > 0 ? Math.min(seconds * 1000, maxDelay) : 0;
  }

  return {
    async crawlDelayMs(url) {
      if (!URL.canParse(url)) return 0;
      const { origin } = new URL(url);
      let entry = cache.get(origin);
      if (!entry || Date.now() - entry.at >= CACHE_TTL_MS) {
        cache.delete(origin);
        if (cache.size >= MAX_CACHED_ORIGINS) cache.delete(cache.keys().next().value!);
        entry = { at: Date.now(), delayMs: load(origin).catch(() => 0) };
        cache.set(origin, entry);
      }
      return entry.delayMs;
    },
  };
}
