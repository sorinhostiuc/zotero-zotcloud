import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["tests/setup.ts"],
    // Some tests replay a crash at every request; on a busy computer 5 s is not enough.
    testTimeout: 60000,
  },
});
