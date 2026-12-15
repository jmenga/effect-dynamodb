/**
 * `Aggregate.list`'s `within` is typed from the root model and the list config (#305 design §4.6):
 * each key a list sort key composite, each bound one an entity's composite `.within()` takes, and
 * nothing for an aggregate without a list; a Z-order list's `prefix` and `zorder` entries typed on
 * both makes, and its `within` and `zorder` options. Older option values and type arities keep
 * compiling.
 * Compile-time only.
 */

import * as PureAggregate from "@effect-dynamodb/schema/Aggregate.js"
import * as DynamoSchema from "@effect-dynamodb/schema/DynamoSchema.js"
import { DateTime, Effect, Schema } from "effect"
import { describe, expect, expectTypeOf, it } from "vitest"
import * as Aggregate from "../src/Aggregate.js"
import { DynamoClient } from "../src/DynamoClient.js"
import * as Entity from "../src/Entity.js"
import * as Table from "../src/Table.js"

class Sale extends Schema.Class<Sale>("TypedListSale")({
  id: Schema.String,
  region: Schema.String,
  status: Schema.Literals(["new", "paid"]),
  placedAt: Schema.DateTimeUtc,
  city: Schema.String,
}) {}

class Anchor extends Schema.Class<Anchor>("TypedListAnchor")({ anchorId: Schema.String }) {}

const schema = DynamoSchema.make({ name: "tl", version: 1 })
const Anchors = Entity.make({
  model: Anchor,
  entityType: "Anchor",
  primaryKey: { pk: { field: "pk", composite: ["anchorId"] }, sk: { field: "sk", composite: [] } },
})
const MainTable = Table.make({ schema, entities: { Anchors } })

const Sales = Aggregate.make(Sale, {
  table: MainTable,
  schema,
  pk: { field: "pk", composite: ["id"] },
  collection: { name: "sales" },
  list: {
    index: "gsi1",
    name: "salesearch",
    pk: { field: "gsi1pk", composite: [] },
    sk: { field: "gsi1sk", composite: ["region", "status", "placedAt"] },
  },
  root: { entityType: "SaleRoot" },
  edges: {},
})

const Unlisted = Aggregate.make(Sale, {
  table: MainTable,
  schema,
  pk: { field: "pk", composite: ["id"] },
  collection: { name: "unlisted" },
  root: { entityType: "UnlistedRoot" },
  edges: {},
})

const Orders = Aggregate.make(Sale, {
  table: MainTable,
  schema,
  pk: { field: "pk", composite: ["id"] },
  collection: { name: "orders" },
  list: {
    index: "gsi2",
    name: "ordersearch",
    pk: { field: "gsi2pk", composite: [] },
    sk: {
      field: "gsi2sk",
      prefix: ["region"],
      zorder: ["status", { field: "placedAt", from: "2026-01-01", unit: "days", bits: 9 }],
    },
  },
  root: { entityType: "OrderRoot" },
  edges: {},
})

const date = DateTime.makeUnsafe("2026-03-01T00:00:00.000Z")

/** A typo the types refuse is refused at load too. */
const refused = (make: () => unknown) => expect(make).toThrow(/EDD-908[6-9]/)

