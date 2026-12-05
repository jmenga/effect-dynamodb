/**
 * A cookie jar is stored as Effect 4.1 held it, whichever Effect is installed. Effect 4.2 holds a
 * jar's cookies as a list, in the order each was last set, and keeps two cookies of one name set for
 * another domain or path; Effect 4.1 held them as a record keyed by name, and every release up to
 * 1.47.0 stored a jar on 4.1 as that record. So a jar is written with its cookies keyed by name, in a
 * native attribute, a packed one and a condition's operand alike; compared that way by an aggregate's
 * update; and printed that way in the text a key composes from it. A jar Effect 4.1 couldn't hold
 * (two cookies of a name, one named `__proto__`) keeps Effect 4.2's list, the one form that holds it.
 * A jar 1.47.0 stored on Effect 4.2, as a list, reads back as the jar it is, and is written keyed by
 * name the next time its item is.
 */
import type { AttributeValue } from "@aws-sdk/client-dynamodb"
import { it } from "@effect/vitest"
import * as DynamoModel from "@effect-dynamodb/schema/DynamoModel.js"
import * as DynamoSchema from "@effect-dynamodb/schema/DynamoSchema.js"
import * as KeyComposer from "@effect-dynamodb/schema/KeyComposer.js"
import { Effect, Layer, Option, Schema } from "effect"
import * as Cookies from "effect/http/Cookies"
import { describe, expect } from "vitest"
import * as Aggregate from "../src/Aggregate.js"
import { DynamoClient } from "../src/DynamoClient.js"
import * as Entity from "../src/Entity.js"
import { toAttributeMap } from "../src/Marshaller.js"
import * as Table from "../src/Table.js"
import { makeRecordingTable } from "./helpers/RecordingTable.js"

type Item = Record<string, AttributeValue>

const plain = () => Cookies.makeCookieUnsafe("p", "q", { secure: true })
const pathed = () => Cookies.makeCookieUnsafe("a", "b c", { path: "/" })
const jar = () => Cookies.fromIterable([plain(), pathed()])
/** The same cookies, set the other way round. */
const reversed = () => Cookies.fromIterable([pathed(), plain()])
/** Two cookies of one name, for two paths: Effect 4.2 holds both, Effect 4.1 held only the last. */
const twoOfAName = () =>
  Cookies.fromIterable([
    Cookies.makeCookieUnsafe("a", "1", { path: "/x" }),
    Cookies.makeCookieUnsafe("a", "2", { path: "/y" }),
  ])
const protoNamed = () => Cookies.fromIterable([Cookies.makeCookieUnsafe("__proto__", "x")])

/** The `cookies` a stored jar holds. */
const cookiesOf = (stored: AttributeValue | undefined): AttributeValue =>
  (stored as { M: Item }).M.cookies!

/** A jar's cookies as 1.47.0 stored them on Effect 4.2: the cookies' maps, as a list. */
const asListed = (stored: AttributeValue): AttributeValue => {
  const map = (stored as { M: Item }).M
  return { M: { ...map, cookies: { L: Object.values(cookiesOf(stored).M!) } } }
}

const namesIn = (value: Cookies.Cookies) => value.cookies.map((cookie) => cookie.name)

const schema = DynamoSchema.make({ name: "jars", version: 1 })
const key = { pk: { field: "pk", composite: ["id"] }, sk: { field: "sk", composite: [] } }

const Model = Schema.Struct({
  id: Schema.String,
  j: Schema.optional(Schema.Cookies),
  u: Schema.optional(Schema.Unknown),
})
const Rows = Entity.make({ model: Model, entityType: "Row", primaryKey: key } as never) as any
const Holding = Schema.Struct({
  id: Schema.String,
  p: Schema.optional(Schema.Struct({ j: Schema.Cookies })),
})
const Packed = Entity.make({
  model: DynamoModel.configure(Holding, {
    p: { storedAs: DynamoModel.Packed({ format: "json" }) },
  }),
  entityType: "Packed",
  primaryKey: key,
} as never) as any
const Main = Table.make({ schema, entities: { Rows, Packed } } as never) as any

