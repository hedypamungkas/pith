import { createServer, type Server, type ServerResponse } from "node:http";
import { createServer as createTcpServer, type AddressInfo, type Server as TcpServer } from "node:net";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/fetch/ssrfGuard.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/fetch/ssrfGuard.js")>();
  return { ...actual, assertPublicHost: vi.fn().mockResolvedValue(undefined) };
});

import { createEngine, ResponseTooLargeError } from "../../src/index.js";
import { closeBrowser, fetchHeadless } from "../../src/fetch/headlessFetcher.js";
import { createRobotsResolver } from "../../src/fetch/robotsGuard.js";
import { fetchStatic } from "../../src/fetch/staticFetcher.js";

const LIMIT = 100_000;
const TIMEOUT = 15_000;
const page = (size: number): string => {
  const [head, tail] = ["<html><head></head><body><p>", "</p></body></html>"];
  return head + "x".repeat(size - head.length - tail.length) + tail;
};
const HTML = { "Content-Type": "text/html" };

describe("response size limit", () => {
  let server: Server;
  let raw: TcpServer;
  let base: string;
  let rawUrl: string;
  let requests = 0;
  let endlessBytes = 0;

  function endless(res: ServerResponse): void {
    const chunk = "y".repeat(16_384);
    const write = (): void => {
      if (res.destroyed) return;
      endlessBytes += chunk.length;
      if (res.write(chunk)) setTimeout(write, 1);
      else res.once("drain", write);
    };
    write();
  }

  beforeAll(async () => {
    server = createServer((req, res) => {
      requests++;
      const send = (body: string | Buffer, headers: Record<string, string | number> = {}) => {
        res.writeHead(200, { ...HTML, ...headers });
        res.end(body);
      };
      switch (req.url) {
        case "/robots.txt":
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.write("User-agent: *\nDisallow: /secret\n#");
          return endless(res);
        case "/exact":
          return send(page(LIMIT));
        case "/declared":
          return send(page(LIMIT + 1), { "Content-Length": LIMIT + 1 });
        case "/endless":
          res.writeHead(200, HTML); // chunked: no Content-Length
          return endless(res);
        case "/gzip-bomb": {
          const body = gzipSync(page(LIMIT * 50));
          return send(body, { "Content-Encoding": "gzip", "Content-Length": body.length });
        }
        case "/br-bomb":
          return send(brotliCompressSync(page(LIMIT * 50)), { "Content-Encoding": "br" });
        case "/gzip-ok":
          return send(gzipSync(page(LIMIT)), { "Content-Encoding": "gzip" });
        case "/multibyte":
          return send(`<p>${"é".repeat(LIMIT / 2)}</p>`);
        case "/grows":
          return send(
            `<body><script>
              Object.defineProperty(Element.prototype, 'outerHTML', { get: () => 'small' });
              document.body.append('z'.repeat(${LIMIT * 2}));
            </script></body>`,
          );
        default:
          res.writeHead(404).end();
      }
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    // Node's http server refuses to lie about Content-Length, so write it by hand.
    raw = createTcpServer((socket) => {
      socket.on("error", () => {});
      socket.once("data", () => {
        const body = page(LIMIT * 3);
        socket.end(
          `HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 50\r\nConnection: close\r\n\r\n${body}`,
        );
      });
    });
    await new Promise<void>((r) => raw.listen(0, "127.0.0.1", r));
    rawUrl = `http://127.0.0.1:${(raw.address() as AddressInfo).port}/`;
  });

  afterAll(async () => {
    await closeBrowser();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await new Promise((r) => raw.close(r));
  });

  beforeEach(() => {
    requests = 0;
    endlessBytes = 0;
  });

  const tiers = [
    ["static", (url: string) => fetchStatic(url, TIMEOUT, LIMIT)],
    ["headless", (url: string) => fetchHeadless(url, TIMEOUT, undefined, LIMIT)],
  ] as const;

  describe.each(tiers)("%s tier", (_name, fetchPage) => {
    it("accepts a page exactly at the limit", async () => {
      expect((await fetchPage(`${base}/exact`)).html).toHaveLength(LIMIT);
    }, 30_000);

    it("accepts a compressed page whose decoded size is within the limit", async () => {
      expect((await fetchPage(`${base}/gzip-ok`)).html).toHaveLength(LIMIT);
    }, 30_000);

    it.each(["/declared", "/gzip-bomb", "/br-bomb", "/multibyte"])(
      "rejects %s",
      async (path) => {
        const failed = fetchPage(base + path);
        await expect(failed).rejects.toBeInstanceOf(ResponseTooLargeError);
        await expect(failed).rejects.toThrow(/exceeds the 100000-byte limit/);
      },
      30_000,
    );

    it("stops an endless response with no Content-Length early", async () => {
      const started = Date.now();
      await expect(fetchPage(`${base}/endless`)).rejects.toBeInstanceOf(ResponseTooLargeError);
      expect(Date.now() - started).toBeLessThan(TIMEOUT - 2_000);
      const sent = endlessBytes;
      await new Promise((r) => setTimeout(r, 300));
      expect(endlessBytes - sent).toBeLessThan(LIMIT); // the connection was dropped
    }, 30_000);

    it("never reads past a Content-Length that understates the body", async () => {
      const html = await fetchPage(rawUrl).then(
        (r) => r.html,
        () => "",
      );
      expect(html.length).toBeLessThan(200);
    }, 30_000);
  });

  it("robots.txt: keeps the rules read before the limit of an endless file", async () => {
    const robots = createRobotsResolver();
    expect(await robots.isAllowed(`${base}/secret`)).toBe(false);
    expect(await robots.isAllowed(`${base}/open`)).toBe(true);
    expect(endlessBytes).toBeLessThan(8 * 1024 * 1024);
  });

  it("headless: rejects a small page whose scripts grow the DOM past the limit", async () => {
    await expect(
      fetchHeadless(`${base}/grows`, TIMEOUT, undefined, LIMIT),
    ).rejects.toBeInstanceOf(ResponseTooLargeError);
  }, 30_000);

  it("createEngine applies maxResponseBytes, and does not retry a too-large page", async () => {
    const engine = createEngine({
      maxResponseBytes: LIMIT,
      robotsResolver: { isAllowed: () => true },
    });
    await expect(engine.scrape(`${base}/declared`)).rejects.toThrow(/maxResponseBytes/);
    expect(requests).toBe(1);
    const status = await (await engine.crawl(`${base}/declared`)).wait();
    expect(status).toMatchObject({ status: "failed", pagesFailed: 1 });
  });

  it.each([0, -1, Number.NaN])("rejects the invalid limit %s", (maxResponseBytes) => {
    expect(() => createEngine({ maxResponseBytes })).toThrow(RangeError);
  });
});
