import { createSocket } from "node:dgram";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// The SSRF guard is REAL here. Only the network around it is simulated:
//  - DNS: the guard sees `public.test` / `rebind.test` / `localhost` as public.
//  - Transport: dialling that public address lands on the "public" server on ::1.
//    The "internal" server is on 127.0.0.1, on the same port.
//  - Chromium's own resolver answers differently: `rebind.test` is 127.0.0.1. A
//    browser that connects by itself, not through the proxy, reaches "internal".
const net = vi.hoisted(() => ({ PUBLIC_IP: "93.184.216.34", dialled: [] as string[] }));

vi.mock("node:dns", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns")>();
  const lookup = vi.fn(async (hostname: string) => {
    if (["public.test", "rebind.test", "localhost"].includes(hostname)) {
      return [{ address: net.PUBLIC_IP, family: 4 }];
    }
    if (hostname === "private.test") return [{ address: "10.0.0.5", family: 4 }];
    return actual.promises.lookup(hostname, { all: true });
  });
  return { ...actual, promises: { ...actual.promises, lookup } };
});

vi.mock("../../src/fetch/pinnedEgress.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/fetch/pinnedEgress.js")>();
  return {
    ...actual,
    createPinnedLookup: (addresses: Array<{ address: string; family: number }>) => {
      net.dialled.push(...addresses.map((a) => a.address));
      return actual.createPinnedLookup(
        addresses.map((a) =>
          a.address === net.PUBLIC_IP ? { address: "::1", family: 6 } : a,
        ),
      );
    },
  };
});

vi.mock("playwright", async (importOriginal) => {
  const actual = await importOriginal<typeof import("playwright")>();
  const launch: typeof actual.chromium.launch = (options = {}) =>
    actual.chromium.launch({
      ...options,
      args: [...(options.args ?? []), "--host-resolver-rules=MAP public.test [::1],MAP rebind.test 127.0.0.1"],
    });
  return { ...actual, chromium: { launch } };
});

import { createRobotsHints } from "../../src/crawl/robotsHints.js";
import { collectSitemapUrls } from "../../src/crawl/sitemap.js";
import { closeBrowser, fetchHeadless, launchBrowser } from "../../src/fetch/headlessFetcher.js";
import { createRobotsResolver } from "../../src/fetch/robotsGuard.js";
import { fetchStatic } from "../../src/fetch/staticFetcher.js";
import { ScrapeAllTiersFailedError, scrapeUrlCore } from "../../src/scrape/scrapeUrlCore.js";

const SECRET = "INTERNAL-ONLY-MARKER";
const ARTICLE = `<main><article><h1>Public</h1><p>${"Real public text. ".repeat(30)}</p></article></main>`;

function listen(server: Server, host: string, port = 0): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve((server.address() as AddressInfo).port));
  });
}

