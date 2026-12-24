# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- `@use-pith/core/mcp`: the MCP server reports the package version to clients. It always reported
  0.0.0 before.

## [0.2.0] - 2026-12-24

This release publishes `@use-pith/core` only. The adapter packages (`adapters-pg`,
`adapters-minio`, `adapters-bullmq`) are not on npm yet; entries about them describe the
source in this repository.

### Security

- **SSRF:** the check that keeps Pith away from internal addresses could be bypassed, through
  browser redirects, WebSocket, WebRTC and DNS rebinding. Affects 0.1.0 to 0.1.2. See
  GHSA-25xg-jp6j-5c3g.
- **Resource limits:** requests, schemas and page sizes had no limits, so they could exhaust
  memory or block the process. Affects 0.1.0 to 0.1.2. See GHSA-xwqg-772r-9rj4.

### Added

- **`@use-pith/adapters-bullmq`** — a BullMQ/Redis-backed `JobQueue` adapter
  (`BullMqJobQueue` producer + `runWorkers` worker host), completing the
  CorePorts adapter set (pg / minio / bullmq). It reuses the same processor
  factories as the in-process engine. It is not on npm yet.
- `@use-pith/core`: `createEngine({ maxResponseBytes })` limits page size in both fetch
  tiers, counted after decompression. The default is 10 MiB; larger pages now fail with
  a clear error. At most 512 KiB of a `robots.txt` file is read, and
  `createRobotsResolver()` caches at most 500 origins (`maxCacheEntries`).
- `@use-pith/core`: the `JobQueue` port is now the real scrape / crawl-page /
  extract work seam — `ports.queue` routes all three job types with typed
  `addScrape` / `addCrawlPage` / `addExtract` and a batched, concurrency-aware
  crawl drain loop (`Promise.allSettled`). New public exports: `InProcessJobQueue`,
  `createScrapeProcessor` / `createExtractProcessor`, and the `createCrawlPageProcessor`
  processor. The in-process default stays behavior-identical to the prior inline path.
- `@use-pith/core`: crawl results over HTTP and MCP. `GET /v1/crawl/{id}/results` and the
  `get_crawl_results` tool return each page's URL, status and Markdown, 10 per call by
  default and 50 at most. Anyone who has a crawl id can read its results, so treat the id
  as a secret.
- `@use-pith/core`: `freshnessTier` now works on `POST /v1/scrape` and the MCP `scrape`
  tool. OpenAPI documented it, but it was ignored. Without it every call still fetches.
- `@use-pith/core/mcp`: `max_length` and `start_index` on `scrape` and `get_crawl_results`.
  The reply has `total_length` and `next_start_index`.
- `@use-pith/core/http`: optional token authentication through `createServer({ auth })`.
  It takes a shared token or a function that checks one, and covers every route except
  `/health`. The server stays open by default.
- `@use-pith/adapters-bullmq`: crawl-page jobs that fail for an infrastructure reason are
  tried 3 times with exponential backoff. Configure with `attempts` and `backoffMs`.
- `@use-pith/core`: crawls can also start from a site's sitemaps with `sitemap: true` (SDK,
  HTTP and MCP). It uses the sitemaps listed in robots.txt, or `/sitemap.xml`. It
  follows sitemap indexes at most 2 levels deep, on the same host only, also after
  redirects. Off by default.
- `@use-pith/core`: crawls retry a page that fails for a temporary reason (a timeout, a
  connection error, or a 429, 502, 503 or 504 response) up to 2 times, after about 1 s and
  2 s. Change it with `createEngine({ maxCrawlPageAttempts })`; 1 turns it off. The new
  `ScrapeAllTiersFailedError.retryable` tells SDK callers the same. Single scrapes are not
  retried.
- `@use-pith/core/http`: every error reply has a stable `code`, such as `fetch_failed` or
  `robots_disallowed`. OpenAPI lists them. `createServer({ onError })` receives the original
  error for logging.