const onRows = <A>(
  body: (db: any, table: ReturnType<typeof makeRecordingTable>) => Effect.Effect<A, unknown, any>,
) => {
  const table = makeRecordingTable()
  return Effect.gen(function* () {
    const db: any = yield* DynamoClient.make({
      entities: { Rows, Packed },
      tables: { Main },
    } as never)
    return yield* body(db, table)
  }).pipe(
    Effect.provide(Layer.merge(table.layer, Main.layer({ name: "t" }) as Layer.Layer<never>)),
  ) as Effect.Effect<A, unknown>
}

const storedRow = (table: ReturnType<typeof makeRecordingTable>, type: string): Item => {
  const rows = [...table.items.values()].filter((row) => row.__edd_e__?.S === type)
  expect(rows).toHaveLength(1)
  return rows[0]!
}

describe("a jar's cookies are written keyed by name, as Effect 4.1 held them", () => {
  it("in a field, a list and a value typed as nothing in particular", () => {
    for (const stored of [
      toAttributeMap({ j: jar() }).j,
      toAttributeMap({ l: [jar()] }).l!.L![0],
      toAttributeMap({ u: { inner: jar() } }).u!.M!.inner,
    ]) {
      const cookies = cookiesOf(stored)
      expect(cookies.L).toBeUndefined()
      expect(Object.keys(cookies.M!).sort()).toEqual(["a", "p"])
      expect(cookies.M!.a!.M!.value).toEqual({ S: "b c" })
      expect(cookies.M!.p!.M!.options).toEqual({ M: { secure: { BOOL: true } } })
    }
  })

  it("whatever order the cookies were set in", () => {
    expect(toAttributeMap({ j: reversed() })).toEqual(toAttributeMap({ j: jar() }))
  })

  it("an empty jar holds an empty map", () => {
    expect(cookiesOf(toAttributeMap({ j: Cookies.empty }).j)).toEqual({ M: {} })
  })

  it("a jar Effect 4.1 couldn't hold keeps the list", () => {
    const two = cookiesOf(toAttributeMap({ j: twoOfAName() }).j)
    expect(two.L!.map((cookie) => cookie.M!.value)).toEqual([{ S: "1" }, { S: "2" }])
    const proto = cookiesOf(toAttributeMap({ j: protoNamed() }).j)
    expect(proto.L!.map((cookie) => cookie.M!.name)).toEqual([{ S: "__proto__" }])
  })
})

describe("a jar reads back as the jar written", () => {
  it.effect("keyed by name, and written back as it is", () =>
    onRows((db, table) =>
      Effect.gen(function* () {
        yield* db.entities.Rows.put({ id: "a", j: jar(), u: jar() }).asEffect()
        const stored = storedRow(table, "Row")
        expect(Object.keys(cookiesOf(stored.j).M!).sort()).toEqual(["a", "p"])
        expect(cookiesOf(stored.u)).toEqual(cookiesOf(stored.j))
        const got = yield* db.entities.Rows.get({ id: "a" })
        expect(Cookies.isCookies(got.j)).toBe(true)
        expect(Option.getOrThrow(Cookies.get(got.j, "a")).value).toBe("b c")
        expect(Option.getOrThrow(Cookies.get(got.j, "p")).options).toEqual({ secure: true })
        yield* db.entities.Rows.put(got).asEffect()
        expect(storedRow(table, "Row")).toEqual(stored)
      }),
    ),
  )

  for (const [name, make] of [
    ["two cookies of a name", twoOfAName],
    ["a cookie named __proto__", protoNamed],
  ] as const) {
    it.effect(`${name}: as a list, and written back as it is`, () =>
      onRows((db, table) =>
        Effect.gen(function* () {
          yield* db.entities.Rows.put({ id: "a", j: make() }).asEffect()
          const stored = storedRow(table, "Row")
          expect(cookiesOf(stored.j).L).toHaveLength(make().cookies.length)
          const got = yield* db.entities.Rows.get({ id: "a" })
          expect(Cookies.isCookies(got.j)).toBe(true)
          expect(namesIn(got.j)).toEqual(namesIn(make()))
          expect(got.j.cookies.map((cookie: Cookies.Cookie) => cookie.value)).toEqual(
            make().cookies.map((cookie) => cookie.value),
          )
          yield* db.entities.Rows.put(got).asEffect()
          expect(storedRow(table, "Row")).toEqual(stored)
        }),
      ),
    )
  }

  it.effect(
    "a jar 1.47.0 stored on Effect 4.2, as a list, is the jar, and is written keyed by name",
    () =>
      onRows((db, table) =>
        Effect.gen(function* () {
          yield* db.entities.Rows.put({ id: "a", j: jar() }).asEffect()
          const keyed = storedRow(table, "Row")
          const listed = { ...keyed, j: asListed(keyed.j!) }
          table.items.set(`${keyed.pk!.S}|${keyed.sk!.S}`, listed)
          for (const got of [
            yield* db.entities.Rows.get({ id: "a" }),
            ...(yield* db.entities.Rows.scan().collect()),
          ]) {
            expect(Cookies.isCookies(got.j)).toBe(true)
            expect(namesIn(got.j).sort()).toEqual(["a", "p"])
            expect(Option.getOrThrow(Cookies.get(got.j, "a")).value).toBe("b c")
          }
          yield* db.entities.Rows.put(yield* db.entities.Rows.get({ id: "a" })).asEffect()
          expect(storedRow(table, "Row")).toEqual(keyed)
        }),
      ),
  )
})

