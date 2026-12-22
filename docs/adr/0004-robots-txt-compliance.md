# ADR 0004: robots.txt compliance (NFR-7/NFR-8)

**Status:** Accepted

## Context

The platform's review-readiness scope includes "robots.txt/GDPR posture."
Earlier, the platform fetched any public-internet host `ssrfGuard.ts` allowed,
with no regard for a site's own published crawl policy — acceptable for
closed-beta scope, not for review readiness.

## Decision

- **On by default.** robots.txt is consulted for every caller-supplied URL
  before fetch; the per-request opt-out is the exception, not the rule.
- **Library**: `robots-parser` (no types package exists upstream; a small
  ambient declaration lives at `src/types/robots-parser.d.ts`), not a
  hand-rolled parser — robots.txt's wildcard/precedence rules are
  standardized and easy to get subtly wrong by hand.
- **One check per top-level URL**: `scrapeUrl.ts` checks
  `isAllowedByRobots(url)` once, before either fetch tier, for the URL a
  caller actually asked for — not for every redirect hop or headless
  sub-resource request the way `ssrfGuard.ts` does. Robots.txt governs
  "should we crawl this URL at all," a decision made once against the
  caller's URL; SSRF governs "is this specific network request safe,"
  which is a different question asked at every hop. Conflating the two
  checks' cadence would either weaken SSRF's protection or make robots.txt
  compliance far more expensive than the spec requires.
- **User-agent identity**: `src/fetch/userAgent.ts` consolidates what were
  three duplicated `USER_AGENT` string literals (`staticFetcher.ts`,
  `headlessFetcher.ts`) into one source, plus a bare `ROBOTS_USER_AGENT_TOKEN`
  robots.txt `User-agent:` directives are matched against — robots.txt
  conventionally matches a bare product token, not a full UA string with
  version/comment.
- **Caching**: an in-memory, per-origin TTL cache
  (`config.ROBOTS_CACHE_TTL_MS`, default 1 hour) — no site expects
  sub-hour freshness on its own crawl policy, and re-fetching robots.txt on
  every single page of a crawl would be wasteful and could itself look like
  abusive traffic.
- **Fail open (spec-compliant)**: a missing, unreachable, malformed, or
  SSRF-blocked robots.txt all resolve to "allow all" — the standard
  convention for a missing robots.txt, applied uniformly to every other
  failure mode too, since the real fetch target is separately protected by
  `ssrfGuard.ts` regardless of what robots.txt says.
- **Per-request opt-out, logged**: `ignoreRobotsTxt` on `/v1/scrape`,
  `/v1/extract`, and `/v1/crawl` (applied to every page a crawl discovers,
  set once at crawl creation — not re-decided per page). Every use is
  passed to the `robotsOverrideLog` port, regardless of whether robots.txt
  would have actually disallowed the URL — the override itself is the
  auditable event, not just its consequence. `PgRobotsOverrideLog` in
  `adapters-pg` writes it to an append-only `robots_overrides` table. Without
  the port nothing is recorded, in line with the zero-infrastructure default.
  If recording fails, the call fails before anything is fetched.
- **`scrapeUrlCore()` called directly checks nothing by default.** It is the
  building block below the engine and uses the network only for the page
  itself. Pass `robotsResolver: createRobotsResolver()` to check. `createEngine()`
  always does, unless told otherwise. Opt-outs in direct calls are not recorded.
- **`Crawl-delay` is honoured by crawls** (added later; originally deferred).
  The crawl driver fetches such a host's pages one at a time and leaves that
  much time between the end of one page and the start of the next, across all
  crawls of one engine. Counting from the start would let requests arrive too
  close together when one takes longer to connect than the next. The cost is
  that these crawls also take the fetch time of every page. Several requests
  for one page, such as redirects or a browser fetch after a static one, are
  not spaced, and neither are robots.txt, sitemaps or retries inside the queue.
  Delays above 10 seconds are cut to 10, so one site cannot hold a crawl up
  for hours. `ignoreRobotsTxt` turns it off for a crawl, and a custom
  `robotsResolver` without `crawlDelayMs` turns it off for the engine. Single
  scrapes are not delayed. The hint is
  read by `src/crawl/robotsHints.ts`, which fetches robots.txt separately from
  the resolver, through the same SSRF guard and with a 512 KiB limit.
- **Per-host limit**: at most 4 crawl pages of one host are requested at once
  per engine (`maxCrawlPagesPerHost`), whatever the queue's concurrency is.
  Engines in different processes do not coordinate.
- **`Sitemap:` directives are used when a crawl asks for it** with `sitemap:
  true` (added later; originally deferred). It is off by default because it
  changes which pages a bounded crawl reaches. Without a directive,
  `/sitemap.xml` is tried. Sitemap pages must pass the crawl's bounds and the
  robots.txt check like any link. Every request goes through the SSRF guard,
  and a crawl reads at most 10 sitemap files of 5 MiB each, before and after
  unpacking. Indexes are followed at most 2 levels deep. A sitemap listed in
  the site's robots.txt may be on another host, as the sitemap protocol allows.
  A file listed in an index must be on the same host as that index.

## Non-goals (explicitly deferred)

- A console/admin view over `robots_overrides` — the table exists for audit
  today; a UI is a later concern if overrides turn out to need active
  monitoring rather than after-the-fact audit.

## Revisit if

- Several engine processes crawl the same hosts — pacing would then need
  shared state, for example in Redis.
- The 1-hour cache TTL proves too stale for a site that changes its
  robots.txt reactively (e.g. in response to abusive traffic) — would
  need either a shorter default or a cache-busting signal.
