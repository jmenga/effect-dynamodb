/**
 * Aggregate lists with a Z-order sort key (#305 design §6 to §10): the binary key every root write
 * composes (the canonical Z-order shapes, CLAUDE.md, as aggregate writes reach them), `within` and
 * `zorder` on it (results equal a filtered read of every root, under each strategy, paged, with a
 * prefix pinned or skip-scanned), every refusal with nothing sent, and `rekey` (backfill, a stale
 * key rewritten, a key left, an unplaceable root, a guard gap), under `escapeKeys` off and on, on a
 * recording table.
 *
 * Aggregate writes are whole-row `Put`s of the root with no per-half gate: shapes 1, 4 and 5 and
 * the cascade overrides of 7 and 8 collapse into "the root's values compose the key, or the root
 * has none" (sparse), which 7b, 8a and 8c pin here.
 */

import type { AttributeValue } from "@aws-sdk/client-dynamodb"
import { describe, expect, it } from "@effect/vitest"
import * as DynamoModel from "@effect-dynamodb/schema/DynamoModel.js"
import * as DynamoSchema from "@effect-dynamodb/schema/DynamoSchema.js"
import { ValidationError } from "@effect-dynamodb/schema/Errors.js"
import { DateTime, Effect, Layer, Option, Schema } from "effect"
import { TestClock } from "effect/testing"
import * as Aggregate from "../src/Aggregate.js"
import { DynamoClient } from "../src/DynamoClient.js"
import * as Entity from "../src/Entity.js"
import { decode as decodeCursor, encodeV2 } from "../src/internal/Cursor.js"
import type { QueryRequestEvent } from "../src/Query.js"
import * as Table from "../src/Table.js"
import { GUIDE_ORDERS, guideWorld } from "./helpers/AggregateListExample.js"
import { mini, miniRoot } from "./helpers/AggregateListMini.js"
import {
  type Escape,
  ORDERS,
  type OrderRow,
  seeded,
  tableLayer,
  world,
} from "./helpers/AggregateListZOrder.js"
import { indexesOf } from "./helpers/DynamoExpressions.js"
import { makeRecordingTable, type Request } from "./helpers/RecordingTable.js"

const at = (text: string) => DateTime.makeUnsafe(text)
const FEB_1 = at("2026-02-01T00:00:00.000Z")
const MAR_1 = at("2026-03-01T00:00:00.000Z")

type Db = Effect.Success<ReturnType<typeof seeded>>

/** A seeded world on a fresh recording table: its typed client and the requests it records. */
const withWorld = <A, E>(
  escape: Escape,
  body: (
    db: Db,
    take: () => ReadonlyArray<Request>,
    tableName: string,
  ) => Effect.Effect<A, E, DynamoClient>,
) =>
  Effect.gen(function* () {
    const w = world(escape)
    const table = makeRecordingTable({ indexes: indexesOf(Table.definition(w.MainTable)) })
    return yield* Effect.gen(function* () {
      const db = yield* seeded(w)
      table.take()
      return yield* body(db, () => table.take(), "list-zorder")
    }).pipe(Effect.provide(tableLayer(w, table.layer)))
  })

const indexRequests = (requests: ReadonlyArray<Request>) =>
  requests.filter((request) => typeof request.input.IndexName === "string")
const writes = (requests: ReadonlyArray<Request>) =>
  requests.filter((request) =>
    ["putItem", "updateItem", "deleteItem", "transactWriteItems", "batchWriteItem"].includes(
      request.command,
    ),
  )

const ids = (result: { readonly data: ReadonlyArray<{ readonly id: string }> }) =>
  result.data.map((order) => order.id)
const sorted = (values: ReadonlyArray<string>) => [...values].sort()
const idsOf = (rows: ReadonlyArray<OrderRow>) => sorted(rows.map((row) => row.id))

/** Every page of a call, resumed from each cursor. */
const pages = <E, R>(
  call: (cursor: string | undefined) => Effect.Effect<
    {
      readonly data: ReadonlyArray<{ readonly id: string }>
      readonly cursor: Option.Option<string>
    },
    E,
    R
  >,
) =>
  Effect.gen(function* () {
    const out: Array<string> = []
    let cursor: string | undefined
    for (let page = 0; page < 100; page++) {
      const result = yield* call(cursor)
      out.push(...ids(result))
      if (Option.isNone(result.cursor)) return out
      cursor = result.cursor.value
    }
    throw new Error("paging didn't end")
  })

/** The stored root row of `id` under the aggregate whose root type is `rootType`. */
const rootRow = (tableName: string, collection: string, id: string) =>
  Effect.gen(function* () {
    const raw = yield* DynamoClient
    const scanned = yield* raw.scan({ TableName: tableName, ConsistentRead: true })
    return (scanned.Items ?? []).find(
      (row) =>
        row.pk?.S?.toLowerCase().endsWith(`#${collection}#${id}`) === true &&
        !(row.sk?.S ?? "").includes("#", (row.sk?.S ?? "").lastIndexOf("root") + 1),
    )
  })

const refusal = (error: unknown, code: string) => {
  expect(error).toBeInstanceOf(ValidationError)
  expect(String((error as ValidationError).cause)).toContain(`[${code}]`)
}

