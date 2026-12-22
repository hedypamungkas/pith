import { afterEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { createEngine, type Engine } from "../../src/index.js";
import { compileExtractionSchema } from "../../src/extract/schemaValidation.js";
import { extractLinks } from "../../src/crawl/linkExtractor.js";
import { createServer } from "../../src/http/index.js";
import { callTool } from "../../src/mcp/index.js";

const url = "https://x.test/";
const MAX_REPLY = 2_500; // the 2,000 character limit plus JSON around it
let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
});

function stubEngine() {
  const crawl = vi.fn(async () => ({ crawlId: "c", wait: async () => {} }));
  const other = vi.fn(async () => ({}));
  const engine = { ...createEngine(), crawl, extract: other, search: other, scrape: other };
  return { engine: engine as unknown as Engine, calls: () => crawl.mock.calls.length + other.mock.calls.length };
}

const nestedJson = `{"url":"${url}","schema":${'{"not":'.repeat(20_000)}{}${"}".repeat(20_000)}}`;
const long = (n: number) => "x".repeat(n);

const refused: Array<[string, "crawl" | "extract" | "search" | "scrape", object]> = [
  ["101 patterns", "crawl", { url, includePatterns: Array(101).fill("/a") }],
  ["101 excluded patterns", "crawl", { url, excludePatterns: Array(101).fill("/a") }],
  ["a list of wrong items", "crawl", { url, includePatterns: Array(101).fill(1) }],
  ["many bad items under the limit", "crawl", { url, includePatterns: Array(100).fill(1) }],
  ["a long pattern", "crawl", { url, includePatterns: [long(501)] }],
  ["a pattern with many alternatives", "crawl", { url, includePatterns: ["/{1..1001}"] }],
  ["many alternatives across a list", "crawl", { url, excludePatterns: ["/{1..600}", "/{1..600}"] }],
  ["a long URL", "scrape", { url: url + long(8_200) }],
  ["a long query", "search", { query: long(2_001) }],
  ["a large schema", "extract", { url, schema: { description: long(50_000) } }],
  ["a deeply nested schema", "extract", JSON.parse(nestedJson) as object],
  ["an invalid schema with a long name", "extract", { url, schema: { properties: { [long(5_000)]: 5 } } }],
];

describe("request limits", () => {
  it.each(refused)("HTTP refuses %s with a short 400", async (name, route, payload) => {
    const { engine, calls } = stubEngine();
    app = await createServer({ engine });
    const reply = await app.inject({
      method: "POST",
      url: `/v1/${route}`,
      headers: { "content-type": "application/json" },
      // The nested body is too deep for JSON.stringify, so send its original text.
      payload: name === "a deeply nested schema" ? nestedJson : JSON.stringify(payload),
    });
    expect(reply.statusCode).toBe(400);
    expect(reply.body.length).toBeLessThan(MAX_REPLY);
    expect(calls()).toBe(0);
  });

  it.each([
    ...refused,
    ["a long crawl id", "get_crawl_status", { crawlId: long(5_000) }],
    ["a long tool name", long(5_000), {}],
  ] as Array<[string, string, object]>)("MCP refuses %s with a short error", async (_name, tool, args) => {
    const { engine, calls } = stubEngine();
    const result = await callTool(tool, args, engine);
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text.length).toBeLessThan(MAX_REPLY);
    expect(calls()).toBe(0);
  });

  it("checks the size of a pattern list before its items", async () => {
    const { engine } = stubEngine();
    const result = await callTool("crawl", { url, includePatterns: Array(101).fill(1) }, engine);
    expect(JSON.parse(result.content[0]!.text)).toHaveLength(1);
  });

  it("accepts lists at the limits", async () => {
    const { engine, calls } = stubEngine();
    const includePatterns = ["/{1..901}", ...Array(99).fill("/" + "a".repeat(499))];
    expect((await callTool("crawl", { url, includePatterns }, engine)).isError).toBeUndefined();
    expect(calls()).toBe(1);
  });
});

describe("pattern matching", () => {
  it("compiles patterns once per page, not once per link", () => {
    let reads = 0;
    const includePatterns = ["/a/**"];
    Object.defineProperty(includePatterns, 0, {
      get: () => {
        reads += 1;
        return "/a/**";
      },
    });
    const html = '<a href="/a/b">x</a><a href="/a/c">x</a><a href="/b">x</a>';
    expect(extractLinks(html, url, { sameDomainOnly: true, includePatterns })).toHaveLength(2);
    expect(reads).toBe(1);
  });
});

describe("caller-supplied schemas", () => {
  it("stops a regular expression that would run practically forever", () => {
    const validate = compileExtractionSchema({ properties: { a: { pattern: "^(a+)+$" } } });
    const start = Date.now();
    expect(() => validate({ a: "a".repeat(60) + "b" })).toThrow(/timed out/);
    expect(Date.now() - start).toBeLessThan(10_000);
    expect(validate({ a: "aaa" })).toBe(true);
  });

  it("does not let one schema refer to another by $id, or block its $id", () => {
    const $id = "https://x.test/schema";
    compileExtractionSchema({ $id, type: "string" });
    expect(() => compileExtractionSchema({ $id, type: "number" })).not.toThrow();
    expect(() => compileExtractionSchema({ $ref: $id })).toThrow(/can't resolve reference/);
  });

  it("still reports why a value does not match", () => {
    const validate = compileExtractionSchema({ type: "object", required: ["a"] });
    expect(validate({})).toBe(false);
    expect(validate.errors).toHaveLength(1);
    expect(validate({ a: 1 })).toBe(true);
    expect(validate.errors).toBeNull();
  });
});
