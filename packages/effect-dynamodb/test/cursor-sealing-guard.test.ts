/** #309 §7. A codec or a bypass in a new place needs a decision about sealing. */
import { join, relative } from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import { imports, packages, parse, resolved, roots, sources } from "./helpers/SourceImports.js"

const src = join(packages, "effect-dynamodb/src")
const allowed = {
  Cursor: ["Query.ts", "Aggregate.ts"],
  CursorSeal: ["Query.ts", "Aggregate.ts", "CursorSealing.ts", "DynamoClient.ts", "EventStore.ts"],
}
type Module = keyof typeof allowed

const codec = new Set(["encodeKeyCursor", "encodeV2", "decode", "decodeKeyCursor"])
const sites = [
  "Query.ts encodeCursor Cursor.encodeKeyCursor",
  "Query.ts plannedCursor Cursor.encodeV2",
  "Query.ts fanOutCursor Cursor.encodeV2",
  "Query.ts resume Cursor.decode",
  "Query.ts resumeFanOut Cursor.decode",
  "Aggregate.ts list Cursor.decodeKeyCursor",
  "Aggregate.ts list Cursor.encodeKeyCursor",
  "Query.ts prepared CursorSeal.open",
  "Query.ts execute CursorSeal.sealPage",
  "Aggregate.ts list CursorSeal.open",
  "Aggregate.ts list CursorSeal.sealPage",
  "DynamoClient.ts makeFromConfig CursorSeal.requireSealing",
  "CursorSealing.ts layer CursorSeal.make",
  "CursorSealing.ts layerConfig CursorSeal.make",
  "EventStore.ts currentVersion CursorSeal.withoutSealing",
  "EventStore.ts headAbove CursorSeal.withoutSealing",
  // No acceptingOpened site until the planned list of #305 exists.
]

/** Anonymous Effect.gen callbacks belong to the named function enclosing them. */
const enclosing = (node: ts.Node): string => {
  for (let p = node.parent; p; p = p.parent) {
    if (ts.isFunctionDeclaration(p) && p.name) return p.name.text
    if (ts.isMethodDeclaration(p)) return p.name.getText()
    if (ts.isFunctionExpression(p) || ts.isArrowFunction(p)) {
      if (ts.isVariableDeclaration(p.parent) || ts.isPropertyAssignment(p.parent)) {
        return p.parent.name.getText()
      }
    }
  }
  return "<module>"
}

const inspect = (source: ts.SourceFile) => {
  const file = relative(src, source.fileName)
  const errors: string[] = []
  const calls: string[] = []
  const bindings = new Map<string, { module: Module; imported: string }>()
  for (const { node, specifier } of imports(source)) {
    const target = resolved(source.fileName, specifier)
    const module = (["Cursor", "CursorSeal"] as const).find(
      (name) => target === join(src, "internal", `${name}.ts`),
    )
    if (!module) continue
    if (!allowed[module].includes(file)) errors.push(`${file} imports ${module}`)
    const clause = ts.isImportDeclaration(node) ? node.importClause : undefined
    const names = clause?.namedBindings
    if (!names || clause?.name) {
      // Re-exports, dynamic imports, require, side-effect and default imports
      // don't establish a local binding we can check. Don't allow them.
      errors.push(`${file} exposes ${module} via ${node.getText()}`)
    } else if (ts.isNamespaceImport(names)) {
      bindings.set(names.name.text, { module, imported: "*" })
    } else {
      for (const entry of names.elements) {
        bindings.set(entry.name.text, { module, imported: (entry.propertyName ?? entry.name).text })
      }
    }
  }

  const check = (id: ts.Identifier) => {
    const binding = bindings.get(id.text)
    if (!binding) return
    const { module } = binding
    let member = binding.imported
    let ref: ts.Node = id
    if (member === "*") {
      const parent = id.parent
      if (ts.isQualifiedName(parent)) return // namespace type, e.g. Cursor.ShardPosition
      if (ts.isPropertyAccessExpression(parent) && parent.expression === id) {
        member = parent.name.text
      } else if (
        ts.isElementAccessExpression(parent) &&
        ts.isStringLiteralLike(parent.argumentExpression)
      ) {
        member = parent.argumentExpression.text
      } else {
        errors.push(`${file} passes on ${module} via ${parent.getText()}`)
        return
      }
      ref = parent
    }
    if (module === "Cursor" && !codec.has(member)) return
    if (module === "CursorSeal" && (member === "Setting" || member === "off")) {
      if (
        file === "CursorSealing.ts" ||
        (member === "Setting" && file === "Query.ts" && enclosing(ref) === "paginateInternal")
      )
        return
    }
    const site = `${file} ${enclosing(ref)} ${module}.${member}`
    if (
      !ts.isCallExpression(ref.parent) ||
      ref.parent.expression !== ref ||
      !sites.includes(site)
    ) {
      errors.push(site)
    } else calls.push(site)
  }
  function visit(node: ts.Node) {
    if (ts.isImportDeclaration(node)) return
    if (ts.isIdentifier(node)) check(node)
    ts.forEachChild(node, visit)
  }
  if (bindings.size > 0) visit(source)
  return { errors, calls }
}

