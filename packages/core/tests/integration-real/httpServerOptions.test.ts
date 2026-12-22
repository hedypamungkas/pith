import { afterEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { createEngine, type Engine } from "../../src/index.js";
import { createServer, type HttpServerOptions } from "../../src/http/index.js";

const UNKNOWN = "11111111-1111-4111-8111-111111111111";
let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});
const start = async (options: Partial<HttpServerOptions> = {}) =>
  (app = await createServer({ engine: createEngine(), ...options }));
const status = async (url: string, headers: Record<string, string> = {}) =>
  (await app!.inject({ url, headers })).statusCode;

describe("HTTP auth option", () => {
  it("is off by default", async () => {
    await start();
    expect(await status(`/v1/crawl/${UNKNOWN}`)).toBe(404);
  });

  it("accepts a shared token as a bearer token or x-api-key, and nothing else", async () => {
    await start({ auth: "right" });
    const url = `/v1/crawl/${UNKNOWN}`;
    expect(await status(url, { authorization: "Bearer right" })).toBe(404);
    expect(await status(url, { "x-api-key": "right" })).toBe(404);
    for (const headers of [
      {},
      { authorization: "Bearer wrong" },
      { authorization: "right" },
      { authorization: "Basic right" },
      { "x-api-key": "" },
      { "x-api-key": "right2" },
    ]) {
      expect(await status(url, headers as Record<string, string>)).toBe(401);
    }
  });

  it("covers every route but /health, before the body is read", async () => {
    await start({ auth: "right" });
    expect(await status("/health")).toBe(200);
    expect(await status("/nope")).toBe(401);
    for (const url of ["/v1/scrape", "/v1/crawl", "/v1/extract", "/v1/search"]) {
      const res = await app!.inject({
        method: "POST",
        url,
        headers: { "content-type": "application/json" },
        payload: "{not json",
      });
      expect(res.statusCode).toBe(401);
      expect(res.headers["www-authenticate"]).toBe("Bearer");
    }
  });

  it("supports a verifier function and refuses when it fails", async () => {
    const auth = vi.fn(async (token: string) => {
      if (token === "boom") throw new Error("db.internal is down");
      return token === "ok";
    });
    await start({ auth });
    const url = `/v1/crawl/${UNKNOWN}`;
    expect(await status(url, { "x-api-key": "ok" })).toBe(404);
    expect(await status(url, { "x-api-key": "no" })).toBe(401);
    const res = await app!.inject({ url, headers: { "x-api-key": "boom" } });
    expect(res.statusCode).toBe(503);
    expect(res.body).not.toContain("db.internal");
    auth.mockClear();
    expect(await status(url)).toBe(401);
    expect(auth).not.toHaveBeenCalled();
  });

  it.each([undefined, ""])("refuses to start with auth set to %j", async (auth) => {
    await expect(createServer({ engine: createEngine(), auth })).rejects.toThrow(/auth/);
  });
});

describe("HTTP concurrent crawl limit", () => {
  /** An engine whose crawls run until `finish` is called. */
  function heldEngine(): { engine: Engine; finish: (() => void)[]; crawl: ReturnType<typeof vi.fn> } {
    const finish: (() => void)[] = [];
    const crawl = vi.fn(async () => ({
      crawlId: UNKNOWN,
      wait: () => new Promise<void>((resolve) => finish.push(resolve)),
    }));
    return { engine: { crawl } as unknown as Engine, finish, crawl };
  }
  const post = async (payload: object = { url: "https://x.test/" }) =>
    (await app!.inject({ method: "POST", url: "/v1/crawl", payload })).statusCode;

  it("refuses crawls over the limit and frees the slot when one ends", async () => {
    const { engine, finish } = heldEngine();
    await start({ engine, maxConcurrentCrawls: 2 });
    expect(await Promise.all([post(), post(), post()])).toEqual([202, 202, 429]);
    expect(await post({ url: "bad" })).toBe(400);
    finish[0]!();
    await new Promise((resolve) => setImmediate(resolve));
    expect(await post()).toBe(202);
    expect(await post()).toBe(429);
  });

  it("does not use up a slot when a crawl fails to start", async () => {
    const { engine, crawl } = heldEngine();
    crawl.mockRejectedValueOnce(new Error("store down"));
    await start({ engine, maxConcurrentCrawls: 1 });
    expect(await post()).toBe(500);
    expect(await post()).toBe(202);
  });

  it("defaults to 10 and rejects a limit below 1", async () => {
    await start({ engine: heldEngine().engine });
    const codes = await Promise.all(Array.from({ length: 11 }, () => post()));
    expect(codes.filter((c) => c === 202)).toHaveLength(10);
    await expect(createServer({ engine: createEngine(), maxConcurrentCrawls: 0 })).rejects.toThrow(
      /at least 1/,
    );
  });
});
