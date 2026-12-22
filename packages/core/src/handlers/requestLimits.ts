import { braceExpand } from "minimatch";
import { z } from "zod";
import { clip } from "../lib/clip.js";

const MAX_PATTERNS = 100;
const MAX_PATTERN_LENGTH = 500;
/** `{a,b}` stands for two alternatives. All of a list's patterns share this total. */
const MAX_ALTERNATIVES = 1_000;
const MAX_SCHEMA_CHARS = 50_000;
const MAX_REPORTED_ISSUES = 10;

export const urlField = z.string().max(8_192).url();

function fewAlternatives(patterns: string[]): boolean {
  // Refinements also run on lists that already broke a limit; do no work on those.
  if (patterns.length > MAX_PATTERNS) return true;
  let total = 0;
  for (const pattern of patterns) {
    if (typeof pattern !== "string" || pattern.length > MAX_PATTERN_LENGTH) return true;
    total += braceExpand(pattern, { braceExpandMax: MAX_ALTERNATIVES + 1 }).length;
    if (total > MAX_ALTERNATIVES) return false;
  }
  return true;
}

/** Crawl path patterns. The list limit is checked before the items are. */
export const patternsField = z
  .array(z.string().max(MAX_PATTERN_LENGTH))
  .max(MAX_PATTERNS)
  .refine(fewAlternatives, {
    message: `The patterns' {a,b} groups expand to more than ${MAX_ALTERNATIVES} alternatives`,
  });

function fitsAsJson(value: unknown): boolean {
  try {
    return JSON.stringify(value).length <= MAX_SCHEMA_CHARS;
  } catch {
    return false; // nested too deeply
  }
}

export const jsonSchemaField = z.record(z.string(), z.unknown()).refine(fitsAsJson, {
  message: `The schema must be at most ${MAX_SCHEMA_CHARS} characters of JSON and not nested too deeply`,
});

/** The reply text for a request that failed validation, at a bounded size. */
export function invalidRequestMessage(error: z.ZodError): string {
  return clip(JSON.stringify(error.issues.slice(0, MAX_REPORTED_ISSUES), null, 2));
}
