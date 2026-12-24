import type { Browser, BrowserContext, CDPSession, Page } from "playwright";
import { startEgressProxy, type EgressProxy } from "./egressProxy.js";
import { Semaphore } from "../lib/semaphore.js";
import { assertAllowedScheme, assertPublicHost, BlockedHostError } from "./ssrfGuard.js";
import {
  assertValidMaxResponseBytes,
  DEFAULT_MAX_RESPONSE_BYTES,
  ResponseTooLargeError,
  StaticFetchError,
} from "./staticFetcher.js";
import type { StorageState } from "../types.js";
import { USER_AGENT } from "./userAgent.js";

const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_CONCURRENT_CONTEXTS = 5;

export interface HeadlessFetchResult {
  url: string;
  finalUrl: string;
  statusCode: number;
  html: string;
  fetchedAt: string;
}

/** Thrown when the headless tier cannot run at all: Playwright is not installed,
 * its browser binary is missing, or the launch failed. A StaticFetchError, so
 * tier escalation treats it like any other failed attempt. */
export class BrowserUnavailableError extends StaticFetchError {
  constructor(url: string, cause: unknown) {
    // The launch error can contain local paths, so it stays in `cause`.
    super(
      "Headless browser unavailable. To enable it: " +
        "npm install playwright && npx playwright install chromium",
      url,
      cause,
    );
    this.name = "BrowserUnavailableError";
  }
}

interface BrowserInstance {
  browser: Browser;
  proxy: EgressProxy;
  /** Fetches using this browser; closeBrowser waits for them. */
  active: Set<Promise<unknown>>;
}

let current: Promise<BrowserInstance> | null = null;
const headlessSemaphore = new Semaphore(MAX_CONCURRENT_CONTEXTS);

