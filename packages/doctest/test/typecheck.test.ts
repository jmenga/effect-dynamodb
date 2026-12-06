/**
 * Type-check validation — verify all example files compile under strict TypeScript.
 */

import { execSync } from "node:child_process"
import { describe, expect, it } from "vitest"

import { examplePackages } from "./examples.js"

describe("Example type-checking", () => {
  it.each(examplePackages)("$name examples type-check", ({ cwd }) => {
    try {
      execSync("npx tsc --noEmit -p tsconfig.examples.json", {
        cwd,
        timeout: 120_000,
        stdio: "pipe",
      })
    } catch (err: unknown) {
      const error = err as { stdout?: Buffer; stderr?: Buffer }
      const output = [error.stdout?.toString() ?? "", error.stderr?.toString() ?? ""]
        .join("\n")
        .trim()
      expect.fail(`Type-check failed:\n${output}`)
    }
  })
})
