/**
 * The `Aggregate.list` calls whose requests are pinned byte for byte against the published 1.50.1
 * (`fixtures/aggregate-list-requests-1.50.1.json`, #305): every request each call sends, whole (the
 * list index reads and each root's partition read), the cursor it returns and the aggregates it
 * returns, under `escapeKeys` off and on. Shared by `AggregateListRequests.test.ts` and the recorder
 * that wrote the fixture once (`fixtures/record-aggregate-list-requests.ts`).
 *
 * The rows hold no two roots under one list sort key: the recording table refuses a page cut among
 * rows of one index key.
 */

import * as DynamoSchema from "@effect-dynamodb/schema/DynamoSchema.js"
import { Effect, Exit, Layer, Option, Schema } from "effect"
import * as Aggregate from "../../src/Aggregate.js"
import { DynamoClient } from "../../src/DynamoClient.js"
import * as Entity from "../../src/Entity.js"
import * as Table from "../../src/Table.js"
import { indexesOf } from "./DynamoExpressions.js"
import { makeRecordingTable } from "./RecordingTable.js"

class Order extends Schema.Class<Order>("ListRequestOrder")({
  id: Schema.String,
  tenant: Schema.String,
  region: Schema.String,
  city: Schema.String,
  seq: Schema.Number,
  code: Schema.StringFromBase64,
}) {}

class Anchor extends Schema.Class<Anchor>("ListRequestAnchor")({ anchorId: Schema.String }) {}

/** `[id, tenant, region, city, seq, code]`: a space, `%`, `#`, mixed case and non-ASCII text. */
export const ORDERS = [
  ["o1", "t1", "eu", "Paris", 1, "abc"],
  ["o2", "t1", "eu", "new york", 2, "abc"],
  ["o3", "t1", "eu", "50% off", 3, "xyz"],
  ["o4", "t2", "us", "a#b", 4, "abc"],
  ["o5", "t1", "us", "Zürich", 5, "xyz"],
  ["o6", "t2", "Ásia", "Tokyo", 6, "abc"],
] as const

export type Escape = "off" | "on"

export type ListName = "Orders" | "Tenanted" | "Sharded" | "Coded"

/** The aggregates, each with a list on its own index, on a table of one schema. */
export const world = (escape: Escape) => {
  const schema = DynamoSchema.make({ name: "lrq", version: 1, escapeKeys: escape === "on" })
  const Anchors = Entity.make({
    model: Anchor,
    entityType: "Anchor",
    primaryKey: {
      pk: { field: "pk", composite: ["anchorId"] },
      sk: { field: "sk", composite: [] },
    },
  })
  const Base = Table.make({ schema, entities: { Anchors } })
  const aggregate = <const SK extends ReadonlyArray<"region" | "city" | "seq" | "code">>(
    name: string,
    index: string,
    pk: ReadonlyArray<"tenant">,
    sk: SK,
    cardinality?: number,
  ) =>
    Aggregate.make(Order, {
      table: Base,
      schema,
      pk: { field: "pk", composite: ["id"] },
      collection: { name: name.toLowerCase() },
      list: {
        index,
        name: `${name.toLowerCase()}list`,
        pk: { field: `${index}pk`, composite: [...pk] },
        sk: { field: `${index}sk`, composite: [...sk] },
        ...(cardinality === undefined ? {} : { cardinality }),
      },
      root: { entityType: `${name}Root` },
      edges: {},
    })
  const Orders = aggregate("Orders", "gsi1", [], ["region", "city", "seq"])
  const Tenanted = aggregate("Tenanted", "gsi2", ["tenant"], ["region", "seq"])
  const Sharded = aggregate("Sharded", "gsi3", [], ["region", "seq"], 2)
  const Coded = aggregate("Coded", "gsi4", [], ["region", "code", "seq"])
  const aggregates = { Orders, Tenanted, Sharded, Coded }
  // The aggregates hold `Base`'s service key, so the table they're registered on is `Base` with them.
  const MainTable = { ...Base, aggregates } as unknown as typeof Base
  return { schema, MainTable, Anchors, aggregates }
}

/** One call: its key and options; `cursor: PREVIOUS` resumes from the step before's cursor. */
export interface Step {
  readonly key?: Record<string, unknown> | undefined
  readonly options?: Record<string, unknown> | undefined
}

export const PREVIOUS = "<previous>"

export interface Scenario {
  readonly name: string
  readonly list: ListName
  readonly steps: ReadonlyArray<Step>
}

const page = (options: Record<string, unknown>, steps: number): ReadonlyArray<Step> =>
  Array.from({ length: steps }, (_, i) => ({
    options: i === 0 ? options : { ...options, cursor: PREVIOUS },
  }))

