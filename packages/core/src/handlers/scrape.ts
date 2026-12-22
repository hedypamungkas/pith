import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Engine } from "../engine.js";
import type { ScrapeUrlResult } from "../scrape/scrapeUrlCore.js";
import { fetchBudgetFrom } from "../fetchBudget.js";
import type { FreshnessScrapeResult } from "../freshness/composeFreshness.js";
import { UnknownFreshnessTierError } from "../freshness/freshnessTiers.js";
import { errMsg, type HandlerResult } from "./handlerResult.js";

export const scrapeRequestSchema = z.object({
  url: z.string().url(),
  budget_cents: z.number().int().min(0).optional(),
  ignoreRobotsTxt: z.boolean().default(false),
  /** Serve a cached copy that is fresh enough for this tier. Omit to always fetch. */
  freshnessTier: z.string().min(1).max(64).optional(),
});

export async function handleScrapeRequest(
  input: unknown,
  engine: Engine,
): Promise<HandlerResult> {
  const requestId = randomUUID();
  const parsed = scrapeRequestSchema.safeParse(input);
  if (!parsed.success) {
    return { requestId, error: parsed.error.message, errorKind: "client" };
  }
  const { url, budget_cents, ignoreRobotsTxt, freshnessTier } = parsed.data;
  try {
    const result: ScrapeUrlResult &
      Partial<Pick<FreshnessScrapeResult, "freshness" | "fromCache">> = await engine.scrape(url, {
      budget: budget_cents !== undefined ? fetchBudgetFrom(budget_cents) : undefined,
      skipRobotsCheck: ignoreRobotsTxt,
      freshnessTier,
    });
    return {
      requestId,
      body: {
        url: result.finalUrl,
        title: result.title,
        markdown: result.markdown,
        text: result.text,
        statusCode: result.statusCode,
        fetchedAt: result.fetchedAt,
        budgetDegradation: result.budgetDegradation,
        freshness: result.freshness,
        fromCache: result.fromCache,
      },
    };
  } catch (err) {
    if (err instanceof UnknownFreshnessTierError) {
      return { requestId, error: errMsg(err), errorKind: "client" };
    }
    return { requestId, error: errMsg(err), errorKind: "upstream" };
  }
}