describe("a Z-order list's declaration (both makes)", () => {
  it("takes a prefix and dimensions named from the root model", () => {
    PureAggregate.make(Sale, {
      table: MainTable,
      schema,
      pk: { field: "pk", composite: ["id"] },
      collection: { index: "lsi1", name: "orders", sk: { field: "lsi1sk", composite: [] } },
      list: {
        index: "gsi2",
        name: "ordersearch",
        pk: { field: "gsi2pk", composite: [] },
        sk: { field: "gsi2sk", prefix: ["region"], zorder: ["status"] },
      },
      root: { entityType: "OrderRoot" },
      edges: {},
    })
  })

  it("refuses a typo in each position, on the operational make", () => {
    refused(() =>
      Aggregate.make(Sale, {
        table: MainTable,
        schema,
        pk: { field: "pk", composite: ["id"] },
        collection: { name: "o1" },
        list: {
          index: "gsi2",
          name: "o1",
          pk: { field: "gsi2pk", composite: [] },
          // @ts-expect-error a prefix composite typo
          sk: { field: "gsi2sk", prefix: ["regoin"], zorder: ["status"] },
        },
        root: { entityType: "O1" },
        edges: {},
      }),
    )
    refused(() =>
      Aggregate.make(Sale, {
        table: MainTable,
        schema,
        pk: { field: "pk", composite: ["id"] },
        collection: { name: "o2" },
        list: {
          index: "gsi2",
          name: "o2",
          pk: { field: "gsi2pk", composite: [] },
          // @ts-expect-error a dimension field typo
          sk: { field: "gsi2sk", zorder: [{ field: "statuss" }] },
        },
        root: { entityType: "O2" },
        edges: {},
      }),
    )
    refused(() =>
      Aggregate.make(Sale, {
        table: MainTable,
        schema,
        pk: { field: "pk", composite: ["id"] },
        collection: { name: "o3" },
        list: {
          index: "gsi2",
          name: "o3",
          pk: { field: "gsi2pk", composite: [] },
          sk: {
            field: "gsi2sk",
            // @ts-expect-error a misspelled date option
            zorder: [{ field: "placedAt", from: "2026-01-01", unit: "days", bitz: 9 }],
          },
        },
        root: { entityType: "O3" },
        edges: {},
      }),
    )
    refused(() =>
      Aggregate.make(Sale, {
        table: MainTable,
        schema,
        pk: { field: "pk", composite: ["id"] },
        collection: { name: "o4" },
        list: {
          index: "gsi2",
          name: "o4",
          pk: { field: "gsi2pk", composite: [] },
          // @ts-expect-error a number's options on a date
          sk: { field: "gsi2sk", zorder: [{ field: "placedAt", min: 0, max: 10 }] },
        },
        root: { entityType: "O4" },
        edges: {},
      }),
    )
  })

  it("refuses a typo in each position, on the pure make", () => {
    refused(() =>
      PureAggregate.make(Sale, {
        table: MainTable,
        schema,
        pk: { field: "pk", composite: ["id"] },
        collection: { index: "lsi1", name: "p1", sk: { field: "lsi1sk", composite: [] } },
        list: {
          index: "gsi2",
          name: "p1",
          pk: { field: "gsi2pk", composite: [] },
          // @ts-expect-error a prefix composite typo
          sk: { field: "gsi2sk", prefix: ["regoin"], zorder: ["status"] },
        },
        root: { entityType: "P1" },
        edges: {},
      }),
    )
    refused(() =>
      PureAggregate.make(Sale, {
        table: MainTable,
        schema,
        pk: { field: "pk", composite: ["id"] },
        collection: { index: "lsi1", name: "p2", sk: { field: "lsi1sk", composite: [] } },
        list: {
          index: "gsi2",
          name: "p2",
          pk: { field: "gsi2pk", composite: [] },
          sk: {
            field: "gsi2sk",
            // @ts-expect-error a misspelled date option
            zorder: [{ field: "placedAt", from: "2026-01-01", unit: "days", bitz: 9 }],
          },
        },
        root: { entityType: "P2" },
        edges: {},
      }),
    )
  })
})