export const SCENARIOS: ReadonlyArray<Scenario> = [
  { name: "no key", list: "Orders", steps: [{}] },
  { name: "pk only", list: "Tenanted", steps: [{ key: { tenant: "T1" } }] },
  { name: "leading value", list: "Orders", steps: [{ key: { region: "EU" } }] },
  {
    name: "leading values, partial",
    list: "Orders",
    steps: [{ key: { region: "eu", city: "New York" } }],
  },
  {
    name: "complete key",
    list: "Orders",
    steps: [{ key: { region: "eu", city: "Paris", seq: 1 } }],
  },
  {
    name: "prefix",
    list: "Orders",
    steps: [
      { key: { region: "eu", city: "new" }, options: { prefix: true } },
      { key: { region: "E" }, options: { prefix: true } },
    ],
  },
  { name: "gap, a number", list: "Orders", steps: [{ key: { region: "eu", seq: 2 } }] },
  { name: "gap, text", list: "Orders", steps: [{ key: { city: "PARIS" } }] },
  { name: "limit", list: "Orders", steps: page({ limit: 2 }, 4) },
  {
    name: "limit and a callback filter",
    list: "Orders",
    steps: page({ limit: 2, filter: (t: any, { gt }: any) => gt(t.seq, 1) }, 3),
  },
  {
    name: "limit and a shorthand filter",
    list: "Orders",
    steps: page({ limit: 1, filter: { region: "eu" } }, 4),
  },
  {
    name: "limit and filterBy",
    list: "Orders",
    steps: page({ limit: 2, filterBy: (row: any) => Number(row.seq) % 2 === 0 }, 3),
  },
  { name: "pageSize", list: "Orders", steps: [{ options: { pageSize: 2 } }] },
  { name: "reverse", list: "Orders", steps: page({ reverse: true, limit: 4 }, 2) },
  {
    name: "a cursor under a key",
    list: "Orders",
    steps: [
      { key: { region: "eu" }, options: { limit: 2 } },
      { key: { region: "eu" }, options: { limit: 2, cursor: PREVIOUS } },
    ],
  },
  {
    name: "pk and a cursor",
    list: "Tenanted",
    steps: [
      { key: { tenant: "t1" }, options: { limit: 2 } },
      { key: { tenant: "t1" }, options: { limit: 2, cursor: PREVIOUS } },
    ],
  },
  { name: "sharded, limit", list: "Sharded", steps: [{ options: { limit: 3 } }, {}] },
  {
    name: "values with a space, %, # and non-ASCII text",
    list: "Orders",
    steps: [
      { key: { region: "us", city: "a#b" } },
      { key: { region: "ásia" } },
      { key: { region: "eu", city: "50% off" } },
      { key: { region: "US", city: "zürich", seq: 5 } },
    ],
  },
  {
    // A list key value of a field whose encoding takes its own output is given in its stored
    // form: the domain value composes a key no write composed (#305 design §4.3).
    name: "a StringFromBase64 composite",
    list: "Coded",
    steps: [
      { key: { region: "eu", code: "abc" } },
      { key: { region: "eu", code: "YWJj" } },
      { key: { code: "abc" } },
      { key: { code: "YWJj" } },
      { key: { region: "eu", code: "abc", seq: 1 } },
      { key: { region: "eu", code: "YWJj", seq: 1 } },
    ],
  },
]

/** A value as the fixture holds it: `undefined` and bytes tagged, so JSON keeps them. */
export const tagged = (value: unknown): unknown => {
  if (value === undefined) return { $undefined: true }
  if (value instanceof Uint8Array) return { $bytes: Buffer.from(value).toString("base64") }
  if (typeof value === "bigint") return { $bigint: value.toString() }
  if (Array.isArray(value)) return value.map(tagged)
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, tagged(v)]))
  }
  return value
}

export interface Recorded {
  readonly requests: ReadonlyArray<{ readonly operation: string; readonly input: unknown }>
  readonly outcome:
    | { readonly cursor: string | null; readonly data: unknown }
    | { readonly failure: string }
}

/**
 * Every step of `scenario` on a fresh recording table seeded with {@link ORDERS}, each with the
 * requests it sent (tagged), its cursor and its aggregates. `extra` is spread into every step's
 * options (the variants the feature must send the same requests for).
 */
export const run = (
  escape: Escape,
  scenario: Scenario,
  extra: Record<string, unknown> = {},
): Effect.Effect<ReadonlyArray<Recorded>> =>
  Effect.gen(function* () {
    const { MainTable, Anchors, aggregates } = world(escape)
    const table = makeRecordingTable({ indexes: indexesOf(Table.definition(MainTable)) })
    const layer = Layer.merge(table.layer, MainTable.layer({ name: "list-requests" }))
    return yield* Effect.gen(function* () {
      const db = yield* DynamoClient.make({
        entities: { Anchors },
        aggregates,
        tables: { MainTable },
      })
      const bound = db.aggregates[scenario.list] as unknown as {
        readonly create: (input: unknown) => Effect.Effect<unknown, unknown>
        readonly list: (
          key: unknown,
          options: unknown,
        ) => Effect.Effect<
          { readonly cursor: Option.Option<string>; readonly data: ReadonlyArray<unknown> },
          unknown
        >
      }
      for (const [id, tenant, region, city, seq, code] of ORDERS) {
        yield* bound.create({ id, tenant, region, city, seq, code })
      }
      table.take()
      const out: Array<Recorded> = []
      let previous: string | null = null
      for (const step of scenario.steps) {
        const options: Record<string, unknown> = { ...step.options, ...extra }
        if (options.cursor === PREVIOUS) {
          if (previous === null) break
          options.cursor = previous
        }
        const exit = yield* Effect.exit(bound.list(step.key, options))
        const requests = table.take().map((request) => ({
          operation: request.command,
          input: tagged(request.input),
        }))
        if (Exit.isSuccess(exit)) {
          const cursor = Option.getOrNull(exit.value.cursor)
          previous = cursor
          out.push({
            requests,
            outcome: {
              cursor,
              data: tagged(exit.value.data.map((a: unknown) => ({ ...(a as object) }))),
            },
          })
        } else {
          previous = null
          out.push({ requests, outcome: { failure: String(exit.cause) } })
        }
      }
      return out
    }).pipe(Effect.provide(layer), Effect.orDie)
  })
