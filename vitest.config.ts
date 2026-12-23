import { defineConfig } from "vitest/config";

// Four key-free projects (smoke is the fifth — the "no infra on import" gate).
// All run on `npm test`; each is independently runnable via `--project <name>`.
// Zero env vars, zero containers, zero API keys by design (no dotenv setup).
const common = {
  environment: "node" as const,
  testTimeout: 20_000,
};

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          ...common,
          name: "unit",
          include: ["packages/**/tests/unit/**/*.test.ts"],
          globalSetup: ["packages/adapters-pg/tests/helpers/pgliteSnapshot.ts"],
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
