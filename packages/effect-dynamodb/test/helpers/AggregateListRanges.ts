/**
 * Aggregates with composite lists for `within` (#305): the issue's three queries, a plain-string
 * variant, folded gap values, empty values and a sharded list, on one recording table, under
 * `escapeKeys` off and on. Shared by `AggregateListWithin.test.ts` and the connected suite.
 */

import * as DynamoSchema from "@effect-dynamodb/schema/DynamoSchema.js"
import { DateTime, Effect, Layer, Schema } from "effect"
import * as Aggregate from "../../src/Aggregate.js"
import { DynamoClient } from "../../src/DynamoClient.js"
import * as Entity from "../../src/Entity.js"
import * as Table from "../../src/Table.js"

export class Sale extends Schema.Class<Sale>("ListRangeSale")({
  id: Schema.String,
  tenant: Schema.String,
  region: Schema.String,
  channel: Schema.Literals(["web", "store"]),
  outlet: Schema.String,
  status: Schema.Literals(["new", "paid", "shipped", "void"]),
  city: Schema.String,
  placedAt: Schema.DateTimeUtc,
}) {}

export class Named extends Schema.Class<Named>("ListRangeNamed")({
  id: Schema.String,
  group: Schema.String,
  name: Schema.String,
}) {}

class Anchor extends Schema.Class<Anchor>("ListRangeAnchor")({ anchorId: Schema.String }) {}

export const REGIONS = ["eu", "US", "Ásia"] as const
export const STATUSES = ["new", "paid", "shipped", "void"] as const
const OUTLETS = ["north", "south#x", "Main St"] as const
const CITIES = ["new", "new#west", "Paris", "50% off"] as const

/** A sale's fields as created. */
export interface SaleRow {
  readonly id: string
  readonly tenant: string
  readonly region: string
  readonly channel: "web" | "store"
  readonly outlet: string
  readonly status: (typeof STATUSES)[number]
  readonly city: string
  readonly placedAt: DateTime.Utc
}

/**
 * 25 sales over March 2026: three regions, both channels, every status, one a day; the last in a
 * region whose text starts with an emoji, which sorts above `KEY_MAX` (U+FFFF).
 */
export const SALES: ReadonlyArray<SaleRow> = Array.from({ length: 25 }, (_, i) => ({
  id: `s${String(i).padStart(2, "0")}`,
  tenant: "t1",
  region: i === 24 ? "🦀reef" : REGIONS[i % 3]!,
  channel: i % 2 === 0 ? "web" : "store",
  outlet: OUTLETS[(i >> 1) % 3]!,
  status: STATUSES[(i >> 2) % 4]!,
  // `new#west` only in 2025 (#305 §11.2, folded values): a key condition through `new` would
  // admit it with `escapeKeys` off.
  city: i === 5 ? "new#west" : CITIES[i % 4 === 1 ? 0 : i % 4]!,
  placedAt: DateTime.makeUnsafe(
    i === 5
      ? "2025-12-31T10:00:00.000Z"
      : `2026-03-${String(1 + i).padStart(2, "0")}T10:00:00.000Z`,
  ),
}))

/** Rows (a, p), (b, ""), (b, p): a list key holding an empty last value equals a skip tuple. */
export const NAMED: ReadonlyArray<{ id: string; group: string; name: string }> = [
  { id: "n1", group: "a", name: "p" },
  { id: "n2", group: "b", name: "" },
  { id: "n3", group: "b", name: "p" },
]

export type Escape = "off" | "on"

