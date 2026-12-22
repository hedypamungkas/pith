import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const engines = (path: string | URL): string =>
  JSON.parse(readFileSync(path, "utf8")).engines.node;

// jsdom loads with the main entry, so Pith cannot support a Node version that
// jsdom does not. When a jsdom update changes its range, update `engines` in
// every package.json, the README and the CI matrix.
it.each(["", "packages/core/", "packages/adapters-pg/", "packages/adapters-minio/", "packages/adapters-bullmq/"])(
  "%spackage.json supports the same Node versions as jsdom",
  (dir) => {
    const jsdom = createRequire(import.meta.url).resolve("jsdom/package.json");
    const own = new URL(`../../../../${dir}package.json`, import.meta.url);
    expect(engines(own)).toBe(engines(jsdom));
  },
);
