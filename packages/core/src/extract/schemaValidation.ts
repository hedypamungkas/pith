import { createRequire } from "node:module";
import { clip } from "../lib/clip.js";
import { withTimeLimit } from "../lib/timeLimit.js";
import { InvalidExtractionSchemaError } from "./extractionPort.js";

const requireModule = createRequire(import.meta.url);

// ajv's default import resolves to the module namespace under NodeNext (the
// same CJS-interop quirk as robots-parser); load via createRequire and type it
// minimally to what we use (compile + errorsText), without importing ajv's own
// types (which repeat the namespace issue).
type AjvCompiled = ((data: unknown) => boolean) & { errors?: unknown[] | null };
type AjvInstance = {
  compile: (schema: unknown) => AjvCompiled;
  errorsText: (errors?: unknown[] | null) => string;
};
const Ajv = requireModule("ajv") as new (opts?: object) => AjvInstance;
const ajv = new Ajv({ strict: false });
const TIME_LIMIT_MS = 1_000;

/**
 * Compiles a caller-provided JSON Schema, throwing InvalidExtractionSchemaError
 * on anything malformed. Shared by the route (so a bad schema is rejected with
 * a 400 before a page is even fetched) and the adapter (which reuses the
 * compiled validator to check the model's output against the same schema —
 * defense-in-depth, not a second source of truth).
 *
 * Each schema gets its own Ajv, because an instance keeps every schema it has
 * compiled and lets later ones refer to them by `$id`. Compiling and validating
 * are both time-limited: a schema can hold a regular expression that takes
 * practically forever on some inputs.
 */
export function compileExtractionSchema(schema: Record<string, unknown>): AjvCompiled {
  let validate: AjvCompiled;
  try {
    validate = withTimeLimit(TIME_LIMIT_MS, () => new Ajv({ strict: false }).compile(schema));
  } catch (err) {
    throw new InvalidExtractionSchemaError(
      clip(`schema is not a valid JSON Schema: ${(err as Error).message}`),
    );
  }
  const limited: AjvCompiled = (data) => {
    const valid = withTimeLimit(TIME_LIMIT_MS, () => validate(data));
    limited.errors = validate.errors;
    return valid;
  };
  return limited;
}

export { ajv };