async function startInstance(): Promise<BrowserInstance> {
  // Lazy import so `@use-pith/core` itself never requires Playwright at module load
  // — a static-only consumer pays nothing for it. Only launching the browser
  // (the headless tier) pulls it in.
  const { chromium } = await import("playwright");
  const proxy = await startEgressProxy();
  try {
    const browser = await chromium.launch({
      headless: true,
      // Chromium bypasses proxies for loopback unless told not to.
      proxy: { server: proxy.url, bypass: "<-loopback>" },
      // WebRTC would otherwise send UDP directly, around the proxy.
      args: ["--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
    });
    return { browser, proxy, active: new Set() };
  } catch (err) {
    await proxy.close();
    throw err;
  }
}

/** The shared browser, launching it if needed. Concurrent callers share one
 * launch; a failed launch or a crashed browser is forgotten so the next call retries. */
function getInstance(): Promise<BrowserInstance> {
  if (current) return current;
  const starting = startInstance();
  current = starting;
  const forget = (): void => {
    if (current === starting) current = null;
  };
  starting.then((instance) => {
    instance.browser.on("disconnected", () => {
      forget();
      void instance.proxy.close();
    });
  }, forget);
  return starting;
}

/** Launches the shared browser process ahead of time. Optional: the first
 * headless fetch launches it on demand. */
export async function launchBrowser(): Promise<void> {
  await getInstance();
}

/** Closes the shared browser once its in-flight fetches finish. A later headless
 * fetch launches a new one. */
export async function closeBrowser(): Promise<void> {
  const closing = current;
  current = null;
  const instance = await closing?.catch(() => null);
  if (!instance) return;
  await Promise.allSettled(instance.active);
  await instance.browser.close();
  await instance.proxy.close();
}

/**
 * Early rejection of requests the page issues, before they leave the browser.
 * This is NOT the enforcement point: Playwright does not call route handlers
 * for the later hops of a redirect, and the browser would resolve DNS again
 * itself. The egress proxy every browser connection goes through (see
 * launchBrowser / egressProxy.ts) is what validates each actual destination.
 */
async function installRequestFilter(context: BrowserContext): Promise<void> {
  await context.route("**/*", async (route) => {
    const requestUrl = new URL(route.request().url());
    try {
      assertAllowedScheme(requestUrl);
      await assertPublicHost(requestUrl.hostname);
      await route.continue();
    } catch {
      await route.abort();
    }
  });
}

/** Rejects once the main document's decoded body passes `maxBytes`, so an
 * oversized or endless page is abandoned while it is still downloading. */
async function watchDocumentSize(
  cdp: CDPSession,
  url: string,
  maxBytes: number,
): Promise<{ exceeded: Promise<never> }> {
  const { frameTree } = await cdp.send("Page.getFrameTree");
  let documentRequestId: string | undefined;
  let received = 0;
  const exceeded = new Promise<never>((_resolve, reject) => {
    cdp.on("Network.requestWillBeSent", (event) => {
      if (event.type === "Document" && event.frameId === frameTree.frame.id) {
        documentRequestId = event.requestId;
        received = 0;
      }
    });
    cdp.on("Network.dataReceived", (event) => {
      if (event.requestId !== documentRequestId) return;
      received += event.dataLength;
      if (received > maxBytes) reject(new ResponseTooLargeError(url, maxBytes));
    });
  });
  exceeded.catch(() => {}); // may reject when nobody is waiting on it any more
  await cdp.send("Network.enable");
  return { exceeded };
}

/** Scripts can grow a small document without limit, so measure the rendered DOM
 * inside the browser before copying it into this process. An isolated world
 * keeps the page from overriding what is measured. */
async function assertRenderedSize(
  cdp: CDPSession,
  url: string,
  maxBytes: number,
): Promise<void> {
  const { frameTree } = await cdp.send("Page.getFrameTree");
  const { executionContextId } = await cdp.send("Page.createIsolatedWorld", {
    frameId: frameTree.frame.id,
  });
  const { result } = await cdp.send("Runtime.evaluate", {
    contextId: executionContextId,
    expression:
      "new TextEncoder().encode(document.documentElement?.outerHTML ?? '').byteLength",
    returnByValue: true,
  });
  if (typeof result.value !== "number") {
    throw new StaticFetchError(`Could not measure the rendered size of ${url}`, url);
  }
  if (result.value > maxBytes) throw new ResponseTooLargeError(url, maxBytes);
}

async function readRenderedHtml(
  page: Page,
  cdp: CDPSession,
  url: string,
  maxBytes: number,
): Promise<string> {
  await assertRenderedSize(cdp, url, maxBytes);
  const html = await page.content();
  // The page keeps running between the two calls.
  if (Buffer.byteLength(html) > maxBytes) throw new ResponseTooLargeError(url, maxBytes);
  return html;
}

/**
 * Tier 2 of the fetch escalation: renders the page in a real browser so
 * client-side JS has run before content is extracted. Reserved for pages the
 * static tier fails on, or returns suspiciously little content from (see
 * scrapeUrlCore for the escalation decision).
 */
export async function fetchHeadless(
  url: string,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
  storageState?: StorageState,
  maxResponseBytes: number = DEFAULT_MAX_RESPONSE_BYTES,
): Promise<HeadlessFetchResult> {
  assertValidMaxResponseBytes(maxResponseBytes);
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    throw new StaticFetchError(`Invalid URL: ${url}`, url);
  }

  try {
    assertAllowedScheme(target);
    await assertPublicHost(target.hostname);
  } catch (err) {
    throw new StaticFetchError((err as Error).message, url, err);
  }

  return headlessSemaphore.run(async () => {
    let instance: BrowserInstance;
    try {
      instance = await getInstance();
    } catch (err) {
      throw new BrowserUnavailableError(url, err);
    }
    const rendering = renderPage(
      instance.browser,
      url,
      timeoutMs,
      maxResponseBytes,
      storageState,
    );
    instance.active.add(rendering);
    try {
      return await rendering;
    } finally {
      instance.active.delete(rendering);
    }
  });
}

async function renderPage(
  browser: Browser,
  url: string,
  timeoutMs: number,
  maxResponseBytes: number,
  storageState?: StorageState,
): Promise<HeadlessFetchResult> {
  const context = await browser.newContext({ userAgent: USER_AGENT, storageState });
  try {
    await installRequestFilter(context);
    const page = await context.newPage();
    page.setDefaultTimeout(timeoutMs);

    const cdp = await context.newCDPSession(page);
    const { exceeded } = await watchDocumentSize(cdp, url, maxResponseBytes);

    const response = await Promise.race([
      page.goto(url, { waitUntil: "networkidle", timeout: timeoutMs }),
      exceeded,
    ]);

    if (!response) {
      throw new StaticFetchError(`Headless navigation to ${url} returned no response`, url);
    }
    if (!response.ok()) {
      throw new StaticFetchError(
        `Headless fetch failed with status ${response.status()}`,
        url,
        undefined,
        { status: response.status(), retryAfter: response.headers()["retry-after"] },
      );
    }

    const html = await readRenderedHtml(page, cdp, url, maxResponseBytes);
    return {
      url,
      finalUrl: page.url(),
      statusCode: response.status(),
      html,
      fetchedAt: new Date().toISOString(),
    };
  } catch (err) {
    if (err instanceof StaticFetchError || err instanceof BlockedHostError) throw err;
    throw new StaticFetchError(
      err instanceof Error ? err.message : "Unknown headless fetch error",
      url,
      err,
    );
  } finally {
    await context.close();
  }
}
