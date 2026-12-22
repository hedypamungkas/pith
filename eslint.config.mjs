import tseslint from "typescript-eslint";
import { createNodeResolver, importX } from "eslint-plugin-import-x";
import prettierConfig from "eslint-config-prettier";

export default tseslint.config(
  {
    ignores: [
      "**/dist/**",
      "**/node_modules/**",
      "**/coverage/**",
      "**/.git/**",
    ],
  },
  ...tseslint.configs.recommended,
  {
    files: ["**/*.{ts,mts}"],
    plugins: { "import-x": importX },
    settings: {
      // Sources import "./x.js" for x.ts. Without this mapping the rule cannot
      // resolve any import and silently passes everything.
      "import-x/resolver-next": [
        createNodeResolver({ extensionAlias: { ".js": [".ts", ".js"] } }),
      ],
    },
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "warn",
        { argsIgnorePattern: "^_" },
      ],
      // The architectural invariant: the OSS core must never import host
      // infrastructure. The hard guard is the smoke test
      // (no-infra-on-import.test.ts); these zones make a static import of any
      // adapter package fail lint too. Belt-and-suspenders.
      "import-x/no-restricted-paths": [
        "error",
        {
          zones: [
            {
              target: "./packages/core/src/**/*",
              from: "./packages/**/{db,queue,storage,config,billing,gdpr,pilot}/**/*",
              message:
                "The OSS core must not import host infrastructure (db/queue/storage/config/billing/gdpr/pilot). Inject it via a CorePorts adapter instead.",
            },
            {
              target: "./packages/core/src/**/*",
              from: "./packages/adapters-*/**/*",
              message:
                "The OSS core must not import adapter packages (@use-pith/adapters-* pull pg/minio/bullmq). Inject a backend via a CorePorts adapter instead.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["packages/core/src/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        { paths: ["pg", "ioredis", "bullmq", "minio", "kafkajs"] },
      ],
      "no-restricted-globals": [
        "error",
        {
          name: "fetch",
          message: "Use guardedFetch (src/fetch/guardedFetch.ts) for any URL that a caller or a page supplies.",
        },
      ],
      "no-restricted-properties": [
        "error",
        { object: "globalThis", property: "fetch", message: "Use guardedFetch (src/fetch/guardedFetch.ts)." },
      ],
    },
  },
  {
    // These call one service whose address the host configures.
    files: [
      "packages/core/src/auth/vaultTransitKeyProvider.ts",
      "packages/core/src/extract/openAiCompatibleExtractionAdapter.ts",
      "packages/core/src/search/braveSearchAdapter.ts",
    ],
    rules: { "no-restricted-globals": "off" },
  },
  prettierConfig,
);
