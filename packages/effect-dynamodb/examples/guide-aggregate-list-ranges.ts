/**
 * Guide: Range bounds and Z-order lists on aggregates — effect-dynamodb
 *
 * Demonstrates `Aggregate.list`'s `within` and Z-order lists, as documented in the aggregates
 * guide ("Range bounds and Z-order lists"):
 *   - A composite list read with one key condition, a skip-scan and a folded gap value
 *   - A Z-order list: its declaration, a box query, paging and its cursor
 *   - `explainList` and `onRequest`
 *
 * Prerequisites:
 *   docker run -p 8000:8000 amazon/dynamodb-local
 *
 * Run:
 *   npx tsx examples/guide-aggregate-list-ranges.ts
 */

import { Config, Console, DateTime, Effect, Layer, Option, Schema } from "effect"

// Import from source (use "effect-dynamodb" when published)
import * as DynamoSchema from "@effect-dynamodb/schema/DynamoSchema.js"
import * as Aggregate from "../src/Aggregate.js"
import { DynamoClient } from "../src/DynamoClient.js"
import * as Entity from "../src/Entity.js"
import type * as Query from "../src/Query.js"
import * as Table from "../src/Table.js"

// =============================================================================
// Helpers
// =============================================================================

const assertEq = <T>(actual: T, expected: T, label: string): void => {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a !== e) throw new Error(`Assertion failed [${label}]: expected ${e}, got ${a}`)
}

const sortedIds = (items: ReadonlyArray<{ readonly orderId: string }>) =>
  items.map((item) => item.orderId).sort()

// =============================================================================
// 1. Model, table and aggregates
// =============================================================================

class Customer extends Schema.Class<Customer>("Customer")({
  customerId: Schema.String,
  name: Schema.String,
}) {}

const Customers = Entity.make({
  model: Customer,
  entityType: "Customer",
  primaryKey: {
    pk: { field: "pk", composite: ["customerId"] },
    sk: { field: "sk", composite: [] },
  },
})

const AppSchema = DynamoSchema.make({ name: "guide-list-ranges", version: 1, escapeKeys: true })
const MainTable = Table.make({ schema: AppSchema, entities: { Customers } })

// #region list-ranges-model
class Order extends Schema.Class<Order>("Order")({
  orderId: Schema.String,
  tenant: Schema.String,
  region: Schema.String,
  channel: Schema.Literals(["web", "store"]),
  status: Schema.Literals(["new", "paid", "shipped", "void"]),
  total: Schema.Number,
  placedAt: Schema.DateTimeUtc,
}) {}

const Orders = Aggregate.make(Order, {
  table: MainTable,
  schema: AppSchema,
  pk: { field: "pk", composite: ["orderId"] },
  collection: { name: "order" },
  root: { entityType: "Order" },
  edges: {},
  list: {
    index: "gsi1",
    name: "orders",
    pk: { field: "gsi1pk", composite: ["tenant"] },
    sk: { field: "gsi1sk", composite: ["region", "channel", "status", "placedAt"] },
  },
})
// #endregion

// #region list-zorder-config
const OrderSearch = Aggregate.make(Order, {
  table: MainTable,
  schema: AppSchema,
  pk: { field: "pk", composite: ["orderId"] },
  collection: { name: "ordersearch" },
  root: { entityType: "OrderSearch" },
  edges: {},
  list: {
    index: "gsi2",
    name: "ordersearch",
    pk: { field: "gsi2pk", composite: ["tenant"] },
    sk: {
      field: "gsi2sk", // a binary (B) attribute
      prefix: ["region"], // exact-match, in front of the address
      zorder: [
        "status", // 4 members: 2 bits
        { field: "total", min: 0, max: 1_000, step: 10 }, // 7 bits
        { field: "placedAt", from: "2026-03-01", unit: "days", bits: 5 }, // 5 bits
      ],
    },
  },
})
// #endregion

const tableName = "guide-list-ranges-table"

// =============================================================================
// 2. Seed data — 36 orders over March 2026
// =============================================================================

const REGIONS = ["eu", "us", "ap"] as const
const STATUSES = ["new", "paid", "shipped", "void"] as const
const MARCH_1 = Date.UTC(2026, 2, 1, 9)
const DAY = 86_400_000

