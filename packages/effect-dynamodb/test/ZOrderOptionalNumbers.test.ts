/**
 * An entity Z-order range over `Schema.optional` of a number stored as text (#305 §19, I11), on a
 * recording table under both key settings: bound to the number the field holds, as an aggregate
 * list's range is, and answering every bound as its `Schema.optionalKey` twin does.
 */

import { describe, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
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
