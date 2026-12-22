import type { StaticFetchError } from "../fetch/staticFetcher.js";

// The fetchers report an HTTP status only in their message, so it is read from there.
const TRANSIENT_STATUS = /^(?:Static|Headless) fetch failed with status (?:429|502|503|504)$/;

const TRANSIENT_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
  "ETIMEDOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
]);

const TRANSIENT_BROWSER_ERROR =
  /\bnet::ERR_(?:CONNECTION_(?:ABORTED|CLOSED|REFUSED|RESET|TIMED_OUT)|EMPTY_RESPONSE|TIMED_OUT)\b/;

/**
 * Whether the same fetch may work later. Anything not recognised counts as
 * lasting: blocked hosts, other statuses, TLS errors, DNS failures and
 * unsupported content must not be requested again.
 */
export function isTransientFetchError(err: StaticFetchError): boolean {
  if (TRANSIENT_STATUS.test(err.message)) return true;
  const { cause } = err;
  if (!(cause instanceof Error)) return false;
  // AbortError: the static fetcher aborts only on its timeout. TimeoutError: Playwright.
  if (cause.name === "AbortError" || cause.name === "TimeoutError") return true;
  // guardedFetch reports the socket error itself; global fetch wraps it in another one.
  const { code } = ("code" in cause ? cause : (cause.cause ?? {})) as { code?: unknown };
  if (typeof code === "string" && TRANSIENT_CODES.has(code)) return true;
  return TRANSIENT_BROWSER_ERROR.test(cause.message);
}
