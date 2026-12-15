/**
 * A Z-order list's declaration (#305 design §6.1): what both `Aggregate.make`s refuse when they
 * load it, with the codes an entity's Z-order index uses and the aggregate and list named, and the
 * binary sort key the definition carries for `Table`'s attribute types.
 */

import { Schema } from "effect"
import { describe, expect, it } from "vitest"
import * as Aggregate from "../src/Aggregate.js"
import * as DynamoModel from "../src/DynamoModel.js"
import * as DynamoSchema from "../src/DynamoSchema.js"
import * as Entity from "../src/Entity.js"

class Order extends Schema.Class<Order>("ZListOrder")({
  id: Schema.String,
  region: Schema.String,
  status: Schema.Literals(["new", "paid"]),
  total: Schema.Number,
  placedAt: Schema.DateTimeUtc,
  both: Schema.Union([Schema.Number, Schema.BigInt]),
  lines: Schema.Array(Schema.Struct({ sku: Schema.String })),
}) {}

class Anchor extends Schema.Class<Anchor>("ZListAnchor")({ anchorId: Schema.String }) {}

const schema = DynamoSchema.make({ name: "zl", version: 1 })
const Anchors = Entity.make({
  model: Anchor,
  entityType: "Anchor",
  primaryKey: { pk: { field: "pk", composite: ["anchorId"] }, sk: { field: "sk", composite: [] } },
})
const table = { schema, entities: { Anchors } } as never

const make = (sk: unknown, extra: Record<string, unknown> = {}) =>
  (Aggregate.make as (schema: unknown, config: unknown) => any)(Order, {
    table,
    schema,
    pk: { field: "pk", composite: ["id"] },
    collection: { index: "lsi1", name: "orders", sk: { field: "lsi1sk", composite: [] } },
    root: { entityType: "OrderRoot" },
    edges: { lines: Aggregate.many({ entityType: "Line" } as never) },
    list: {
      index: "gsi1",
      name: "ordersearch",
      pk: { field: "gsi1pk", composite: [] },
      sk,
      ...extra,
    },
    ...extra,
  })

describe("a Z-order list's declaration", () => {
  it("binds a binary sort key the definition names", () => {
    const definition = make({
      field: "gsi1sk",
      prefix: ["region"],
      zorder: ["status", { field: "total", min: 0, max: 100 }],
    })
    expect(definition.listIndex.sk).toStrictEqual({ field: "gsi1sk", type: "B" })
  })

  it("a composite list's sort key carries no type", () => {
    const definition = make({ field: "gsi1sk", composite: ["region"] })
    expect(definition.listIndex.sk.type).toBeUndefined()
  })

  const refused: ReadonlyArray<
    readonly [name: string, sk: unknown, code: string, extra?: Record<string, unknown>]
  > = [
    [
      "a sharded Z-order list",
      { field: "gsi1sk", zorder: ["status"] },
      "EDD-9086",
      { cardinality: 4 },
    ],
    [
      "an unknown dimension option",
      { field: "gsi1sk", zorder: [{ field: "total", min: 0, max: 9, colour: 1 }] },
      "EDD-9087",
    ],
    [
      "a prefix hash out of range",
      { field: "gsi1sk", prefix: [{ field: "region", hash: 9 }], zorder: ["status"] },
      "EDD-9087",
    ],
    ["a dimension that isn't a root field", { field: "gsi1sk", zorder: ["colour"] }, "EDD-9088"],
    ["a dimension that is an edge", { field: "gsi1sk", zorder: ["lines"] }, "EDD-9088"],
    ["a number without a range", { field: "gsi1sk", zorder: ["total"] }, "EDD-9088"],
    [
      "a date's options on a number",
      { field: "gsi1sk", zorder: [{ field: "total", from: "2026-01-01", unit: "days", bits: 4 }] },
      "EDD-9088",
    ],
    [
      "a field storing both numeric kinds",
      { field: "gsi1sk", prefix: ["both"], zorder: ["status"] },
      "EDD-9128",
    ],
    [
      "more bits than a dimension holds",
      {
        field: "gsi1sk",
        zorder: [{ field: "total", min: -Number.MAX_SAFE_INTEGER, max: Number.MAX_SAFE_INTEGER }],
      },
      "EDD-9089",
    ],
  ]
  for (const [name, sk, code, extra] of refused) {
    it(`refuses ${name} (${code}), naming the aggregate`, () => {
      expect(() => make(sk, extra)).toThrow(`[${code}]`)
    })
  }

  it("names the aggregate and the list in a dimension refusal", () => {
    expect(() => make({ field: "gsi1sk", zorder: ["total"] })).toThrow(
      /Aggregate "OrderRoot" list "ordersearch"/,
    )
  })
})

