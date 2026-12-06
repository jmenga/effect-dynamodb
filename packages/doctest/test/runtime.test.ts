/**
 * Runtime integration tests — execute example files against DynamoDB Local.
 *
 * Prerequisites:
 *   docker run -p 8000:8000 amazon/dynamodb-local
 *
 * Run:
 *   pnpm --filter @effect-dynamodb/doctest test:connected
 */

import { execFileSync } from "node:child_process"
import { Config, Effect } from "effect"
import { describe, it } from "vitest"
import { examples } from "./examples.js"

const ENDPOINT = Effect.runSync(
  Config.String("DYNAMODB_ENDPOINT").pipe(Config.withDefault("http://localhost:8000")),
)

// Skip all tests if DynamoDB Local is not available
let dynamoAvailable = false
try {
  const res = await fetch(ENDPOINT, { method: "POST", signal: AbortSignal.timeout(1000) }).catch(
    () => null,
  )
  dynamoAvailable = res !== null
} catch {
  dynamoAvailable = false
}

const describeConnected = dynamoAvailable ? describe : describe.skip

describeConnected("Example runtime execution", () => {
  for (const { name, cwd, file, path } of examples) {
    it(`${name}/examples/${file} runs successfully`, () => {
      // Inherit parent env naturally — DYNAMODB_ENDPOINT (if set) flows through;
      // otherwise the child resolves its own Config.withDefault.
      execFileSync("npx", ["tsx", path], {
        timeout: 30_000,
        cwd,
        stdio: "pipe",
      })
    })
  }
})