const orders = Array.from({ length: 36 }, (_, n) => ({
  orderId: `o-${String(n).padStart(2, "0")}`,
  tenant: "t1",
  region: REGIONS[n % 3]!,
  channel: n % 2 === 0 ? ("web" as const) : ("store" as const),
  status: STATUSES[Math.floor(n / 6) % 4]!,
  total: ((n * 37) % 100) * 10,
  // Orders n and n + 24 share a region, channel, status and day: ties in every list.
  placedAt: DateTime.makeUnsafe(MARCH_1 + Math.floor(((n % 24) * 31) / 24) * DAY),
}))

const ms = (date: DateTime.Utc) => DateTime.toEpochMillis(date)

// =============================================================================
// 3. Program
// =============================================================================

const program = Effect.gen(function* () {
  const db = yield* DynamoClient.make({
    entities: { Customers },
    aggregates: { Orders, OrderSearch },
    tables: { MainTable },
  })

  yield* db.tables.MainTable.delete().pipe(Effect.ignore)
  yield* db.tables.MainTable.create()
  for (const order of orders) {
    yield* db.aggregates.Orders.create(order)
    yield* db.aggregates.OrderSearch.create(order)
  }
  yield* Console.log(`Created ${orders.length} orders on each aggregate.\n`)

  const march5 = DateTime.makeUnsafe("2026-03-05T00:00:00Z")
  const march10 = DateTime.makeUnsafe("2026-03-10T00:00:00Z")
  const march20 = DateTime.makeUnsafe("2026-03-20T00:00:00Z")

  // -------------------------------------------------------------------------
  // A composite list: one key condition
  // -------------------------------------------------------------------------
  yield* Console.log("=== within: one key condition ===\n")

  // #region list-within-key
  // Every composite before placedAt is given: one BETWEEN on the list key.
  const paidOnline = yield* db.aggregates.Orders.list(
    { tenant: "t1", region: "eu", channel: "web", status: "paid" },
    { within: { placedAt: { between: [march5, march20] } } },
  )
  // #endregion
  assertEq(
    sortedIds(paidOnline.data),
    sortedIds(
      orders.filter(
        (o) =>
          o.region === "eu" &&
          o.channel === "web" &&
          o.status === "paid" &&
          ms(o.placedAt) >= ms(march5) &&
          ms(o.placedAt) <= ms(march20),
      ),
    ),
    "one key condition",
  )
  assertEq(paidOnline.data.length, 2, "two paid web orders, one day")
  yield* Console.log(`${paidOnline.data.length} paid web orders in the EU, 5 to 20 March\n`)

  // -------------------------------------------------------------------------
  // A composite list: skip-scan
  // -------------------------------------------------------------------------
  yield* Console.log("=== within: skip-scan ===\n")

  // #region list-within-skip
  // channel and status are left out: one probe finds each (channel, status) pair, then only
  // that pair's date range is read.
  const euSince = yield* db.aggregates.Orders.list(
    { tenant: "t1", region: "eu" },
    { within: { placedAt: { gte: march20 } } },
  )

  // Nothing given but the partition: region, channel and status are probed.
  const allSince = yield* db.aggregates.Orders.list(
    { tenant: "t1" },
    { within: { placedAt: { gte: march20 } } },
  )

  // maxSkips caps the probes; past it, the rest is read once and checked per row.
  const filtered = yield* db.aggregates.Orders.list(
    { tenant: "t1" },
    { within: { placedAt: { gte: march20 } }, maxSkips: 0 },
  )
  // #endregion
  const since = (o: (typeof orders)[number]) => ms(o.placedAt) >= ms(march20)
  assertEq(
    sortedIds(euSince.data),
    sortedIds(orders.filter((o) => o.region === "eu" && since(o))),
    "skip-scan in a region",
  )
  assertEq(sortedIds(allSince.data), sortedIds(orders.filter(since)), "skip-scan everywhere")
  assertEq(sortedIds(filtered.data), sortedIds(allSince.data), "maxSkips 0 returns the same")
  assertEq(euSince.data.length > 0, true, "EU orders since 20 March")
  yield* Console.log(`${euSince.data.length} EU orders and ${allSince.data.length} in all since 20 March\n`)

  // -------------------------------------------------------------------------
  // A composite list: a value after a gap
  // -------------------------------------------------------------------------

  // #region list-within-gap
  // channel isn't given, so status sits after a gap: with within, it's folded into the plan as
  // { eq: "shipped" } and read through the key, not filtered after it.
  const shipped = yield* db.aggregates.Orders.list(
    { tenant: "t1", region: "us", status: "shipped" },
    { within: { placedAt: { lt: march20 } } },
  )
  // #endregion
  assertEq(
    sortedIds(shipped.data),
    sortedIds(
      orders.filter(
        (o) => o.region === "us" && o.status === "shipped" && ms(o.placedAt) < ms(march20),
      ),
    ),
    "folded gap value",
  )

  // -------------------------------------------------------------------------
  // A Z-order list: a box
  // -------------------------------------------------------------------------
  yield* Console.log("=== Z-order list ===\n")

  // #region list-zorder-query
  // Any dimension can be bounded, in any combination: no order to respect.
  const box = yield* db.aggregates.OrderSearch.list(
    { tenant: "t1", region: "eu" },
    {
      within: {
        status: { in: ["paid", "shipped"] },
        total: { between: [100, 600] },
        placedAt: { gte: march10 },
      },
    },
  )

  // A key value on a Z-order list is exact: a prefix composite is pinned, a dimension is { eq }.
  const voided = yield* db.aggregates.OrderSearch.list({ tenant: "t1", status: "void" })
  // #endregion
  const inBox = (o: (typeof orders)[number]) =>
    o.region === "eu" &&
    (o.status === "paid" || o.status === "shipped") &&
    o.total >= 100 &&
    o.total <= 600 &&
    ms(o.placedAt) >= ms(march10)
  assertEq(sortedIds(box.data), sortedIds(orders.filter(inBox)), "the box")
  assertEq(box.data.length > 1, true, "orders in the box")
  assertEq(
    sortedIds(voided.data),
    sortedIds(orders.filter((o) => o.status === "void")),
    "a dimension given in the key",
  )
  yield* Console.log(`${box.data.length} orders in the box, ${voided.data.length} void\n`)

  // #region list-zorder-cursor
  // A planned call pages with its own cursor, which resumes only the same search.
  const pages: Array<ReadonlyArray<string>> = []
  let cursor: string | undefined
  do {
    const page = yield* db.aggregates.OrderSearch.list(
      { tenant: "t1" },
      {
        within: { total: { lt: 300 } },
        limit: 4,
        ...(cursor === undefined ? {} : { cursor }),
      },
    )
    pages.push(page.data.map((o) => o.orderId))
    cursor = Option.getOrUndefined(page.cursor)
  } while (cursor !== undefined)
  // #endregion
  assertEq(
    pages.flat().sort(),
    sortedIds(orders.filter((o) => o.total < 300)),
    "paged to the end",
  )
  yield* Console.log(`${pages.length} pages of orders under 300\n`)

  // -------------------------------------------------------------------------
  // explainList and onRequest
  // -------------------------------------------------------------------------
  yield* Console.log("=== explainList and onRequest ===\n")

  // #region list-explain
  // The plan a call would run, with nothing sent.
  const plan = yield* db.aggregates.OrderSearch.explainList(
    { tenant: "t1", region: "eu" },
    { within: { total: { gte: 500 } }, zorder: { strategy: "precise" } },
  )
  // plan.plan → "precise"; plan.keyConditions → one entry per range read
  // #endregion
  assertEq(plan.plan, "precise", "explained plan")
  yield* Console.log(`plan: ${plan.plan} (${plan.reason}), ${plan.keyConditions.length} ranges`)

  // #region list-on-request
  // Each request the call sends to the list index, probes included: not assembly's reads.
  const events: Array<Query.QueryRequestEvent> = []
  yield* db.aggregates.Orders.list(
    { tenant: "t1" },
    {
      within: { placedAt: { gte: march20 } },
      onRequest: (event) => Effect.sync(() => events.push(event)),
    },
  )
  const probes = events.filter((event) => event.kind === "probe").length
  // #endregion
  assertEq(probes > 0, true, "probes observed")
  yield* Console.log(`${events.length} requests, ${probes} of them probes`)

  // --- Cleanup ---
  yield* Console.log("\n=== Cleanup ===\n")
  yield* db.tables.MainTable.delete()
  yield* Console.log("Table deleted.")
})

// =============================================================================
// 4. Provide dependencies and run
// =============================================================================

const AppLayer = Layer.mergeAll(
  DynamoClient.layerConfig({
    region: Config.succeed("us-east-1"),
    endpoint: Config.String("DYNAMODB_ENDPOINT").pipe(Config.withDefault("http://localhost:8000")),
    credentials: Config.succeed({ accessKeyId: "local", secretAccessKey: "local" }),
  }),
  MainTable.layer({ name: tableName }),
)

const main = program.pipe(Effect.provide(AppLayer))

Effect.runPromise(main).then(() => console.log("\nDone."))