describe("a packed jar", () => {
  it.effect("holds its cookies keyed by name, and reads back as the jar", () =>
    onRows((db, table) =>
      Effect.gen(function* () {
        yield* db.entities.Packed.put({ id: "a", p: { j: reversed() } }).asEffect()
        const stored = storedRow(table, "Packed")
        const packed = JSON.parse(stored.p!.S!)
        expect(Array.isArray(packed.j.cookies)).toBe(false)
        expect(Object.keys(packed.j.cookies).sort()).toEqual(["a", "p"])
        yield* db.entities.Packed.put({ id: "a", p: { j: jar() } }).asEffect()
        expect(storedRow(table, "Packed")).toEqual(stored)
        const got = yield* db.entities.Packed.get({ id: "a" })
        expect(Cookies.isCookies(got.p.j)).toBe(true)
        expect(Option.getOrThrow(Cookies.get(got.p.j, "a")).value).toBe("b c")
      }),
    ),
  )

  it.effect("a packed list, as 1.47.0 wrote it on Effect 4.2, reads back as the jar", () =>
    onRows((db, table) =>
      Effect.gen(function* () {
        yield* db.entities.Packed.put({ id: "a", p: { j: jar() } }).asEffect()
        const stored = storedRow(table, "Packed")
        const packed = JSON.parse(stored.p!.S!)
        const listed = { ...packed, j: { ...packed.j, cookies: Object.values(packed.j.cookies) } }
        table.items.set(`${stored.pk!.S}|${stored.sk!.S}`, {
          ...stored,
          p: { S: JSON.stringify(listed) },
        })
        const got = yield* db.entities.Packed.get({ id: "a" })
        expect(Cookies.isCookies(got.p.j)).toBe(true)
        expect(namesIn(got.p.j).sort()).toEqual(["a", "p"])
        yield* db.entities.Packed.put(got).asEffect()
        expect(JSON.parse(storedRow(table, "Packed").p!.S!)).toEqual(packed)
      }),
    ),
  )
})

describe("an aggregate's update", () => {
  const Base = Table.make({ schema, entities: {} } as never) as any
  const Root = Aggregate.make(Schema.Struct({ id: Schema.String, j: Schema.Cookies }), {
    table: Base,
    schema,
    pk: { field: "pk", composite: ["id"] },
    collection: { name: "root" },
    root: { entityType: "Root" },
    edges: {},
  } as never) as any

  it.effect("setting the jar it holds, its cookies in another order, writes nothing", () => {
    const table = makeRecordingTable()
    return Effect.gen(function* () {
      const db: any = yield* DynamoClient.make({
        entities: {},
        aggregates: { Root },
        tables: { Main: { ...Base, aggregates: { Root } } },
      } as never)
      yield* db.aggregates.Root.create({ id: "a", j: jar() })
      const stored = storedRow(table, "Root")
      const writes = () =>
        table.requests.filter(({ command }) => command !== "Query" && command !== "GetItem").length
      const before = writes()
      yield* db.aggregates.Root.update({ id: "a" }, ({ state }: any) => ({
        ...state,
        j: reversed(),
      }))
      expect(writes()).toBe(before)
      yield* db.aggregates.Root.update({ id: "a" }, ({ state, current }: any) => ({
        ...state,
        j: Cookies.setCookie(current.j, Cookies.makeCookieUnsafe("n", "m")),
      }))
      expect(writes()).toBe(before + 1)
      expect(Object.keys(cookiesOf(storedRow(table, "Root").j).M!).sort()).toEqual(["a", "n", "p"])
      expect(storedRow(table, "Root").pk).toEqual(stored.pk)
    }).pipe(
      Effect.provide(Layer.merge(table.layer, Base.layer({ name: "t" }) as Layer.Layer<never>)),
    ) as Effect.Effect<void, unknown>
  })
})

