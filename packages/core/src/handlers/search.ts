import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Engine } from "../engine.js";
import { FRESHNESS_VALUES } from "../search/searchPort.js";
import type { HandlerResult } from "./handlerResult.js";
import { publicError } from "./publicError.js";
import { invalidRequestMessage } from "./requestLimits.js";

export const searchRequestSchema = z.object({
  query: z.string().min(1).max(2_000),
  limit: z.number().int().min(1).max(20).default(10),
  freshness: z.enum(FRESHNESS_VALUES).optional(),
});

export async function handleSearchRequest(
  input: unknown,
  engine: Engine,
): Promise<HandlerResult> {
  const requestId = randomUUID();
  const parsed = searchRequestSchema.safeParse(input);
  if (!parsed.success) {
    return { requestId, error: invalidRequestMessage(parsed.error), errorKind: "client", code: "invalid_request" };
  }
  try {
    const response = await engine.search(parsed.data.query, {
      limit: parsed.data.limit,
      freshness: parsed.data.freshness,
    });
    return { requestId, body: { ...response } };
  } catch (err) {
    return { requestId, ...publicError(err) };
  }
}
