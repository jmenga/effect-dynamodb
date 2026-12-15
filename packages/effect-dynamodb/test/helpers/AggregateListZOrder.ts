/**
 * Aggregates with Z-order lists (#305 §6, §7): orders bounded by channel, status, total and the day
 * they were placed, under a region prefix, and the degenerate layouts of the canonical Z-order
 * shapes (CLAUDE.md, 7a, 7a′, 7b, 8a, 8c), on one table, under `escapeKeys` off and on. Shared by
 * `AggregateListZOrder.test.ts` and the connected suite.
 */

import * as DynamoSchema from "@effect-dynamodb/schema/DynamoSchema.js"
import { DateTime, Effect, Layer, Schema } from "effect"
import * as Aggregate from "../../src/Aggregate.js"
import { DynamoClient } from "../../src/DynamoClient.js"
import * as Entity from "../../src/Entity.js"
import * as Table from "../../src/Table.js"

export const CHANNELS = ["web", "store"] as const
export const STATUSES = ["new", "paid", "shipped", "void"] as const
/** A tier is free text; a list declares the first three: `lead` has no level there. */
export const TIERS = ["gold", "silver", "bronze", "lead"] as const

export class Order extends Schema.Class<Order>("ListZOrderOrder")({
  id: Schema.String,
  tenant: Schema.String,
  region: Schema.String,
  office: Schema.optionalKey(Schema.String),
  channel: Schema.Literals(CHANNELS),
  status: Schema.Literals(STATUSES),
  total: Schema.Number,
  qty: Schema.Number,
  rank: Schema.NumberFromString,
  tier: Schema.String,
  placedAt: Schema.DateTimeUtc,
  memo: Schema.optionalKey(Schema.String),
}) {}

class Anchor extends Schema.Class<Anchor>("ListZOrderAnchor")({ anchorId: Schema.String }) {}

/** An order's fields as created. */
export interface OrderRow {
  readonly id: string
  readonly tenant: string
  readonly region: string
  readonly office?: string
  readonly channel: (typeof CHANNELS)[number]
  readonly status: (typeof STATUSES)[number]
  readonly total: number
  readonly qty: number
  readonly rank: number
  readonly tier: string
  readonly placedAt: DateTime.Utc
}

const REGIONS = ["eu", "US", "ap"] as const

/**
 * 30 orders over the first 60 days of 2026: three regions (one in mixed case), both channels, every
 * status, totals 0 to 990 in steps of 10 (one past the declared range, clamped), quantities to 8191.
 */
export const ORDERS: ReadonlyArray<OrderRow> = Array.from({ length: 30 }, (_, i) => ({
  id: `o${String(i).padStart(2, "0")}`,
  tenant: "t1",
  region: REGIONS[i % 3]!,
  ...(i % 5 === 0 ? {} : { office: `off${i % 4}` }),
  channel: CHANNELS[i % 2]!,
  status: STATUSES[(i >> 1) % 4]!,
  total: i === 29 ? 5000 : ((i * 37) % 100) * 10,
  qty: (i * 271) % 8192,
  rank: (i * 7) % 101,
  tier: TIERS[i % 4]!,
  placedAt: DateTime.makeUnsafe(Date.UTC(2026, 0, 1 + 2 * i, 10)),
}))

export type Escape = "off" | "on"

const plain = (name: string) => ({ collection: { name }, edges: {} })

