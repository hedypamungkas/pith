import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createEngine, type CrawlOptions } from "../../src/index.js";
import { collectSitemapUrls, sitemapLocations } from "../../src/crawl/sitemap.js";

const guard = vi.hoisted(() => ({ assertPublicHost: vi.fn(async (_host: string) => {}) }));
vi.mock("../../src/fetch/ssrfGuard.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/fetch/ssrfGuard.js")>()),
  assertPublicHost: guard.assertPublicHost,
}));

const urlset = (...urls: string[]) =>
  `<?xml version="1.0"?><urlset>${urls.map((u) => `<url><loc>${u}</loc></url>`).join("")}</urlset>`;
const index = (...urls: string[]) =>
  `<sitemapindex>${urls.map((u) => `<sitemap><loc>${u}</loc></sitemap>`).join("")}</sitemapindex>`;

/** Support files by path. Every other path is an HTML page without links. */
let files: Record<string, string | Buffer> = {};
let requested: string[] = [];
/** Redirects by path. */
let moved: Record<string, string> = {};
let server: Server;
let site: string;

beforeAll(async () => {
  server = createServer((req, res) => {
    requested.push(req.url!);
    const location = moved[req.url!];
    if (location) return void res.writeHead(302, { location }).end();
    const file = files[req.url!];
    if (file !== undefined) return void res.end(file);
    if (/\.(txt|xml|gz)$/.test(req.url!)) return void res.writeHead(404).end();
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<main><p>${"word ".repeat(80)}</p></main>`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  site = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});
beforeEach(() => {
  files = {};
  requested = [];
  moved = {};
  guard.assertPublicHost.mockReset();
  guard.assertPublicHost.mockResolvedValue(undefined);
});

async function crawl(options: CrawlOptions = {}) {
  const engine = createEngine();
  const handle = await engine.crawl(`${site}/`, { sitemap: true, ...options });
  const status = await handle.wait();
  const pages = await engine.ports.crawlStateStore.listPages(handle.crawlId);
  return { status, pages, paths: pages.map((p) => p.url.slice(site.length)) };
}

describe("crawl with sitemap: true", () => {
  it("crawls unlinked pages from /sitemap.xml, within the crawl's bounds and robots.txt", async () => {
    files["/robots.txt"] = "User-agent: *\nDisallow: /private\n";
    files["/sitemap.xml"] = urlset(
      `${site}/`, // the root itself is not repeated
      `${site}/a?x=1&amp;y=2`,
      `${site}/a?x=1&amp;y=2#part`,
      `${site}/skip/b`,
      `${site}/private/c`,
      "https://other.test/d",
      "javascript:alert(1)",
      "/relative",
    );
    const { status, pages, paths } = await crawl({ excludePatterns: ["/skip/**"] });
    expect(paths).toEqual(["/", "/a?x=1&y=2", "/private/c"]);
    expect(pages[2]).toMatchObject({ status: "failed", depth: 1 });
    expect(status).toMatchObject({ status: "partial", pagesSucceeded: 2, pagesPending: 0 });
  });

  it("follows robots.txt sitemaps, indexes and gzip instead of /sitemap.xml", async () => {
    files["/robots.txt"] = `Sitemap: ${site}/index.xml\n`;
    files["/index.xml"] = index(`${site}/one.xml`, `${site}/two.xml.gz`, `${site}/index.xml`);
    files["/one.xml"] = urlset(`<![CDATA[${site}/1]]>`);
    files["/two.xml.gz"] = gzipSync(urlset(`${site}/2`));
    const { paths } = await crawl();
    expect(paths).toEqual(["/", "/1", "/2"]);
    expect(requested).not.toContain("/sitemap.xml");
    expect(requested.filter((p) => p === "/index.xml")).toHaveLength(1);
  });

  it("stays within maxPages, and does nothing at depth 0 or by default", async () => {
    files["/sitemap.xml"] = urlset(...Array.from({ length: 20 }, (_, i) => `${site}/${i}`));
    expect((await crawl({ maxPages: 5 })).status).toMatchObject({
      status: "complete",
      pagesTotal: 5,
    });
    requested = [];
    expect((await crawl({ maxDepth: 0 })).paths).toEqual(["/"]);
    expect((await crawl({ sitemap: false })).paths).toEqual(["/"]);
    expect(requested).not.toContain("/sitemap.xml");
  });

  it("still finishes when the sitemap is missing or broken", async () => {
    expect((await crawl()).status.status).toBe("complete");
    files["/sitemap.xml"] = Buffer.from([0x1f, 0x8b, 1, 2, 3]);
    expect((await crawl()).status.status).toBe("complete");
  });

  it("does not request a listed sitemap that the SSRF guard blocks", async () => {
    files["/robots.txt"] = `Sitemap: ${site.replace("127.0.0.1", "localhost")}/inner.xml\n`;
    guard.assertPublicHost.mockImplementation(async (host: string) => {
      if (host === "localhost") throw new Error("blocked");
    });
    expect((await crawl()).paths).toEqual(["/"]);
    expect(requested).not.toContain("/inner.xml");
  });
});

