import { defineConfig } from "vitest/config";

// Unit tests only. tests/connector/*.test.mjs are node:test suites that hit a
// local database, so they are deliberately outside this include.
export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/unit/**/*.test.{js,mjs}"],
    testTimeout: 20000,
  },
});
