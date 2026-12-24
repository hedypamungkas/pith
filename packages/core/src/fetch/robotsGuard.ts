import { createRequire } from "node:module";
import { guardedFetch } from "./guardedFetch.js";
import { readTextCapped } from "./readCapped.js";
import { USER_AGENT, ROBOTS_USER_AGENT_TOKEN } from "./userAgent.js";

// robots-parser ships a CJS factory whose bundled .d.ts declares an ambient
// `declare module 'robots-parser';`, which under NodeNext makes the default
// import resolve to the module namespace rather than the callable function.
// Loading it via createRequire sidesteps the ESM-interop quirk cleanly.
const requireModule = createRequire(import.meta.url);
interface RobotsRules {
  isAllowed(url: string, ua?: string): boolean | undefined;
  getCrawlDelay(ua?: string): number | undefined;
  getSitemaps(): string[];
}
const robotsParser = requireModule("robots-parser") as (
  url: string,
  robotstxt: string,
) => RobotsRules;

export class RobotsDisallowedError extends Error {
  constructor(public readonly url: string) {
    super(`Refusing to fetch ${url}: disallowed by robots.txt`);
    this.name = "RobotsDisallowedError";
  }
}

const DEFAULT_CACHE_TTL_MS = 3_600_000; // 1 hour
const DEFAULT_MAX_CACHE_ENTRIES = 500;
const DEFAULT_MAX_REDIRECTS = 5;
const DEFAULT_FETCH_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_CRAWL_DELAY_MS = 10_000;
/** Rules past this point are ignored. RFC 9309 asks for at least 500 KiB. */
const MAX_ROBOTS_BYTES = 512 * 1024;

export interface RobotsResolverOptions {
  /** Per-origin robots.txt cache lifetime. Default 1 hour. */
  cacheTtlMs?: number;
  /** Most origins to keep cached; the oldest is dropped first. Default 500. */
  maxCacheEntries?: number;
  /** Max redirect hops when fetching /robots.txt. Default 5. */
  maxRedirects?: number;
  /** A longer `Crawl-delay` is shortened to this, so one site cannot hold a crawl
   *  up for hours. Default 10 seconds. */
  maxCrawlDelayMs?: number;
  /** Injected clock (ms epoch) so tests can drive TTL expiry deterministically. */
  clock?: () => number;
}

export interface RobotsResolver {
  isAllowed(url: string): Promise<boolean>;
  /** The site's `Crawl-delay` for Pith in milliseconds, or 0. */
  crawlDelayMs(url: string): Promise<number>;
  /** The sitemap URLs listed in the site's robots.txt. */
  sitemaps(url: string): Promise<string[]>;
}

interface CacheEntry {
  /** A promise, so that concurrent callers share one fetch. Never rejects. */
  robots: Promise<RobotsRules>;
  fetchedAt: number;
}

/**
 * Builds a RobotsResolver. A missing, unreachable, or malformed robots.txt is
 * standard "allow all" per the robots exclusion spec — every failure mode in
 * fetchRobotsTxt (SSRF block, network error, timeout, non-2xx, too many
 * redirects) returns "" rather than throwing, and robots-parser treats empty
 * content as no rules.
 *
 * Decoupled from any config: cacheTtlMs / maxRedirects / clock are injected
 * (defaults provided), so the OSS core has no config dependency and tests can
 * drive TTL expiry via the clock.
 */
export function createRobotsResolver(
  options: RobotsResolverOptions = {},
): RobotsResolver {
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const now = options.clock ?? (() => Date.now());
  const maxCrawlDelayMs = options.maxCrawlDelayMs ?? DEFAULT_MAX_CRAWL_DELAY_MS;
  const maxCacheEntries = options.maxCacheEntries ?? DEFAULT_MAX_CACHE_ENTRIES;
  if (!(maxCacheEntries >= 1)) {
    throw new RangeError(`maxCacheEntries must be at least 1, got ${maxCacheEntries}`);
  }
  // Kept in fetch order (oldest first), so eviction only looks at the front.
  const cache = new Map<string, CacheEntry>();

  function store(origin: string, entry: CacheEntry): void {
    cache.delete(origin); // re-inserting moves a refreshed origin to the back
    cache.set(origin, entry);
    for (const [key, { fetchedAt }] of cache) {
      const expired = entry.fetchedAt - fetchedAt >= cacheTtlMs;
      if (!expired && cache.size <= maxCacheEntries) break;
      if (key !== origin) cache.delete(key);
    }
  }

  async function fetchRobotsTxt(origin: string): Promise<string> {
    let currentUrl: URL;
    try {
      currentUrl = new URL("/robots.txt", origin);
    } catch {
      return "";
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), DEFAULT_FETCH_TIMEOUT_MS);
    try {
      for (let redirectCount = 0; ; redirectCount++) {
        const response = await guardedFetch(currentUrl, {
          signal: controller.signal,
          headers: { "User-Agent": USER_AGENT },
        });

        if (response.status >= 300 && response.status < 400) {
          await response.body?.cancel().catch(() => {});
          const location = response.headers.get("location");
          if (!location || redirectCount >= maxRedirects) return "";
          currentUrl = new URL(location, currentUrl);
          continue;
        }

        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          return "";
        }

        return (await readTextCapped(response, MAX_ROBOTS_BYTES)).text;
      }
    } catch {
      return "";
    } finally {
      clearTimeout(timeout);
    }
  }

  function getRobots(origin: string): Promise<RobotsRules> {
    const cached = cache.get(origin);
    const t = now();
    if (cached && t - cached.fetchedAt < cacheTtlMs) {
      return cached.robots;
    }
    const robots = fetchRobotsTxt(origin).then((contents) =>
      robotsParser(`${origin}/robots.txt`, contents),
    );
    store(origin, { robots, fetchedAt: t });
    return robots;
  }

  /**
   * One check per top-level URL — unlike the SSRF guard (which re-validates
   * every redirect hop and every headless sub-resource request), robots.txt
   * governs "should we crawl this URL at all," a decision made once against the
   * URL a caller actually asked for.
   */
  async function isAllowed(url: string): Promise<boolean> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return true;
    }
    const robots = await getRobots(parsed.origin);
    // robots-parser returns undefined when a rule can't be determined —
    // fail open, the same posture as a missing/unreachable robots.txt.
    return robots.isAllowed(url, ROBOTS_USER_AGENT_TOKEN) !== false;
  }

  async function crawlDelayMs(url: string): Promise<number> {
    if (!URL.canParse(url)) return 0;
    const robots = await getRobots(new URL(url).origin);
    const seconds = robots.getCrawlDelay(ROBOTS_USER_AGENT_TOKEN) ?? 0;
    return seconds > 0 ? Math.min(seconds * 1000, maxCrawlDelayMs) : 0;
  }

  async function sitemaps(url: string): Promise<string[]> {
    if (!URL.canParse(url)) return [];
    return (await getRobots(new URL(url).origin)).getSitemaps();
  }

  return { isAllowed, crawlDelayMs, sitemaps };
}