for (const escape of ["off", "on"] as const) {
  describe(`escapeKeys ${escape}`, () => {
    describe("writes", () => {
      it.effect("the list sort key is a binary attribute, declared B", () =>
        Effect.sync(() => {
          const definition = Table.definition(world(escape).MainTable)
          const types = Object.fromEntries(
            (definition.AttributeDefinitions ?? []).map((d) => [d.AttributeName, d.AttributeType]),
          )
          for (const n of [1, 2, 3, 4, 5, 6, 7, 8]) expect(types[`gsi${n}sk`]).toBe("B")
          expect(types.gsi9sk).toBe("S")
          expect(types.gsi1pk).toBe("S")
        }),
      )

      it.effect("an attribute a member keys as text refuses the list's binary key (EDD-9091)", () =>
        Effect.sync(() => {
          const w = world(escape)
          const Texts = Entity.make({
            model: Schema.Struct({ id: Schema.String, label: Schema.String }),
            entityType: "Text",
            primaryKey: {
              pk: { field: "pk", composite: ["id"] },
              sk: { field: "sk", composite: [] },
            },
            indexes: {
              byLabel: {
                name: "gsi1",
                pk: { field: "gsi1pk", composite: ["id"] },
                sk: { field: "gsi1sk", composite: ["label"] },
              },
            },
          })
          const Mixed = Table.make({ schema: w.schema, entities: { Anchors: w.Anchors, Texts } })
          const withList = { ...Mixed, aggregates: w.aggregates } as unknown as typeof Mixed
          expect(() => Table.definition(withList)).toThrow("[EDD-9091]")
        }),
      )

      it.effect("7a: one two-member literals dimension is one byte, 0x00 or 0x01", () =>
        withWorld(escape, (_db, _take, tableName) =>
          Effect.gen(function* () {
            const web = yield* rootRow(tableName, "channels", "o00")
            const store = yield* rootRow(tableName, "channels", "o01")
            expect([...(web!.gsi2sk!.B as Uint8Array)]).toStrictEqual([0])
            expect([...(store!.gsi2sk!.B as Uint8Array)]).toStrictEqual([1])
          }),
        ),
      )

      it.effect("7a′ and 7b: a 14-bit key right-aligned in two bytes, under an empty pk half", () =>
        withWorld(escape, (_db, _take, tableName) =>
          Effect.gen(function* () {
            for (const order of ORDERS.slice(0, 6)) {
              const row = yield* rootRow(tableName, "quantities", order.id)
              const bytes = row!.gsi3sk!.B as Uint8Array
              expect(bytes.length).toBe(2)
              expect(bytes[0]! & 0xc0).toBe(0)
              expect(row!.gsi3pk!.S).toBe("$lzo#v1#qtysearch")
            }
          }),
        ),
      )

      it.effect("8: the prefix segment follows the list's casing, the address follows it", () =>
        withWorld(escape, (_db, _take, tableName) =>
          Effect.gen(function* () {
            const us = ORDERS.find((order) => order.region === "US")!
            const row = yield* rootRow(tableName, "orders", us.id)
            const bytes = [...(row!.gsi1sk!.B as Uint8Array)]
            // u16 length, then the cased UTF-8 text, then ceil(19 / 8) = 3 address bytes.
            expect(bytes.slice(0, 4)).toStrictEqual([0, 2, 0x75, 0x73])
            expect(bytes.length).toBe(7)
          }),
        ),
      )

      it.effect("8: each prefix value is its own key, whatever characters it holds", () =>
        withWorld(escape, (db) =>
          Effect.gen(function* () {
            const base = ORDERS.find((order) => order.office !== undefined)!
            const offices = ["new york", "50%", "%23", "a", "a#b", "a b", "Zürich", "🚀 launch"]
            for (const [n, office] of offices.entries()) {
              yield* db.aggregates.Offices.create({ ...base, id: `x${n}`, office })
            }
            for (const [n, office] of offices.entries()) {
              const pinned = yield* db.aggregates.Offices.list({
                tenant: base.tenant,
                region: base.region,
                office,
              })
              expect(ids(pinned)).toStrictEqual([`x${n}`])
              const bounded = yield* db.aggregates.Offices.list(
                { tenant: base.tenant, region: base.region },
                { within: { office, total: { gte: 0 } } },
              )
              expect(ids(bounded)).toStrictEqual([`x${n}`])
            }
          }),
        ),
      )

      it.effect(
        "8a: a prefix of the aggregate's own key is recomposed on an update of another field",
        () =>
          withWorld(escape, (db, _take, tableName) =>
            Effect.gen(function* () {
              const before = yield* rootRow(tableName, "owned", "o03")
              yield* db.aggregates.Owned.update({ id: "o03" }, ({ state }) => ({
                ...state,
                status: "void" as const,
              }))
              const after = yield* rootRow(tableName, "owned", "o03")
              expect(after!.gsi5sk!.B).not.toStrictEqual(before!.gsi5sk!.B)
              const found = yield* db.aggregates.Owned.list({ tenant: "t1", id: "o03" })
              expect(ids(found)).toStrictEqual(["o03"])
              expect(found.data[0]!.status).toBe("void")
            }),
          ),
      )

      it.effect(
        "8c: a root lacking a prefix composite has no list key, never a truncated one",
        () =>
          withWorld(escape, (db, _take, tableName) =>
            Effect.gen(function* () {
              const none = yield* rootRow(tableName, "offices", "o00")
              expect(none!.gsi4pk).toBeUndefined()
              expect(none!.gsi4sk).toBeUndefined()
              yield* db.aggregates.Offices.update({ id: "o00" }, ({ state }) => ({
                ...state,
                office: "hq",
              }))
              const set = yield* rootRow(tableName, "offices", "o00")
              expect(set!.gsi4sk!.B).toBeInstanceOf(Uint8Array)
              yield* db.aggregates.Offices.update({ id: "o00" }, ({ state }) => {
                const { office: _office, ...rest } = state
                return rest
              })
              const cleared = yield* rootRow(tableName, "offices", "o00")
              expect(cleared!.gsi4pk).toBeUndefined()
              expect(cleared!.gsi4sk).toBeUndefined()
              // The hierarchy is a query feature: the region alone skip-scans the offices.
              const eu = yield* db.aggregates.Offices.list(
                { tenant: "t1", region: "eu" },
                { within: { total: { gte: 0 } } },
              )
              expect(sorted(ids(eu))).toStrictEqual(
                idsOf(ORDERS.filter((o) => o.region === "eu" && o.office !== undefined)),
              )
            }),
          ),
      )

      it.effect("a value a dimension can't place fails create with EDD-9092, nothing sent", () =>
        withWorld(escape, (db, take) =>
          Effect.gen(function* () {
            const order = ORDERS.find((o) => o.tier === "lead")!
            const error = yield* db.aggregates.Listed.create(order).pipe(Effect.flip)
            refusal(error, "EDD-9092")
            expect(writes(take())).toStrictEqual([])
          }),
        ),
      )

      it.effect("an update that sends the root refuses a value it can't place", () =>
        withWorld(escape, (db, take) =>
          Effect.gen(function* () {
            const error = yield* db.aggregates.Listed.update({ id: "o00" }, ({ state }) => ({
              ...state,
              tier: "lead",
            })).pipe(Effect.flip)
            refusal(error, "EDD-9092")
            expect(writes(take())).toStrictEqual([])
          }),
        ),
      )

      it.effect("a number past the declared range is clamped, and found by its exact bound", () =>
        withWorld(escape, (db) =>
          Effect.gen(function* () {
            const found = yield* db.aggregates.Orders.list(
              { tenant: "t1" },
              { within: { total: { gte: 995 } } },
            )
            expect(ids(found)).toStrictEqual(["o29"])
          }),
        ),
      )

      it.effect("a no-op update writes nothing; one changing a dimension moves the key", () =>
        withWorld(escape, (db, take, tableName) =>
          Effect.gen(function* () {
            yield* db.aggregates.Orders.update({ id: "o04" }, ({ state }) => state)
            expect(writes(take())).toStrictEqual([])
            const before = yield* rootRow(tableName, "orders", "o04")
            yield* db.aggregates.Orders.update({ id: "o04" }, ({ state }) => ({
              ...state,
              total: 985,
            }))
            const after = yield* rootRow(tableName, "orders", "o04")
            expect(after!.gsi1sk!.B).not.toStrictEqual(before!.gsi1sk!.B)
            const found = yield* db.aggregates.Orders.list(
              { tenant: "t1" },
              { within: { total: { gte: 985, lte: 985 } } },
            )
            expect(ids(found)).toStrictEqual(["o04"])
          }),
        ),
      )
    })

    describe("reads", () => {
      it.effect("R2: no sort key value and no bound reads the whole partition, paged", () =>
        withWorld(escape, (db, take) =>
          Effect.gen(function* () {
            const explain = yield* db.aggregates.Orders.explainList({ tenant: "t1" })
            expect(explain.plan).toBe("key")
            expect(explain.keyConditions).toStrictEqual([])
            const all = yield* db.aggregates.Orders.list({ tenant: "t1" })
            expect(sorted(ids(all))).toStrictEqual(idsOf(ORDERS))
            const sent = indexRequests(take())
            expect(sent.map((r) => r.input.KeyConditionExpression)).toStrictEqual(["#pk = :pk"])
            const paged = yield* pages((cursor) =>
              db.aggregates.Orders.list(
                { tenant: "t1" },
                { limit: 7, ...(cursor === undefined ? {} : { cursor }) },
              ),
            )
            expect(paged).toStrictEqual(ids(all))
          }),
        ),
      )

      const cases: ReadonlyArray<
        readonly [
          name: string,
          key: Record<string, unknown>,
          within: Record<string, unknown>,
          keep: (o: OrderRow) => boolean,
        ]
      > = [
        [
          "a prefix pin and a range",
          { tenant: "t1", region: "EU" },
          { total: { gte: 300, lte: 600 } },
          (o) => o.region === "eu" && o.total >= 300 && o.total <= 600,
        ],
        [
          "in on a literals dimension",
          { tenant: "t1", region: "us" },
          { status: { in: ["paid", "void"] } },
          (o) => o.region === "US" && (o.status === "paid" || o.status === "void"),
        ],
        [
          "a skip-scanned prefix",
          { tenant: "t1" },
          { channel: { eq: "web" }, total: { lt: 500 } },
          (o) => o.channel === "web" && o.total < 500,
        ],
        [
          "a date bound, strict",
          { tenant: "t1" },
          { placedAt: { gt: FEB_1, lte: MAR_1 } },
          (o) =>
            DateTime.toEpochMillis(o.placedAt) > DateTime.toEpochMillis(FEB_1) &&
            DateTime.toEpochMillis(o.placedAt) <= DateTime.toEpochMillis(MAR_1),
        ],
        [
          "a dimension value given in the key",
          { tenant: "t1", region: "ap", channel: "store" },
          {},
          (o) => o.region === "ap" && o.channel === "store",
        ],
      ]
      for (const [name, key, within, keep] of cases) {
        it.effect(`${name}: equals a filtered read, under every strategy`, () =>
          withWorld(escape, (db, take) =>
            Effect.gen(function* () {
              const expected = idsOf(ORDERS.filter(keep))
              expect(expected.length).toBeGreaterThan(0)
              let order: ReadonlyArray<string> | undefined
              for (const strategy of ["auto", "naive", "jump", "precise"] as const) {
                const options = { within, zorder: { strategy } }
                const explain = yield* db.aggregates.Orders.explainList(key, options)
                expect(take()).toStrictEqual([])
                expect(
                  explain.plan === strategy ||
                    strategy === "auto" ||
                    (explain.plan === "skip-scan" && !("region" in key)),
                ).toBe(true)
                const result = yield* db.aggregates.Orders.list(key, options)
                expect(sorted(ids(result))).toStrictEqual(expected)
                // Address order is the same whatever reads it.
                if (order === undefined) order = ids(result)
                else expect(ids(result)).toStrictEqual(order)
                expect(indexRequests(take()).length).toBeGreaterThan(0)
                const paged = yield* pages((cursor) =>
                  db.aggregates.Orders.list(key, {
                    ...options,
                    limit: 2,
                    ...(cursor === undefined ? {} : { cursor }),
                  }),
                )
                expect(paged).toStrictEqual(order)
                take()
              }
            }),
          ),
        )
      }

      it.effect("a transforming dimension under a mixed-case prefix: write and read agree", () =>
        withWorld(escape, (db) =>
          Effect.gen(function* () {
            for (const order of ORDERS.slice(0, 9)) {
              const found = yield* db.aggregates.Ranks.list({
                tenant: "t1",
                region: order.region.toUpperCase(),
                rank: order.rank,
              })
              expect(ids(found)).toContain(order.id)
              expect(
                found.data.every((o) => o.rank === order.rank && o.region === order.region),
              ).toBe(true)
            }
            const ranged = yield* db.aggregates.Ranks.list(
              { tenant: "t1" },
              { within: { rank: { between: [10, 40] } } },
            )
            expect(sorted(ids(ranged))).toStrictEqual(
              idsOf(ORDERS.filter((o) => o.rank >= 10 && o.rank <= 40)),
            )
          }),
        ),
      )

      it.effect("a root row's unreadable value fails the call and stays out of the error", () =>
        withWorld(escape, (db, _take, tableName) =>
          Effect.gen(function* () {
            const client = yield* DynamoClient
            const row = yield* rootRow(tableName, "ranks", ORDERS[0]!.id)
            yield* client.putItem({
              TableName: tableName,
              Item: { ...row!, rank: { M: { secret: { S: "TOP_SECRET" } } } },
            })
            const error = yield* Effect.flip(
              db.aggregates.Ranks.list(
                { tenant: "t1" },
                { within: { rank: { gte: 0 } }, zorder: { strategy: "naive" } },
              ),
            )
            refusal(error, "EDD-9168")
            expect(JSON.stringify(error)).not.toContain("TOP_SECRET")
            expect(((error as ValidationError).cause as { value?: unknown }).value).toBeUndefined()
          }),
        ),
      )

      it.effect("onRequest sees every request a planned call sends, probes included", () =>
        withWorld(escape, (db, take) =>
          Effect.gen(function* () {
            const events: Array<QueryRequestEvent> = []
            yield* db.aggregates.Orders.list(
              { tenant: "t1" },
              {
                within: { total: { lt: 200 } },
                onRequest: (event) => Effect.sync(() => events.push(event)),
              },
            )
            expect(events.length).toBe(indexRequests(take()).length)
            expect(events.some((event) => event.kind === "probe")).toBe(true)
          }),
        ),
      )

      it.effect("a cursor resumes only the call that returned it", () =>
        withWorld(escape, (db, take) =>
          Effect.gen(function* () {
            const key = { tenant: "t1" }
            const first = yield* db.aggregates.Orders.list(key, {
              within: { total: { gte: 300 } },
              limit: 2,
            })
            const cursor = Option.getOrThrow(first.cursor)
            take()
            // Same box (step 10), other endpoints: refused, as the exact bound decides what's read.
            for (const options of [
              { within: { total: { gte: 305 } } },
              { within: { total: { gte: 300 } }, reverse: true },
              {},
            ]) {
              const error = yield* db.aggregates.Orders.list(key, { ...options, cursor }).pipe(
                Effect.flip,
              )
              refusal(error, "EDD-9094")
            }
            const plain = yield* db.aggregates.Orders.list(key, { limit: 2 })
            const error = yield* db.aggregates.Orders.list(key, {
              within: { total: { gte: 300 } },
              cursor: Option.getOrThrow(plain.cursor),
            }).pipe(Effect.flip)
            refusal(error, "EDD-9094")
            expect(indexRequests(take()).length).toBe(1)
            // A position naming an attribute that isn't a key is refused, nothing sent.
            const decoded = decodeCursor(cursor)!
            const injected = encodeV2({ ...decoded, k: { ...decoded.k, injected: { S: "x" } } })
            refusal(
              yield* db.aggregates.Orders.list(key, {
                within: { total: { gte: 300 } },
                cursor: injected,
              }).pipe(Effect.flip),
              "EDD-9094",
            )
            expect(take()).toStrictEqual([])
            // Strategy and page size are not the search: changing them resumes.
            const resumed = yield* db.aggregates.Orders.list(key, {
              within: { total: { gte: 300 } },
              zorder: { strategy: "naive", pageSize: 3 },
              cursor,
            })
            expect(ids(resumed).length).toBeGreaterThan(0)
          }),
        ),
      )

      it.effect("every refusal is a ValidationError, nothing sent", () =>
        withWorld(escape, (db, take) =>
          Effect.gen(function* () {
            const key = { tenant: "t1" }
            const untyped = db.aggregates.Orders.list as (
              key: unknown,
              options: unknown,
            ) => Effect.Effect<unknown, unknown>
            const composite = db.aggregates.Composite.list as typeof untyped
            const sharded = db.aggregates.Sharded.list as typeof untyped
            const cases: ReadonlyArray<readonly [Effect.Effect<unknown, unknown>, string]> = [
              [untyped(key, { prefix: true }), "EDD-9093"],
              [untyped(key, { zorder: { strategy: "fast" } }), "EDD-9095"],
              [untyped(key, { zorder: { maxRanges: 0 } }), "EDD-9095"],
              [untyped(key, { zorder: { colour: 1 } }), "EDD-9095"],
              [composite(key, { zorder: { strategy: "naive" } }), "EDD-9095"],
              [sharded(key, { zorder: { strategy: "naive" } }), "EDD-9104"],
              [untyped(key, { within: { colour: { eq: 1 } } }), "EDD-9093"],
              [untyped(key, { within: { tenant: { eq: "t1" } } }), "EDD-9093"],
              [untyped(key, { within: { total: { in: [10] } } }), "EDD-9093"],
              [untyped(key, { within: { region: { gte: "a" } } }), "EDD-9093"],
              [untyped(key, { within: { total: { eq: "ten" } } }), "EDD-9093"],
              [
                untyped(key, {
                  within: { total: { gte: Number.POSITIVE_INFINITY } },
                  maxSkips: 0,
                  limit: 1,
                }),
                "EDD-9092",
              ],
              [untyped(key, { within: { total: { lt: Number.NEGATIVE_INFINITY } } }), "EDD-9092"],
              [untyped(key, { within: { total: { between: [0, Number.NaN] } } }), "EDD-9092"],
              [untyped(key, { within: { total: JSON.parse('{"gte":1e309}') } }), "EDD-9092"],
              [untyped(key, { within: { placedAt: { gte: "not a date" } } }), "EDD-9093"],
              [
                untyped({ ...key, channel: "web" }, { within: { channel: { eq: "web" } } }),
                "EDD-9093",
              ],
              [untyped(key, { within: { status: { eq: "lost" } } }), "EDD-9092"],
              [
                (db.aggregates.Listed.list as typeof untyped)(key, {
                  within: { tier: { eq: "lead" } },
                }),
                "EDD-9092",
              ],
            ]
            for (const [call, code] of cases) {
              refusal(yield* Effect.flip(call), code)
              expect(take()).toStrictEqual([])
            }
            const explained = yield* Effect.flip(
              (db.aggregates.Orders.explainList as typeof untyped)(key, { prefix: true }),
            )
            refusal(explained, "EDD-9093")
          }),
        ),
      )
    })

    describe("rekey", () => {
      const modify = (
        tableName: string,
        collection: string,
        id: string,
        change: (row: Record<string, AttributeValue>) => Record<string, AttributeValue>,
      ) =>
        Effect.gen(function* () {
          const raw = yield* DynamoClient
          const row = yield* rootRow(tableName, collection, id)
          yield* raw.putItem({ TableName: tableName, Item: change(row!) })
        })

      it.effect("a quiet table: nothing rewritten, left or in conflict", () =>
        withWorld(escape, (db) =>
          Effect.gen(function* () {
            const report = yield* db.tables.MainTable.rekey()
            expect(report.indexKeysRewritten).toBe(0)
            expect(report.listKeysLeft).toBeUndefined()
            expect(report.conflicts).toStrictEqual([])
          }),
        ),
      )

      it.effect("backfills a root written before the list, and rewrites stale bytes", () =>
        withWorld(escape, (db, take, tableName) =>
          Effect.gen(function* () {
            const expected = (yield* rootRow(tableName, "orders", "o05"))!.gsi1sk
            yield* modify(tableName, "orders", "o05", ({ gsi1pk: _pk, gsi1sk: _sk, ...row }) => row)
            yield* modify(tableName, "orders", "o06", (row) => ({
              ...row,
              gsi1sk: { B: new Uint8Array([9, 9]) },
            }))
            take()
            const dry = yield* db.tables.MainTable.rekey({ dryRun: true })
            expect(dry.indexKeysRewritten).toBe(2)
            expect(writes(take())).toStrictEqual([])
            const report = yield* db.tables.MainTable.rekey()
            expect(report.indexKeysRewritten).toBe(2)
            expect(report.conflicts).toStrictEqual([])
            expect((yield* rootRow(tableName, "orders", "o05"))!.gsi1sk).toStrictEqual(expected)
            const again = yield* db.tables.MainTable.rekey()
            expect(again.indexKeysRewritten).toBe(0)
            const found = yield* db.aggregates.Orders.list({ tenant: "t1" })
            expect(sorted(ids(found))).toStrictEqual(idsOf(ORDERS))
          }),
        ),
      )

      it.effect("a list key the root's values no longer compose is left, and counted", () =>
        withWorld(escape, (db, take, tableName) =>
          Effect.gen(function* () {
            yield* modify(tableName, "offices", "o00", (row) => ({
              ...row,
              gsi4pk: { S: "$lzo#v1#officesearch#t1" },
              gsi4sk: { B: new Uint8Array([1, 2, 3]) },
            }))
            take()
            for (const dryRun of [true, false]) {
              const report = yield* db.tables.MainTable.rekey({ dryRun })
              expect(report.listKeysLeft).toBe(1)
              expect(report.byMember.OfficesRoot?.listKeysLeft).toBe(1)
              expect(report.indexKeysRewritten).toBe(0)
            }
            expect(writes(take())).toStrictEqual([])
            const kept = yield* rootRow(tableName, "offices", "o00")
            expect([...(kept!.gsi4sk!.B as Uint8Array)]).toStrictEqual([1, 2, 3])
          }),
        ),
      )

      it.effect("a root no dimension can place is an uncomposable conflict, left as it is", () =>
        withWorld(escape, (db, take, tableName) =>
          Effect.gen(function* () {
            yield* modify(tableName, "listed", "o00", (row) => ({ ...row, tier: { S: "lead" } }))
            take()
            for (const dryRun of [true, false]) {
              const report = yield* db.tables.MainTable.rekey({ dryRun })
              expect(report.conflicts).toStrictEqual([
                expect.objectContaining({
                  member: "ListedRoot",
                  kind: "aggregate",
                  reason: "uncomposable",
                }),
              ])
              expect(String(report.conflicts[0]!.message)).toContain("listedsearch")
            }
            expect(writes(take())).toStrictEqual([])
          }),
        ),
      )

      it.effect("a rewrite under a guard that can miss a write counts its gap", () =>
        Effect.gen(function* () {
          // A root too wide to guard whole (300 attributes): guarded on its stamp.
          const fields = Object.fromEntries(
            Array.from({ length: 300 }, (_, i) => [
              `f${String(i).padStart(3, "0")}`,
              Schema.String,
            ]),
          )
          const Wide = Schema.Struct({
            id: Schema.String,
            tenant: Schema.String,
            channel: Schema.Literals(["web", "store"]),
            ...fields,
          })
          const schema = DynamoSchema.make({ name: "lzw", version: 1, escapeKeys: escape === "on" })
          const Anchors = Entity.make({
            model: Schema.Struct({ anchorId: Schema.String }),
            entityType: "Anchor",
            primaryKey: {
              pk: { field: "pk", composite: ["anchorId"] },
              sk: { field: "sk", composite: [] },
            },
          })
          const Base = Table.make({ schema, entities: { Anchors } })
          const Wides = Aggregate.make(Wide, {
            table: Base,
            schema,
            pk: { field: "pk", composite: ["id"] },
            collection: { name: "wides" },
            root: { entityType: "WideRoot" },
            timestamps: true,
            edges: {},
            list: {
              index: "gsi1",
              name: "widesearch",
              pk: { field: "gsi1pk", composite: ["tenant"] },
              sk: { field: "gsi1sk", zorder: ["channel"] },
            },
          })
          const MainTable = { ...Base, aggregates: { Wides } } as unknown as typeof Base
          const table = makeRecordingTable({ indexes: indexesOf(Table.definition(MainTable)) })
          yield* Effect.gen(function* () {
            const db: any = yield* DynamoClient.make({
              entities: { Anchors },
              aggregates: { Wides },
              tables: { MainTable },
            } as never)
            yield* db.aggregates.Wides.create({
              id: "w1",
              tenant: "t1",
              channel: "web",
              ...Object.fromEntries(Object.keys(fields).map((name) => [name, "x"])),
            })
            yield* modify("lzw", "wides", "w1", (row) => ({
              ...row,
              gsi1sk: { B: new Uint8Array([7]) },
            }))
            for (const dryRun of [true, false]) {
              const report = yield* db.tables.MainTable.rekey({ dryRun })
              expect(report.indexKeysRewritten).toBe(1)
              expect(report.guardGaps.stamp).toBe(1)
              expect(report.guardGaps.rows).toStrictEqual([
                expect.objectContaining({ member: "WideRoot", kind: "aggregate", gap: "stamp" }),
              ])
            }
            const stopped = yield* db.tables.MainTable.rekey({ writesStopped: true })
            expect(stopped.guardGaps.stamp).toBe(0)
            const again = yield* db.tables.MainTable.rekey()
            expect(again.indexKeysRewritten).toBe(0)
          }).pipe(
            Effect.provide(Layer.merge(table.layer, MainTable.layer({ name: "lzw" }))),
          ) as Effect.Effect<void, unknown>
        }),
      )
    })
  })
}

