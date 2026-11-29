import { defineConfig } from "vitest/config";

// Unit and integration (router + mocked DB) tests. tests/connector/*.test.mjs
// are node:test suites that hit a local database, so they are deliberately
// outside this include.
export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/unit/**/*.test.{js,mjs}", "tests/integration/**/*.test.{js,mjs}"],
    testTimeout: 20000,
  },
});