- `@use-pith/core`, `@use-pith/adapters-pg`: robots.txt opt-outs can be recorded, as the
  docs already claimed. Pass `robotsOverrideLog` to `createEngine()`; `PgRobotsOverrideLog`
  writes to the new `robots_overrides` table, which `runMigrations()` creates. Nothing is
  recorded by default.
- `@use-pith/core`: `StaticFetchError` has `status` and `retryAfter` when the page answered
  with an error. `ScrapeAllTiersFailedError` has the error behind it as `cause`, and without a
  browser its `retryable` follows the static fetch alone.

### Changed

- `@use-pith/core/mcp`: at most 10 crawls run at once; the `crawl` tool refuses more with an
  error. Change it with `buildMcpServer({ maxConcurrentCrawls })`. HTTP and MCP servers on
  the same engine share one count.
- `@use-pith/core`: HTTP and MCP requests now have size limits: 100 patterns per crawl list,
  500 characters per pattern and 1,000 `{a,b}` alternatives per list; 50,000 characters of
  JSON for an extraction schema; 8,192 characters for a URL; 2,000 for a search query.
  Requests over a limit get a 400 reply. Error text is cut at 2,000 characters.
- `@use-pith/core`: compiling an extraction schema, and checking a result against it, stop
  after 1 second each. Schemas no longer share state, so an `$id` can be used again. Schemas
  or formats added to the exported `ajv` instance no longer apply to extraction.