export const world = (escape: Escape) => {
  const schema = DynamoSchema.make({ name: "lrg", version: 1, escapeKeys: escape === "on" })
  const Anchors = Entity.make({
    model: Anchor,
    entityType: "Anchor",
    primaryKey: {
      pk: { field: "pk", composite: ["anchorId"] },
      sk: { field: "sk", composite: [] },
    },
  })
  const Base = Table.make({ schema, entities: { Anchors } })
  const Sales = Aggregate.make(Sale, {
    table: Base,
    schema,
    pk: { field: "pk", composite: ["id"] },
    collection: { name: "sales" },
    list: {
      index: "gsi1",
      name: "salesearch",
      pk: { field: "gsi1pk", composite: [] },
      sk: { field: "gsi1sk", composite: ["region", "channel", "status", "placedAt"] },
    },
    root: { entityType: "SalesRoot" },
    edges: {},
  })
  const Outlets = Aggregate.make(Sale, {
    table: Base,
    schema,
    pk: { field: "pk", composite: ["id"] },
    collection: { name: "outlets" },
    list: {
      index: "gsi2",
      name: "outletsearch",
      pk: { field: "gsi2pk", composite: ["tenant"] },
      sk: { field: "gsi2sk", composite: ["region", "outlet", "status", "placedAt"] },
    },
    root: { entityType: "OutletsRoot" },
    edges: {},
  })
  const Cities = Aggregate.make(Sale, {
    table: Base,
    schema,
    pk: { field: "pk", composite: ["id"] },
    collection: { name: "cities" },
    list: {
      index: "gsi3",
      name: "citysearch",
      pk: { field: "gsi3pk", composite: [] },
      sk: { field: "gsi3sk", composite: ["channel", "city", "placedAt"] },
    },
    root: { entityType: "CitiesRoot" },
    edges: {},
  })
  const Sharded = Aggregate.make(Sale, {
    table: Base,
    schema,
    pk: { field: "pk", composite: ["id"] },
    collection: { name: "shardedsales" },
    list: {
      index: "gsi4",
      name: "shardedsearch",
      pk: { field: "gsi4pk", composite: [] },
      sk: { field: "gsi4sk", composite: ["region", "placedAt"] },
      cardinality: 2,
    },
    root: { entityType: "ShardedRoot" },
    edges: {},
  })
  const Names = Aggregate.make(Named, {
    table: Base,
    schema,
    pk: { field: "pk", composite: ["id"] },
    collection: { name: "names" },
    list: {
      index: "gsi5",
      name: "namesearch",
      pk: { field: "gsi5pk", composite: [] },
      sk: { field: "gsi5sk", composite: ["group", "name"] },
    },
    root: { entityType: "NamesRoot" },
    edges: {},
  })
  const aggregates = { Sales, Outlets, Cities, Sharded, Names }
  // The aggregates hold `Base`'s service key, so the table they're registered on is `Base` with them.
  const MainTable = { ...Base, aggregates } as unknown as typeof Base
  return { schema, MainTable, Anchors, aggregates }
}

export type World = ReturnType<typeof world>

/** The typed client of a world. */
export const client = (w: World) =>
  DynamoClient.make({
    entities: { Anchors: w.Anchors },
    aggregates: w.aggregates,
    tables: { MainTable: w.MainTable },
  })

/** The typed client of a world, with every sale and name created. */
export const seeded = (w: World) =>
  Effect.gen(function* () {
    const db = yield* client(w)
    for (const sale of SALES) {
      yield* db.aggregates.Sales.create(sale)
      yield* db.aggregates.Outlets.create(sale)
      yield* db.aggregates.Cities.create(sale)
      yield* db.aggregates.Sharded.create(sale)
    }
    for (const named of NAMED) yield* db.aggregates.Names.create(named)
    return db
  })

/** The table layer a world's client runs on, over `client`. */
export const tableLayer = <E, R>(
  w: World,
  client: Layer.Layer<DynamoClient, E, R>,
  name = "list-ranges",
) => Layer.merge(client, w.MainTable.layer({ name }))

/** Key text order of two values, as a composite's key text compares (lowercase casing). */
export const keyOrder = (a: string, b: string): number => {
  const x = a.toLowerCase()
  const y = b.toLowerCase()
  return x < y ? -1 : x > y ? 1 : 0
}

/** The ids of `rows` in list key order under `key`, a function of a row giving its sort key tuple. */
export const idsInKeyOrder = <T extends { readonly id: string }>(
  rows: ReadonlyArray<T>,
  key: (row: T) => ReadonlyArray<string>,
): ReadonlyArray<string> =>
  [...rows]
    .sort((a, b) => {
      const ka = key(a)
      const kb = key(b)
      for (let i = 0; i < ka.length; i++) {
        const order = Buffer.compare(
          Buffer.from(ka[i]!.toLowerCase(), "utf8"),
          Buffer.from(kb[i]!.toLowerCase(), "utf8"),
        )
        if (order !== 0) return order
      }
      return 0
    })
    .map((row) => row.id)

export const iso = (date: DateTime.Utc): string => DateTime.formatIso(date)
