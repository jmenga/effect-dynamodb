/**
 * Captured once with helpers/CursorPages and the npm releases of effect-dynamodb and
 * @effect-dynamodb/schema 1.52.0, effect 4.2.0. Never regenerate this fixture from the branch.
 */
import { readFileSync } from "node:fs"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Redacted } from "effect"
import { CursorSealing } from "../src/index.js"
import * as CursorSeal from "../src/internal/CursorSeal.js"
import { account, bind, capture, populate, recording } from "./helpers/CursorPages.js"

const published = JSON.parse(
  readFileSync(new URL("./fixtures/cursors-1.52.0.json", import.meta.url), "utf8"),
) as Effect.Success<ReturnType<typeof capture>>
const keys = { k1: Redacted.make(new Uint8Array(32).fill(1)) }

describe("1.52.0 page cursors, requests and refusals", () => {
  it.effect("keeps the published request bytes for counts without a cursor", () => {
    const { layer, table } = recording()
    return Effect.gen(function* () {
      const db = yield* bind
      yield* populate(db)
      table.take()
      const d = db.entities.Devices
      for (const [name, query] of [
        ["legacy", d.byAccount(account)],
        ["scan", d.scan()],
        ["overread", d.byAccount(account).filter({ fleet: "f-2" }).pageSize(6)],
      ] as const) {
        // Derived, not recorded: 1.52.0 sends the pinned first fetch with Select added.
        // This pins the COUNT loop; the history-row loop is pinned by its code being
        // unchanged from 1.52.0 apart from the cursor start, undefined without a cursor.
        const sent = published.cases.find((page) => page.name === name)!.sent
        const expected = sent.map(({ command, input }) => ({
          command,
          input: { ...input, Select: "COUNT" },
        }))
        expect(yield* query.limit(2).count()).toBe(2)
        expect(JSON.stringify(table.take()), name).toBe(JSON.stringify(expected))
      }
    }).pipe(Effect.provide(layer, { local: true }))
  })

  for (const [mode, setting] of [
    ["no setting", Layer.empty],
    ["disabled", CursorSealing.disabled],
    ["open only", CursorSealing.layer({ keys })],
    ["open only with compress", CursorSealing.layer({ keys, compress: true })],
  ] as const) {
    it.effect(mode, () => {
      const { layer, table } = recording()
      return Effect.gen(function* () {
        const db = yield* bind
        yield* populate(db)
        table.take()
        const actual = yield* capture(db, table.take)
        expect(JSON.stringify(actual)).toBe(JSON.stringify(published))
      }).pipe(Effect.provide(Layer.merge(layer, setting), { local: true }))
    })
  }

  for (const options of [
    { acceptUnsealed: true },
    { acceptUnsealed: false },
    { acceptUnsealed: true, compress: true },
    { acceptUnsealed: false, compress: true },
  ]) {
    const mode = options.compress ? "compressed and sealed" : "sealed"
    it.effect(
      `${mode} (acceptUnsealed: ${options.acceptUnsealed}) opens to the same bytes and resumes with the same requests`,
      () => {
        const { layer, table } = recording()
        const setting = CursorSealing.layer({ keys, seal: "k1", ...options })
        return Effect.gen(function* () {
          const db = yield* bind
          yield* populate(db)
          table.take()
          const actual = yield* capture(db, table.take)
          expect(actual.cases).toHaveLength(published.cases.length)
          for (const [i, page] of actual.cases.entries()) {
            expect(page.cursor, page.name).toMatch(/^s1\.k1\.[A-Za-z0-9_-]+$/)
            const cursor = yield* CursorSeal.open(page.cursor, "Device", "query.startFrom")
            expect(JSON.stringify({ ...page, cursor }), page.name).toBe(
              JSON.stringify(published.cases[i]),
            )
          }
          if (options.acceptUnsealed) {
            expect(JSON.stringify(actual.refusals)).toBe(JSON.stringify(published.refusals))
          }
        }).pipe(Effect.provide(Layer.merge(layer, setting), { local: true }))
      },
    )
  }
})
