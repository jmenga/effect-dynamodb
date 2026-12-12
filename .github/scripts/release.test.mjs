import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

process.env.RELEASE_VERIFY_ATTEMPTS = "3"
process.env.RELEASE_VERIFY_INTERVAL_MS = "0"

const workflow = readFileSync(new URL("../workflows/release.yml", import.meta.url), "utf8")
const names = [
  "effect-dynamodb",
  "@effect-dynamodb/schema",
  "@effect-dynamodb/geo",
  "@effect-dynamodb/workflow",
  "@effect-dynamodb/language-service",
]
const version = "1.49.0"
const tags = names.map((name) => `${name}@${version}`).concat(`v${version}`)
const detect = "Detect packages with new versions"
const perPackage = "Create per-package GitHub Releases"
const aggregate = "Create aggregate vX.Y.Z tag, release, and PR labels"

function fixture(t, missing, registryError) {
  const dir = mkdtempSync(join(tmpdir(), "workflow-release-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const stateFile = join(dir, "state.json")
  const outputFile = join(dir, "output")
  const state = () => JSON.parse(readFileSync(stateFile, "utf8"))
  const save = (value) => writeFileSync(stateFile, JSON.stringify(value))
  save({
    workspace: names.map((name) => ({ name, version, path: dir })),
    missing,
    registryError,
    tags: [],
    releases: [],
    previousVersion: "1.48.0",
  })
  symlinkSync(fileURLToPath(new URL("..", import.meta.url)), join(dir, ".github"))
  const command = join(dir, "fake.cjs")
  writeFileSync(command, `#!${process.execPath}
const { readFileSync, writeFileSync } = require("node:fs")
const { basename } = require("node:path")
const state = JSON.parse(readFileSync("state.json", "utf8"))
const save = () => writeFileSync("state.json", JSON.stringify(state))
const [action, target, value] = process.argv.slice(2)
switch (basename(process.argv[1])) {
  case "pnpm":
    console.log(JSON.stringify(state.workspace))
    break
  case "npm": {
    const name = target.slice(0, target.lastIndexOf("@"))
    const lagging = (state.lag?.[name] ?? 0) > 0
    if (lagging) {
      state.lag[name]--
      save()
    }
    const code = state.registryError || (state.missing.includes(name) || lagging ? "E404" : undefined)
    if (code) {
      console.log(JSON.stringify({ error: { code } }))
      console.error("npm error code " + code)
      process.exit(1)
    }
    console.log(value === "version" && process.argv.includes("--json") ? JSON.stringify(state.workspace[0].version) : state.workspace[0].version)
    break
  }
  case "git":
    if (action === "show") {
      if (state.previousVersion === null) process.exit(128)
      console.log(JSON.stringify({ version: state.previousVersion }))
      process.exit(0)
    }
    if (action === "show-ref") {
      process.exit(state.tags.includes(process.argv.at(-1).slice("refs/tags/".length)) ? 0 : 1)
    }
    if (action === "tag") {
      if (target === "-l") {
        console.log(state.tags.filter((tag) => tag.startsWith("v")).join("\\n"))
      } else {
        const tag = target === "-a" ? value : target
        if (state.tags.includes(tag)) process.exit(1)
        state.tags.push(tag)
        save()
      }
    }
    break
  case "gh":
    if (action === "release") {
      if (target === "view") process.exit(state.releases.includes(value) ? 0 : 1)
      if (!state.tags.includes(value) || state.releases.includes(value)) process.exit(1)
      state.releases.push(value)
      save()
    }
    break
}
`, { mode: 0o755 })
  for (const name of ["npm", "pnpm", "git", "gh"]) symlinkSync(command, join(dir, name))
  return {
    state,
    save,
    output: () => readFileSync(outputFile, "utf8"),
    run: (step) => {
      const body = workflow.split(`      - name: ${step}\n`)[1]
      const script = body.match(/        run: \|\n((?:          [^\n]*\n|\n)*)/)[1]
        .replace(/^          /gm, "")
        .replaceAll("/tmp/publish.json", join(dir, "publish.json"))
        .replaceAll("${{ github.repository }}", "jmenga/effect-dynamodb")
      return spawnSync("bash", ["-eo", "pipefail", "-c", `export PATH="$PWD:$PATH" GITHUB_OUTPUT="$PWD/output"\n${script}`], {
        cwd: dir,
        encoding: "utf8",
      })
    },
  }
}

const succeeds = (result) => assert.equal(result.status, 0, result.stderr)

test("reconciles all tags and releases after a partial npm publish and on a no-op rerun", (t) => {
  const release = fixture(t, names.slice(3))
  succeeds(release.run(detect))
  assert.match(release.output(), /should_publish=true/)
  release.save({ ...release.state(), missing: [] })
  succeeds(release.run(perPackage))
  succeeds(release.run(aggregate))
  assert.deepEqual(release.state().tags, tags)
  assert.deepEqual(release.state().releases, tags)
  succeeds(release.run(detect))
  assert.match(release.output(), /should_publish=false\s*$/)
  release.save({
    ...release.state(),
    releases: release.state().releases.filter((tag) => tag !== tags[0] && tag !== tags.at(-1)),
  })
  succeeds(release.run(perPackage))
  succeeds(release.run(aggregate))
  assert.deepEqual(release.state().tags, tags)
  assert.deepEqual([...release.state().releases].sort(), [...tags].sort())

  const pending = fixture(t, names.slice(3))
  succeeds(pending.run(detect))
  const premature = pending.run(perPackage)
  assert.notEqual(premature.status, 0)
  assert.match(premature.stderr, /Unavailable on npm after 3 checks: @effect-dynamodb\/workflow@1\.49\.0/)
  assert.deepEqual(pending.state().tags, [], "publication must be confirmed for the entire group")
})

test("reconciles tags only on the commit that introduced the version", (t) => {
  for (const step of [perPackage, aggregate]) {
    const body = workflow.split(`      - name: ${step}\n`)[1]
    assert.match(body, /^        if: steps\.detect\.outputs\.release_commit == 'true'\n/)
  }
  const release = fixture(t, [])
  succeeds(release.run(detect))
  assert.match(release.output(), /release_commit=true/)
  const later = fixture(t, [])
  later.save({ ...later.state(), previousVersion: version })
  succeeds(later.run(detect))
  assert.match(later.output(), /release_commit=false/)
  assert.match(later.output(), /should_publish=false/)

  // A later commit must not publish what an earlier release left unpublished.
  const partial = fixture(t, names.slice(3))
  partial.save({ ...partial.state(), previousVersion: version })
  const detected = partial.run(detect)
  succeeds(detected)
  assert.match(partial.output(), /release_commit=false/)
  assert.match(partial.output(), /should_publish=false/)
  assert.match(detected.stdout, /did not introduce the version/)

  const orphan = fixture(t, [])
  orphan.save({ ...orphan.state(), previousVersion: null })
  const failed = orphan.run(detect)
  assert.notEqual(failed.status, 0)
  assert.match(failed.stderr, /Could not read the parent commit's version/)
})

test("waits for npm to serve a just-published version before tagging", (t) => {
  const release = fixture(t, names.slice(3))
  succeeds(release.run(detect))
  release.save({ ...release.state(), missing: [], lag: { "@effect-dynamodb/workflow": 2 } })
  const result = release.run(perPackage)
  succeeds(result)
  assert.match(result.stderr, /Waiting for npm to serve @effect-dynamodb\/workflow@1\.49\.0/)
  assert.deepEqual(release.state().tags, tags.slice(0, -1))
})

test("fails release detection when npm view returns a registry error other than E404", (t) => {
  const release = fixture(t, [], "E503")
  const result = release.run(detect)
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /E503/)
  assert.deepEqual(release.state().tags, [])
})