describe("sitemap limits", () => {
  const collect = (...sitemaps: string[]) => collectSitemapUrls(sitemaps, 100, (u) => u);

  it("reads at most 10 files", async () => {
    files["/index.xml"] = index(...Array.from({ length: 30 }, (_, i) => `${site}/${i}.xml`));
    expect(await collect(`${site}/index.xml`)).toEqual([]);
    expect(requested).toHaveLength(10);
  });

  it("follows indexes at most 2 levels deep", async () => {
    files["/0.xml"] = index(`${site}/1.xml`);
    files["/1.xml"] = index(`${site}/2.xml`, `${site}/2-index.xml`);
    files["/2.xml"] = urlset("https://x.test/deep");
    files["/2-index.xml"] = index(`${site}/3.xml`);
    files["/3.xml"] = urlset("https://x.test/too-deep");
    expect(await collect(`${site}/0.xml`)).toEqual(["https://x.test/deep"]);
    expect(requested).not.toContain("/3.xml");
  });

  it("accepts a listed sitemap on another host, but nested ones only on their index's host", async () => {
    const other = site.replace("127.0.0.1", "localhost");
    files["/robots.txt"] = `Sitemap: ${other}/listed.xml\n`;
    files["/listed.xml"] = index(`${other}/same-host.xml`, `${site}/other-host.xml`, "/relative.xml");
    files["/same-host.xml"] = urlset(`${site}/found`);
    files["/other-host.xml"] = urlset(`${site}/not-found`);
    expect((await crawl()).paths).toEqual(["/", "/found"]);
    expect(requested).not.toContain("/other-host.xml");
  });

  it("applies the same-host rule to nested sitemaps that redirect", async () => {
    const other = site.replace("127.0.0.1", "localhost");
    files["/index.xml"] = index(`${site}/away.xml`, `${site}/near.xml`);
    moved["/away.xml"] = `${other}/elsewhere.xml`;
    moved["/near.xml"] = "/nested.xml";
    files["/elsewhere.xml"] = urlset("https://x.test/away");
    files["/nested.xml"] = urlset("https://x.test/near");
    expect(await collect(`${site}/index.xml`)).toEqual(["https://x.test/near"]);
    expect(requested).not.toContain("/elsewhere.xml"); // not even requested
  });

  it("takes the host of an index that moved from where it was found", async () => {
    const other = site.replace("127.0.0.1", "localhost");
    moved["/index.xml"] = `${other}/moved-index.xml`;
    files["/moved-index.xml"] = index(`${other}/a.xml`, `${site}/b.xml`);
    files["/a.xml"] = urlset("https://x.test/a");
    files["/b.xml"] = urlset("https://x.test/b");
    expect(await collect(`${site}/index.xml`)).toEqual(["https://x.test/a"]);
  });

  it("stops unpacking a compressed file at 5 MiB", async () => {
    const filler = Buffer.alloc(6 * 1024 * 1024, " ");
    files["/big.xml"] = gzipSync(
      Buffer.concat([Buffer.from(urlset("https://x.test/1")), filler, Buffer.from(urlset("https://x.test/2"))]),
    );
    expect(await collectSitemapUrls([`${site}/big.xml`], 100, (u) => u)).toEqual([
      "https://x.test/1",
    ]);
  });

  it("scans hostile input in linear time", () => {
    const start = Date.now();
    expect([...sitemapLocations("<loc>".repeat(1_000_000))]).toEqual([]);
    expect(Date.now() - start).toBeLessThan(1000);
  });
});
