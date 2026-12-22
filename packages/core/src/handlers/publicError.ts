import { NotConfiguredError } from "../errors.js";
import { InvalidExtractionSchemaError } from "../extract/extractionPort.js";
import { BlockedHostError } from "../fetch/ssrfGuard.js";
import { StaticFetchError } from "../fetch/staticFetcher.js";
import { UnknownFreshnessTierError } from "../freshness/freshnessTiers.js";
import { RobotsDisallowedError, ScrapeAllTiersFailedError } from "../scrape/scrapeUrlCore.js";
import type { HandlerResult } from "./handlerResult.js";

type PublicError = Required<Pick<HandlerResult, "error" | "errorKind" | "code">> &
  Pick<HandlerResult, "cause">;

/**
 * Turn a caught error into one that is safe to send to a caller. Only errors
 * about the request itself keep their message. Anything else can name internal
 * hosts or quote a backend's reply, so it gets a fixed text; the original stays
 * in `cause` for the host's own logs and is never sent.
 */
export function publicError(err: unknown): PublicError {
  if (err instanceof UnknownFreshnessTierError) {
    return { error: err.message, errorKind: "client", code: "unknown_freshness_tier" };
  }
  if (err instanceof InvalidExtractionSchemaError) {
    return { error: err.message, errorKind: "client", code: "invalid_schema" };
  }
  if (err instanceof NotConfiguredError) {
    return { error: err.message, errorKind: "notConfigured", code: "not_configured" };
  }
  if (err instanceof RobotsDisallowedError) {
    return { error: err.message, errorKind: "robotsDisallowed", code: "robots_disallowed" };
  }
  if (
    err instanceof ScrapeAllTiersFailedError ||
    err instanceof StaticFetchError ||
    err instanceof BlockedHostError
  ) {
    return {
      error: "The page could not be fetched",
      errorKind: "upstream",
      code: "fetch_failed",
      cause: err,
    };
  }
  return {
    error: "The request could not be completed",
    errorKind: "upstream",
    code: "upstream_error",
    cause: err,
  };
}