describe("ListOptions.within on a Z-order list", () => {
  it("takes a bound per dimension and a value per prefix composite", () => {
    Orders.list(undefined, { within: { status: { in: ["new"] }, region: "eu" } })
    Orders.list(undefined, { within: { placedAt: { gte: date }, status: undefined } })
    Orders.list(undefined, { within: { status: { eq: "paid" } }, zorder: { strategy: "jump" } })
    Orders.explainList(undefined, { zorder: { maxRanges: 8 } })
  })

  it("refuses what an entity's Z-order .within() refuses", () => {
    // @ts-expect-error a typo
    Orders.list(undefined, { within: { statsu: { eq: "new" } } })
    // @ts-expect-error `in` on a date dimension
    Orders.list(undefined, { within: { placedAt: { in: [date] } } })
    // @ts-expect-error a range on a prefix composite
    Orders.list(undefined, { within: { region: { gte: "a" } } })
    // @ts-expect-error a member the dimension doesn't have
    Orders.list(undefined, { within: { status: { eq: "lost" } } })
    // @ts-expect-error a model field the list's sort key doesn't hold
    Orders.list(undefined, { within: { city: { eq: "x" } } })
    // @ts-expect-error not a strategy
    Orders.list(undefined, { zorder: { strategy: "fast" } })
  })
})

describe("ListOptions.within", () => {
  it("takes a bound for each list sort key composite", () => {
    Sales.list({ region: "eu" }, { within: { placedAt: { gte: date } } })
    Sales.list(undefined, { within: { placedAt: { between: [date, date] } }, maxSkips: 0 })
    Sales.list(undefined, { within: { region: { gt: "a", lte: "z" }, placedAt: undefined } })
    // A literal union composite takes any string operand, as an entity's `.within()` does.
    Sales.list(undefined, { within: { status: { gte: "anything" } } })
    Sales.explainList(undefined, { within: { placedAt: { lt: date } } })
  })

  it("refuses a name that isn't a list sort key composite", () => {
    // @ts-expect-error a typo
    Sales.list(undefined, { within: { placedAtt: { gte: date } } })
    // @ts-expect-error a model field the list's sort key doesn't hold
    Sales.list(undefined, { within: { city: { eq: "x" } } })
  })

  it("refuses a bound an entity's composite .within() doesn't take", () => {
    // @ts-expect-error `in` is a Z-order literals dimension's
    Sales.list(undefined, { within: { status: { in: ["new"] } } })
    // @ts-expect-error `eq` alone
    Sales.list(undefined, { within: { region: { eq: "eu", gt: "a" } } })
    // @ts-expect-error no zorder options on a composite list
    Sales.list(undefined, { zorder: { strategy: "jump" } })
  })

  it("is absent on an aggregate without a list", () => {
    Unlisted.list(undefined, { limit: 2, maxSkips: 3 })
    // @ts-expect-error no list config, no within
    Unlisted.list(undefined, { within: { placedAt: { gte: date } } })
  })

  it("keeps an earlier options value and the old type arities", () => {
    const earlier: Aggregate.ListOptions<Sale> = { limit: 2, reverse: true }
    Sales.list(undefined, { ...earlier, within: { placedAt: { gte: date } } })
    Unlisted.list(undefined, earlier)
    const asOld: Aggregate.Aggregate<typeof Sale, Record<string, unknown>> = Sales
    expectTypeOf(asOld.list).parameter(1).toEqualTypeOf<Aggregate.ListOptions<Sale> | undefined>()
  })

  it("reaches the bound client, through Aggregate.bind and DynamoClient.make", () =>
    Effect.gen(function* () {
      const bound = yield* Aggregate.bind(Sales)
      bound.list(undefined, { within: { placedAt: { gte: date } } })
      // @ts-expect-error a typo
      bound.list(undefined, { within: { placedAtt: { gte: date } } })
      expectTypeOf(bound.explainList(undefined, {})).toEqualTypeOf<
        Effect.Effect<
          import("../src/Query.js").QueryExplain,
          import("../src/index.js").ValidationError,
          never
        >
      >()
      const db = yield* DynamoClient.make({
        entities: { Anchors },
        aggregates: { Sales },
        tables: { MainTable },
      })
      db.aggregates.Sales.list(undefined, { within: { region: { gte: "a" } } })
      // @ts-expect-error a typo
      db.aggregates.Sales.list(undefined, { within: { regoin: { gte: "a" } } })
    }))
})