const fixture = (text: string, file = "Query.ts") => inspect(parse(join(src, file), text))

describe("cursor sealing guard", () => {
  it(
    "only the listed files and functions import and use the codecs and bypasses",
    { timeout: 30_000 },
    () => {
      const found = roots.flatMap((root) =>
        sources(join(root, "src")).map((file) => inspect(parse(file))),
      )
      expect(found.flatMap(({ errors }) => errors)).toEqual([])
      // Pin multiplicity too: even another call in the same function is a new site.
      expect(found.flatMap(({ calls }) => calls).sort()).toEqual([...sites].sort())
    },
  )

  for (const [form, declaration, call] of [
    ["namespace", 'import * as C from "./internal/Cursor.js"', "C.decode(text)"],
    ["named", 'import { decode } from "./internal/Cursor.js"', "decode(text)"],
    ["aliased", 'import { decode as read } from "./internal/Cursor.js"', "read(text)"],
    ["indexed", 'import * as C from "./internal/Cursor.js"', 'C["decode"](text)'],
  ]) {
    it(`resolves a ${form} import to the codec and its actual caller`, () => {
      expect(fixture(`${declaration}; const resume = () => ${call}`)).toEqual({
        calls: ["Query.ts resume Cursor.decode"],
        errors: [],
      })
      expect(fixture(`${declaration}; const other = () => ${call}`).errors).toEqual([
        "Query.ts other Cursor.decode",
      ])
      expect(fixture(declaration!, "Entity.ts").errors).toContain("Entity.ts imports Cursor")
    })
  }

  it("catches an aliased relative import from another internal module", () => {
    const other = fixture(
      'import { decode as decodeCursor } from "./Cursor.js"; const open = () => decodeCursor(c)',
      "internal/ListPlan.ts",
    )
    expect(other.errors).toEqual([
      "internal/ListPlan.ts imports Cursor",
      "internal/ListPlan.ts open Cursor.decode",
    ])
  })

  it("rejects a re-export, dynamic import, require or indirect access even inside an allowed file", () => {
    for (const code of [
      'export { decode as read } from "./internal/Cursor.js"',
      'export * from "./internal/CursorSeal.js"',
      'export * as C from "./internal/Cursor.js"',
      'const load = () => import("./internal/CursorSeal.js")',
      'const C = require("./internal/Cursor.js")',
      'import * as C from "./internal/Cursor.js"; const { decode } = C',
      'import { decode } from "./internal/Cursor.js"; export { decode }',
      'import * as C from "./internal/CursorSeal.js"; const off = C.withoutSealing',
    ])
      expect(fixture(code).errors, code).not.toEqual([])
  })

  it("checks both bypasses by their original name", () => {
    for (const name of ["withoutSealing", "acceptingOpened"]) {
      const code = `import { ${name} as bypass } from "./internal/CursorSeal.js"; function read() { bypass(q) }`
      expect(fixture(code).errors).toEqual([`Query.ts read CursorSeal.${name}`])
      expect(fixture(code, "Entity.ts").errors).toContain("Entity.ts imports CursorSeal")
    }
  })
})
