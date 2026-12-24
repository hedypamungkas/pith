import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { JS_RENDERED_TEXT, startJsRenderTestServer, type TestServerHandle } from "../helpers/testServer.js";

vi.mock("../../src/fetch/ssrfGuard.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/fetch/ssrfGuard.js")>();
  return { ...actual, assertPublicHost: vi.fn().mockResolvedValue(undefined) };
});

const launches = vi.hoisted(() => ({ count: 0, fail: false }));
vi.mock("playwright", async (importOriginal) => {
  const actual = await importOriginal<typeof import("playwright")>();
  const launch: typeof actual.chromium.launch = (options) => {
    launches.count++;
    if (launches.fail) return Promise.reject(new Error("Executable doesn't exist\nmore detail"));
    return actual.chromium.launch(options);
  };
  return { ...actual, chromium: { launch } };
});

import { createEngine, ScrapeAllTiersFailedError } from "../../src/index.js";
import { handleScrapeRequest } from "../../src/handlers/index.js";

describe("headless browser lifecycle", () => {
  const engine = createEngine();
  let js: TestServerHandle;
  let thin: Server;
  let thinUrl: string;

  beforeAll(async () => {
    js = await startJsRenderTestServer();
    // Short static page, like the README quickstart's https://example.com.
    thin = createServer((req, res) => {
      const status = req.url === "/missing" ? 404 : req.url === "/busy" ? 503 : 200;
      res.writeHead(status, { "Content-Type": "text/html", "Retry-After": "7" });
      res.end("<title>Example Domain</title><h1>Example Domain</h1><p>Short page.</p>");
    });
    await new Promise<void>((r) => thin.listen(0, "127.0.0.1", r));
    thinUrl = `http://127.0.0.1:${(thin.address() as AddressInfo).port}/`;
  });
  afterEach(async () => {
    await engine.close();
    launches.count = 0;
    launches.fail = false;
  });
  afterAll(async () => {
    await js.close();
    await new Promise((r) => thin.close(r));
  });

  it("README quickstart: scrape and crawl a short page with no setup", async () => {
    const page = await engine.scrape(thinUrl);
    expect(page.markdown).toContain("Short page.");
    expect(page.warnings).toBeUndefined();
    const handle = await engine.crawl(thinUrl, { maxDepth: 2, maxPages: 25 });
    expect((await handle.wait()).status).toBe("complete");
  }, 30_000);

  it("launches once, on demand, for concurrent scrapes", async () => {
    expect(launches.count).toBe(0);
    const results = await Promise.all([1, 2, 3].map(() => engine.scrape(js.url)));
    for (const r of results) expect(r.markdown).toContain(JS_RENDERED_TEXT);
    expect(launches.count).toBe(1);
  }, 30_000);

  it("close() lets in-flight scrapes finish, is repeatable, and allows a relaunch", async () => {
    const inFlight = engine.scrape(js.url);
    await vi.waitFor(() => expect(launches.count).toBe(1), 10_000);
    await engine.close();
    await engine.close();
    expect((await inFlight).tierUsed).toBe("headless");
    expect((await engine.scrape(js.url)).tierUsed).toBe("headless");
    expect(launches.count).toBe(2);
  }, 30_000);

  it("returns the static result plus a warning when no browser is available", async () => {
    launches.fail = true;
    const page = await engine.scrape(thinUrl);
    expect(page.tierUsed).toBe("static");
    expect(page.markdown).toContain("Short page.");
    expect(page.warnings).toEqual([expect.stringContaining("npx playwright install chromium")]);
    const { body } = await handleScrapeRequest({ url: thinUrl }, engine);
    expect(body?.warnings).toHaveLength(1);
  });

  it("explains the missing browser when there is no static result, and retries later", async () => {
    launches.fail = true;
    const failed = engine.scrape(`${thinUrl}missing`);
    await expect(failed).rejects.toBeInstanceOf(ScrapeAllTiersFailedError);
    await expect(failed).rejects.toThrow(/Headless browser unavailable/);
    await expect(failed).rejects.not.toThrow(/Executable/); // may be a local path
    launches.fail = false;
    expect((await engine.scrape(js.url)).tierUsed).toBe("headless");
  }, 30_000);

  it("without a browser, reports a temporary failure as itself and keeps it retryable", async () => {
    launches.fail = true;
    const failure = (path: string) => engine.scrape(thinUrl + path).catch((err: unknown) => err);
    expect(await failure("busy")).toMatchObject({
      retryable: true,
      message: expect.stringMatching(/every available tier: status 503\. Headless browser unavailable/),
      cause: { message: "Static fetch failed with status 503", status: 503, retryAfter: "7" },
    });
    expect(await failure("missing")).toMatchObject({ retryable: false, cause: { status: 404 } });
  });

  it("carries the status and Retry-After of a headless failure", async () => {
    const failed = engine.scrape(`${thinUrl}busy`, { storageState: { cookies: [], origins: [] } });
    await expect(failed).rejects.toMatchObject({
      retryable: true,
      cause: { message: "Headless fetch failed with status 503", status: 503, retryAfter: "7" },
    });
  }, 30_000);
});
