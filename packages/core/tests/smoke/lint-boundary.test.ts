import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../../", import.meta.url));

/** Lints `code` as if it were a file in core's source. */
async function rulesHit(code: string): Promise<(string | null)[]> {
  const [result] = await new ESLint({ cwd: root }).lintText(code, {
    filePath: `${root}packages/core/src/engine.ts`,
  });
  return result!.messages.filter((m) => m.severity === 2).map((m) => m.ruleId);
}

// The path rule passes everything when it cannot resolve an import, so a config
// mistake looks exactly like clean code. This proves it still fires.
describe("core import boundary lint rules", () => {
  it.each([
    [`export * from "../../adapters-pg/src/index.js";`, "import-x/no-restricted-paths"],
    [`export { Pool } from "pg";`, "no-restricted-imports"],
  ])("rejects %s", async (code, rule) => {
    expect(await rulesHit(code)).toEqual([rule]);
  });

  it("accepts core's own modules", async () => {
    expect(await rulesHit(`export * from "./freshness/freshnessTiers.js";`)).toEqual([]);
  });
});
