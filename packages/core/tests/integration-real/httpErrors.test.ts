import { afterEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import {
  createEngine,
  NotConfiguredError,
  RobotsDisallowedError,
  ScrapeAllTiersFailedError,
  type Engine,
} from "../../src/index.js";
import { createServer } from "../../src/http/index.js";
import { callTool } from "../../src/mcp/index.js";

const SECRET = "connect ECONNREFUSED db.internal:5432";
const URL = "https://x.test/";
let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
});

function engineFailingWith(error: Error): Engine {
  const fail = async () => {
    throw error;
  };
  return { ...createEngine(), scrape: fail, extract: fail, search: fail } as unknown as Engine;
}
async function post(engine: Engine, path: string, payload: object | string, onError = vi.fn()) {
  app = await createServer({ engine, onError });
  const reply = await app.inject({
    method: "POST",
    url: path,
    payload,
    headers: { "content-type": "application/json" },
  });
  return { status: reply.statusCode, body: reply.json(), raw: reply.body, onError };
}
const requests: Array<[string, object]> = [
  ["/v1/scrape", { url: URL }],
  ["/v1/extract", { url: URL, schema: { type: "object" } }],
  ["/v1/search", { query: "q" }],
];

describe("HTTP errors", () => {
  it.each(requests)("%s hides internal details but reports them to onError", async (path, body) => {
    const error = new Error(SECRET);
    const r = await post(engineFailingWith(error), path, body);
    expect(r.status).toBe(502);
    expect(r.body).toEqual({
      requestId: expect.any(String),
      error: "The request could not be completed",
      code: "upstream_error",
    });
    expect(r.onError).toHaveBeenCalledWith(error, {
      code: "upstream_error",
      requestId: r.body.requestId,
    });
  });

  it.each([
    [new RobotsDisallowedError(URL), 403, "robots_disallowed"],
    [new ScrapeAllTiersFailedError(URL, []), 502, "fetch_failed"],
    [new NotConfiguredError("Set it up"), 503, "not_configured"],
  ])("maps %s to %i %s", async (error, status, code) => {
    expect(await post(engineFailingWith(error), "/v1/scrape", { url: URL })).toMatchObject({
      status,
      body: { code },
    });
  });

  it("names client errors", async () => {
    const engine = createEngine();
    expect(await post(engine, "/v1/scrape", { url: "nope" })).toMatchObject({
      status: 400,
      body: { code: "invalid_request" },
    });
    expect(await post(engine, "/v1/scrape", "{broken")).toMatchObject({
      status: 400,
      body: { code: "invalid_request" },
    });
    expect(await post(engine, "/v1/scrape", { url: URL, freshnessTier: "x" })).toMatchObject({
      status: 400,
      body: { code: "unknown_freshness_tier" },
    });
    expect(
      await post(engine, "/v1/extract", { url: URL, schema: { type: "nonsense" } }),
    ).toMatchObject({ status: 400, body: { code: "invalid_schema" } });
  });

  it("hides errors thrown by the state store, even when onError throws", async () => {
    const engine = createEngine();
    engine.ports.crawlStateStore.createCrawl = async () => {
      throw new Error(SECRET);
    };
    const onError = vi.fn(() => {
      throw new Error("logger down");
    });
    const r = await post(engine, "/v1/crawl", { url: URL }, onError);
    expect(r).toMatchObject({ status: 500, body: { code: "internal_error" } });
    expect(r.raw).not.toContain("internal:5432");
    expect(onError).toHaveBeenCalledOnce();
  });

  it("hides internal details over MCP too", async () => {
    const result = await callTool("scrape", { url: URL }, engineFailingWith(new Error(SECRET)));
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain("internal:5432");
  });
});
