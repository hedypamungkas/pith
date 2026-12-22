import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// The pages are served from loopback, which the SSRF guard blocks by design.
vi.mock("../../src/fetch/ssrfGuard.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/fetch/ssrfGuard.js")>();
  return { ...actual, assertPublicHost: vi.fn().mockResolvedValue(undefined) };
});

import { createEngine, createExtractionBackend } from "../../src/index.js";
import { fieldsMatch } from "../../src/extract/fieldMatch.js";
import {
  BAD_RESPONSES,
  KNOWN_HEADLINE_GAPS,
  PRICING_PAGE,
  REPLAY_PAGES,
  correctResponse,
} from "./replayFixtures.js";
import { startReplayServer, type Reply, type ReplayServer } from "./replayServer.js";

/**
 * Pipeline accuracy by replay: real fetch, content extraction, extraction
 * adapter, schema validation, citation verification and flagging, fed stored
 * hand-written model responses. No API key, no cost, deterministic.
 *
 * This does NOT measure how well any live model extracts. It also cannot catch
 * a genuine quote that is irrelevant to its value but claims strong support:
 * citations are checked for being on the page, not for relevance. For live
 * quality, run `npm run benchmark:live` by hand.
 *
 * Nothing here is random, so each bar is the measured result, with no slack.
 */
const BARS = {
  contentChecks: 1,
  fieldAccuracy: 1,
  /** 18 of 23; the other 5 are exactly KNOWN_HEADLINE_GAPS. */
  genuineCitations: 0.78,
  badResponsesCaught: 1,
};

describe("pipeline accuracy (replay, no live model)", () => {
  let server: ReplayServer;

  beforeAll(async () => {
    const replies = new Map<string, Reply>([
      ...REPLAY_PAGES.map((p) => [`good:${p.name}`, correctResponse(p)] as const),
      ...BAD_RESPONSES.map((b) => [`bad:${b.name}`, b.reply] as const),
    ]);
    server = await startReplayServer(REPLAY_PAGES, replies);
  });
  afterAll(async () => {
    await server.close();
  });

  const extract = (
    page: { name: string; schema: Record<string, unknown> },
    model: string,
  ) =>
    createEngine({
      extractionBackend: createExtractionBackend({
        baseUrl: server.llmBaseUrl,
        apiKey: "replay",
        model,
      }),
    }).extract(server.pageUrl(page.name), page.schema);

  const report = (metric: string, passed: number, total: number): number => {
    console.log(`${metric}: ${passed}/${total}`);
    return passed / total;
  };

  it("keeps article content and drops page chrome", async () => {
    const failures: string[] = [];
    let total = 0;
    for (const page of REPLAY_PAGES) {
      const { markdown } = await createEngine().scrape(server.pageUrl(page.name));
      const gaps = KNOWN_HEADLINE_GAPS.filter((g) => g.startsWith(`${page.name}.`)).map(
        (g) => page.quotes[g.slice(page.name.length + 1)],
      );
      for (const s of page.keeps.filter((k) => !gaps.includes(k))) {
        total++;
        if (!markdown.includes(s)) failures.push(`${page.name}: lost "${s}"`);
      }
      for (const s of page.drops) {
        total++;
        if (markdown.includes(s)) failures.push(`${page.name}: kept "${s}"`);
      }
    }
    const rate = report("content checks", total - failures.length, total);
    expect(failures).toEqual([]);
    expect(rate).toBeGreaterThanOrEqual(BARS.contentChecks);
  });

  it("returns correct fields and verifies genuine citations", async () => {
    const wrongFields: string[] = [];
    const unverified: string[] = [];
    const misflagged: string[] = [];
    let total = 0;
    for (const page of REPLAY_PAGES) {
      const result = await extract(page, `good:${page.name}`);
      for (const [field, expected] of Object.entries(page.expected)) {
        total++;
        const id = `${page.name}.${field}`;
        if (!fieldsMatch(result.data[field], expected)) wrongFields.push(id);
        const verified = result.citations[field]?.verified === true;
        if (!verified) unverified.push(id);
        if (result.flaggedFields.includes(field) === verified) misflagged.push(id);
      }
    }
    const accuracy = report("field accuracy", total - wrongFields.length, total);
    const citations = report(
      "genuine citations verified",
      total - unverified.length,
      total,
    );
    expect(wrongFields).toEqual([]);
    expect(misflagged).toEqual([]);
    expect(unverified).toEqual(KNOWN_HEADLINE_GAPS);
    expect(accuracy).toBeGreaterThanOrEqual(BARS.fieldAccuracy);
    expect(citations).toBeGreaterThanOrEqual(BARS.genuineCitations);
  });

  it("catches every bad model response", async () => {
    const accepted: string[] = [];
    for (const { name, mustCatch } of BAD_RESPONSES) {
      const outcome = await extract(PRICING_PAGE, `bad:${name}`).catch(
        (err: unknown) => err as Error,
      );
      const caught =
        mustCatch === "reject"
          ? outcome instanceof Error
          : !(outcome instanceof Error) &&
            // Only the bad field: flagging everything would be useless.
            outcome.flaggedFields.join() === mustCatch.flags &&
            (!mustCatch.quoteUnverified ||
              outcome.citations[mustCatch.flags]?.verified === false);
      if (!caught) accepted.push(name);
    }
    const rate = report(
      "bad responses caught",
      BAD_RESPONSES.length - accepted.length,
      BAD_RESPONSES.length,
    );
    expect(accepted).toEqual([]);
    expect(rate).toBeGreaterThanOrEqual(BARS.badResponsesCaught);
  });
});