describe("a jar whose stored map comes back in another order than its cookies were set", () => {
  /** The stored jar's cookies, their map's entries the other way round, as a read may hand them back. */
  const reorder = (table: ReturnType<typeof makeRecordingTable>, type: string, attr: string) => {
    const row = storedRow(table, type)
    const stored = row[attr] as { M: Item }
    const cookies = Object.entries(cookiesOf(stored).M!).reverse()
    expect(cookies.length).toBeGreaterThan(1)
    table.items.set(`${row.pk!.S}|${row.sk!.S}`, {
      ...row,
      [attr]: { M: { ...stored.M, cookies: { M: Object.fromEntries(cookies) } } },
    })
  }

  const Fixed = Entity.make({
    model: DynamoModel.configure(
      Schema.Struct({ id: Schema.String, j: Schema.Cookies, note: Schema.optional(Schema.String) }),
      { j: { immutable: true } },
    ),
    entityType: "Fixed",
    primaryKey: key,
  } as never) as any
  const Kept = Entity.make({ model: Model, entityType: "Kept", primaryKey: key } as never) as any
  const Fixing = Table.make({ schema, entities: { Kept, Fixed } } as never) as any

  it.effect(
    "reads back the jar, and matches it as a condition, a restated immutable and a write-back",
    () => {
      const table = makeRecordingTable()
      return Effect.gen(function* () {
        const db: any = yield* DynamoClient.make({
          entities: { Kept, Fixed },
          tables: { Main: Fixing },
        } as never)
        yield* db.entities.Kept.put({ id: "a", j: jar() }).asEffect()
        yield* db.entities.Fixed.put({ id: "a", j: jar() }).asEffect()
        reorder(table, "Kept", "j")
        reorder(table, "Fixed", "j")
        const got = yield* db.entities.Kept.get({ id: "a" })
        // The map's order, not the order the cookies were set in.
        expect(namesIn(got.j)).toEqual([...namesIn(jar())].reverse())
        expect(Option.getOrThrow(Cookies.get(got.j, "a")).value).toBe("b c")
        // A jar built afresh, in the order set, is the jar stored.
        yield* db.entities.Kept.update({ id: "a" })
          .set({ u: "x" })
          .condition({ j: jar() })
          .asEffect()
        yield* db.entities.Fixed.update({ id: "a" }).set({ j: jar(), note: "n" }).asEffect()
        expect(storedRow(table, "Fixed").note).toEqual({ S: "n" })
        const before = storedRow(table, "Kept")
        yield* db.entities.Kept.put(yield* db.entities.Kept.get({ id: "a" })).asEffect()
        expect(storedRow(table, "Kept")).toEqual({ ...before })
      }).pipe(
        Effect.provide(Layer.merge(table.layer, Fixing.layer({ name: "t" }) as Layer.Layer<never>)),
      ) as Effect.Effect<void, unknown>
    },
  )

  it.effect("an aggregate's update that sets the jar it holds writes nothing", () => {
    const Base = Table.make({ schema, entities: {} } as never) as any
    const Root = Aggregate.make(Schema.Struct({ id: Schema.String, j: Schema.Cookies }), {
      table: Base,
      schema,
      pk: { field: "pk", composite: ["id"] },
      collection: { name: "root" },
      root: { entityType: "Root" },
      edges: {},
    } as never) as any
    const table = makeRecordingTable()
    return Effect.gen(function* () {
      const db: any = yield* DynamoClient.make({
        entities: {},
        aggregates: { Root },
        tables: { Main: { ...Base, aggregates: { Root } } },
      } as never)
      yield* db.aggregates.Root.create({ id: "a", j: jar() })
      reorder(table, "Root", "j")
      const writes = () =>
        table.requests.filter(({ command }) => command !== "Query" && command !== "GetItem").length
      const before = writes()
      for (const j of [jar(), reversed()]) {
        yield* db.aggregates.Root.update({ id: "a" }, ({ state }: any) => ({ ...state, j }))
      }
      yield* db.aggregates.Root.update({ id: "a" }, ({ state, current }: any) => ({
        ...state,
        j: current.j,
      }))
      expect(writes()).toBe(before)
    }).pipe(
      Effect.provide(Layer.merge(table.layer, Base.layer({ name: "t" }) as Layer.Layer<never>)),
    ) as Effect.Effect<void, unknown>
  })
})

