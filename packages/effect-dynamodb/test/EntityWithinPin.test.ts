/**
 * An entity's planned `.within()` queries keep their requests, cursors and `explain` when the
 * composite planner is shared with `Aggregate.list` (#305 design §5.4): values recorded from the
 * published 1.50.1 source, a cursor it handed out resumed here.
 */

import { readFileSync } from "node:fs"
import { describe, expect, it } from "@effect/vitest"
import * as DynamoSchema from "@effect-dynamodb/schema/DynamoSchema.js"
import { Effect, Layer, Option, Schema } from "effect"
import { DynamoClient } from "../src/DynamoClient.js"
import * as Entity from "../src/Entity.js"
import * as Table from "../src/Table.js"
import { indexesOf } from "./helpers/DynamoExpressions.js"
import { makeRecordingTable } from "./helpers/RecordingTable.js"

class Reading extends Schema.Class<Reading>("PinReading")({
  id: Schema.String,
  site: Schema.String,
  status: Schema.Literals(["ok", "late"]),
  region: Schema.String,
  day: Schema.String,
}) {}

const world = (escapeKeys: boolean) => {
  const schema = DynamoSchema.make({ name: "pinw", version: 1, escapeKeys })
  const Readings = Entity.make({
    model: Reading,
    entityType: "Reading",
    primaryKey: { pk: { field: "pk", composite: ["id"] }, sk: { field: "sk", composite: [] } },
    indexes: {
      bySite: {
        name: "gsi1",
        pk: { field: "gsi1pk", composite: ["site"] },
        sk: { field: "gsi1sk", composite: ["status", "region", "day"] },
      },
    },
  })
  const MainTable = Table.make({ schema, entities: { Readings } })
  return { MainTable, Readings }
}

const fixture = JSON.parse(
  readFileSync(new URL("./fixtures/entity-within-1.50.1.json", import.meta.url), "utf8"),
) as { readonly cases: Record<"off" | "on", { readonly cursors: ReadonlyArray<string | null> }> }

const ROWS = [
  ["r1", "ok", "eu", "2026-03-01"],
  ["r2", "ok", "us", "2026-03-05"],
  ["r3", "late", "eu", "2026-03-02"],
  ["r4", "late", "us", "2026-02-20"],
  ["r5", "ok", "ásia", "2026-03-09"],
] as const

const capture = (escapeKeys: boolean, resumeFrom?: string) =>
  Effect.gen(function* () {
    const { MainTable, Readings } = world(escapeKeys)
    const table = makeRecordingTable({ indexes: indexesOf(Table.definition(MainTable)) })
    const layer = Layer.merge(table.layer, MainTable.layer({ name: "pin" }))
    return yield* Effect.gen(function* () {
      const db = yield* DynamoClient.make({ entities: { Readings }, tables: { MainTable } })
      for (const [id, status, region, day] of ROWS) {
        yield* db.entities.Readings.put({ id, site: "s", status, region, day })
      }
      table.take()
      const skip = db.entities.Readings.bySite({ site: "s" }).within({ day: { gte: "2026-03-01" } })
      const keyPlan = db.entities.Readings.bySite({ site: "s", status: "ok" }).within({
        region: { gte: "e" },
      })
      const explained = [yield* skip.explain(), yield* keyPlan.explain()]
      const first = yield* skip.limit(2).fetch()
      const second = yield* (
        resumeFrom === undefined
          ? skip.limit(2).startFrom(Option.getOrThrow(first.cursor))
          : skip.limit(2).startFrom(resumeFrom)
      ).fetch()
      const keyed = yield* keyPlan.limit(1).fetch()
      return {
        explained,
        cursors: [
          Option.getOrNull(first.cursor),
          Option.getOrNull(second.cursor),
          Option.getOrNull(keyed.cursor),
        ],
        ids: [first.items, second.items, keyed.items].map((items) => items.map((r) => r.id)),
        requests: table
          .take()
          .map((r) => [
            r.command,
            r.input.KeyConditionExpression,
            r.input.ExpressionAttributeValues,
            r.input.Limit,
            r.input.ScanIndexForward,
          ]),
      }
    }).pipe(Effect.provide(layer))
  })

describe("entity .within() keeps 1.50.1's requests, cursors and explain", () => {
  for (const escapeKeys of [false, true]) {
    it.effect(`escapeKeys ${escapeKeys ? "on" : "off"}`, () =>
      Effect.gen(function* () {
        const expected = fixture.cases[escapeKeys ? "on" : "off"]
        // Everything as 1.50.1 sent and returned it, JSON-shaped (an explicit undefined dropped).
        const got = JSON.parse(JSON.stringify(yield* capture(escapeKeys)))
        expect(got).toStrictEqual(expected)
        // A cursor 1.50.1 handed out resumes to the page it resumed to then.
        const resumed = JSON.parse(JSON.stringify(yield* capture(escapeKeys, expected.cursors[0]!)))
        expect(resumed).toStrictEqual(expected)
      }),
    )
  }
})
