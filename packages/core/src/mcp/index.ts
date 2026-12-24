import { z } from "zod";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { Engine } from "../engine.js";
import {
  scrapeRequestSchema,
  handleScrapeRequest,
  extractRequestSchema,
  handleExtractRequest,
  searchRequestSchema,
  handleSearchRequest,
  crawlRequestSchema,
  handleCrawlRequest,
  handleGetCrawlStatus,
  crawlResultsRequestSchema,
  handleGetCrawlResults,
} from "../handlers/index.js";
import { type CrawlSlots, crawlSlotsFor } from "../handlers/crawl.js";
import { invalidRequestMessage } from "../handlers/requestLimits.js";
import { clip } from "../lib/clip.js";
import pkg from "../../package.json" with { type: "json" };

export interface CostOverlay {
  /** Sum of billed cost (cents) for one request, looked up by requestId.
   * Omit (or the requestId is absent) => `cost_cents` is 0 — e.g. crawl,
   * get_crawl_status and get_crawl_results do no billable work in the call itself. */
  getCostCentsForRequest?: (requestId: string) => Promise<number> | number;
  /** The caller's current-month spend (cents). Omit when spend tracking is out
   * of scope; `budget_remaining_cents` then reflects only the cap (or null). */
  getSpendCents?: () => Promise<number> | number;
  /** Monthly spend cap (cents). `null`/`undefined` => uncapped =>
   * `budget_remaining_cents: null`. */
  spendCapCents?: number | null;
}

export interface McpServerOptions {
  engine: Engine;
  /** Opt-in cost enrichment. When set, every successful tool result is
   * augmented with `cost_cents` + `budget_remaining_cents` (mirroring the
   * source's `buildToolResult`). Absent => cost-free responses (the default). */
  costOverlay?: CostOverlay;
  /** How many crawls may run at once; more are refused with an error. Crawls started
   *  by an HTTP server on the same engine count too. Default 10. Pass `Infinity`
   *  for no limit. */
  maxConcurrentCrawls?: number;
}

type ToolDef = {
  name: string;
  description: string;
  inputSchema: unknown;
};

type ToolResult = {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
  structuredContent?: unknown;
};

function ok(payload: unknown): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}
function err(message: string): ToolResult {
  return { content: [{ type: "text", text: clip(message) }], isError: true };
}

/** Range arguments for tools that return page Markdown, which can be very long. */
const rangeFields = (defaultMaxLength: number) => ({
  max_length: z
    .number()
    .int()
    .min(1)
    .max(100_000)
    .default(defaultMaxLength)
    .describe("Most characters of markdown to return per page."),
  start_index: z
    .number()
    .int()
    .min(0)
    .default(0)
    .describe("Character to start from. Pass next_start_index to continue."),
});
const scrapeToolSchema = scrapeRequestSchema.extend(rangeFields(50_000));
const crawlResultsToolSchema = crawlResultsRequestSchema.extend(rangeFields(5_000));

/** Cut `markdown` to the requested range. `next_start_index` is null at the end. */
function sliceMarkdown(
  markdown: string,
  range: { start_index: number; max_length: number },
): { markdown: string; total_length: number; next_start_index: number | null } {
  let end = Math.min(range.start_index + range.max_length, markdown.length);
  // Take one more character rather than split a surrogate pair (e.g. an emoji).
  if (end > range.start_index && /[\uD800-\uDBFF]/.test(markdown.charAt(end - 1))) end += 1;
  return {
    markdown: markdown.slice(range.start_index, end),
    total_length: markdown.length,
    next_start_index: end < markdown.length ? end : null,
  };
}

const getCrawlStatusSchema = z.object({ crawlId: z.string().max(200) });

/**
 * Dispatch a single MCP tool call against the engine (no cost overlay). The
 * exported `callTool` wraps this and, when a `CostOverlay` is configured,
 * enriches successful results with `cost_cents` / `budget_remaining_cents`.
 */
