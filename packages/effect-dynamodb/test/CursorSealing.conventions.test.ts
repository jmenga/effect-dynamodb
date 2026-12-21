/** #309 contracts that a connected run with an endpoint override cannot check. */
import { readFileSync } from "node:fs"
import { expect, it } from "vitest"

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8")

for (const file of ["./connected.cursor-sealing.test.ts", "../examples/guide-cursor-sealing.ts"]) {
  it(`${file} uses the standard DynamoDB Local default and allows an override`, () => {
    const endpoint = read(file).match(
      /Config\.String\("DYNAMODB_ENDPOINT"\)\.pipe\(\s*Config\.withDefault\("([^"]+)"\)/,
    )
    expect(endpoint?.[1]).toBe("http://localhost:8000")
  })
}
