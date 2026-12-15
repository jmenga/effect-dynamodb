/**
 * An entity Z-order range over `Schema.optional` of a number stored as text (#305 §19, I11), on a
 * recording table under both key settings: bound to the number the field holds, as an aggregate
 * list's range is, and answering every bound as its `Schema.optionalKey` twin does.
 */

import { describe, expect, it } from "@effect/vitest"
import { Cause, Effect, Exit, Layer } from "effect"
import * as Table from "../src/Table.js"
import { indexesOf } from "./helpers/DynamoExpressions.js"
import { makeRecordingTable } from "./helpers/RecordingTable.js"
import {
  expectOptionalNumberRanges,
  optionalNumbersClient,
  optionalNumbersTable,
} from "./helpers/ZOrderOptionalNumbers.js"

describe("a Z-order range over an optional number stored as text", () => {
  for (const escape of ["off", "on"] as const) {
    it.effect(`escapeKeys ${escape}: answers as the Schema.optionalKey twin`, () =>
      Effect.gen(function* () {
        const MainTable = optionalNumbersTable(escape)
        const table = makeRecordingTable({ indexes: indexesOf(Table.definition(MainTable)) })
        const layer = Layer.merge(table.layer, MainTable.layer({ name: "zorder-optional" }))
        yield* Effect.gen(function* () {
          const db = yield* optionalNumbersClient(MainTable)
          yield* expectOptionalNumberRanges(db, "x")
        }).pipe(Effect.provide(layer))
      }),
    )
  }
})

describe("a bound no number of the field holds", () => {
  for (const escape of ["off", "on"] as const) {
    it.effect(
      `escapeKeys ${escape}: refused as the Schema.optionalKey twin refuses it, nothing sent`,
      () =>
        Effect.gen(function* () {
          const MainTable = optionalNumbersTable(escape)
          const table = makeRecordingTable({ indexes: indexesOf(Table.definition(MainTable)) })
          const layer = Layer.merge(table.layer, MainTable.layer({ name: "zorder-optional" }))
          yield* Effect.gen(function* () {
            const db = yield* optionalNumbersClient(MainTable)
            const refusals: Array<string> = []
            for (const bad of ["abc", true, {}]) {
              for (const name of ["OptionalNumbers", "KeyedNumbers"] as const) {
                table.take()
                const query = (
                  db.entities[name].byN as unknown as (key: object) => {
                    readonly within: (bounds: object) => {
                      readonly collect: () => Effect.Effect<unknown, unknown>
                    }
                  }
                )({ t: "x" })
                const exit = yield* Effect.exit(
                  Effect.suspend(() => query.within({ n: { gte: bad } }).collect()),
                )
                expect(Exit.isFailure(exit), `${name} ${JSON.stringify(bad)}`).toBe(true)
                if (Exit.isFailure(exit)) {
                  const error = Cause.squash(exit.cause) as {
                    readonly _tag?: string
                    readonly cause?: unknown
                    readonly message?: string
                  }
                  refusals.push(`${error._tag} ${String(error.cause ?? error.message)}`)
                }
                expect(table.take(), `${name} ${JSON.stringify(bad)}`).toStrictEqual([])
              }
            }
            // Each refused with the twin's code (EDD-9092 for text that is no number, EDD-9050 for a
            // value of another type), and nothing sent.
            const codes = refusals.map((refusal) => refusal.match(/EDD-\d+/)?.[0])
            expect(codes).toStrictEqual([
              "EDD-9092",
              "EDD-9092",
              "EDD-9050",
              "EDD-9050",
              "EDD-9050",
              "EDD-9050",
            ])
          }).pipe(Effect.provide(layer))
        }),
    )
  }
})
