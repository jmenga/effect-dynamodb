import { afterEach, expect, it, vi } from "vitest"

afterEach(() => {
  vi.unstubAllEnvs()
  vi.resetModules()
})

it("fails connected setup when the configured DynamoDB endpoint is unavailable", async () => {
  vi.stubEnv("DYNAMODB_ENDPOINT", "http://127.0.0.1:0")
  vi.stubEnv("WORKFLOW_SKIP_UNAVAILABLE_LOCAL", "false")
  await expect(import("./helpers/Connected.js")).rejects.toMatchObject({
    _tag: "ConnectedServiceUnavailable",
    service: "DynamoDB Local",
  })
}, 30_000)

it("only allows an unavailable connected service to skip when opted in locally", async () => {
  vi.stubEnv("DYNAMODB_ENDPOINT", "http://127.0.0.1:0")
  vi.stubEnv("WORKFLOW_SKIP_UNAVAILABLE_LOCAL", "true")
  vi.stubEnv("CI", "false")
  const { describeConnected } = await import("./helpers/Connected.js")
  expect(describeConnected).toBeDefined()
  vi.resetModules()
  vi.stubEnv("CI", "true")
  await expect(import("./helpers/Connected.js")).rejects.toMatchObject({
    _tag: "ConnectedServiceUnavailable",
    service: "DynamoDB Local",
  })
}, 30_000)
