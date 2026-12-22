import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HostPacer } from "../../src/crawl/hostPacer.js";

describe("HostPacer", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 0 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

  it("caps jobs per host in request order, and hosts independently", async () => {
    const pacer = new HostPacer(2);
    const log: string[] = [];
    let active = 0;
    let peak = 0;
    const job = (name: string) => async () => {
      log.push(`${name}@${Date.now()}`);
      peak = Math.max(peak, ++active);
      await sleep(100);
      active -= 1;
    };
    const all = Promise.all([
      ...["a1", "a2", "a3", "a4", "a5"].map((n) => pacer.run("a", 0, job(n))),
      pacer.run("b", 0, job("b1")),
    ]);
    await vi.runAllTimersAsync();
    await all;
    expect(log).toEqual(["a1@0", "a2@0", "b1@0", "a3@100", "a4@100", "a5@200"]);
    expect(peak).toBe(3); // two on host a, one on host b
  });

  it("spaces out starts by the delay, also after an idle period", async () => {
    const pacer = new HostPacer(4);
    const starts: number[] = [];
    const job = async () => {
      starts.push(Date.now());
    };
    const first = Promise.all([1, 2, 3].map(() => pacer.run("a", 1000, job)));
    await vi.runAllTimersAsync();
    await first;
    await vi.advanceTimersByTimeAsync(5000);
    const later = pacer.run("a", 1000, job);
    await vi.runAllTimersAsync();
    await later;
    expect(starts.slice(0, 3)).toEqual([0, 1000, 2000]);
    expect(starts[3]).toBeGreaterThanOrEqual(7000);
  });

  it("keeps requests a full delay apart when connecting takes a varying time", async () => {
    const pacer = new HostPacer(4);
    const arrivals: number[] = [];
    const page = (connectMs: number) => async () => {
      await sleep(connectMs);
      arrivals.push(Date.now()); // the site sees the request
      await sleep(20);
    };
    const all = Promise.all([250, 5, 120, 0].map((ms) => pacer.run("a", 300, page(ms))));
    await vi.runAllTimersAsync();
    await all;
    const gaps = arrivals.slice(1).map((t, i) => t - arrivals[i]!);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(300);
  });

  it("does not hold up other hosts, or jobs without a delay, during a slow page", async () => {
    const pacer = new HostPacer(4);
    const starts: string[] = [];
    const job = (name: string, ms: number) => async () => {
      starts.push(`${name}@${Date.now()}`);
      await sleep(ms);
    };
    const all = Promise.all([
      pacer.run("slow", 300, job("slow1", 10_000)),
      pacer.run("slow", 300, job("slow2", 0)),
      pacer.run("slow", 0, job("no-delay", 0)),
      pacer.run("other", 300, job("other1", 0)),
      pacer.run("other", 300, job("other2", 0)),
    ]);
    await vi.runAllTimersAsync();
    await all;
    expect(starts.sort()).toEqual(["no-delay@0", "other1@0", "other2@300", "slow1@0", "slow2@10300"]);
  });

  it("lets the next page start a full delay after one that failed", async () => {
    const pacer = new HostPacer(1);
    const failed = pacer.run("a", 300, async () => {
      await sleep(1000);
      throw new Error("timed out");
    });
    const next = pacer.run("a", 300, async () => Date.now());
    const results = Promise.allSettled([failed, next]);
    await vi.runAllTimersAsync();
    expect(await results).toMatchObject([
      { status: "rejected" },
      { status: "fulfilled", value: 1300 },
    ]);
  });

  it("frees the slot when a job fails", async () => {
    const pacer = new HostPacer(1);
    await expect(pacer.run("a", 0, () => Promise.reject(new Error("x")))).rejects.toThrow("x");
    await expect(pacer.run("a", 0, async () => "ok")).resolves.toBe("ok");
  });

  it("rejects a limit below 1", () => {
    expect(() => new HostPacer(0)).toThrow(/at least 1/);
  });
});
