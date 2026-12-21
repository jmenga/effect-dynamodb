/** #309 project conventions that the runtime tests cannot check. */
import { readFileSync } from "node:fs"
import ts from "typescript"
import { expect, it } from "vitest"
import { parse } from "./helpers/SourceImports.js"

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8")

for (const file of ["./connected.cursor-sealing.test.ts", "../examples/guide-cursor-sealing.ts"]) {
  it(`${file} uses the standard DynamoDB Local default and allows an override`, () => {
    const endpoint = read(file).match(
      /Config\.String\("DYNAMODB_ENDPOINT"\)\.pipe\(\s*Config\.withDefault\("([^"]+)"\)/,
    )
    expect(endpoint?.[1]).toBe("http://localhost:8000")
  })
}

it("uses explicit lambdas for the Effect catch handlers in CursorSeal", () => {
  const tacit: string[] = []
  function visit(node: ts.Node) {
    if (ts.isPropertyAssignment(node) && node.name.getText() === "catch") {
      if (!ts.isArrowFunction(node.initializer)) tacit.push(node.getText())
    }
    ts.forEachChild(node, visit)
  }
  visit(parse("CursorSeal.ts", read("../src/internal/CursorSeal.ts")))
  expect(tacit).toEqual([])
})

const design = read("../../../docs/designs/sealed-cursors.md").replace(/\n +/g, " ")
const guide = read("../../docs/src/content/docs/guides/cursor-sealing.mdx")
const section = (n: number) => design.split(`\n## ${n}. `)[1]!.split("\n## ")[0]!
const limit = (n: number) =>
  section(19)
    .split("\n")
    .find((line) => line.startsWith(`${n}. `)) ?? ""

it("documents the plain count exception in both the terminal contract and its test plan", () => {
  expect(limit(18)).toMatch(/plain .*count.*beginning.*filterBy.*resumes/i)
  for (const n of [7, 14]) expect(section(n)).toContain("named limit 18")
})

it("documents which refusal wins when a cursor and a key are both invalid", () => {
  expect(limit(19)).toMatch(/cursor refusal.*first.*EDD-9096.*EDD-9094/i)
  expect(guide).toMatch(/cursor refusal .*first/i)
})

it("documents the layerConfig code change from M1 to M2", () => {
  expect(section(3)).toMatch(/Config<string>.*M1.*M2.*code change/)
  expect(guide).toMatch(/M1 to M2.*`seal`.*code deployment.*acceptUnsealed/)
})

it("names the unguarded wire helpers and both ways to seal a new page", () => {
  expect(limit(20)).toMatch(/CursorWire\.ts.*Query\.execute.*CursorSeal\.sealPage/)
  expect(section(7)).toContain("named limit 20")
})
