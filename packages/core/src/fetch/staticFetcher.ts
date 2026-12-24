import { guardedFetch } from "./guardedFetch.js";
import { readTextCapped } from "./readCapped.js";
import { USER_AGENT } from "./userAgent.js";

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 5;

/** Largest page either fetch tier accepts, measured after decompression. */
export const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;

export interface StaticFetchResult {
  url: string;
  finalUrl: string;
  statusCode: number;
  html: string;
  fetchedAt: string;
}

export class StaticFetchError extends Error {
  /** The HTTP status, when the page answered with an error. */
  readonly status?: number;
  /** That response's `Retry-After` header, as sent: seconds or an HTTP date. */
  readonly retryAfter?: string;

  constructor(
    message: string,
    public readonly url: string,
    public readonly cause?: unknown,
    response: { status?: number; retryAfter?: string | null } = {},
  ) {
    super(message);
    this.name = "StaticFetchError";
    this.status = response.status;
    this.retryAfter = response.retryAfter ?? undefined;
  }
}

/** The page exceeded the configured `maxResponseBytes`. */
export class ResponseTooLargeError extends StaticFetchError {
  constructor(
    url: string,
    public readonly maxBytes: number,
  ) {
    super(`Response from ${url} exceeds the ${maxBytes}-byte limit (maxResponseBytes)`, url);
    this.name = "ResponseTooLargeError";
  }
}

/** Rejects a limit that would silently disable the check (NaN compares false).
 * `Infinity` is accepted as an explicit opt-out. */
export function assertValidMaxResponseBytes(maxBytes: number): void {
  if (!(maxBytes > 0)) {
    throw new RangeError(`maxResponseBytes must be a positive number, got ${maxBytes}`);
  }
}

/** Reads and discards a response body so its socket is released back to the pool. */
async function drain(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // best-effort — nothing more we can do if the underlying stream is already gone
  }
}

/**
 * Tier 1 of the fetch escalation: a plain HTTP GET, no JS execution. Handles
 * the majority of the static web at a fraction of the cost of a headless browser.
 *
 * Redirects are followed manually (not via fetch's `redirect: "follow"`) so
 * every hop goes through guardedFetch, which validates the destination and
 * connects only to the address it validated — the final destination of a
 * redirect chain can differ from the URL a caller originally supplied.
 */
export async function fetchStatic(
  url: string,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
  maxResponseBytes: number = DEFAULT_MAX_RESPONSE_BYTES,
): Promise<StaticFetchResult> {
  assertValidMaxResponseBytes(maxResponseBytes);
  let currentUrl: URL;
  try {
    currentUrl = new URL(url);
  } catch {
    throw new StaticFetchError(`Invalid URL: ${url}`, url);
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    for (let redirectCount = 0; ; redirectCount++) {
      const response = await guardedFetch(currentUrl, {
        signal: controller.signal,
        headers: {
          "User-Agent": USER_AGENT,
          Accept: "text/html,application/xhtml+xml",
        },
      });

      const isRedirect = response.status >= 300 && response.status < 400;
      if (isRedirect) {
        await drain(response);

        const location = response.headers.get("location");
        if (!location) {
          throw new StaticFetchError(
            `Redirect response (${response.status}) missing Location header`,
            url,
          );
        }
        if (redirectCount >= MAX_REDIRECTS) {
          throw new StaticFetchError(`Too many redirects (>${MAX_REDIRECTS})`, url);
        }

        currentUrl = new URL(location, currentUrl);
        continue;
      }

      if (!response.ok) {
        await drain(response);
        throw new StaticFetchError(
          `Static fetch failed with status ${response.status}`,
          url,
          undefined,
          { status: response.status, retryAfter: response.headers.get("retry-after") },
        );
      }

      const contentType = response.headers.get("content-type") ?? "";
      if (!contentType.includes("html") && !contentType.includes("xml")) {
        await drain(response);
        throw new StaticFetchError(
          `Unsupported content-type for static tier: ${contentType || "unknown"}`,
          url,
        );
      }

      // Content-Length only allows an early refusal; readTextCapped enforces the limit.
      if (Number(response.headers.get("content-length")) > maxResponseBytes) {
        await drain(response);
        throw new ResponseTooLargeError(url, maxResponseBytes);
      }
      const { text: html, truncated } = await readTextCapped(response, maxResponseBytes);
      if (truncated) throw new ResponseTooLargeError(url, maxResponseBytes);
      return {
        url,
        finalUrl: response.url || currentUrl.toString(),
        statusCode: response.status,
        html,
        fetchedAt: new Date().toISOString(),
      };
    }
  } catch (err) {
    if (err instanceof StaticFetchError) throw err;
    throw new StaticFetchError(
      err instanceof Error ? err.message : "Unknown static fetch error",
      url,
      err,
    );
  } finally {
    clearTimeout(timeout);
  }
}