async function dispatchTool(
  name: string,
  rawArgs: unknown,
  engine: Engine,
  crawlSlots: CrawlSlots,
): Promise<ToolResult> {
  if (name === "scrape") {
    const range = scrapeToolSchema.safeParse(rawArgs);
    if (!range.success) return err(invalidRequestMessage(range.error));
    const result = await handleScrapeRequest(rawArgs, engine);
    if (result.error) return err(result.error);
    // `text` repeats the markdown without formatting, so it is left out here.
    const { text: _text, markdown, ...body } = result.body ?? {};
    void _text;
    return ok({
      requestId: result.requestId,
      ...body,
      ...sliceMarkdown(String(markdown ?? ""), range.data),
    });
  }
  if (name === "extract" || name === "search") {
    const handler = name === "extract" ? handleExtractRequest : handleSearchRequest;
    const result = await handler(rawArgs, engine);
    if (result.error) return err(result.error);
    return ok({ requestId: result.requestId, ...(result.body ?? {}) });
  }
  if (name === "crawl") {
    const r = await handleCrawlRequest(rawArgs, engine, crawlSlots);
    if ("error" in r) return err(r.error);
    return ok(r);
  }
  if (name === "get_crawl_status") {
    const parsed = getCrawlStatusSchema.safeParse(rawArgs);
    if (!parsed.success) return err(invalidRequestMessage(parsed.error));
    const status = await handleGetCrawlStatus(parsed.data.crawlId, engine);
    if (!status) return err(`Crawl not found: ${parsed.data.crawlId}`);
    return ok(status);
  }
  if (name === "get_crawl_results") {
    const range = crawlResultsToolSchema.safeParse(rawArgs);
    if (!range.success) return err(invalidRequestMessage(range.error));
    const r = await handleGetCrawlResults(rawArgs, engine);
    if ("error" in r) return err(r.error);
    return ok({
      ...r,
      pages: r.pages.map((page) =>
        page.markdown === null
          ? page
          : { ...page, ...sliceMarkdown(page.markdown, range.data) },
      ),
    });
  }
  return err(`Unknown tool: ${name}`);
}

/**
 * Dispatch a single MCP tool call against the engine, optionally enriching the
 * result with cost fields. Exported so it is usable directly (and testable)
 * without standing up the MCP transport — `buildMcpServer` wires this into the
 * SDK's CallTool handler. Without a `costOverlay`, returns
 * `{ content, structuredContent }` with no `cost_cents` / `budget_remaining_cents`.
 */
export async function callTool(
  name: string,
  rawArgs: unknown,
  engine: Engine,
  costOverlay?: CostOverlay,
  crawlSlots: CrawlSlots = crawlSlotsFor(engine),
): Promise<ToolResult> {
  const result = await dispatchTool(name, rawArgs, engine, crawlSlots);
  if (costOverlay && !result.isError && result.structuredContent !== undefined) {
    return applyCostOverlay(result, costOverlay);
  }
  return result;
}

/**
 * Enrich a successful tool result with `cost_cents` + `budget_remaining_cents`,
 * verbatim logic from the source's `buildToolResult` (`src/mcp/mcpServer.ts:91-101`):
 * `cost_cents` is the per-request cost (0 when the tool has no requestId —
 * crawl/get_crawl_status), `budget_remaining_cents` is `max(0, cap − spent)` or
 * `null` for an uncapped caller. The two lookups are injected — the OSS core
 * owns the shape + the `Promise.all`; the consumer owns the (prod-coupled)
 * cost-ledger / monthly-spend queries.
 */