- **Breaking (`@use-pith/core/handlers`):** pith now uses zod 4, so the exported request
  schemas are zod 4 schemas. If you extend them or combine them with your own schemas, move
  those to zod 4 as well (`npm install zod@^4.6.7`, then follow https://zod.dev/v4/changelog);
  zod 3 and zod 4 schemas cannot be mixed. If you only call the handlers, or use the SDK,
  HTTP server or MCP server, no code change is needed. Validation error messages follow zod
  4's wording and issue codes, so do not match on the old text.
- `@use-pith/core/mcp` no longer needs `zod-to-json-schema`; you can uninstall it.
- Raised minimum versions, so an install no longer accepts releases with known security
  advisories: `@use-pith/core` now needs `@modelcontextprotocol/sdk` 1.32.0 and, on fastify 5,
  `fastify` 5.12.6, if you use those optional peers. `@use-pith/adapters-bullmq` needs
  `bullmq` 6.7.1.
- `@use-pith/core`: crawl patterns now use minimatch 11. A path ending in `/`, such as
  `/blog/`, no longer matches a pattern ending in an optional group, such as `/blog/?(x)` or
  `/blog/*(x)`.
- The `release` workflow publishes `@use-pith/core` only, because the adapter packages are not
  on npm yet.
- `@use-pith/core`: the package now includes its LICENSE file.
- `@use-pith/core`: `CrawlHandle.wait()` no longer rejects because of a page. A page
  whose job fails is recorded as `failed` (with the reason in `lastError`) and the
  crawl continues, ending as `partial` or `failed`. It still rejects if the state
  store cannot be read or written.
- `@use-pith/core`: `createEngine()` now obeys `robots.txt` by default, as documented.
  Disallowed URLs throw `RobotsDisallowedError` (HTTP 403), or become failed pages in a
  crawl. The engine fetches `/robots.txt` once per origin per hour, and a missing or
  unreachable file allows everything. To opt out, set `ignoreRobotsTxt` (HTTP, MCP,
  crawl, extract) or `skipRobotsCheck` (`scrape`) per call, or pass your own
  `robotsResolver` to `createEngine()`.
- **Node.js 22.22.2+, 24.15+ or 26+ is now required** (`engines` said `>=18.18.0`).
  jsdom 30 needs these versions, and importing `@use-pith/core` on Node 18 or 20 crashes.
  The published 0.1.2 uses jsdom 24 and is not affected. CI now also tests Node 26 and
  the oldest supported release.
- `@use-pith/core/http`: at most 10 crawls started over HTTP run at once; more get a 429.
  Change the limit with `createServer({ maxConcurrentCrawls })`.
- `@use-pith/adapters-bullmq`: `storageState` is now encrypted in job data. Queueing an
  authenticated scrape or crawl requires the new `sessionCipher` option on
  `BullMqJobQueue` and `runWorkers`; without it the job is refused. Jobs that an earlier build
  queued still run on upgraded workers, but Redis keeps their unencrypted session until
  the job is removed. After upgrading the workers and then the producers, let the queues
  drain and call `queue.clean(0, 0, "completed")` and `queue.clean(0, 0, "failed")` on the
  BullMQ queues `pith-scrape` and `pith-crawl`.
- `@use-pith/core`: the user agent now links to the project's repository.
- **Breaking for MCP clients that read `structuredContent`** (`@use-pith/core/mcp`): parse
  the text content instead. The server sends each result once, as JSON text, and
  no tool declares an `outputSchema`. `callTool()` still returns both. MCP
  `scrape` no longer includes `text`, which repeats the Markdown. Markdown is cut at 50,000
  characters for `scrape` and 5,000 per page for `get_crawl_results` unless you set
  `max_length`.
- `@use-pith/core`: scrapes with a `storageState` no longer use the freshness cache, which is
  keyed by URL only. `InMemoryFreshnessCache` now holds 500 pages by default.
- `@use-pith/core`: crawls are gentler on sites. They honour `Crawl-delay` from robots.txt
  (up to 10 seconds) and request at most 4 pages of one host at a time per engine. Change
  the limit with `createEngine({ maxCrawlPagesPerHost })`. `ignoreRobotsTxt` also turns the
  delay off. The delay counts from the end of one page to the start of the next, so such a
  site gets one page at a time and its crawls are slower. Redirects, or a browser fetch
  after a static one, are part of the same page and are not spaced.
- `@use-pith/core`: HTTP and MCP errors from scrape, extract and search no longer repeat raw
  internal or backend messages. Use `code` over HTTP, and `onError` to log the details.
- `@use-pith/core/http`: a URL that robots.txt disallows now gives 403 instead of 502.
- `@use-pith/core`: the headless browser now launches on first use; calling
  `launchBrowser()` first is optional. Without a usable browser, a page with very little
  text returns its static result plus a `warnings` entry instead of throwing.
- `@use-pith/core`: **the `Engine` interface now requires `close()`.** Call
  `await engine.close()` when you are done, because an open headless browser keeps the
  Node process running. Custom `Engine` implementations and test doubles must add it.
- `@use-pith/core`: page, `robots.txt` and headless browser requests now share one
  egress path. The headless browser no longer uses the system proxy settings, so a host
  that can only reach the internet through a proxy cannot use the headless tier.

### Fixed

- `@use-pith/core`, `@use-pith/adapters-pg`: a page job that finishes after the crawl gave
  up on it no longer adds pages to the crawl or changes the page's outcome. Custom
  `CrawlStateStore` implementations should follow the updated notes on `markPageSuccess`,
  `markPageFailed` and `insertDiscoveredPages`.
- `@use-pith/core`: a crawl no longer stays `running` forever when a page is blocked
  by `robots.txt`, is too thin for the static tier with no browser available, or hits
  any other page-level error. Infrastructure errors are still rethrown by the
  crawl-page processor, so queues such as BullMQ can retry the job first.
  Child pages whose parent job's result was lost (for example a BullMQ worker killed
  mid-job) are now picked up again instead of leaving the crawl stuck.
- `@use-pith/core`: Markdown output now keeps HTML data tables as GFM pipe tables
  instead of one loose line per cell, and no longer drops `<header>` content
  inside `<article>`/`<main>` or blocks whose class merely contains "promotion".
- `@use-pith/core`: the page's main headline is no longer dropped. `markdown` now starts
  with it as a `#` heading, and `text` starts with it too, when it repeats the page title,
  the title is very short, or it sits outside the article element. Stored Markdown for such
  pages will differ on the next scrape. Structured extraction can now read and cite headlines.
- `@use-pith/core`: a model-reported confidence or citation support score that is not a
  number between 0 and 1 (such as `"high"` or `95`) now counts as 0, so the field is
  flagged. Previously such scores passed as certain.
