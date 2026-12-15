/**
 * The range counts the aggregates guide quotes (#305 design P2c, §11.2 "Range counts"): the
 * issue's declaration (a region prefix, then channel, status and a 16-bit daily dimension from
 * 2020) over the 36 orders in March 2026 that `examples/guide-aggregate-list-ranges.ts` seeds. The
 * example's own Z-order list declares other dimensions; the orders are the same.
 */

import * as DynamoSchema from "@effect-dynamodb/schema/DynamoSchema.js"
import { DateTime, Schema } from "effect"
import * as Aggregate from "../../src/Aggregate.js"
import * as Entity from "../../src/Entity.js"
import * as Table from "../../src/Table.js"

export class GuideOrder extends Schema.Class<GuideOrder>("GuideListOrder")({
  orderId: Schema.String,
  tenant: Schema.String,
  region: Schema.String,
  channel: Schema.Literals(["web", "store"]),
  status: Schema.Literals(["new", "paid", "shipped", "void"]),
  total: Schema.Number,
  placedAt: Schema.DateTimeUtc,
}) {}

class GuideCustomer extends Schema.Class<GuideCustomer>("GuideListCustomer")({
  customerId: Schema.String,
}) {}

const REGIONS = ["eu", "us", "ap"] as const
const STATUSES = ["new", "paid", "shipped", "void"] as const
const MARCH_1 = Date.UTC(2026, 2, 1, 9)
const DAY = 86_400_000

/** The example's 36 orders over March 2026. */
export const GUIDE_ORDERS = Array.from({ length: 36 }, (_, n) => ({
  orderId: `o-${String(n).padStart(2, "0")}`,
  tenant: "t1",
  region: REGIONS[n % 3]!,
  channel: n % 2 === 0 ? ("web" as const) : ("store" as const),
  status: STATUSES[Math.floor(n / 6) % 4]!,
  total: ((n * 37) % 100) * 10,
  placedAt: DateTime.makeUnsafe(MARCH_1 + Math.floor(((n % 24) * 31) / 24) * DAY),
}))

export const guideWorld = (escapeKeys: boolean) => {
  const schema = DynamoSchema.make({ name: "guide-list-ranges", version: 1, escapeKeys })
  const Customers = Entity.make({
    model: GuideCustomer,
    entityType: "Customer",
    primaryKey: {
      pk: { field: "pk", composite: ["customerId"] },
      sk: { field: "sk", composite: [] },
    },
  })
  const Base = Table.make({ schema, entities: { Customers } })
  const OrderSearch = Aggregate.make(GuideOrder, {
    table: Base,
    schema,
    pk: { field: "pk", composite: ["orderId"] },
    collection: { name: "ordersearch" },
    root: { entityType: "OrderSearch" },
    edges: {},
    list: {
      index: "gsi2",
      name: "ordersearch",
      pk: { field: "gsi2pk", composite: ["tenant"] },
      sk: {
        field: "gsi2sk",
        prefix: ["region"],
        zorder: [
          "channel",
          "status",
          { field: "placedAt", from: "2020-01-01", unit: "days", bits: 16 },
        ],
      },
    },
  })
  const MainTable = { ...Base, aggregates: { OrderSearch } } as unknown as typeof Base
  return { Customers, OrderSearch, MainTable }
}
