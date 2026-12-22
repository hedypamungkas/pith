import { configDefaults, defineConfig } from "vitest/config";

// Five key-free projects (smoke is the sixth — the "no infra on import" gate).
// All run on `npm test`; each is independently runnable via `--project <name>`.
// Zero env vars, zero containers, zero API keys by design (no dotenv setup).
const common = {
  environment: "node" as const,
  testTimeout: 20_000,
};

// Unit tests that use PGlite. A PGlite test missing here fails, because it gets no snapshot.
const pgliteTests = [
  "packages/adapters-pg/tests/unit/**/*.test.ts",
  "packages/adapters-minio/tests/unit/freshnessCache.contract.test.ts",
];

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          ...common,
          name: "unit",
          include: ["packages/**/tests/unit/**/*.test.ts"],
          exclude: [...configDefaults.exclude, ...pgliteTests],
        },
      },
      {
        // Each file starts its own database, which needs a few hundred MB at once. Several
        // starts at the same time can take over 10 seconds on a machine short on memory,
        // so these files run after the other projects, one at a time.
        test: {
          ...common,
          name: "unit-pglite",
          include: pgliteTests,
          globalSetup: ["packages/adapters-pg/tests/helpers/pgliteSnapshot.ts"],
          fileParallelism: false,
          sequence: { groupOrder: 1 },
        },
      },
      {
        test: {
          ...common,
          name: "smoke",
          include: ["packages/**/tests/smoke/**/*.test.ts"],
        },
      },
      {
        test: {
          ...common,
          name: "integration-real",
          include: ["packages/**/tests/integration-real/**/*.test.ts"],
        },
      },
      {
        // Starts real browsers, which can starve other tests of CPU. So these
        // files run after the other projects, one at a time.
        test: {
          ...common,
          name: "browser",
          include: ["packages/**/tests/browser/**/*.test.ts"],
          fileParallelism: false,
          sequence: { groupOrder: 2 },
        },
      },
      {
        test: {
          ...common,
          name: "integration-nock",
          include: ["packages/**/tests/integration-nock/**/*.test.ts"],
        },
      },
      {
        test: {
          ...common,
          name: "accuracy",
          include: ["packages/**/tests/accuracy/**/*.test.ts"],
        },
      },
      // Calls a real model, so it only exists when asked for by name
      // (`npm run benchmark:live`); `npm test` must never spend money.
      ...(process.env.PITH_LIVE_BENCHMARK === "1"
        ? [
            {
              test: {
                ...common,
                name: "live",
                include: ["packages/**/tests/live/**/*.test.ts"],
              },
            },
          ]
        : []),
    ],
  },
});
