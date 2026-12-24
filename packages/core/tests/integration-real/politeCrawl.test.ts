import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEngine, createRobotsResolver } from "../../src/index.js";
import { fetchBounded } from "../../src/crawl/boundedFetch.js";

const guard = vi.hoisted(() => ({ assertPublicHost: vi.fn() }));
vi.mock("../../src/fetch/ssrfGuard.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/fetch/ssrfGuard.js")>()),
  assertPublicHost: guard.assertPublicHost,
}));

let server: Server | undefined;
afterEach(async () => {
  guard.assertPublicHost.mockReset();
  server?.closeAllConnections();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});
async function serve(listener: RequestListener): Promise<string> {
  server = createServer(listener);
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("Crawl-delay", () => {
  /** A 3-page site that records when each page was requested. */
  async function site(robots: { body: string }) {
    const hits: number[] = [];
    const url = await serve((req, res) => {
      if (req.url === "/robots.txt") return void res.end(robots.body);
      hits.push(Date.now());
      res.writeHead(200, { "content-type": "text/html" });
      const links = req.url === "/" ? '<a href="/a">a</a><a href="/b">b</a>' : "";
      res.end(`<main><p>${"word ".repeat(80)}</p>${links}</main>`);
    });
    return { url, hits };
  }
  const gaps = (hits: number[]) => hits.slice(1).map((t, i) => t - hits[i]!);

  it("spaces out page requests, and ignoreRobotsTxt turns that off", async () => {
    const robots = { body: "User-agent: *\nCrawl-delay: 0.3\n" };
    const { url, hits } = await site(robots);
    const engine = createEngine();
    const status = await (await engine.crawl(`${url}/`, { maxDepth: 1 })).wait();
    expect(status).toMatchObject({ status: "complete", pagesSucceeded: 3 });
    for (const gap of gaps(hits)) expect(gap).toBeGreaterThanOrEqual(250);

    // With this delay, 3 pages would take at least 10 seconds.
    robots.body = "User-agent: *\nCrawl-delay: 5\n";
    hits.length = 0;
    const start = Date.now();
    await (await createEngine().crawl(`${url}/`, { maxDepth: 1, ignoreRobotsTxt: true })).wait();
    expect(hits).toHaveLength(3);
    expect(Date.now() - start).toBeLessThan(5000);
  });

  it("prefers the group for Pith, caps long delays and survives odd input", async () => {
    const robots: Record<string, string> = {};
    const url = await serve((_req, res) => void res.end(robots.body));
    const delay = async (body: string) => {
      robots.body = body;
      return createRobotsResolver().crawlDelayMs(url); // a new instance has an empty cache
    };
    expect(await delay("User-agent: *\nCrawl-delay: 5\n\nUser-agent: pith-bot\nCrawl-delay: 2")).toBe(2000);
    expect(await delay("User-agent: *\nCrawl-delay: 86400")).toBe(10_000);
    expect(await delay("User-agent: *\nCrawl-delay: -5")).toBe(0);
    expect(await delay("User-agent: *\nCrawl-delay: soon")).toBe(0);
    expect(await delay("")).toBe(0);
    expect(await createRobotsResolver().crawlDelayMs("not a url")).toBe(0);
  });
});

describe("robots.txt requests", () => {
  it("fetches the file once for rules, delay and sitemaps, even at the same time", async () => {
    let requests = 0;
    const url = await serve((_req, res) => {
      requests++;
      res.end("User-agent: *\nDisallow: /no\nCrawl-delay: 1\nSitemap: https://x.test/s.xml");
    });
    const robots = createRobotsResolver();
    expect(
      await Promise.all([robots.isAllowed(`${url}/no`), robots.crawlDelayMs(url), robots.sitemaps(url)]),
    ).toEqual([false, 1000, ["https://x.test/s.xml"]]);
    expect(requests).toBe(1);
  });
});

describe("fetchBounded", () => {
  it("stops reading at the limit, even when the body never ends", async () => {
    const url = await serve((_req, res) => {
      const timer = setInterval(() => res.write("x".repeat(1000)), 1);
      res.on("close", () => clearInterval(timer));
    });
    expect((await fetchBounded(url, 2500))?.body.length).toBe(2500);
  });

  it("checks every redirect hop with the SSRF guard", async () => {
    const seen: string[] = [];
    const url = await serve((req, res) => {
      seen.push(req.url!);
      res.writeHead(302, { location: "http://127.0.0.2/secret" }).end();
    });
    guard.assertPublicHost.mockImplementation(async (host: string) => {
      if (host === "127.0.0.2") throw new Error("blocked");
    });
    expect(await fetchBounded(`${url}/start`, 100)).toBeNull();
    expect(guard.assertPublicHost.mock.calls.map(([h]) => h)).toEqual(["127.0.0.1", "127.0.0.2"]);
    expect(seen).toEqual(["/start"]);
  });

  it("returns null for errors, redirect loops and other schemes", async () => {
    const url = await serve((req, res) => {
      if (req.url === "/loop") return void res.writeHead(302, { location: "/loop" }).end();
      res.writeHead(500).end();
    });
    expect(await fetchBounded(`${url}/500`, 100)).toBeNull();
    expect(await fetchBounded(`${url}/loop`, 100)).toBeNull();
    expect(await fetchBounded("file:///etc/hosts", 100)).toBeNull();
  });
});
