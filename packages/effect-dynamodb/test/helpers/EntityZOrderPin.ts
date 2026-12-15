/**
 * An entity Z-order `.within()` scenario whose requests, cursors and `explain` are pinned by
 * `EntityZOrderPin.test.ts` (#305 design §5.4), recorded by `fixtures/record-entity-zorder-pin.ts`.
 */

import * as DynamoModel from "@effect-dynamodb/schema/DynamoModel.js"
import * as DynamoSchema from "@effect-dynamodb/schema/DynamoSchema.js"
import { DateTime, Effect, Layer, Option, Schema } from "effect"
import { DynamoClient } from "../../src/DynamoClient.js"
import * as Entity from "../../src/Entity.js"
import * as Table from "../../src/Table.js"
import { indexesOf } from "./DynamoExpressions.js"
import { makeRecordingTable } from "./RecordingTable.js"

class Order extends Schema.Class<Order>("PinZOrder")({
  id: Schema.String,
  tenant: Schema.String,
  region: Schema.String,
  channel: Schema.Literals(["web", "store"]),
  status: Schema.Literals(["open", "paid", "shipped", "closed"]),
  total: Schema.Number,
  placedAt: DynamoModel.DateString,
}) {}

const world = (escapeKeys: boolean) => {
  const schema = DynamoSchema.make({ name: "pinz", version: 1, escapeKeys })
  const Orders = Entity.make({
    model: Order,
    entityType: "Order",
    primaryKey: { pk: { field: "pk", composite: ["id"] }, sk: { field: "sk", composite: [] } },
    indexes: {
      search: {
        name: "gsi1",
        pk: { field: "gsi1pk", composite: ["tenant"] },
        sk: {
          field: "gsi1sk",
          prefix: ["region"],
          zorder: [
            "channel",
            "status",
            { field: "total", min: 0, max: 1000, step: 10 },
            { field: "placedAt", from: "2026-01-01", unit: "days", bits: 9 },
          ],
        },
      },
    },
  })
  const MainTable = Table.make({ schema, entities: { Orders } })
  return { MainTable, Orders }
}

const ROWS = [
  ["o1", "eu", "web", "open", 120, "2026-03-01T10:00:00.000Z"],
  ["o2", "eu", "store", "paid", 40, "2026-03-05T10:00:00.000Z"],
  ["o3", "Eu West", "web", "open", 300, "2026-03-02T10:00:00.000Z"],
  ["o4", "us", "web", "shipped", 990, "2026-02-20T10:00:00.000Z"],
  ["o5", "eu", "web", "closed", 75, "2026-03-09T10:00:00.000Z"],
  ["o6", "ásia", "store", "open", 500, "2026-03-11T10:00:00.000Z"],
  ["o7", "eu", "web", "open", 610, "2026-03-20T10:00:00.000Z"],
] as const

const at = (iso: string) => DateTime.makeUnsafe(iso)

export const capture = (escapeKeys: boolean, resumeFrom?: string) =>
  Effect.gen(function* () {
    const { MainTable, Orders } = world(escapeKeys)
    const table = makeRecordingTable({ indexes: indexesOf(Table.definition(MainTable)) })
    const layer = Layer.merge(table.layer, MainTable.layer({ name: "pinz" }))
    return yield* Effect.gen(function* () {
      const db = yield* DynamoClient.make({ entities: { Orders }, tables: { MainTable } })
      for (const [id, region, channel, status, total, placedAt] of ROWS) {
        yield* db.entities.Orders.put({
          id,
          tenant: "t",
          region,
          channel,
          status,
          total,
          placedAt: at(placedAt),
        })
      }
      table.take()
      const march = { gte: at("2026-03-01T00:00:00.000Z"), lt: at("2026-04-01T00:00:00.000Z") }
      const pinned = db.entities.Orders.search({ tenant: "t" }).within({
        region: "eu",
        status: { in: ["open", "closed"] },
        placedAt: march,
      })
      const skipped = db.entities.Orders.search({ tenant: "t" }).within({
        total: { between: [50, 600] },
      })
      const strategies = (["naive", "jump", "precise", "auto"] as const).map((strategy) =>
        pinned.zorder({ strategy }),
      )
      const explained = [
        yield* pinned.explain(),
        yield* skipped.explain(),
        ...(yield* Effect.forEach(strategies, (q) => q.explain())),
      ]
      const first = yield* pinned.limit(1).fetch()
      const second = yield* (
        resumeFrom === undefined
          ? pinned.limit(1).startFrom(Option.getOrThrow(first.cursor))
          : pinned.limit(1).startFrom(resumeFrom)
      ).fetch()
      const drains = yield* Effect.forEach(strategies, (q) => q.collect())
      const skip = yield* skipped.limit(2).fetch()
      return {
        explained,
        cursors: [
          Option.getOrNull(first.cursor),
          Option.getOrNull(second.cursor),
          Option.getOrNull(skip.cursor),
        ],
        ids: [first.items, second.items, skip.items, ...drains].map((items) =>
          items.map((r) => r.id),
        ),
        requests: table
          .take()
          .map((r) => [
            r.command,
            r.input.KeyConditionExpression,
            r.input.FilterExpression,
            r.input.ExpressionAttributeNames,
            r.input.ExpressionAttributeValues,
            r.input.ExclusiveStartKey,
            r.input.ProjectionExpression,
            r.input.Limit,
            r.input.ScanIndexForward,
          ]),
      }
    }).pipe(Effect.provide(layer))
  })

/** JSON-shaped, bytes as base64 so a `B` value compares by its bytes. */
export const jsonShaped = (value: unknown): unknown =>
  JSON.parse(
    JSON.stringify(value, (_key, v) =>
      v instanceof Uint8Array ? { $bytes: btoa(String.fromCharCode(...v)) } : v,
    ),
  )

export const recordEntityZOrderPin = () =>
  Effect.gen(function* () {
    return {
      cases: {
        off: jsonShaped(yield* capture(false)),
        on: jsonShaped(yield* capture(true)),
      },
    }
  })