describe("Z-order list keys from what the root row persists", () => {
  for (const escape of ["off", "on"] as const) {
    it.effect(
      `${escape}: a prefix holding an object refuses create and a changing update (EDD-9162)`,
      () =>
        Effect.gen(function* () {
          const m = mini(
            escape,
            Schema.Struct({
              id: Schema.String,
              t: Schema.String,
              n: Schema.Number,
              region: Schema.Struct({ code: Schema.String }),
            }),
            {
              index: "gsi1",
              name: "regions",
              pk: { field: "gsi1pk", composite: ["t"] },
              sk: { field: "gsi1sk", prefix: ["region"], zorder: [{ field: "n", min: 0, max: 8 }] },
            },
          )
          yield* Effect.gen(function* () {
            const db = yield* m.client
            const created = yield* Effect.flip(
              db.aggregates.Minis.create({ id: "a", t: "x", n: 1, region: { code: "EU" } }),
            )
            refusal(created, "EDD-9162")
            expect(writes(m.table.take())).toStrictEqual([])
            // A root a release before the list wrote, holding an object.
            yield* db.aggregates.Plain.create({ id: "b", t: "x", n: 1, region: { code: "EU" } })
            m.table.take()
            const changed = yield* Effect.flip(
              db.aggregates.Minis.update({ id: "b" }, ({ state }: { state: object }) => ({
                ...state,
                region: { code: "US" },
              })),
            )
            refusal(changed, "EDD-9162")
            expect(writes(m.table.take())).toStrictEqual([])
          }).pipe(Effect.provide(m.layer))
        }),
    )
  }

  for (const [name, field, five, seven] of [
    ["optional NumberFromString", Schema.optional(Schema.NumberFromString), 5, 7],
    ["optionalKey NumberFromString", Schema.optionalKey(Schema.NumberFromString), 5, 7],
    ["optional BigIntFromString", Schema.optional(Schema.BigIntFromString), 5n, 7n],
    ["optionalKey BigIntFromString", Schema.optionalKey(Schema.BigIntFromString), 5n, 7n],
  ] as const) {
    it.effect(`a dimension over an ${name}: sparse when absent, placed once restored`, () =>
      Effect.gen(function* () {
        const m = mini("on", Schema.Struct({ id: Schema.String, t: Schema.String, n: field }), {
          index: "gsi1",
          name: "counts",
          pk: { field: "gsi1pk", composite: ["t"] },
          sk: { field: "gsi1sk", zorder: [{ field: "n", min: 0, max: 10 }] },
        })
        yield* Effect.gen(function* () {
          const db = yield* m.client
          const Minis = db.aggregates.Minis
          yield* Minis.create({ id: "a", t: "x", n: five })
          yield* Minis.create({ id: "b", t: "x" })
          expect(ids(yield* Minis.list({ t: "x" }))).toStrictEqual(["a"])
          expect(ids(yield* Minis.list({ t: "x" }, { within: { n: { gte: 3 } } }))).toStrictEqual([
            "a",
          ])
          yield* Minis.update({ id: "b" }, ({ state }: { state: object }) => ({
            ...state,
            n: seven,
          }))
          const both = yield* Minis.list({ t: "x" }, { within: { n: { gte: 3 } } })
          expect(sorted(ids(both))).toStrictEqual(["a", "b"])
          expect(ids(yield* Minis.list({ t: "x" }, { within: { n: { gt: 5 } } }))).toStrictEqual([
            "b",
          ])
        }).pipe(Effect.provide(m.layer))
      }),
    )
  }

  it.effect("explainList names a jump plan's zorder pageSize as fixed sizing, as sent", () =>
    Effect.gen(function* () {
      const m = mini(
        "on",
        Schema.Struct({ id: Schema.String, t: Schema.String, n: Schema.Number }),
        {
          index: "gsi1",
          name: "counts",
          pk: { field: "gsi1pk", composite: ["t"] },
          sk: { field: "gsi1sk", zorder: [{ field: "n", min: 0, max: 100 }] },
        },
      )
      yield* Effect.gen(function* () {
        const db = yield* m.client
        for (let n = 0; n < 8; n++) yield* db.aggregates.Minis.create({ id: `r${n}`, t: "x", n })
        const options = {
          within: { n: { gte: 0 } },
          limit: 5,
          zorder: { strategy: "jump", pageSize: 2 },
        } as const
        const explained = yield* db.aggregates.Minis.explainList({ t: "x" }, options)
        expect(explained.plan).toBe("jump")
        expect(explained.sizing).toBe("fixed")
        m.table.take()
        yield* db.aggregates.Minis.list({ t: "x" }, options)
        expect(new Set(indexRequests(m.table.take()).map((r) => r.input.Limit))).toStrictEqual(
          new Set([2]),
        )
      }).pipe(Effect.provide(m.layer))
    }),
  )

  for (const escape of ["off", "on"] as const) {
    for (const [shape, sk] of [
      [
        "Z-order",
        {
          field: "gsi1sk",
          zorder: [{ field: "createdAt", from: "1970-01-01", unit: "milliseconds", bits: 48 }],
        },
      ],
      ["composite", { field: "gsi1sk", composite: ["createdAt"] }],
    ] as const) {
      for (const [named, timestamps, stamp] of [
        ["default", true, "createdAt"],
        ["renamed", { created: "madeAt" }, "madeAt"],
      ] as const) {
        it.effect(
          `${escape}, ${shape}, ${named}: rekey backfills a root that holds its stamp`,
          () =>
            Effect.gen(function* () {
              const m = mini(
                escape,
                Schema.Struct({
                  id: Schema.String,
                  t: Schema.String,
                  note: Schema.String,
                  [stamp]: Schema.optionalKey(Schema.DateTimeUtc),
                }),
                {
                  index: "gsi1",
                  name: "stamped",
                  pk: { field: "gsi1pk", composite: ["t"] },
                  sk:
                    "zorder" in sk
                      ? { ...sk, zorder: [{ ...sk.zorder[0], field: stamp }] }
                      : { ...sk, composite: [stamp] },
                },
                { timestamps },
              )
              yield* Effect.gen(function* () {
                const db = yield* m.client
                // Written before the list: the stamp, no list key.
                yield* db.aggregates.Plain.create({ id: "old", t: "x", note: "a" })
                const before = yield* miniRoot("old")
                expect(before[stamp]).toBeDefined()
                expect(before.gsi1sk).toBeUndefined()
                expect((yield* db.tables.MainTable.rekey()).indexKeysRewritten).toBe(1)
                expect((yield* miniRoot("old")).gsi1sk).toBeDefined()
                yield* TestClock.adjust("10 millis")
                expect((yield* db.tables.MainTable.rekey()).indexKeysRewritten).toBe(0)
                expect(ids(yield* db.aggregates.Minis.list({ t: "x" }))).toStrictEqual(["old"])
              }).pipe(Effect.provide(m.layer))
            }),
        )
      }

      it.effect(
        `${escape}, ${shape}: rekey leaves a root without its stamp out of a list over it`,
        () =>
          Effect.gen(function* () {
            const m = mini(
              escape,
              Schema.Struct({
                id: Schema.String,
                t: Schema.String,
                note: Schema.String,
                createdAt: Schema.optionalKey(Schema.DateTimeUtc),
              }),
              { index: "gsi1", name: "stamped", pk: { field: "gsi1pk", composite: ["t"] }, sk },
              { timestamps: true },
            )
            yield* Effect.gen(function* () {
              const db = yield* m.client
              // A root written before timestamps: no stamps, no list key.
              yield* db.aggregates.Minis.create({ id: "old", t: "x", note: "a" })
              const raw = yield* DynamoClient
              const root = yield* miniRoot("old")
              const { createdAt: _c, updatedAt: _u, gsi1pk: _p, gsi1sk: _s, ...before } = root
              yield* raw.putItem({ TableName: "list-zorder-mini", Item: before })
              for (let run = 0; run < 2; run++) {
                yield* TestClock.adjust("10 millis")
                const report = yield* db.tables.MainTable.rekey()
                expect(report.indexKeysRewritten).toBe(0)
                const after = yield* miniRoot("old")
                expect(after.createdAt).toBeUndefined()
                expect(after.gsi1sk).toBeUndefined()
              }
              expect(ids(yield* db.aggregates.Minis.list({ t: "x" }))).toStrictEqual([])
              // A write stores the stamp and its key together.
              yield* db.aggregates.Minis.update({ id: "old" }, ({ state }: { state: object }) => ({
                ...state,
                note: "b",
              }))
              const written = yield* miniRoot("old")
              expect(written.createdAt).toBeDefined()
              expect(written.gsi1sk).toBeDefined()
              expect(ids(yield* db.aggregates.Minis.list({ t: "x" }))).toStrictEqual(["old"])
              yield* TestClock.adjust("10 millis")
              expect((yield* db.tables.MainTable.rekey()).indexKeysRewritten).toBe(0)
            }).pipe(Effect.provide(m.layer))
          }),
      )
    }
  }

  for (const escape of ["off", "on"] as const) {
    it.effect(
      `${escape}: rekey places a date a release before #241 stored as text by its instant`,
      () =>
        Effect.gen(function* () {
          const ms = (n: number) => DateTime.makeUnsafe(Date.UTC(2026, 0, 1) + n)
          const m = mini(
            escape,
            Schema.Struct({
              id: Schema.String,
              t: Schema.String,
              at: Schema.optional(DynamoModel.DateEpochSeconds),
            }),
            {
              index: "gsi1",
              name: "timed",
              pk: { field: "gsi1pk", composite: ["t"] },
              sk: {
                field: "gsi1sk",
                zorder: [{ field: "at", from: "2026-01-01", unit: "milliseconds", bits: 32 }],
              },
            },
          )
          yield* Effect.gen(function* () {
            const db = yield* m.client
            const Minis = db.aggregates.Minis
            // "old": written before #241 (ISO text, its milliseconds kept) and before the list.
            yield* Minis.create({ id: "old", t: "x", at: ms(1000) })
            const raw = yield* DynamoClient
            const { gsi1pk: _p, gsi1sk: _s, ...before } = yield* miniRoot("old")
            yield* raw.putItem({
              TableName: "list-zorder-mini",
              Item: { ...before, at: { S: "2026-01-01T00:00:01.456Z" } },
            })
            // "new": written now, as whole epoch seconds.
            yield* Minis.create({ id: "new", t: "x", at: ms(1456) })
            expect((yield* db.tables.MainTable.rekey()).indexKeysRewritten).toBe(1)
            expect((yield* db.tables.MainTable.rekey()).indexKeysRewritten).toBe(0)
            expect(DateTime.toEpochMillis((yield* Minis.get({ id: "old" })).at)).toBe(
              DateTime.toEpochMillis(ms(1456)),
            )
            const found = (bound: object) =>
              Effect.map(Minis.list({ t: "x" }, { within: { at: bound } }), (r) => sorted(ids(r)))
            expect(yield* found({ eq: ms(1456) })).toStrictEqual(["old"])
            expect(yield* found({ eq: ms(1000) })).toStrictEqual(["new"])
            expect(yield* found({ gte: ms(1456) })).toStrictEqual(["old"])
            expect(yield* found({ gt: ms(1000) })).toStrictEqual(["old"])
            expect(yield* found({ gte: ms(1000) })).toStrictEqual(["new", "old"])
            expect(yield* found({ lt: ms(1456) })).toStrictEqual(["new"])
            expect(yield* found({ gte: ms(1457) })).toStrictEqual([])
          }).pipe(Effect.provide(m.layer))
        }),
    )
  }
})

