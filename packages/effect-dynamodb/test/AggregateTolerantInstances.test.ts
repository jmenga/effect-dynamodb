/**
 * A transformation over one of Effect's look-alike declarations on an aggregate (a `Duration`, a
 * `BigDecimal`, a zone, a cookie jar, ...) is handed the instance a read rebuilds from what's stored,
 * as on an entity, at the root, a `one` edge, a `many` edge and a sub-aggregate. The aggregate's
 * tolerant leaf hides the codec from the wrap its read schema gets, so it reads what's stored through
 * `readingInstances` of the codec itself: up to 1.47 the transformation was handed the stored map,
 * which on Effect 4.2 killed `Schema.RecordFromCookies` (`Cookies.toRecord` lists a jar's cookies).
 * A caller's value is still classified by the codec as declared, so a write keeps what it kept.
 */
import { it } from "@effect/vitest"
import * as DynamoSchema from "@effect-dynamodb/schema/DynamoSchema.js"
import { Duration, Effect, Equal, Layer, Schema, SchemaGetter } from "effect"
import { describe, expect } from "vitest"
import * as Aggregate from "../src/Aggregate.js"
import { DynamoClient } from "../src/DynamoClient.js"
import { asRead } from "../src/internal/RoundTrip.js"
import * as Table from "../src/Table.js"
import { lookalikes } from "./helpers/Lookalikes.js"
import { makeRecordingTable } from "./helpers/RecordingTable.js"

const schema = DynamoSchema.make({ name: "tolerant", version: 1 })

/** An aggregate holding `field` at the root, a `one` edge, a `many` edge and a sub-aggregate. */
const onAggregate = (
  field: Schema.Top,
  body: (
    agg: any,
    table: ReturnType<typeof makeRecordingTable>,
  ) => Effect.Effect<void, unknown, any>,
) => {
  const Base = Table.make({ schema, entities: {} } as never) as any
  const Part = Schema.Struct({ f: field, note: Schema.optional(Schema.String) })
  const Sub = Aggregate.make(Part, { root: { entityType: "Sub" }, edges: {} } as never) as any
  const Root = Aggregate.make(
    Schema.Struct({
      id: Schema.String,
      group: Schema.String,
      f: field,
      note: Schema.optional(Schema.String),
      one: Part,
      many: Schema.Array(Schema.Struct({ lid: Schema.String, f: field })),
      sub: Part,
    }),
    {
      table: Base,
      schema,
      pk: { field: "pk", composite: ["id"] },
      collection: { name: "root" },
      list: {
        index: "gsi1",
        name: "roots",
        pk: { field: "gsi1pk", composite: ["group"] },
        sk: { field: "gsi1sk", composite: ["id"] },
      },
      root: { entityType: "Root" },
      edges: {
        one: Aggregate.one({ entityType: "One" } as never),
        many: Aggregate.many({ entityType: "Many", sk: { composite: ["lid"] } } as never),
        sub: Sub.with({}),
      },
    } as never,
  ) as any
  const table = makeRecordingTable({ indexes: { gsi1: { pk: "gsi1pk", sk: "gsi1sk" } } })
  return Effect.gen(function* () {
    const db: any = yield* DynamoClient.make({
      entities: {},
      aggregates: { Root },
      tables: { Main: { ...Base, aggregates: { Root } } },
    } as never)
    yield* body(db.aggregates.Root, table)
  }).pipe(
    Effect.provide(Layer.merge(table.layer, Base.layer({ name: "t" }) as Layer.Layer<never>)),
  ) as Effect.Effect<void, unknown>
}

const input = (f: unknown) => ({
  id: "a",
  group: "g",
  f,
  one: { f },
  many: [{ lid: "l", f }],
  sub: { f },
})
const fieldsOf = (value: any) => [value.f, value.one.f, value.many[0].f, value.sub.f]
const writesOf = (table: ReturnType<typeof makeRecordingTable>) =>
  table.requests.filter(({ command }) => command !== "Query" && command !== "GetItem").length
const stored = (table: ReturnType<typeof makeRecordingTable>) =>
  JSON.stringify([...table.items.values()], (_key, value) =>
    typeof value === "bigint" ? `${value}n` : value,
  )

describe("a transformation over a look-alike on an aggregate is handed the instance", () => {
  for (const { name, field, make } of lookalikes) {
    it.effect(`${name}: create, get, list, a no-op update and an update`, () => {
      let handed: unknown
      const over = field.pipe(
        Schema.decodeTo(Schema.String, {
          decode: SchemaGetter.transform((value: unknown) => {
            handed = value
            return "ok"
          }),
          encode: SchemaGetter.transform(() => make()),
        } as never),
      )
      return onAggregate(over, (agg, table) =>
        Effect.gen(function* () {
          expect(fieldsOf(yield* agg.create(input("ok")))).toEqual(["ok", "ok", "ok", "ok"])
          const rows = stored(table)
          handed = undefined
          expect(fieldsOf(yield* agg.get({ id: "a" }))).toEqual(["ok", "ok", "ok", "ok"])
          // What a read hands the transformation passes the declaration's own guard as an instance.
          expect(Schema.is(field)(handed)).toBe(true)
          expect(Object.getPrototypeOf(handed)).toBe(Object.getPrototypeOf(make()))
          const listed = yield* agg.list({ group: "g" })
          expect(listed.data.map(fieldsOf)).toEqual([["ok", "ok", "ok", "ok"]])
          const before = writesOf(table)
          yield* agg.update({ id: "a" }, ({ state }: any) => state)
          expect(writesOf(table)).toBe(before)
          expect(stored(table)).toBe(rows)
          yield* agg.update({ id: "a" }, ({ state }: any) => ({ ...state, note: "n" }))
          expect(fieldsOf(yield* agg.get({ id: "a" }))).toEqual(["ok", "ok", "ok", "ok"])
        }),
      )
    })
  }

  it.effect("a caller's value is classified by the codec as declared, and kept as given", () => {
    // The wire side takes a real duration only; the transformation rounds down to whole seconds on
    // decode. A caller handing the map a duration is stored as keeps its milliseconds, as it did.
    const wire = Schema.Duration.check(
      Schema.makeFilter((value: unknown) => Equal.isEqual(value) || "a real duration"),
    )
    const field = wire.pipe(
      Schema.decodeTo(Schema.Duration, {
        decode: SchemaGetter.transform((value: Duration.Duration) =>
          Duration.millis(Math.floor(Duration.toMillis(value) / 1000) * 1000),
        ),
        encode: SchemaGetter.transform((value: Duration.Duration) =>
          Duration.millis(Duration.toMillis(value)),
        ),
      }),
    )
    const given = asRead(Duration.millis(1500))
    const millisOf = (table: ReturnType<typeof makeRecordingTable>) =>
      [...table.items.values()].map((row: any) => row.f.M.value.M.millis.N)
    return onAggregate(field, (agg, table) =>
      Effect.gen(function* () {
        yield* agg.create(input(given))
        expect(millisOf(table)).toEqual(["1500", "1500", "1500", "1500"])
        yield* agg.update({ id: "a" }, ({ state }: any) => ({ ...state, ...input(given) }))
        expect(millisOf(table)).toEqual(["1500", "1500", "1500", "1500"])
      }),
    )
  })
})