describe("a transformation over a jar reads the jar stored", () => {
  // `Schema.RecordFromCookies` decodes a jar with Effect's own `Cookies.toRecord`, which reads 4.2's
  // list: a jar's stored map, keyed by name, is rebuilt as the jar before it's handed over.
  const Base = Table.make({ schema, entities: {} } as never) as any
  const Root = Aggregate.make(
    Schema.Struct({
      id: Schema.String,
      r: Schema.RecordFromCookies,
      note: Schema.optional(Schema.String),
    }),
    {
      table: Base,
      schema,
      pk: { field: "pk", composite: ["id"] },
      collection: { name: "root" },
      root: { entityType: "Root" },
      edges: {},
    } as never,
  ) as any
  const Recorded = Entity.make({
    model: Schema.Struct({
      id: Schema.String,
      r: Schema.RecordFromCookies,
      note: Schema.optional(Schema.String),
    }),
    entityType: "Recorded",
    primaryKey: key,
  } as never) as any
  const Recording = Table.make({ schema, entities: { Recorded } } as never) as any

  for (const value of [{}, { a: "b", p: "q" }]) {
    it.effect(`an aggregate: create, get, update, of ${JSON.stringify(value)}`, () => {
      const table = makeRecordingTable()
      return Effect.gen(function* () {
        const db: any = yield* DynamoClient.make({
          entities: {},
          aggregates: { Root },
          tables: { Main: { ...Base, aggregates: { Root } } },
        } as never)
        yield* db.aggregates.Root.create({ id: "a", r: value })
        expect((yield* db.aggregates.Root.get({ id: "a" })).r).toEqual(value)
        yield* db.aggregates.Root.update({ id: "a" }, ({ state }: any) => ({ ...state, note: "n" }))
        const got = yield* db.aggregates.Root.get({ id: "a" })
        expect(got.note).toBe("n")
        expect(got.r).toEqual(value)
      }).pipe(
        Effect.provide(Layer.merge(table.layer, Base.layer({ name: "t" }) as Layer.Layer<never>)),
      ) as Effect.Effect<void, unknown>
    })

    it.effect(`an entity: put, get, update, of ${JSON.stringify(value)}`, () => {
      const table = makeRecordingTable()
      return Effect.gen(function* () {
        const db: any = yield* DynamoClient.make({
          entities: { Recorded },
          tables: { Main: Recording },
        } as never)
        yield* db.entities.Recorded.put({ id: "a", r: value }).asEffect()
        expect((yield* db.entities.Recorded.get({ id: "a" })).r).toEqual(value)
        yield* db.entities.Recorded.update({ id: "a" }).set({ note: "n" }).asEffect()
        const got = yield* db.entities.Recorded.get({ id: "a" })
        expect(got.note).toBe("n")
        expect(got.r).toEqual(value)
      }).pipe(
        Effect.provide(
          Layer.merge(table.layer, Recording.layer({ name: "t" }) as Layer.Layer<never>),
        ),
      ) as Effect.Effect<void, unknown>
    })
  }
})

describe("a jar's key text", () => {
  it("prints its cookies keyed by name, as Effect 4.1 printed it", () => {
    const text = KeyComposer.serializeValue(jar())
    expect(text).toBe(
      '{"_id":"effect/Cookies","cookies":{' +
        '"p":{"_id":"effect/Cookies/Cookie","name":"p","value":"q","options":{"secure":true}},' +
        '"a":{"_id":"effect/Cookies/Cookie","name":"a","value":"b c","options":{"path":"/"}}}}',
    )
  })

  it("a jar Effect 4.1 couldn't hold prints as Effect prints it", () => {
    expect(KeyComposer.serializeValue(twoOfAName())).toBe(String(twoOfAName()))
  })
})