describe("the guide's range counts (design P2c)", () => {
  // The issue's declaration over the example's orders. The recording table refuses a page cut
  // among tied keys, so the first 24 (no two share a key) stand in for all 36: a count below
  // depends on the regions present and the plan, not on how many roots share a range.
  const march = {
    between: [
      DateTime.makeUnsafe("2026-03-01T00:00:00Z"),
      DateTime.makeUnsafe("2026-03-31T23:59:59Z"),
    ],
  } as const
  const searches = [
    {
      name: "one region, channel and status, a date range",
      key: { tenant: "t1", region: "eu", channel: "web", status: "paid" },
      within: {
        placedAt: {
          between: [
            DateTime.makeUnsafe("2026-03-05T00:00:00Z"),
            DateTime.makeUnsafe("2026-03-20T00:00:00Z"),
          ],
        },
      },
      expected: { plan: "precise", ranges: 1, probes: 0, reads: 1 },
    },
    {
      name: "one region, March",
      key: { tenant: "t1", region: "eu" },
      within: { placedAt: march },
      expected: { plan: "precise", ranges: 8, probes: 0, reads: 8 },
    },
    {
      name: "any region, March",
      key: { tenant: "t1" },
      within: { placedAt: march },
      expected: { plan: "skip-scan", ranges: 1, probes: 4, reads: 24 },
    },
  ] as const
  for (const escapeKeys of [false, true]) {
    it.effect(`escapeKeys ${escapeKeys}: each search's plan, ranges and requests`, () =>
      Effect.gen(function* () {
        const world = guideWorld(escapeKeys)
        const table = makeRecordingTable({ indexes: indexesOf(Table.definition(world.MainTable)) })
        yield* Effect.gen(function* () {
          const db = yield* DynamoClient.make({
            entities: { Customers: world.Customers },
            aggregates: { OrderSearch: world.OrderSearch },
            tables: { MainTable: world.MainTable },
          })
          const orders = GUIDE_ORDERS.slice(0, 24)
          for (const order of orders) yield* db.aggregates.OrderSearch.create(order)
          for (const search of searches) {
            const options = { within: search.within }
            const plan = yield* db.aggregates.OrderSearch.explainList(search.key, options)
            table.take()
            const events: Array<QueryRequestEvent> = []
            const found = yield* db.aggregates.OrderSearch.list(search.key, {
              ...options,
              onRequest: (event) => Effect.sync(() => events.push(event)),
            })
            const sent = table.take()
            const from = DateTime.toEpochMillis(search.within.placedAt.between[0])
            const to = DateTime.toEpochMillis(search.within.placedAt.between[1])
            const wanted = orders.filter(
              (o) =>
                Object.entries(search.key).every(
                  ([field, value]) => (o as Record<string, unknown>)[field] === value,
                ) &&
                DateTime.toEpochMillis(o.placedAt) >= from &&
                DateTime.toEpochMillis(o.placedAt) <= to,
            )
            expect({
              plan: plan.plan,
              ranges: plan.keyConditions.length,
              probes: events.filter((event) => event.kind === "probe").length,
              reads: events.filter((event) => event.kind === "read").length,
            }).toStrictEqual(search.expected)
            // A range holds only roots in the box: nothing read is discarded.
            expect(
              events
                .filter((event) => event.kind === "read")
                .reduce((sum, event) => sum + (event.scannedCount ?? 0), 0),
            ).toBe(wanted.length)
            // Every request to the list index is an event; one assembly read per root.
            expect(sent.filter((r) => r.input.IndexName === "gsi2").length).toBe(events.length)
            expect(sent.filter((r) => r.input.IndexName === undefined).length).toBe(wanted.length)
            expect(sorted(found.data.map((o) => o.orderId))).toStrictEqual(
              sorted(wanted.map((o) => o.orderId)),
            )
          }
        }).pipe(Effect.provide(Layer.merge(table.layer, world.MainTable.layer({ name: "guide" }))))
      }),
    )
  }
})

