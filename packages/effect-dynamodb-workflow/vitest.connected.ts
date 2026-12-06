import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    include: ["test/connected*.test.ts"],
    maxWorkers: 2,
    testTimeout: 60000,
    hookTimeout: 60000,
  },
})
