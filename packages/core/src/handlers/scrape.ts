import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Engine } from "../engine.js";
import type { ScrapeUrlResult } from "../scrape/scrapeUrlCore.js";
import { fetchBudgetFrom } from "../fetchBudget.js";
import type { FreshnessScrapeResult } from "../freshness/composeFreshness.js";
import type { HandlerResult } from "./handlerResult.js";
import { publicError } from "./publicError.js";
import { invalidRequestMessage, urlField } from "./requestLimits.js";

export const scrapeRequestSchema = z.object({
  url: urlField,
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
    return { requestId, error: invalidRequestMessage(parsed.error), errorKind: "client", code: "invalid_request" };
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
        warnings: result.warnings,
      },
    };
  } catch (err) {
    return { requestId, ...publicError(err) };
  }
}
