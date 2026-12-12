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

it("applies both release gates to a new package even when existing versions are unchanged", () => {
  const ci = readFileSync(new URL(".github/workflows/ci.yml", root), "utf8")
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
    "function gh() {",
    '  if [[ "$*" == *"--json labels"* ]]; then return 0; fi',
    '  if [ "$2" = list ]; then',
    "    echo 295",
    '    if [ "$RELEASE_WORK" = true ]; then echo 294; fi',
    "    return 0",
    "  fi",
    '  if [[ "$*" == *"--json files"* ]]; then echo packages/effect-dynamodb-workflow/src/index.ts; return 0; fi',
    '  if [[ "$*" == *"--json title"* ]]; then echo "Pending release work"; return 0; fi',
    "  return 2",
    "}",
  ].join("\n")
  const run = (step: string, isNew: boolean, releaseWork = false) => {
    const gate = ci
      .split(`- name: ${step}\n`)[1]!
      .split("        run: |\n")[1]!
      .split(/\n(?= {0,9}\S)/)[0]!
      .replace(/^ {10}/gm, "")
      .replaceAll("$" + "{{ github.base_ref }}", "main")
      .replaceAll("$" + "{{ github.event.pull_request.number }}", "295")
    return spawnSync(
      "bash",
      ["-c", `set -e\nNEW_PACKAGE=${isNew}\nRELEASE_WORK=${releaseWork}\n${stub}\n${gate}`],
      { cwd: root, encoding: "utf8" },
    )
  }

  const changeset = "Require changeset or version bump"
  expect(run(changeset, false).status).toBe(1)
  expect(run(changeset, true)).toMatchObject({
    status: 0,
    stdout: expect.stringContaining("Version bump detected"),
  })

  const mergeOrder = "Version bump must merge last"
  expect(run(mergeOrder, false, true)).toMatchObject({
    status: 0,
    stdout: expect.stringContaining("ordering gate does not apply"),
  })
  expect(run(mergeOrder, true, true)).toMatchObject({
    status: 1,
    stdout: expect.stringContaining("#294  Pending release work"),
  })
  expect(run(mergeOrder, true)).toMatchObject({
    status: 0,
    stdout: expect.stringContaining("No other open release work"),
  })
}, 20_000)
