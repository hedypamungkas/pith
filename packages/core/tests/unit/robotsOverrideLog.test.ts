import { describe, expect, it, vi } from "vitest";
import { createEngine, type JobQueue } from "../../src/index.js";

const URL = "https://x.test/";

function setup(record = vi.fn()) {
  const queue = {
    addScrape: vi.fn(async () => ({ fetchedAt: new Date().toISOString() })),
    addExtract: vi.fn(async () => ({})),
    addCrawlPage: vi.fn(async () => []),
  };
  const engine = createEngine({
    queue: queue as unknown as JobQueue,
    extractionBackend: { extract: vi.fn() },
    robotsOverrideLog: { record },
  });
  return { engine, queue, record };
}

describe("robotsOverrideLog", () => {
  it("records every opt-out once, including one served from cache", async () => {
    const { engine, queue, record } = setup();
    const cached = { skipRobotsCheck: true, freshnessTier: "standard" };
    await engine.scrape(URL, cached);
    await engine.scrape(URL, cached);
    expect(queue.addScrape).toHaveBeenCalledTimes(1);
    await engine.extract(URL, {}, { ignoreRobotsTxt: true });
    await engine.crawl(URL, { ignoreRobotsTxt: true, apiKeyId: 7 });
    expect(record.mock.calls.map(([entry]) => entry)).toEqual([
      { operation: "scrape", url: URL },
      { operation: "scrape", url: URL },
      { operation: "extract", url: URL },
      { operation: "crawl", url: URL, apiKeyId: 7 },
    ]);
  });

  it("records nothing without an opt-out", async () => {
    const { engine, record } = setup();
    await engine.scrape(URL);
    await engine.scrape(URL, { skipRobotsCheck: false });
    await engine.extract(URL, {});
    await engine.crawl(URL);
    expect(record).not.toHaveBeenCalled();
  });

  it("does not fetch when the opt-out cannot be recorded", async () => {
    const { engine, queue } = setup(vi.fn().mockRejectedValue(new Error("db down")));
    await expect(engine.scrape(URL, { skipRobotsCheck: true })).rejects.toThrow("db down");
    await expect(engine.extract(URL, {}, { ignoreRobotsTxt: true })).rejects.toThrow("db down");
    await expect(engine.crawl(URL, { ignoreRobotsTxt: true })).rejects.toThrow("db down");
    expect(queue.addScrape).not.toHaveBeenCalled();
    expect(queue.addExtract).not.toHaveBeenCalled();
  });
});
