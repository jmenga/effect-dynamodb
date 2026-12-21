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