const ms = (n: number) => DateTime.makeUnsafe(Date.UTC(2026, 0, 1) + n)
const sinceNewYear = (field: string) => ({
  field,
  from: "2026-01-01",
  unit: "milliseconds",
  bits: 32,
})
const listOver = (sk: object) => ({
  index: "gsi1",
  name: "timed",
  pk: { field: "gsi1pk", composite: ["t"] },
  sk: { field: "gsi1sk", ...sk },
})

describe("a Z-order list over a timestamp the model doesn't declare", () => {
  for (const escape of ["off", "on"] as const) {
    for (const [shape, sk] of [
      [
        "dimension",
        { zorder: [{ field: "createdAt", from: "1970-01-01", unit: "milliseconds", bits: 48 }] },
      ],
      ["prefix", { prefix: ["createdAt"], zorder: [{ field: "n", min: 0, max: 100 }] }],
    ] as const) {
      it.effect(`${escape}, ${shape}: a timestamp the model doesn't declare`, () =>
        Effect.gen(function* () {
          const m = mini(
            escape,
            Schema.Struct({ id: Schema.String, t: Schema.String, n: Schema.Number }),
            listOver(sk),
            { timestamps: true },
          )
          yield* Effect.gen(function* () {
            const Minis = (yield* m.client).aggregates.Minis
            yield* Minis.create({ id: "one", t: "x", n: 5 })
            // The stamp, under the test clock: the epoch.
            const made = DateTime.makeUnsafe(0)
            expect(ids(yield* Minis.list({ t: "x" }))).toStrictEqual(["one"])
            if (shape === "dimension") {
              const found = (bound: object) =>
                Effect.map(Minis.list({ t: "x" }, { within: { createdAt: bound } }), ids)
              expect(yield* found({ eq: made })).toStrictEqual(["one"])
              expect(yield* found({ gt: made })).toStrictEqual([])
            } else {
              const pinned = (createdAt: DateTime.Utc) =>
                Effect.map(Minis.list({ t: "x", createdAt }, { within: { n: { gte: 5 } } }), ids)
              expect(yield* pinned(made)).toStrictEqual(["one"])
              expect(yield* pinned(DateTime.makeUnsafe(1))).toStrictEqual([])
            }
          }).pipe(Effect.provide(m.layer))
        }),
      )

      it.effect(
        `${escape}, ${shape}: rekey backfills a root holding a stamp the model doesn't declare`,
        () =>
          Effect.gen(function* () {
            const m = mini(
              escape,
              Schema.Struct({ id: Schema.String, t: Schema.String, n: Schema.Number }),
              listOver(sk),
              { timestamps: true },
            )
            yield* Effect.gen(function* () {
              const db = yield* m.client
              yield* db.aggregates.Plain.create({ id: "old", t: "x", n: 5 })
              expect((yield* miniRoot("old")).gsi1sk).toBeUndefined()
              expect((yield* db.tables.MainTable.rekey()).indexKeysRewritten).toBe(1)
              expect((yield* db.tables.MainTable.rekey()).indexKeysRewritten).toBe(0)
              const within =
                shape === "dimension"
                  ? { createdAt: { eq: DateTime.makeUnsafe(0) } }
                  : { n: { gte: 5 } }
              expect(ids(yield* db.aggregates.Minis.list({ t: "x" }, { within }))).toStrictEqual([
                "old",
              ])
            }).pipe(Effect.provide(m.layer))
          }),
      )
    }
  }
})

