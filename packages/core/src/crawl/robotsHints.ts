import { createRequire } from "node:module";
import { ROBOTS_USER_AGENT_TOKEN } from "../fetch/userAgent.js";
import { fetchBounded } from "./boundedFetch.js";

// Loaded through createRequire for the reason given in fetch/robotsGuard.ts.
const robotsParser = createRequire(import.meta.url)("robots-parser") as (
  url: string,
  contents: string,
) => { getCrawlDelay(userAgent?: string): number | undefined; getSitemaps(): string[] };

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
  /** The sitemap URLs listed in the site's robots.txt. Never rejects. */
  sitemaps(url: string): Promise<string[]>;
}

interface Hints {
  delayMs: number;
  sitemaps: string[];
}
const NO_HINTS: Hints = { delayMs: 0, sitemaps: [] };

/** Reads the parts of robots.txt that guide a crawl rather than forbid pages.
 *  `createRobotsResolver()` remains the one that decides what may be fetched. */
export function createRobotsHints(options: RobotsHintsOptions = {}): RobotsHints {
  const maxDelay = options.maxCrawlDelayMs ?? DEFAULT_MAX_CRAWL_DELAY_MS;
  const cache = new Map<string, { at: number; hints: Promise<Hints> }>();

  async function load(origin: string): Promise<Hints> {
    const url = `${origin}/robots.txt`;
    const body = await fetchBounded(url, MAX_ROBOTS_BYTES);
    if (!body) return NO_HINTS;
    const robots = robotsParser(url, body.toString("utf8"));
    const seconds = robots.getCrawlDelay(ROBOTS_USER_AGENT_TOKEN);
    return {
      delayMs: seconds !== undefined && seconds > 0 ? Math.min(seconds * 1000, maxDelay) : 0,
      sitemaps: robots.getSitemaps(),
    };
  }

  async function hintsFor(url: string): Promise<Hints> {
    if (!URL.canParse(url)) return NO_HINTS;
    const { origin } = new URL(url);
    let entry = cache.get(origin);
    if (!entry || Date.now() - entry.at >= CACHE_TTL_MS) {
      cache.delete(origin);
      if (cache.size >= MAX_CACHED_ORIGINS) cache.delete(cache.keys().next().value!);
      entry = { at: Date.now(), hints: load(origin).catch(() => NO_HINTS) };
      cache.set(origin, entry);
    }
    return entry.hints;
  }

  return {
    crawlDelayMs: async (url) => (await hintsFor(url)).delayMs,
    sitemaps: async (url) => (await hintsFor(url)).sitemaps,
  };
}