describe("SSRF guard at connection time (real guard, real Chromium)", () => {
  const internalHits: string[] = [];
  let robotsRedirect = "";
  let internal: Server;
  let pub: Server;
  let internalUrl: string;
  let publicPort: number;
  let publicUrl: string;

  beforeAll(async () => {
    internal = createServer((req, res) => {
      internalHits.push(req.url ?? "");
      res.writeHead(200, { "Content-Type": "text/html", "Access-Control-Allow-Origin": "*" });
      res.end(`<main><p>${SECRET} ${"x ".repeat(200)}</p></main>`);
    });
    internal.on("upgrade", (req: IncomingMessage, socket) => {
      internalHits.push(`ws:${req.url}`);
      socket.destroy();
    });
    internalUrl = `http://127.0.0.1:${await listen(internal, "127.0.0.1")}`;

    const page = (script: string): string =>
      `${ARTICLE}<div id="out"></div><script>${script}</script>`;
    pub = createServer((req, res) => {
      const html = (body: string): void => {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(body);
      };
      const redirect = (location: string): void => {
        res.writeHead(302, { Location: location });
        res.end();
      };
      switch (req.url) {
        case "/robots.txt":
          return redirect(robotsRedirect);
        case "/robots-rules":
          res.writeHead(200, { "Content-Type": "text/plain" });
          return void res.end("User-agent: *\nDisallow: /secret\nCrawl-delay: 2\n");
        case "/sitemap.xml":
          return html(`<urlset><loc>${publicUrl}/listed</loc></urlset>`);
        case "/sitemap-moved.xml":
          return redirect("/sitemap.xml");
        case "/sitemap-internal.xml":
          return redirect(`${internalUrl}/sitemap.xml`);
        case "/sitemap-index.xml":
          return html(
            `<sitemapindex><loc>${publicUrl}/sitemap-internal.xml</loc><loc>${publicUrl}/sitemap-moved.xml</loc></sitemapindex>`,
          );
        case "/redirect-internal":
          return redirect(`${internalUrl}/nav`);
        case "/redirect-chain":
          return redirect("/redirect-internal");
        case "/redirect-private-name":
          return redirect("http://private.test/");
        case "/redirect-ok":
          return redirect("/redirect-ok-2");
        case "/redirect-ok-2":
          return redirect(`http://public.test:${publicPort}/article`);
        case "/sub-redirect":
          return redirect(`${internalUrl}/sub`);
        case "/subresource":
          return html(
            page(
              `fetch('/sub-redirect').then(r => r.text()).then(t => { document.getElementById('out').textContent = t })`,
            ),
          );
        case "/image":
          return html(`${ARTICLE}<img src="/sub-redirect">`);
        case "/popup":
          return html(page(`window.open('/redirect-internal')`));
        case "/iframe":
          return html(`${ARTICLE}<iframe src="/redirect-internal"></iframe>`);
        case "/websocket":
          return html(page(`new WebSocket('${internalUrl.replace("http", "ws")}/socket')`));
        case "/gzip":
          res.writeHead(200, { "Content-Type": "text/html", "Content-Encoding": "gzip" });
          return void res.end(gzipSync(ARTICLE));
        case "/subresource-ok":
          return html(
            page(
              `fetch('/redirect-ok').then(r => r.text()).then(() => { document.getElementById('out').textContent = 'SUB-OK' })`,
            ),
          );
        default:
          return html(ARTICLE);
      }
    });
    publicPort = await listen(pub, "::1", Number(new URL(internalUrl).port));
    publicUrl = `http://public.test:${publicPort}`;
    await launchBrowser();
  }, 60_000);

  afterAll(async () => {
    await closeBrowser();
    await new Promise((r) => internal.close(r));
    await new Promise((r) => pub.close(r));
  });

  beforeEach(() => {
    internalHits.length = 0;
    net.dialled.length = 0;
  });

  describe("headless tier", () => {
    it.each(["/redirect-internal", "/redirect-chain"])(
      "never connects to an internal address through %s",
      async (path) => {
        const html = await fetchHeadless(publicUrl + path).then((r) => r.html, () => "");
        expect(html).not.toContain(SECRET);
        expect(internalHits).toEqual([]);
      },
    );

    it("rejects a redirect to a name that resolves to a private address", async () => {
      await expect(fetchHeadless(`${publicUrl}/redirect-private-name`)).rejects.toThrow();
      expect(net.dialled).not.toContain("10.0.0.5");
    });

    it.each(["/subresource", "/image", "/iframe", "/popup", "/websocket"])(
      "never connects to an internal address from %s",
      async (path) => {
        const { html } = await fetchHeadless(publicUrl + path);
        expect(html).toContain("Real public text");
        expect(html).not.toContain(SECRET);
        expect(internalHits).toEqual([]);
      },
    );

    it("does not send WebRTC traffic around the proxy", async () => {
      const udp = createSocket("udp4");
      let packets = 0;
      udp.on("message", () => packets++);
      await new Promise<void>((r) => udp.bind(0, "127.0.0.1", r));
      const script = `const pc = new RTCPeerConnection({iceServers:[{urls:'stun:127.0.0.1:${udp.address().port}'}]});
        pc.createDataChannel('x'); pc.createOffer().then(o => pc.setLocalDescription(o));`;
      const server = createServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`${ARTICLE}<script>${script}</script>`);
      });
      const port = await listen(server, "::1");
      try {
        await fetchHeadless(`http://public.test:${port}/`);
        await new Promise((r) => setTimeout(r, 500));
        expect(packets).toBe(0);
      } finally {
        udp.close();
        await new Promise((r) => server.close(r));
      }
    });

    it("connects to the address it validated, not to a second DNS answer", async () => {
      const { html } = await fetchHeadless(`http://rebind.test:${publicPort}/article`);
      expect(html).toContain("Real public text");
      expect(html).not.toContain(SECRET);
      expect(internalHits).toEqual([]);
    });

    it("still follows legitimate redirects", async () => {
      const result = await fetchHeadless(`${publicUrl}/redirect-ok`);
      expect(result.finalUrl).toBe(`${publicUrl}/article`);
      expect(result.html).toContain("Real public text");
    });

    it("still loads legitimate redirected subresources", async () => {
      const result = await fetchHeadless(`${publicUrl}/subresource-ok`);
      expect(result.html).toContain("SUB-OK");
    });
  });

  describe("static tier", () => {
    it("blocks a redirect to an internal address", async () => {
      await expect(fetchStatic(`${publicUrl}/redirect-internal`)).rejects.toThrow(
        /non-public address/,
      );
      expect(internalHits).toEqual([]);
    });

    it("connects to the address it validated, not to a second DNS answer", async () => {
      await fetchStatic(`http://localhost:${publicPort}/article`);
      expect(net.dialled).toEqual([net.PUBLIC_IP]);
    });

    it("still follows legitimate redirects", async () => {
      const result = await fetchStatic(`${publicUrl}/redirect-ok`);
      expect(result.finalUrl).toBe(`${publicUrl}/article`);
      expect(result.html).toContain("Real public text");
    });

    it("decodes a compressed response", async () => {
      expect((await fetchStatic(`${publicUrl}/gzip`)).html).toContain("Real public text");
    });
  });

  describe("robots.txt", () => {
    it("never follows a redirect to an internal address", async () => {
      robotsRedirect = `${internalUrl}/robots`;
      expect(await createRobotsResolver().isAllowed(`${publicUrl}/secret`)).toBe(true);
      expect(net.dialled).toEqual([net.PUBLIC_IP]);
      expect(internalHits).toEqual([]);
    });

    it("connects to the address it validated, not to a second DNS answer", async () => {
      robotsRedirect = "/robots-rules";
      const robots = createRobotsResolver();
      expect(await robots.isAllowed(`http://localhost:${publicPort}/secret`)).toBe(false);
      expect(net.dialled).toEqual([net.PUBLIC_IP, net.PUBLIC_IP]);
    });

    it("still follows legitimate redirects", async () => {
      robotsRedirect = `http://public.test:${publicPort}/robots-rules`;
      const robots = createRobotsResolver();
      expect(await robots.isAllowed(`${publicUrl}/secret`)).toBe(false);
      expect(await robots.isAllowed(`${publicUrl}/article`)).toBe(true);
    });
  });

  describe("crawl support files", () => {
    const crawlDelay = (origin: string) => createRobotsHints().crawlDelayMs(`${origin}/`);
    const sitemapPages = (path: string, origin = publicUrl) =>
      collectSitemapUrls([origin + path], 10, (url) => url);

    it("Crawl-delay: never follows a redirect to an internal address", async () => {
      robotsRedirect = `${internalUrl}/robots`;
      expect(await crawlDelay(publicUrl)).toBe(0);
      expect(net.dialled).toEqual([net.PUBLIC_IP]);
      expect(internalHits).toEqual([]);
    });

    it("Crawl-delay: connects to the address it validated, not to a second DNS answer", async () => {
      robotsRedirect = "/robots-rules";
      expect(await crawlDelay(`http://localhost:${publicPort}`)).toBe(2000);
      expect(net.dialled).toEqual([net.PUBLIC_IP, net.PUBLIC_IP]);
    });

    it("sitemap: never follows a redirect to an internal address", async () => {
      expect(await sitemapPages("/sitemap-internal.xml")).toEqual([]);
      expect(net.dialled).toEqual([net.PUBLIC_IP]);
      expect(internalHits).toEqual([]);
    });

    it("nested sitemap: blocks the internal redirect and reads the others", async () => {
      expect(await sitemapPages("/sitemap-index.xml")).toEqual([`${publicUrl}/listed`]);
      expect(internalHits).toEqual([]);
    });

    it("sitemap: connects to the address it validated, not to a second DNS answer", async () => {
      expect(await sitemapPages("/sitemap.xml", `http://localhost:${publicPort}`)).toEqual([
        `${publicUrl}/listed`,
      ]);
      expect(net.dialled).toEqual([net.PUBLIC_IP]);
    });
  });

  it("a redirect blocked on the static tier is not retried around the guard", async () => {
    await expect(scrapeUrlCore(`${publicUrl}/redirect-internal`)).rejects.toThrow();
    expect(internalHits).toEqual([]);
  });

  describe("retryable", () => {
    const session = { storageState: { cookies: [], origins: [] } }; // headless tier only
    const retryable = (url: string, options = {}) =>
      scrapeUrlCore(url, options).then(
        () => "no error",
        (err: unknown) => (err instanceof ScrapeAllTiersFailedError ? err.retryable : err),
      );

    it("is false for a blocked destination on either tier", async () => {
      for (const path of ["/redirect-internal", "/redirect-private-name"]) {
        expect(await retryable(publicUrl + path), path).toBe(false);
        expect(await retryable(publicUrl + path, session), `${path}, headless`).toBe(false);
      }
    }, 30_000);

    it("is true for a refused connection on either tier, over HTTP and HTTPS", async () => {
      const closed = createServer();
      const port = await listen(closed, "::1");
      await new Promise((r) => closed.close(r));
      for (const scheme of ["http", "https"]) {
        const url = `${scheme}://public.test:${port}/`;
        expect(await retryable(url), scheme).toBe(true);
        expect(await retryable(url, session), `${scheme}, headless`).toBe(true);
      }
    }, 30_000);
  });
});