async function applyCostOverlay(
  result: ToolResult,
  overlay: CostOverlay,
): Promise<ToolResult> {
  const payload = (result.structuredContent ?? {}) as Record<string, unknown>;
  const requestId =
    typeof payload.requestId === "string" ? payload.requestId : undefined;
  const [costCents, spentCents] = await Promise.all([
    requestId && overlay.getCostCentsForRequest
      ? overlay.getCostCentsForRequest(requestId)
      : 0,
    overlay.getSpendCents ? overlay.getSpendCents() : 0,
  ]);
  const budgetRemainingCents =
    overlay.spendCapCents == null
      ? null
      : Math.max(0, overlay.spendCapCents - (spentCents ?? 0));
  const withCost = {
    ...payload,
    cost_cents: costCents,
    budget_remaining_cents: budgetRemainingCents,
  };
  return {
    content: [{ type: "text", text: JSON.stringify(withCost) }],
    structuredContent: withCost,
  };
}

/**
 * `@use-pith/core/mcp` — the optional MCP face over the same handlers the HTTP face
 * uses (one request-handling core, two transports). Uses the SDK's low-level
 * `Server` + `setRequestHandler` API deliberately (registerTool's zod-compat
 * layer is brittle against some zod versions). `@modelcontextprotocol/sdk` is a
 * dynamic import (optional peer), so the main `@use-pith/core` entry never
 * requires it.
 */
export async function buildMcpServer(options: McpServerOptions): Promise<Server> {
  const { engine, costOverlay } = options;
  const crawlSlots = crawlSlotsFor(engine, options.maxConcurrentCrawls);
  const { Server } = await import("@modelcontextprotocol/sdk/server/index.js");
  const {
    ListToolsRequestSchema,
    CallToolRequestSchema,
  } = await import("@modelcontextprotocol/sdk/types.js");

  // "input" keeps fields that have a default optional for the caller.
  const toSchema = (schema: z.ZodType): unknown =>
    z.toJSONSchema(schema, { io: "input", target: "draft-7" });

  const TOOLS: ToolDef[] = [
    { name: "scrape", description: "Scrape a URL to clean markdown. Long pages are cut at max_length; to read on, call again with start_index set to next_start_index. Set freshnessTier (such as \"standard\") on every call to read on from a cached copy instead of fetching again.", inputSchema: toSchema(scrapeToolSchema) },
    { name: "search", description: "Web search via the configured backend.", inputSchema: toSchema(searchRequestSchema) },
    { name: "crawl", description: "Kick off a multi-page crawl.", inputSchema: toSchema(crawlRequestSchema) },
    { name: "get_crawl_status", description: "Poll a crawl's status.", inputSchema: toSchema(getCrawlStatusSchema) },
    { name: "get_crawl_results", description: "Read a crawl's pages as markdown, a few at a time. Pass nextOffset as offset for more. Each page is cut at max_length; to read on, use limit 1 with that page's offset and start_index set to its next_start_index.", inputSchema: toSchema(crawlResultsToolSchema) },
    { name: "extract", description: "Structured extraction per a JSON schema.", inputSchema: toSchema(extractRequestSchema) },
  ];

  const server = new Server(
    { name: "pith", version: pkg.version },
    { capabilities: { tools: {} } },
  );
  // The SDK's setRequestHandler generics instantiate excessively deep under
  // strict NodeNext (the same brittleness that rules out registerTool). Register
  // via a loosely-typed helper that bypasses the generic inference; the handlers
  // are correctly shaped at runtime (the integration test drives them for real).
  const register = (schema: unknown, handler: unknown): void => {
    (
      server as unknown as {
        setRequestHandler: (schema: unknown, handler: unknown) => void;
      }
    ).setRequestHandler(schema, handler);
  };
  const listHandler = async (): Promise<{ tools: ToolDef[] }> => ({ tools: TOOLS });
  const callHandler = async (request: {
    params: { name: string; arguments?: unknown };
  }): Promise<ToolResult> => {
    // Text only: every client reads it, and structuredContent would send the same
    // payload a second time. No tool declares an outputSchema, so it is optional.
    const { structuredContent: _structured, ...result } = await callTool(
      request.params.name,
      request.params.arguments ?? {},
      engine,
      costOverlay,
      crawlSlots,
    );
    void _structured;
    return result;
  };
  register(ListToolsRequestSchema, listHandler);
  register(CallToolRequestSchema, callHandler);
  return server;
}
