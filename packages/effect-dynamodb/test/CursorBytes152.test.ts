/**
 * Captured once with helpers/CursorPages and the npm releases of effect-dynamodb and
 * @effect-dynamodb/schema 1.52.0, effect 4.2.0. Never regenerate this fixture from the branch.
 */
import { readFileSync } from "node:fs"
import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { bind, capture, populate, recording } from "./helpers/CursorPages.js"

const published = JSON.parse(
  readFileSync(new URL("./fixtures/cursors-1.52.0.json", import.meta.url), "utf8"),
)

describe("1.52.0 page cursors, requests and refusals", () => {
  it.effect("with no setting", () => {
    const { layer, table } = recording()
    return Effect.gen(function* () {
      const db = yield* bind
      yield* populate(db)
      table.take()
      const actual = yield* capture(db, table.take)
      expect(JSON.stringify(actual)).toBe(JSON.stringify(published))
    }).pipe(Effect.provide(layer, { local: true }))
  })
})
