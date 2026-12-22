import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Engine } from "../engine.js";
import { compileExtractionSchema } from "../extract/schemaValidation.js";
import { InvalidExtractionSchemaError } from "../extract/extractionPort.js";
import type { HandlerResult } from "./handlerResult.js";
import { publicError } from "./publicError.js";
import { invalidRequestMessage, jsonSchemaField, urlField } from "./requestLimits.js";

export const extractRequestSchema = z.object({
  url: urlField,
  schema: jsonSchemaField,
  budget_cents: z.number().int().min(0).optional(),
  ignoreRobotsTxt: z.boolean().default(false),
});

export async function handleExtractRequest(
  input: unknown,
  engine: Engine,
): Promise<HandlerResult> {
  const requestId = randomUUID();
  const parsed = extractRequestSchema.safeParse(input);
  if (!parsed.success) {
    return { requestId, error: invalidRequestMessage(parsed.error), errorKind: "client", code: "invalid_request" };
  }
  const { url, schema, budget_cents, ignoreRobotsTxt } = parsed.data;
  // Structural JSON-Schema validation -> client error before any fetch.
  try {
    compileExtractionSchema(schema);
  } catch (err) {
    if (err instanceof InvalidExtractionSchemaError) {
      return { requestId, ...publicError(err) };
    }
    throw err;
  }
  try {
    const result = await engine.extract(url, schema, {
      budgetCents: budget_cents,
      ignoreRobotsTxt,
    });
    return { requestId, body: { ...result } };
  } catch (err) {
    return { requestId, ...publicError(err) };
  }
}
