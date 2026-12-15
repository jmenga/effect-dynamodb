/**
 * Completions for an aggregate list (#305 design §4.6): the editor offers the root model's fields in
 * `list.sk.composite` (inference is blocked there, so the list type parameter's default must be its
 * constraint, never `undefined`), and exactly the list's sort key composites in
 * `list(key, { within: { | } })`. Asked of TypeScript's own language service, over a file beside
 * the `effect-dynamodb` sources.
 */

import ts from "typescript"
import { describe, expect, it } from "vitest"

// Vitest defines it; the package's types have no Node globals.
declare const __dirname: string
const src = ts.sys.resolvePath(`${__dirname}/../../effect-dynamodb/src`)
const probeFile = `${src}/__aggregate_list_completions__.ts`

type Cursor = "composite" | "within" | "prefix" | "dimension" | "option" | "zwithin"

/** The list's sort key half, with the cursor where it's asked. */
const sortKey = (cursor: Cursor): string => {
  switch (cursor) {
    case "composite":
      return '{ field: "gsi1sk", composite: ["/*|*/"] }'
    case "within":
      return '{ field: "gsi1sk", composite: ["region", "placedAt"] }'
    case "prefix":
      return '{ field: "gsi1sk", prefix: ["/*|*/"], zorder: ["status"] }'
    case "dimension":
      return '{ field: "gsi1sk", zorder: [{ field: "/*|*/" }] }'
    case "option":
      return '{ field: "gsi1sk", zorder: [{ field: "placedAt", /*|*/ }] }'
    case "zwithin":
      return '{ field: "gsi1sk", prefix: ["region"], zorder: ["status", { field: "placedAt", from: "2026-01-01", unit: "days", bits: 9 }] }'
  }
}

const source = (cursor: Cursor, make: "operational" | "pure") => `
import { Schema } from "effect"
import * as DynamoSchema from "@effect-dynamodb/schema/DynamoSchema.js"
import * as Aggregate from ${make === "pure" ? '"@effect-dynamodb/schema/Aggregate.js"' : '"./Aggregate.js"'}
import * as Entity from "./Entity.js"
import * as Table from "./Table.js"

class Sale extends Schema.Class<Sale>("Sale")({
  id: Schema.String,
  region: Schema.String,
  status: Schema.Literals(["new", "paid"]),
  placedAt: Schema.DateTimeUtc,
}) {}
class Anchor extends Schema.Class<Anchor>("Anchor")({ anchorId: Schema.String }) {}

const schema = DynamoSchema.make({ name: "app", version: 1 })
const Anchors = Entity.make({
  model: Anchor,
  entityType: "Anchor",
  primaryKey: { pk: { field: "pk", composite: ["anchorId"] }, sk: { field: "sk", composite: [] } },
})
const MainTable = Table.make({ schema, entities: { Anchors } })

const Sales = Aggregate.make(Sale, {
  table: MainTable,
  schema,
  pk: { field: "pk", composite: ["id"] },
  collection: ${make === "pure" ? '{ index: "lsi1", name: "sales", sk: { field: "lsi1sk", composite: [] } }' : '{ name: "sales" }'},
  list: {
    index: "gsi1",
    name: "salesearch",
    pk: { field: "gsi1pk", composite: [] },
    sk: ${sortKey(cursor)},
  },
  root: { entityType: "SaleRoot" },
  edges: {},
})

${cursor === "within" || cursor === "zwithin" ? "Sales.list(undefined, { within: { /*|*/ } })" : ""}
`

const completionsAt = (
  cursor: Cursor,
  make: "operational" | "pure" = "operational",
): ReadonlyArray<string> => {
  const text = source(cursor, make)
  // In `composite`, the marker sits inside the quotes of a string literal.
  const position = text.indexOf("/*|*/")
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    strict: true,
    exactOptionalPropertyTypes: true,
    noUncheckedIndexedAccess: true,
    skipLibCheck: true,
  }
  const host: ts.LanguageServiceHost = {
    getScriptFileNames: () => [probeFile],
    getScriptVersion: () => "1",
    getScriptSnapshot: (file) => {
      if (file === probeFile) return ts.ScriptSnapshot.fromString(text)
      const content = ts.sys.readFile(file)
      return content === undefined ? undefined : ts.ScriptSnapshot.fromString(content)
    },
    getCurrentDirectory: () => src,
    getCompilationSettings: () => options,
    getDefaultLibFileName: (o) => ts.getDefaultLibFilePath(o),
    fileExists: (file) => file === probeFile || ts.sys.fileExists(file),
    readFile: (file) => (file === probeFile ? text : ts.sys.readFile(file)),
    readDirectory: ts.sys.readDirectory,
    directoryExists: ts.sys.directoryExists,
    getDirectories: ts.sys.getDirectories,
  }
  const service = ts.createLanguageService(host, ts.createDocumentRegistry())
  const completions = service.getCompletionsAtPosition(probeFile, position, {})
  return (completions?.entries ?? []).map((entry) => entry.name).sort()
}

describe("aggregate list completions (#305)", () => {
  for (const make of ["operational", "pure"] as const) {
    it(`${make}: list.sk.prefix completes the root model's fields`, { timeout: 120_000 }, () => {
      expect(completionsAt("prefix", make)).toEqual(["id", "placedAt", "region", "status"])
    })

    it(
      `${make}: a dimension's field completes the root model's fields`,
      { timeout: 120_000 },
      () => {
        expect(completionsAt("dimension", make)).toEqual(["id", "placedAt", "region", "status"])
      },
    )

    it(`${make}: a date dimension's entry completes its options`, { timeout: 120_000 }, () => {
      expect(completionsAt("option", make)).toEqual(["bits", "from", "unit"])
    })

    it(`${make}: list.sk.composite completes the root model's fields`, { timeout: 120_000 }, () => {
      expect(completionsAt("composite", make)).toEqual(["id", "placedAt", "region", "status"])
    })
  }

  it(
    "within on a Z-order list completes its prefix composites and dimensions",
    { timeout: 120_000 },
    () => {
      expect(completionsAt("zwithin")).toEqual(["placedAt", "region", "status"])
    },
  )

  it("list.sk.composite completes the root model's fields", { timeout: 120_000 }, () => {
    expect(completionsAt("composite")).toEqual(["id", "placedAt", "region", "status"])
  })

  it("within completes exactly the list's sort key composites", { timeout: 120_000 }, () => {
    expect(completionsAt("within")).toEqual(["placedAt", "region"])
  })
})