describe("a Z-order dimension over an optional transformed number", () => {
  for (const field of [
    Schema.optional(Schema.NumberFromString),
    Schema.optional(Schema.BigIntFromString),
    Schema.optionalKey(Schema.NumberFromString),
  ]) {
    it("binds as the value it holds", () => {
      class Counted extends Schema.Class<Counted>("ZListCounted")({
        id: Schema.String,
        n: field,
      }) {}
      const definition = (Aggregate.make as (schema: unknown, config: unknown) => any)(Counted, {
        table,
        schema,
        pk: { field: "pk", composite: ["id"] },
        collection: { index: "lsi1", name: "counted", sk: { field: "lsi1sk", composite: [] } },
        root: { entityType: "CountedRoot" },
        edges: {},
        list: {
          index: "gsi1",
          name: "counts",
          pk: { field: "gsi1pk", composite: [] },
          sk: { field: "gsi1sk", zorder: [{ field: "n", min: 0, max: 10 }] },
        },
      })
      expect(definition.listIndex.sk).toStrictEqual({ field: "gsi1sk", type: "B" })
    })
  }
})

describe("a Z-order prefix date", () => {
  const define = (at: Schema.Top) => {
    class Dated extends Schema.Class<Dated>("ZListDated")({
      id: Schema.String,
      at,
      n: Schema.Number,
    }) {}
    return () =>
      (Aggregate.make as (schema: unknown, config: unknown) => any)(Dated, {
        table,
        schema,
        pk: { field: "pk", composite: ["id"] },
        collection: { index: "lsi1", name: "dated", sk: { field: "lsi1sk", composite: [] } },
        root: { entityType: "DatedRoot" },
        edges: {},
        list: {
          index: "gsi1",
          name: "dates",
          pk: { field: "gsi1pk", composite: [] },
          sk: { field: "gsi1sk", prefix: ["at"], zorder: [{ field: "n", min: 0, max: 8 }] },
        },
      })
  }

  it("whose stored form drops the milliseconds its key text holds is refused (EDD-9088)", () => {
    expect(define(Schema.optional(DynamoModel.DateEpochSeconds))).toThrow(
      /\[EDD-9088\] Aggregate "DatedRoot" list "dates": prefix composite "at"/,
    )
  })

  it("whose key text is its stored form loads", () => {
    for (const at of [
      Schema.optionalKey(DynamoModel.DateEpochSeconds),
      Schema.DateTimeUtc.pipe(DynamoModel.storedAs(DynamoModel.DateEpochSeconds)),
      Schema.optional(DynamoModel.DateEpochMs),
      Schema.optional(Schema.DateTimeUtc),
    ]) {
      expect(define(at)().listIndex.sk).toStrictEqual({ field: "gsi1sk", type: "B" })
    }
  })
})

describe("a Z-order list over a timestamp the model doesn't declare", () => {
  for (const timestamps of [true, { created: DynamoModel.DateString }]) {
    it(`loads as a dimension and as a prefix (timestamps: ${timestamps === true ? "true" : "ISO"})`, () => {
      const dimension = make(
        {
          field: "gsi1sk",
          zorder: [{ field: "createdAt", from: "2026-01-01", unit: "days", bits: 12 }],
        },
        { timestamps },
      )
      expect(dimension.listIndex.sk).toStrictEqual({ field: "gsi1sk", type: "B" })
      const prefix = make(
        { field: "gsi1sk", prefix: ["createdAt"], zorder: [{ field: "total", min: 0, max: 100 }] },
        { timestamps },
      )
      expect(prefix.listIndex.sk).toStrictEqual({ field: "gsi1sk", type: "B" })
    })
  }
})
