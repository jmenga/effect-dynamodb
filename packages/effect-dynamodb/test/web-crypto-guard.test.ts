/** #309: no package may depend on Node crypto, directly or through another local module. */
import { readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { describe, expect, it } from "vitest"
import { imports, packages, parse, resolved, roots, sources } from "./helpers/SourceImports.js"

const cache = new Map<string, string[]>()
const specifiers = (file: string) => {
  const saved = cache.get(file)
  if (saved) return saved
  const specs = imports(parse(file)).map((entry) => entry.specifier)
  cache.set(file, specs)
  return specs
}

const forbidden = (specifier: string) => /^(node:)?crypto(?:$|\/)/.test(specifier)
const violations = (file: string) =>
  specifiers(file)
    .filter(forbidden)
    .map((spec) => `${relative(packages, file)} -> ${spec}`)

const files = roots.flatMap((root) => sources(join(root, "src")))

/** Main entries and exported subpaths, including the schema package's wildcards. */
const entries = roots.flatMap((root) => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    main?: string
    exports?: Record<string, { import: string } | string>
  }
  const paths = new Set<string>()
  if (pkg.main) paths.add(pkg.main)
  for (const value of Object.values(pkg.exports ?? {})) {
    paths.add(typeof value === "string" ? value : value.import)
  }
  return [...paths].flatMap((path) => {
    const source = join(root, path.replace(/^(\.\/)?dist\//, "src/").replace(/\.js$/, ".ts"))
    const [prefix, suffix] = source.split("*")
    if (suffix === undefined) return [source]
    return files.filter((file) => file.startsWith(prefix!) && file.endsWith(suffix))
  })
})

describe("Web Crypto guard", () => {
  it("recognises imports, re-exports, require and dynamic import, ignoring prose", () => {
    const test = parse(
      "sample.ts",
      `
      import "node:crypto"
      import * as C from "crypto"
      export { randomBytes } from "node:crypto"
      import crypto = require("crypto")
      const lazy = () => import("node:crypto")
      const direct = require("crypto")
      type Key = import("node:crypto").KeyObject
      // import "crypto"
      const comment = 'from "node:crypto"'
    `,
    )
    expect(
      imports(test)
        .map((entry) => entry.specifier)
        .filter(forbidden),
    ).toEqual([
      "node:crypto",
      "crypto",
      "node:crypto",
      "crypto",
      "node:crypto",
      "crypto",
      "node:crypto",
    ])
  })

  it("no package source imports Node crypto", { timeout: 30_000 }, () => {
    expect(files.some((file) => file.endsWith("internal/CursorSeal.ts"))).toBe(true)
    expect(files.flatMap(violations)).toEqual([])
  })

  it("no package entry reaches Node crypto via the repository's relative imports", () => {
    const queue = [...entries]
    const visited = new Set<string>()
    const errors: string[] = []
    while (queue.length > 0) {
      const file = queue.pop()!
      if (visited.has(file)) continue
      visited.add(file)
      errors.push(...violations(file))
      for (const spec of specifiers(file)) {
        if (!spec.startsWith(".")) continue
        const target = resolved(file, spec)
        if (target && !target.includes("/node_modules/")) queue.push(target)
      }
    }
    expect(visited.size).toBeGreaterThan(50)
    expect(visited.has(join(packages, "effect-dynamodb/src/internal/CursorSeal.ts"))).toBe(true)
    expect(errors).toEqual([])
  })
})
