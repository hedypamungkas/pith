import { describe, expect, it } from "vitest";
import { BlockedHostError } from "../../src/fetch/ssrfGuard.js";
import { StaticFetchError } from "../../src/fetch/staticFetcher.js";
import { isTransientFetchError } from "../../src/scrape/transientFetchError.js";

const named = (name: string, message = "x") => Object.assign(new Error(message), { name });
const network = (code: string) =>
  new TypeError("fetch failed", { cause: Object.assign(new Error("x"), { code }) });
const transient = (message: string, cause?: unknown) =>
  isTransientFetchError(new StaticFetchError(message, "https://x.test/", cause));

describe("isTransientFetchError", () => {
  it.each([
    ["our timeout", named("AbortError")],
    ["a browser timeout", named("TimeoutError")],
    ["a refused connection", network("ECONNREFUSED")],
    ["a reset connection", network("ECONNRESET")],
    ["a slow connection", network("UND_ERR_CONNECT_TIMEOUT")],
    ["a refused browser connection", new Error("page.goto: net::ERR_CONNECTION_REFUSED at x")],
  ])("accepts %s", (_name, cause) => {
    expect(transient("x", cause)).toBe(true);
  });

  it.each([
    ["a blocked host", new BlockedHostError("x.test", "ECONNRESET")],
    ["an expired certificate", network("CERT_HAS_EXPIRED")],
    ["a failed DNS lookup", network("ENOTFOUND")],
    ["a browser certificate error", new Error("page.goto: net::ERR_CERT_DATE_INVALID")],
    ["a request our guard aborted", new Error("page.goto: net::ERR_FAILED")],
    ["an unknown cause", new Error("boom")],
    ["no cause", undefined],
  ])("rejects %s", (_name, cause) => {
    expect(transient("x", cause)).toBe(false);
  });

  it("reads the status from the whole message only", () => {
    expect(transient("Static fetch failed with status 503")).toBe(true);
    expect(transient("Headless fetch failed with status 429")).toBe(true);
    for (const status of [400, 401, 403, 404, 410, 500, 501]) {
      expect(transient(`Static fetch failed with status ${status}`)).toBe(false);
    }
    expect(transient("Invalid URL: Static fetch failed with status 503")).toBe(false);
  });
});
