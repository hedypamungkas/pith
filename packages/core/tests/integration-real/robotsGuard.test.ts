import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Real loopback HTTP on purpose — this suite tests robots.txt fetch/parse/cache
// mechanics, not the SSRF guard (unit/ssrfGuard.test.ts covers that).
vi.mock("../../src/fetch/ssrfGuard.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/fetch/ssrfGuard.js")>();
  return { ...actual, assertPublicHost: vi.fn().mockResolvedValue(undefined) };
});

import { createRobotsResolver } from "../../src/fetch/robotsGuard.js";
import { ROBOTS_USER_AGENT_TOKEN } from "../../src/fetch/userAgent.js";

function listen(server: Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve(`http://127.0.0.1:${port}`);
    });
  });
}

describe("createRobotsResolver", () => {
  let disallowingServer: Server;
  let disallowingOrigin: string;
  let missingServer: Server;
  let missingOrigin: string;

  beforeAll(async () => {
    disallowingServer = createServer((req, res) => {
      if (req.url === "/robots.txt") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end(`User-agent: ${ROBOTS_USER_AGENT_TOKEN}\nDisallow: /private\n`);
        return;
      }
      res.writeHead(200);
      res.end("ok");
    });
    disallowingOrigin = await listen(disallowingServer);

    missingServer = createServer((_req, res) => {
      res.writeHead(404);
      res.end("not found");
    });
    missingOrigin = await listen(missingServer);
  });

  afterAll(async () => {
    await new Promise((resolve) => disallowingServer.close(resolve));
    await new Promise((resolve) => missingServer.close(resolve));
  });

  it("disallows a path a site's robots.txt blocks for this bot's user-agent", async () => {
    const robots = createRobotsResolver();
    expect(await robots.isAllowed(`${disallowingOrigin}/private/secret`)).toBe(
      false,
    );
  });

  it("allows a path not covered by any Disallow rule", async () => {
    const robots = createRobotsResolver();
    expect(await robots.isAllowed(`${disallowingOrigin}/public/page`)).toBe(true);
  });

  it("allows everything when robots.txt is missing (404)", async () => {
    const robots = createRobotsResolver();
    expect(await robots.isAllowed(`${missingOrigin}/anything`)).toBe(true);
  });

  it("caches robots.txt within the TTL and refreshes after expiry (injected clock)", async () => {
    let fetchCount = 0;
    const countingServer = createServer((req, res) => {
      if (req.url === "/robots.txt") {
        fetchCount += 1;
        res.writeHead(200);
        res.end("");
        return;
      }
      res.writeHead(200);
      res.end("ok");
    });
    const origin = await listen(countingServer);

    let clock = 1_000_000;
    const robots = createRobotsResolver({ cacheTtlMs: 1000, clock: () => clock });

    await robots.isAllowed(`${origin}/a`);
    await robots.isAllowed(`${origin}/b`); // cached — no new fetch
    expect(fetchCount).toBe(1);

    clock += 2000; // advance past the TTL
    await robots.isAllowed(`${origin}/c`); // refresh
    expect(fetchCount).toBe(2);

    await new Promise((r) => countingServer.close(r));
  });

  describe("cache eviction", () => {
    const fetches: string[] = [];
    let servers: Server[];
    let a: string;
    let b: string;
    let c: string;

    beforeAll(async () => {
      servers = ["a", "b", "c"].map((name) =>
        createServer((_req, res) => {
          fetches.push(name);
          res.writeHead(200).end("");
        }),
      );
      [a, b, c] = (await Promise.all(servers.map(listen))) as [string, string, string];
    });
    afterAll(() => Promise.all(servers.map((s) => new Promise((r) => s.close(r)))));
    beforeEach(() => {
      fetches.length = 0;
    });

    it("drops the oldest origin once maxCacheEntries is reached", async () => {
      const robots = createRobotsResolver({ maxCacheEntries: 2 });
      for (const url of [a, b, a, c, b, a]) await robots.isAllowed(`${url}/`);
      // c evicts a, the oldest; b is still cached; a has to be fetched again.
      expect(fetches).toEqual(["a", "b", "c", "a"]);
    });

    it("counts a refreshed origin as new", async () => {
      let clock = 0;
      const robots = createRobotsResolver({
        maxCacheEntries: 2,
        cacheTtlMs: 1000,
        clock: () => clock,
      });
      await robots.isAllowed(`${a}/`);
      clock = 900;
      await robots.isAllowed(`${b}/`);
      clock = 1100; // a has expired, so it is fetched again and becomes newer than b
      for (const url of [a, c, a, b]) await robots.isAllowed(`${url}/`);
      expect(fetches).toEqual(["a", "b", "a", "c", "b"]);
    });

    it.each([0, Number.NaN])("rejects the invalid limit %s", (maxCacheEntries) => {
      expect(() => createRobotsResolver({ maxCacheEntries })).toThrow(RangeError);
    });
  });
});
