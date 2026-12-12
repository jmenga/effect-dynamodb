import { execFileSync, spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"

const packages = [
  "effect-dynamodb",
  "@effect-dynamodb/schema",
  "@effect-dynamodb/geo",
  "@effect-dynamodb/workflow",
  "@effect-dynamodb/language-service",
]

function isPublished({ name, version }) {
  const spec = `${name}@${version}`
  const lookup = spawnSync("npm", ["view", spec, "version", "--json", "--prefer-online"], {
    encoding: "utf8",
  })
  if (lookup.error) throw lookup.error
  const output = lookup.stdout.trim()
  if (lookup.status === 0 && output === JSON.stringify(version)) return true
  if (lookup.status === 1) {
    // npm emits structured error output with --json. Empty output and other
    // errors must fail detection rather than enable publication.
    try {
      if (JSON.parse(output)?.error?.code === "E404") return false
    } catch {
      // Report the original command output below.
    }
  }
  throw new Error(`Could not verify ${spec}: ${lookup.stderr.trim() || output}`)
}

const [mode, planFile] = process.argv.slice(2)
if (mode === "plan") {
  const workspace = JSON.parse(
    execFileSync("pnpm", ["-r", "list", "--depth", "-1", "--json"], { encoding: "utf8" }),
  )
  const group = packages.map((name) => {
    const entry = workspace.find((pkg) => pkg.name === name)
    if (!entry?.version || !entry.path) throw new Error(`Workspace package not found: ${name}`)
    return { name, version: entry.version, dir: entry.path }
  })
  const toPublish = group.filter((target) => {
    const published = isPublished(target)
    console.error(`${target.name}@${target.version}: ${published ? "already published" : "will publish"}`)
    return !published
  })
  // Tags and GitHub releases are reconciled only on the commit that introduced
  // this version (its first parent holds another version), so a later push to
  // main never tags its own commit with a release it didn't build.
  // Publication is gated the same way: a later commit never publishes what an
  // earlier release left unpublished. A failed lookup fails detection.
  const previous = spawnSync("git", ["show", "HEAD^1:packages/effect-dynamodb/package.json"], {
    encoding: "utf8",
  })
  if (previous.status !== 0) {
    throw new Error(`Could not read the parent commit's version: ${previous.stderr.trim()}`)
  }
  const releaseCommit = JSON.parse(previous.stdout).version !== group[0].version
  console.error(`release commit: ${releaseCommit}`)
  process.stdout.write(JSON.stringify({ group, toPublish, releaseCommit }))
} else if (mode === "verify") {
  // A version npm has just accepted can take several minutes to be served by
  // `npm view`, so an E404 here is retried before the release is called failed.
  const { group } = JSON.parse(readFileSync(planFile, "utf8"))
  const attempts = Number(process.env.RELEASE_VERIFY_ATTEMPTS ?? 30)
  const intervalMs = Number(process.env.RELEASE_VERIFY_INTERVAL_MS ?? 30_000)
  let pending = group
  for (let attempt = 1; ; attempt++) {
    pending = pending.filter((target) => !isPublished(target))
    if (pending.length === 0) break
    const names = pending.map((target) => `${target.name}@${target.version}`).join(", ")
    if (attempt >= attempts) throw new Error(`Unavailable on npm after ${attempts} checks: ${names}`)
    console.error(`Waiting for npm to serve ${names} (check ${attempt} of ${attempts})`)
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
} else {
  throw new Error("Expected plan or verify <plan-file>")
}