describe("rekey places a stamp a root row holds by its instant", () => {
  for (const escape of ["off", "on"] as const) {
    for (const [named, fields, timestamps, stamp] of [
      ["declared", { createdAt: Schema.optional(DynamoModel.DateEpochSeconds) }, true, "createdAt"],
      ["generated", {}, { created: DynamoModel.DateEpochSeconds }, "createdAt"],
      [
        "renamed",
        { madeAt: Schema.optional(DynamoModel.DateEpochSeconds) },
        { created: "madeAt" },
        "madeAt",
      ],
    ] as const) {
      it.effect(
        `${escape}, ${named}: rekey places a stamp a row holds as text by its instant`,
        () =>
          Effect.gen(function* () {
            const m = mini(
              escape,
              Schema.Struct({ id: Schema.String, t: Schema.String, ...fields }),
              listOver({ zorder: [sinceNewYear(stamp)] }),
              { timestamps },
            )
            yield* Effect.gen(function* () {
              const db = yield* m.client
              // Written before #241 and before the list: the stamp as ISO text, milliseconds kept.
              yield* db.aggregates.Plain.create({ id: "old", t: "x" })
              const raw = yield* DynamoClient
              const { gsi1pk: _p, gsi1sk: _s, ...before } = yield* miniRoot("old")
              yield* raw.putItem({
                TableName: "list-zorder-mini",
                Item: { ...before, [stamp]: { S: "2026-01-01T00:00:01.456Z" } },
              })
              expect((yield* db.tables.MainTable.rekey()).indexKeysRewritten).toBe(1)
              expect((yield* db.tables.MainTable.rekey()).indexKeysRewritten).toBe(0)
              // The address of the instant the row holds, 1,456 ms into the window.
              expect([...((yield* miniRoot("old")).gsi1sk!.B as Uint8Array)]).toStrictEqual([
                0, 0, 0x05, 0xb0,
              ])
              expect(ids(yield* db.aggregates.Minis.list({ t: "x" }))).toStrictEqual(["old"])
              if (named !== "generated") {
                // Such a root may hold the text a release before #241 stored: bounds see its
                // milliseconds.
                const found = (bound: object) =>
                  Effect.map(
                    db.aggregates.Minis.list({ t: "x" }, { within: { [stamp]: bound } }),
                    ids,
                  )
                expect(yield* found({ eq: ms(1456) })).toStrictEqual(["old"])
                expect(yield* found({ eq: ms(1000) })).toStrictEqual([])
                expect(yield* found({ gt: ms(1000) })).toStrictEqual(["old"])
              }
            }).pipe(Effect.provide(m.layer))
          }),
      )
    }
  }
})