- `@use-pith/adapters-pg`, `@use-pith/adapters-minio`: `runMigrations()` no longer fails
  when several processes start at the same time on a new database.

## [0.1.2] - 2026-07-27

### Changed

- Publishing switched to npm **Trusted Publishing** (keyless OIDC). The `release` workflow no longer uses a long-lived `NPM_TOKEN` secret — npm trusts the GitHub workflow via the trusted-publisher config on the package. Release runner moved to Node 24 (bundles npm ≥ 11.5.1, required for Trusted Publishing).

No code or public-API changes.

## [0.1.1] - 2026-07-27

### Changed

- Dropped the npm `downloads` badge from the README (shields.io renders "package not found or too new" for a freshly-published package; it adds nothing yet).
- CI matrix Node `20, 22` → `22, 24`; release workflow Node `20` → `22` — silences the GitHub Actions "Node.js 20 is deprecated" runner warning.

No code or public-API changes.

## [0.1.0] - 2026-07-27

First public release of `@use-pith/core` — the open-source web-for-agents engine
extracted from a production web-for-LLMs platform. Pith turns any URL into
clean, LLM-ready Markdown, with crawl, provider-agnostic structured extraction,
web search, and an MCP server — all with zero infrastructure and zero API keys
by default.

### Added

- **Engine core** (`createEngine`):
  - **Scrape**: URL → clean Markdown via two-tier fetch with automatic
    static→headless escalation; defense-in-depth content cleaning strips
    boilerplate _before_ running Readability.
  - **Crawl**: breadth/depth-bounded site traversal with URL deduplication and
    worker-death resume (crawls survive interruption and continue from where
    they left off).
  - **Structured extraction**: provider-agnostic (any OpenAI-compatible
    endpoint) schema-driven extraction returning per-field **confidence scores**
    and **verifiable citations** with source-span cross-checks.
  - **Web search**: pluggable search provider (Brave adapter included) feeding
    results back into scrape/extract.
- **Three consumption faces** over one engine:
  - **SDK** — `import { createEngine } from "@use-pith/core"`.
  - **HTTP** — `@use-pith/core/http`, a Fastify server exposing the OpenAPI-documented REST surface.
  - **MCP** — `@use-pith/core/mcp`, a Model Context Protocol server with 5 tools (scrape, crawl, extract, search, map).
- **Zero-infrastructure defaults** via a ports-and-adapters dependency-injection
  model: in-memory stores and an in-process queue work out of the box; Postgres,
  MinIO, BullMQ, and LLM/search providers are opt-in adapters. The package has
  no default API keys and no default billable endpoint — extraction/search throw
  `NotConfiguredError` until a provider is explicitly configured.
- **Opt-in freshness cache**: a stale-while-revalidate layer for fetched content,
  disabled by default.
- **Opt-in MCP cost overlay**: request/cost accounting hook for the MCP surface,
  disabled by default.
- **Test-first quality gate** (Vitest workspace):
  - Five projects: `unit`, `smoke`, `integration-nock`, `integration-real`, and
    `accuracy`.
  - The first four run **key-free** with no containers or API keys; the smoke
    project doubles as the "no infrastructure on import" gate.
  - A **20-fixture extraction accuracy benchmark** (`accuracy`) runs nightly and
    is gated behind provider keys — it never blocks a code change.
- **Hardening defaults**: an SSRF guard running on every fetch tier (including
  headless redirects and sub-resources) and `robots.txt` compliance on by
  default (spec-compliant, failing open only when unreachable).
- Repository scaffolding: Apache-2.0 license, Node `>=18.18.0` engine
  requirement, ESLint + Prettier + tsup build, and the CI/gitleaks/release
  workflows under `.github/`.

[Unreleased]: https://github.com/hedypamungkas/pith/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/hedypamungkas/pith/compare/v0.1.2...v0.2.0
[0.1.2]: https://github.com/hedypamungkas/pith/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/hedypamungkas/pith/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/hedypamungkas/pith/releases/tag/v0.1.0
