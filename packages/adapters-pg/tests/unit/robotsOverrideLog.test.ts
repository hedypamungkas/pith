import { afterEach, beforeEach, expect, it } from "vitest";
import { makePglite, type PgliteHandle } from "../helpers/pglite.js";
import { PgRobotsOverrideLog } from "../../src/robotsOverrideLog.js";

let h: PgliteHandle;
beforeEach(async () => {
  h = await makePglite();
});
afterEach(async () => {
  await h.close();
});

it("adds one row per opt-out, with or without an API key id", async () => {
  const log = new PgRobotsOverrideLog(h.client);
  await log.record({ operation: "scrape", url: "https://x.test/" });
  await log.record({ operation: "crawl", url: "https://x.test/", apiKeyId: 7 });
  const { rows } = await h.client.query(
    `SELECT operation, url, api_key_id, created_at IS NOT NULL AS dated
     FROM robots_overrides ORDER BY id`,
  );
  expect(rows).toEqual([
    { operation: "scrape", url: "https://x.test/", api_key_id: null, dated: true },
    { operation: "crawl", url: "https://x.test/", api_key_id: 7, dated: true },
  ]);
});