describe("a Z-order date dimension over a millisecond transform or a native date", () => {
  for (const escape of ["off", "on"] as const) {
    for (const [named, field, value] of [
      ["DateTimeUtcFromMillis", Schema.DateTimeUtcFromMillis, ms],
      ["DateFromMillis", Schema.DateFromMillis, (n: number) => new Date(Date.UTC(2026, 0, 1) + n)],
      ["Date", Schema.Date, (n: number) => new Date(Date.UTC(2026, 0, 1) + n)],
    ] as const) {
      const model = Schema.Struct({ id: Schema.String, t: Schema.String, at: field })
      const list = listOver({ zorder: [sinceNewYear("at")] })
      it.effect(`${escape}, ${named}: a root writes and lists by its dimension`, () =>
        Effect.gen(function* () {
          const m = mini(escape, model, list)
          yield* Effect.gen(function* () {
            const Minis = (yield* m.client).aggregates.Minis
            yield* Minis.create({ id: "new", t: "x", at: value(1456) })
            expect(ids(yield* Minis.list({ t: "x" }))).toStrictEqual(["new"])
            const found = (bound: object) =>
              Effect.map(Minis.list({ t: "x" }, { within: { at: bound } }), ids)
            expect(yield* found({ eq: ms(1456) })).toStrictEqual(["new"])
            expect(yield* found({ gt: ms(1456) })).toStrictEqual([])
            // Given in the key, the date pins its instant.
            expect(ids(yield* Minis.list({ t: "x", at: value(1456) }))).toStrictEqual(["new"])
            expect(ids(yield* Minis.list({ t: "x", at: value(1000) }))).toStrictEqual([])
            // An update that changes it moves the root's key.
            yield* Minis.update({ id: "new" }, ({ state }: { state: object }) => ({
              ...state,
              at: value(3000),
            }))
            expect(yield* found({ eq: ms(3000) })).toStrictEqual(["new"])
            expect(yield* found({ eq: ms(1456) })).toStrictEqual([])
          }).pipe(Effect.provide(m.layer))
        }),
      )

      it.effect(`${escape}, ${named}: rekey backfills a root written before the list`, () =>
        Effect.gen(function* () {
          const m = mini(escape, model, list)
          yield* Effect.gen(function* () {
            const db = yield* m.client
            yield* db.aggregates.Plain.create({ id: "old", t: "x", at: value(1456) })
            for (const dryRun of [true, false]) {
              const report = yield* db.tables.MainTable.rekey({ dryRun })
              expect(report.indexKeysRewritten).toBe(1)
              expect(report.skipped.unrecognizedKey ?? 0).toBe(0)
              expect(report.conflicts).toStrictEqual([])
            }
            expect((yield* db.tables.MainTable.rekey()).indexKeysRewritten).toBe(0)
            const found = (bound: object) =>
              Effect.map(db.aggregates.Minis.list({ t: "x" }, { within: { at: bound } }), ids)
            expect(yield* found({ eq: ms(1456) })).toStrictEqual(["old"])
            expect(ids(yield* db.aggregates.Minis.list({ t: "x" }))).toStrictEqual(["old"])
          }).pipe(Effect.provide(m.layer))
        }),
      )
    }
  }
})

