import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { expect, it } from "vitest"

const root = new URL("../../../", import.meta.url)
const guide = () =>
  readFileSync(new URL("packages/docs/src/content/docs/guides/workflows.mdx", root), "utf8")

it("documents how to configure bounded poison batch retries and alarm on quarantine", () => {
  for (const setting of [
    "maxReceiveCount",
    "MaximumRetryAttempts",
    "MaximumRecordAgeInSeconds",
    "BisectBatchOnFunctionError",
    "OnFailure",
    "ApproximateNumberOfMessagesVisible",
  ]) {
    expect(guide()).toContain(setting)
  }
})

it("documents scoped runtime, event-source, dispatcher, blob GC and deployment permissions", () => {
  for (const action of [
    "dynamodb:ConditionCheckItem",
    "/index/workflowDue",
    "dynamodb:GetShardIterator",
    "sqs:ReceiveMessage",
    "sqs:SendMessage",
    "s3:GetObjectVersion",
    "s3:DeleteObjectVersion",
    "kms:GenerateDataKey",
    "dynamodb:CreateTable",
  ]) {
    expect(guide()).toContain(action)
  }
})

it("documents callback tokens as unsigned routing identifiers and recommends signed expiring envelopes", () => {
  expect(guide()).toMatch(/unsigned.*routing identifiers/)
  expect(guide()).toMatch(/signed, expiring, audience-bound/)
})

it("documents run on the WorkflowDriver service instance", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8")
  expect(readme).toContain("WorkflowDriver.use((driver) => driver.run())")
})

it("lets the changeset gate accept a new package while rejecting unchanged existing manifests", () => {
  const ci = readFileSync(new URL(".github/workflows/ci.yml", root), "utf8")
  const gate = ci
    .split("- name: Require changeset or version bump\n")[1]!
    .split(/\n\s*(?:# `release.yml`|- name:)/)[0]!
    .replace(/^ {8}run: \|\n/, "")
    .replace(/^ {10}/gm, "")
    .replaceAll("$" + "{{ github.base_ref }}", "main")
  const stub = [
    "function git() {",
    '  if [ "$1" = fetch ]; then return 0; fi',
    '  if [[ "$*" == *effect-dynamodb-workflow/package.json && "$1" = show && "$NEW_PACKAGE" = true ]]; then',
    "    return 128",
    "  fi",
    '  if [ "$1" = show ]; then',
    `    cat "\${2#*:}"`,
    "    return",
    "  fi",
    "  return 2",
    "}",
    "function ls() { return 1; }",
  ].join("\n")
  const run = (isNew: boolean) =>
    spawnSync("bash", ["-c", `NEW_PACKAGE=${isNew}\n${stub}\n${gate}`], {
      cwd: root,
      encoding: "utf8",
    })
  expect(run(false).status).toBe(1)
  expect(run(true)).toMatchObject({
    status: 0,
    stdout: expect.stringContaining("Version bump detected"),
  })
})