export const world = (escape: Escape) => {
  const schema = DynamoSchema.make({ name: "lzo", version: 1, escapeKeys: escape === "on" })
  const Anchors = Entity.make({
    model: Anchor,
    entityType: "Anchor",
    primaryKey: {
      pk: { field: "pk", composite: ["anchorId"] },
      sk: { field: "sk", composite: [] },
    },
  })
  const Base = Table.make({ schema, entities: { Anchors } })
  const common = { table: Base, schema, pk: { field: "pk", composite: ["id"] } } as const
  /** Shape 8 analogue: a prefix, four dimensions of every kind. */
  const Orders = Aggregate.make(Order, {
    ...common,
    ...plain("orders"),
    root: { entityType: "OrdersRoot" },
    list: {
      index: "gsi1",
      name: "ordersearch",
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
  })
  /** Shape 7a: one two-member literals dimension, one bit, one byte. */
  const Channels = Aggregate.make(Order, {
    ...common,
    ...plain("channels"),
    root: { entityType: "ChannelsRoot" },
    list: {
      index: "gsi2",
      name: "channelsearch",
      pk: { field: "gsi2pk", composite: ["tenant"] },
      sk: { field: "gsi2sk", zorder: ["channel"] },
    },
  })
  /** Shape 7a′ and 7b: a literal and a 13-bit int, right-aligned in two bytes; an empty pk half. */
  const Quantities = Aggregate.make(Order, {
    ...common,
    ...plain("quantities"),
    root: { entityType: "QuantitiesRoot" },
    list: {
      index: "gsi3",
      name: "qtysearch",
      pk: { field: "gsi3pk", composite: [] },
      sk: { field: "gsi3sk", zorder: ["channel", { field: "qty", min: 0, max: 8191 }] },
    },
  })
  /** Shape 8a: the prefix is the aggregate's own key; 8c: a hierarchical, optional prefix. */
  const Offices = Aggregate.make(Order, {
    ...common,
    ...plain("offices"),
    root: { entityType: "OfficesRoot" },
    list: {
      index: "gsi4",
      name: "officesearch",
      pk: { field: "gsi4pk", composite: ["tenant"] },
      sk: {
        field: "gsi4sk",
        prefix: ["region", "office"],
        zorder: [{ field: "total", min: 0, max: 1000, step: 10 }],
      },
    },
  })
  /** Shape 8a: every prefix composite is a primary key composite. */
  const Owned = Aggregate.make(Order, {
    ...common,
    ...plain("owned"),
    root: { entityType: "OwnedRoot" },
    list: {
      index: "gsi5",
      name: "ownedsearch",
      pk: { field: "gsi5pk", composite: ["tenant"] },
      sk: { field: "gsi5sk", prefix: ["id"], zorder: ["status"] },
    },
  })
  /** A transforming dimension (stored as text, keyed as a number) under a mixed-case prefix. */
  const Ranks = Aggregate.make(Order, {
    ...common,
    ...plain("ranks"),
    root: { entityType: "RanksRoot" },
    list: {
      index: "gsi6",
      name: "ranksearch",
      pk: { field: "gsi6pk", composite: ["tenant"] },
      sk: { field: "gsi6sk", prefix: ["region"], zorder: [{ field: "rank", min: 0, max: 100 }] },
    },
  })
  /** A text dimension declaring three tiers: `lead` has no level. */
  const Listed = Aggregate.make(Order, {
    ...common,
    ...plain("listed"),
    root: { entityType: "ListedRoot" },
    list: {
      index: "gsi7",
      name: "listedsearch",
      pk: { field: "gsi7pk", composite: ["tenant"] },
      sk: { field: "gsi7sk", zorder: [{ field: "tier", values: ["gold", "silver", "bronze"] }] },
    },
  })
  /** System timestamps: a root too wide for the whole-row guard is guarded on its stamp. */
  const Stamped = Aggregate.make(Order, {
    ...common,
    ...plain("stamped"),
    root: { entityType: "StampedRoot" },
    timestamps: true,
    list: {
      index: "gsi8",
      name: "stampedsearch",
      pk: { field: "gsi8pk", composite: ["tenant"] },
      sk: { field: "gsi8sk", zorder: ["channel"] },
    },
  })
  /** A composite list, and a sharded one: `zorder` isn't theirs. */
  const Composite = Aggregate.make(Order, {
    ...common,
    ...plain("composite"),
    root: { entityType: "CompositeRoot" },
    list: {
      index: "gsi9",
      name: "compositesearch",
      pk: { field: "gsi9pk", composite: ["tenant"] },
      sk: { field: "gsi9sk", composite: ["region", "total"] },
    },
  })
  const Sharded = Aggregate.make(Order, {
    ...common,
    ...plain("sharded"),
    root: { entityType: "ShardedRoot" },
    list: {
      index: "gsi10",
      name: "shardedsearch",
      pk: { field: "gsi10pk", composite: ["tenant"] },
      sk: { field: "gsi10sk", composite: ["region"] },
      cardinality: 2,
    },
  })
  const aggregates = {
    Orders,
    Channels,
    Quantities,
    Offices,
    Owned,
    Ranks,
    Listed,
    Stamped,
    Composite,
    Sharded,
  }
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

/** The typed client of a world, with every order created through every aggregate. */
export const seeded = (w: World) =>
  Effect.gen(function* () {
    const db = yield* client(w)
    for (const order of ORDERS) {
      yield* db.aggregates.Orders.create(order)
      yield* db.aggregates.Channels.create(order)
      yield* db.aggregates.Quantities.create(order)
      yield* db.aggregates.Offices.create(order)
      yield* db.aggregates.Owned.create(order)
      yield* db.aggregates.Ranks.create(order)
      if (order.tier !== "lead") yield* db.aggregates.Listed.create(order)
      yield* db.aggregates.Stamped.create(order)
    }
    return db
  })

/** The table layer a world's client runs on, over `client`. */
export const tableLayer = <E, R>(
  w: World,
  client: Layer.Layer<DynamoClient, E, R>,
  name = "list-zorder",
) => Layer.merge(client, w.MainTable.layer({ name }))