describe("rekey reports a list key over a stamp the root doesn't hold", () => {
  for (const escape of ["off", "on"] as const) {
    for (const [shape, sk] of [
      [
        "Z-order",
        { zorder: [{ field: "createdAt", from: "1970-01-01", unit: "milliseconds", bits: 48 }] },
      ],
      ["composite", { composite: ["createdAt"] }],
    ] as const) {
      it.effect(
        `${escape}, ${shape}: rekey reports a list key a root holds over a stamp it doesn't`,
        () =>
          Effect.gen(function* () {
            const m = mini(
              escape,
              Schema.Struct({
                id: Schema.String,
                t: Schema.String,
                note: Schema.String,
                createdAt: Schema.optionalKey(Schema.DateTimeUtc),
              }),
              listOver(sk),
              { timestamps: true },
            )
            yield* Effect.gen(function* () {
              const db = yield* m.client
              // A list key over a stamp the root doesn't hold, as 1.50.1's rekey left one.
              yield* db.aggregates.Minis.create({ id: "old", t: "x", note: "a" })
              const raw = yield* DynamoClient
              const { createdAt: _c, updatedAt: _u, ...stale } = yield* miniRoot("old")
              yield* raw.putItem({ TableName: "list-zorder-mini", Item: stale })
              for (const dryRun of [true, false]) {
                yield* TestClock.adjust("10 millis")
                const report = yield* db.tables.MainTable.rekey({ dryRun })
                expect(report.listKeysLeft).toBe(1)
                expect(report.indexKeysRewritten).toBe(0)
              }
              // Left, not removed (B20).
              expect((yield* miniRoot("old")).gsi1sk).toStrictEqual(stale.gsi1sk)
            }).pipe(Effect.provide(m.layer))
          }),
      )
    }
  }
})

describe("explainList sizing inside a skip-scan", () => {
  it.effect("explainList names a jump inside a skip-scan's zorder pageSize as fixed sizing", () =>
    Effect.gen(function* () {
      const m = mini(
        "on",
        Schema.Struct({ id: Schema.String, t: Schema.String, g: Schema.String, n: Schema.Number }),
        listOver({ prefix: ["g"], zorder: [{ field: "n", min: 0, max: 100 }] }),
      )
      yield* Effect.gen(function* () {
        const Minis = (yield* m.client).aggregates.Minis
        for (const g of ["a", "b"]) {
          for (let n = 0; n < 8; n++) yield* Minis.create({ id: `${g}${n}`, t: "x", g, n })
        }
        const options = {
          within: { n: { gte: 0 } },
          limit: 5,
          zorder: { strategy: "jump", pageSize: 2 },
        } as const
        const explained = yield* Minis.explainList({ t: "x" }, options)
        expect(explained.plan).toBe("skip-scan")
        expect(explained.sizing).toBe("fixed")
        m.table.take()
        yield* Minis.list({ t: "x" }, options)
        expect(indexRequests(m.table.take()).map((r) => r.input.Limit)).toStrictEqual([1, 2, 2, 2])
      }).pipe(Effect.provide(m.layer))
    }),
  )
})
