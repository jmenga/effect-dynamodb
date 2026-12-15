/**
 * `Aggregate.list`'s `within` on composite lists (#305 design §4, §7, §11.2): the plan each call
 * takes (through `explainList` and the requests sent), results equal to a filtered read of every
 * root, paging, folded gap values, empty values, and every refusal with nothing sent, under
 * `escapeKeys` off and on, on a recording table.
 */

import { describe, expect, it } from "@effect/vitest"
import * as DynamoModel from "@effect-dynamodb/schema/DynamoModel.js"
import { ValidationError } from "@effect-dynamodb/schema/Errors.js"
import { DateTime, Effect, Layer, Option, Schema } from "effect"
import { DynamoClient } from "../src/DynamoClient.js"
import { decode as decodeCursor, encodeV2 } from "../src/internal/Cursor.js"
import type { QueryRequestEvent } from "../src/Query.js"
import * as Table from "../src/Table.js"
import {
  DATE_KEY_LISTS,
  DATE_KEY_SCENARIOS,
  dateKeyModel,
  expectDateKeys,
} from "./helpers/AggregateListDateKeys.js"
import { mini } from "./helpers/AggregateListMini.js"
import {
  type Escape,
  idsInKeyOrder,
  iso,
  NAMED,
  SALES,
  type SaleRow,
  seeded,
  tableLayer,
  world,
} from "./helpers/AggregateListRanges.js"
import { ORDERS, world as requestWorld } from "./helpers/AggregateListRequestScenarios.js"
import { indexesOf } from "./helpers/DynamoExpressions.js"
import { makeRecordingTable, type Request } from "./helpers/RecordingTable.js"

const at = (text: string) => DateTime.makeUnsafe(text)
const MARCH_10 = at("2026-03-10T00:00:00.000Z")

/** A seeded world on a fresh recording table: its typed client and the requests it records. */
const withWorld = <A, E>(
  escape: Escape,
  body: (
    db: Effect.Success<ReturnType<typeof seeded>>,
    take: () => ReadonlyArray<Request>,
  ) => Effect.Effect<A, E, DynamoClient>,
) =>
  Effect.gen(function* () {
    const w = world(escape)
    const table = makeRecordingTable({ indexes: indexesOf(Table.definition(w.MainTable)) })
    return yield* Effect.gen(function* () {
      const db = yield* seeded(w)
      table.take()
      return yield* body(db, () => table.take())
    }).pipe(Effect.provide(tableLayer(w, table.layer)))
  })

/** The list index requests among `requests` (assembly reads the base table). */
const indexRequests = (requests: ReadonlyArray<Request>) =>
  requests.filter((request) => typeof request.input.IndexName === "string")

const saleKey = (row: SaleRow) => [row.region, row.channel, row.status, iso(row.placedAt)]
const outletKey = (row: SaleRow) => [row.region, row.outlet, row.status, iso(row.placedAt)]
const ids = (result: { readonly data: ReadonlyArray<{ readonly id: string }> }) =>
  result.data.map((sale) => sale.id)

const placedFrom = (row: SaleRow, date: DateTime.Utc) =>
  DateTime.toEpochMillis(row.placedAt) >= DateTime.toEpochMillis(date)

/** Every page of a call, `limit` at a time, resumed from each cursor. */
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

for (const escape of ["off", "on"] as const) {
  describe(`escapeKeys ${escape}`, () => {
    describe("the issue's three queries", () => {
      it.effect("(1) every composite before the bound given: one BETWEEN", () =>
        withWorld(escape, (db, take) =>
          Effect.gen(function* () {
            const key = { region: "EU", channel: "store", status: "paid" }
            const options = {
              within: {
                placedAt: { between: [MARCH_10, at("2026-03-31T00:00:00.000Z")] as const },
              },
            }
            const explain = yield* db.aggregates.Sales.explainList(key, options)
            expect(explain.plan).toBe("key")
            expect(explain.keyConditions).toStrictEqual([
              {
                lower: "$lrg#v1#salesearch#eu#store#paid#2026-03-10t00:00:00.000z",
                upper: "$lrg#v1#salesearch#eu#store#paid#2026-03-31t00:00:00.000z",
                exact: true,
              },
            ])
            expect(take()).toStrictEqual([])
            const result = yield* db.aggregates.Sales.list(key, options)
            expect(ids(result)).toStrictEqual(
              idsInKeyOrder(
                SALES.filter(
                  (s) =>
                    s.region === "eu" &&
                    s.channel === "store" &&
                    s.status === "paid" &&
                    placedFrom(s, MARCH_10),
                ),
                saleKey,
              ),
            )
            expect(ids(result).length).toBeGreaterThan(0)
            const sent = indexRequests(take())
            expect(sent.length).toBe(1)
            expect(sent[0]!.input.KeyConditionExpression).toBe(
              "#pk = :pk AND #sk BETWEEN :sk1 AND :sk2",
            )
          }),
        ),
      )

      it.effect("(2) a leading value given: skip-scan over the literal composites", () =>
        withWorld(escape, (db, take) =>
          Effect.gen(function* () {
            const options = { within: { placedAt: { gte: MARCH_10 } } }
            const explain = yield* db.aggregates.Sales.explainList({ region: "eu" }, options)
            expect(explain.plan).toBe("skip-scan")
            expect(explain.reason).toBe("skip tuple: channel, status")
            const result = yield* db.aggregates.Sales.list({ region: "eu" }, options)
            expect(ids(result)).toStrictEqual(
              idsInKeyOrder(
                SALES.filter((s) => s.region === "eu" && placedFrom(s, MARCH_10)),
                saleKey,
              ),
            )
            const sent = indexRequests(take())
            expect(sent.some((request) => request.input.Limit === 1)).toBe(true)
          }),
        ),
      )

      it.effect("(3) no sort key value: skip-scan, or the filter plan with escapeKeys off", () =>
        withWorld(escape, (db) =>
          Effect.gen(function* () {
            const options = { within: { placedAt: { gte: MARCH_10 } } }
            const explain = yield* db.aggregates.Sales.explainList({}, options)
            if (escape === "on") {
              expect(explain.plan).toBe("skip-scan")
              expect(explain.reason).toBe("skip tuple: region, channel, status")
            } else {
              expect(explain.plan).toBe("filter")
              expect(explain.reason).toBe(
                "escapeKeys off: a tuple composite's text can hold the delimiter",
              )
              expect(explain.rowChecks).toStrictEqual(["placedAt"])
            }
            const result = yield* db.aggregates.Sales.list(undefined, options)
            expect(ids(result)).toStrictEqual(
              idsInKeyOrder(
                SALES.filter((s) => placedFrom(s, MARCH_10)),
                saleKey,
              ),
            )
          }),
        ),
      )

      it.effect(
        "a plain-string composite in the tuple takes the filter plan with escapeKeys off",
        () =>
          withWorld(escape, (db) =>
            Effect.gen(function* () {
              const options = { within: { placedAt: { gte: MARCH_10 } } }
              const plans = yield* Effect.all([
                db.aggregates.Outlets.explainList({ tenant: "t1", region: "eu" }, options),
                db.aggregates.Outlets.explainList({ tenant: "t1" }, options),
              ])
              expect(plans.map((plan) => plan.plan)).toStrictEqual(
                escape === "on" ? ["skip-scan", "skip-scan"] : ["filter", "filter"],
              )
              const two = yield* db.aggregates.Outlets.list({ tenant: "t1", region: "eu" }, options)
              expect(ids(two)).toStrictEqual(
                idsInKeyOrder(
                  SALES.filter((s) => s.region === "eu" && placedFrom(s, MARCH_10)),
                  outletKey,
                ),
              )
              const three = yield* db.aggregates.Outlets.list({ tenant: "t1" }, options)
              expect(ids(three)).toStrictEqual(
                idsInKeyOrder(
                  SALES.filter((s) => placedFrom(s, MARCH_10)),
                  outletKey,
                ),
              )
            }),
          ),
      )
    })

    it.effect("every probe budget and both directions return the same roots", () =>
      withWorld(escape, (db) =>
        Effect.gen(function* () {
          const expected = idsInKeyOrder(
            SALES.filter((s) => placedFrom(s, MARCH_10)),
            saleKey,
          )
          for (const maxSkips of [0, 1, 3, 32]) {
            const explain = yield* db.aggregates.Sales.explainList(undefined, {
              within: { placedAt: { gte: MARCH_10 } },
              maxSkips,
            })
            if (maxSkips === 0) expect(explain.plan).toBe("filter")
            for (const reverse of [false, true]) {
              const result = yield* db.aggregates.Sales.list(undefined, {
                within: { placedAt: { gte: MARCH_10 } },
                maxSkips,
                reverse,
              })
              expect(ids(result)).toStrictEqual(reverse ? [...expected].reverse() : expected)
            }
          }
        }),
      ),
    )

    it.effect("limit pages resume from each cursor to the drain, both directions", () =>
      withWorld(escape, (db) =>
        Effect.gen(function* () {
          for (const reverse of [false, true]) {
            const within = { placedAt: { gte: MARCH_10 } }
            const drain = ids(yield* db.aggregates.Sales.list(undefined, { within, reverse }))
            for (const limit of [1, 2, 4]) {
              for (const maxSkips of [1, 32]) {
                const paged = yield* pages((cursor) =>
                  db.aggregates.Sales.list(undefined, {
                    within,
                    reverse,
                    limit,
                    maxSkips,
                    ...(cursor === undefined ? {} : { cursor }),
                  }),
                )
                expect(paged).toStrictEqual(drain)
              }
            }
          }
        }),
      ),
    )

    it.effect("a root whose region starts with an emoji is inside every range", () =>
      withWorld(escape, (db) =>
        Effect.gen(function* () {
          for (const reverse of [false, true]) {
            const result = yield* db.aggregates.Sales.list(undefined, {
              within: { placedAt: { gte: MARCH_10 } },
              reverse,
            })
            expect(ids(result)).toContain("s24")
            expect(ids(result)[reverse ? 0 : ids(result).length - 1]).toBe("s24")
          }
        }),
      ),
    )

    it.effect("an eq bound the caller writes reads as the key giving the value", () =>
      withWorld(escape, (db) =>
        Effect.gen(function* () {
          const pinned = yield* db.aggregates.Sales.list({ region: "eu", channel: "web" })
          const bounded = yield* db.aggregates.Sales.list(
            { region: "eu" },
            { within: { channel: { eq: "web" } } },
          )
          expect(ids(bounded)).toStrictEqual(ids(pinned))
          expect(ids(bounded).length).toBeGreaterThan(0)
          const sale = SALES.find((s) => s.region === "eu" && s.channel === "web")!
          const key = { region: "eu", channel: "web", status: sale.status }
          const last = yield* db.aggregates.Sales.list(key, {
            within: { placedAt: { eq: sale.placedAt } },
          })
          expect(ids(last)).toStrictEqual([sale.id])
          expect(ids(last)).toStrictEqual(
            ids(yield* db.aggregates.Sales.list({ ...key, placedAt: sale.placedAt })),
          )
        }),
      ),
    )

    it.effect("operands holding a space, % or # compose as the key composes them", () =>
      withWorld(escape, (db) =>
        Effect.gen(function* () {
          const key = { tenant: "t1", region: "eu" }
          const pinned = yield* db.aggregates.Outlets.list({ ...key, outlet: "south#x" })
          const bounded = yield* db.aggregates.Outlets.list(key, {
            within: { outlet: { eq: "south#x" } },
          })
          expect(ids(bounded)).toStrictEqual(ids(pinned))
          expect(ids(bounded).length).toBeGreaterThan(0)
          const from = yield* db.aggregates.Outlets.list(key, {
            within: { outlet: { gte: "Main St" } },
          })
          expect([...ids(from)].sort()).toStrictEqual(
            SALES.filter((s) => s.region === "eu" && s.outlet.toLowerCase() >= "main st")
              .map((s) => s.id)
              .sort(),
          )
        }),
      ),
    )

    it.effect("filter and filterBy apply beside the plan", () =>
      withWorld(escape, (db) =>
        Effect.gen(function* () {
          const result = yield* db.aggregates.Sales.list(
            { region: "eu" },
            {
              within: { placedAt: { gte: MARCH_10 } },
              filter: { channel: "web" },
              filterBy: (row) => row.status !== "void",
              limit: 2,
            },
          )
          const expected = idsInKeyOrder(
            SALES.filter(
              (s) =>
                s.region === "eu" &&
                placedFrom(s, MARCH_10) &&
                s.channel === "web" &&
                s.status !== "void",
            ),
            saleKey,
          ).slice(0, 2)
          expect(ids(result)).toStrictEqual(expected)
        }),
      ),
    )

    it.effect("a key value after a gap is folded into the plan and matches as without within", () =>
      withWorld(escape, (db) =>
        Effect.gen(function* () {
          const year = at("2026-01-01T00:00:00.000Z")
          // Without `within`: the gap value is matched on each row, so `new#west` isn't `new`.
          const plain = ids(yield* db.aggregates.Cities.list({ city: "new" }))
          expect(plain).not.toContain("s05")
          const expected = plain.filter((id) => placedFrom(SALES.find((s) => s.id === id)!, year))
          for (const maxSkips of [0, 1, 32]) {
            const result = yield* db.aggregates.Cities.list(
              { city: "new" },
              { within: { placedAt: { gte: year } }, maxSkips },
            )
            expect(ids(result)).toStrictEqual(expected)
          }
        }),
      ),
    )

    describe("empty values", () => {
      const order = ["n1", "n2", "n3"]
      it.effect("a root whose key equals a skip tuple is read once", () =>
        withWorld(escape, (db) =>
          Effect.gen(function* () {
            expect(NAMED.map((n) => n.id)).toStrictEqual(order)
            for (const reverse of [false, true]) {
              const expected = reverse ? [...order].reverse() : order
              for (const maxSkips of [0, 1, 32]) {
                const within = { name: { lte: "z" } }
                const drain = yield* db.aggregates.Names.list(undefined, {
                  within,
                  reverse,
                  maxSkips,
                })
                expect(ids(drain)).toStrictEqual(expected)
                for (const limit of [1, 2]) {
                  const paged = yield* pages((cursor) =>
                    db.aggregates.Names.list(undefined, {
                      within,
                      reverse,
                      maxSkips,
                      limit,
                      ...(cursor === undefined ? {} : { cursor }),
                    }),
                  )
                  expect(paged).toStrictEqual(expected)
                }
              }
            }
          }),
        ),
      )

      it.effect("lt an empty value is the empty plan: nothing is sent", () =>
        withWorld(escape, (db, take) =>
          Effect.gen(function* () {
            const options = { within: { name: { lt: "" } } }
            expect((yield* db.aggregates.Names.explainList(undefined, options)).plan).toBe("empty")
            const result = yield* db.aggregates.Names.list(undefined, options)
            expect(result.data).toStrictEqual([])
            expect(take()).toStrictEqual([])
          }),
        ),
      )
    })

    it.effect("onRequest sees every probe and read, numbered in order", () =>
      withWorld(escape, (db, take) =>
        Effect.gen(function* () {
          const events: Array<QueryRequestEvent> = []
          yield* db.aggregates.Sales.list(
            { region: "eu" },
            {
              within: { placedAt: { gte: MARCH_10 } },
              onRequest: (event) => Effect.sync(() => events.push(event)),
            },
          )
          const sent = indexRequests(take())
          expect(events.length).toBe(sent.length)
          expect(events.map((event) => event.request)).toStrictEqual(events.map((_, i) => i + 1))
          expect(events.map((event) => event.kind)).toStrictEqual(
            sent.map((request) => (request.input.Limit === 1 ? "probe" : "read")),
          )
          // A plain call reports its reads too, a sharded one across its partitions.
          events.length = 0
          yield* db.aggregates.Sharded.list(undefined, {
            onRequest: (event) => Effect.sync(() => events.push(event)),
          })
          expect(events.map((event) => event.request)).toStrictEqual([1, 2])
          expect(events.every((event) => event.kind === "read")).toBe(true)
        }),
      ),
    )

    it.effect("explainList describes a plain call", () =>
      withWorld(escape, (db, take) =>
        Effect.gen(function* () {
          const plain = yield* db.aggregates.Sales.explainList({ region: "eu" }, { limit: 2 })
          expect(plain).toStrictEqual({
            index: "gsi1",
            plan: "key",
            reason: "list key",
            keyConditions: [{ lower: "$lrg#v1#salesearch#eu#", upper: undefined, exact: true }],
            filter: undefined,
            rowChecks: [],
            sizing: "budget",
          })
          const sharded = yield* db.aggregates.Sharded.explainList(undefined, { within: {} })
          expect(sharded.reason).toBe("list key, 2 shards read in turn")
          expect(sharded.sizing).toBe("natural")
          expect(take()).toStrictEqual([])
        }),
      ),
    )

    describe("refusals: a ValidationError naming the list, nothing sent", () => {
      const refusals: ReadonlyArray<
        readonly [string, string, (db: Effect.Success<ReturnType<typeof seeded>>) => any]
      > = [
        [
          "a name that isn't a sort key composite",
          "EDD-9093",
          (db) => [db.aggregates.Sales, undefined, { within: { nope: { eq: "x" } } }],
        ],
        [
          "a partition key composite",
          "EDD-9093",
          (db) => [db.aggregates.Outlets, { tenant: "t1" }, { within: { tenant: { eq: "t1" } } }],
        ],
        [
          "a composite the key pins",
          "EDD-9093",
          (db) => [db.aggregates.Sales, { region: "eu" }, { within: { region: { gte: "a" } } }],
        ],
        [
          "a composite the key gives after a gap",
          "EDD-9093",
          (db) => [db.aggregates.Sales, { status: "paid" }, { within: { status: { eq: "paid" } } }],
        ],
        [
          "a malformed bound",
          "EDD-9093",
          (db) => [
            db.aggregates.Sales,
            undefined,
            { within: { placedAt: { gt: MARCH_10, gte: MARCH_10 } } },
          ],
        ],
        [
          "a bound that isn't an object",
          "EDD-9093",
          (db) => [db.aggregates.Sales, undefined, { within: { placedAt: "2026" } }],
        ],
        [
          "within that isn't an object",
          "EDD-9093",
          (db) => [db.aggregates.Sales, undefined, { within: "placedAt" }],
        ],
        [
          "prefix: true with within",
          "EDD-9093",
          (db) => [
            db.aggregates.Sales,
            { region: "eu" },
            { prefix: true, within: { placedAt: { gte: MARCH_10 } } },
          ],
        ],
        [
          "a __proto__ bound parsed from JSON",
          "EDD-9093",
          (db) => [
            db.aggregates.Sales,
            undefined,
            { within: JSON.parse('{"__proto__":{"eq":"eu"}}') },
          ],
        ],
        [
          "a constructor or prototype bound",
          "EDD-9093",
          (db) => [
            db.aggregates.Sales,
            undefined,
            { within: { constructor: { eq: "eu" }, prototype: { eq: "eu" } } },
          ],
        ],
        [
          "a __proto__ bound parsed from JSON on a sharded list",
          "EDD-9104",
          (db) => [
            db.aggregates.Sharded,
            undefined,
            { within: JSON.parse('{"__proto__":{"eq":"eu"}}') },
          ],
        ],
        [
          "a negative maxSkips",
          "EDD-9095",
          (db) => [db.aggregates.Sales, undefined, { maxSkips: -1 }],
        ],
        [
          "a fractional maxSkips",
          "EDD-9095",
          (db) => [
            db.aggregates.Sales,
            undefined,
            { within: { placedAt: { gte: MARCH_10 } }, maxSkips: 1.5 },
          ],
        ],
        [
          "within on a sharded list",
          "EDD-9104",
          (db) => [db.aggregates.Sharded, undefined, { within: { placedAt: { gte: MARCH_10 } } }],
        ],
        [
          "an empty cursor on a planned call",
          "EDD-9094",
          (db) => [
            db.aggregates.Sales,
            undefined,
            { within: { placedAt: { gte: MARCH_10 } }, cursor: "" },
          ],
        ],
        [
          "a plain list's cursor on a planned call",
          "EDD-9094",
          (db) => [
            db.aggregates.Sales,
            undefined,
            { within: { placedAt: { gte: MARCH_10 } }, cursor: btoa('{"pk":{"S":"x"}}') },
          ],
        ],
      ]
      for (const [name, code, call] of refusals) {
        it.effect(name, () =>
          withWorld(escape, (db, take) =>
            Effect.gen(function* () {
              const [aggregate, key, options] = call(db)
              // `explainList` ignores the cursor, so a cursor is `list`'s alone to refuse.
              const runs =
                code === "EDD-9094" ? [aggregate.list] : [aggregate.list, aggregate.explainList]
              for (const run of runs) {
                const error = yield* Effect.flip(
                  run(key, options) as Effect.Effect<unknown, unknown>,
                )
                expect(error).toBeInstanceOf(ValidationError)
                const refusal = error as ValidationError
                expect(refusal.operation).toBe("list")
                expect(String(refusal.cause)).toContain(`[${code}]`)
              }
              expect(take()).toStrictEqual([])
            }),
          ),
        )
      }

      it.effect("a cursor of other bounds, or another direction", () =>
        withWorld(escape, (db, take) =>
          Effect.gen(function* () {
            const first = yield* db.aggregates.Sales.list(undefined, {
              within: { placedAt: { gte: MARCH_10 } },
              limit: 2,
            })
            const cursor = Option.getOrThrow(first.cursor)
            take()
            for (const options of [
              { within: { placedAt: { gt: MARCH_10 } }, limit: 2, cursor },
              { within: { placedAt: { gte: MARCH_10 } }, limit: 2, cursor, reverse: true },
            ]) {
              const error = yield* Effect.flip(db.aggregates.Sales.list(undefined, options))
              expect(error).toBeInstanceOf(ValidationError)
              expect((error as ValidationError).operation).toBe("list")
              expect((error as ValidationError).entityType).toBe("SalesRoot")
              expect(String((error as ValidationError).cause)).toContain("[EDD-9094]")
            }
            expect(take()).toStrictEqual([])
            // maxSkips and pageSize aren't in the fingerprint: the call resumes.
            const resumed = yield* db.aggregates.Sales.list(undefined, {
              within: { placedAt: { gte: MARCH_10 } },
              limit: 2,
              maxSkips: 4,
              pageSize: 7,
              cursor,
            })
            expect(ids(resumed).length).toBe(2)
          }),
        ),
      )

      it.effect("a cursor of a value folded from the key, resumed with it in within", () =>
        withWorld(escape, (db, take) =>
          Effect.gen(function* () {
            const bounds = { placedAt: { gte: MARCH_10 } }
            const first = yield* db.aggregates.Sales.list(
              { status: "paid" },
              { within: bounds, limit: 1 },
            )
            const folded = Option.getOrThrow(first.cursor)
            const written = Option.getOrThrow(
              (yield* db.aggregates.Sales.list(undefined, {
                within: { ...bounds, status: { eq: "paid" } },
                limit: 1,
              })).cursor,
            )
            take()
            const calls = [
              db.aggregates.Sales.list(undefined, {
                within: { ...bounds, status: { eq: "paid" } },
                cursor: folded,
              }),
              db.aggregates.Sales.list({ status: "paid" }, { within: bounds, cursor: written }),
            ]
            for (const call of calls) {
              const error = yield* Effect.flip(call)
              expect(error).toBeInstanceOf(ValidationError)
              expect(String((error as ValidationError).cause)).toContain("[EDD-9094]")
            }
            expect(take()).toStrictEqual([])
          }),
        ),
      )

      it.effect("a cursor whose position names an attribute that isn't a key", () =>
        withWorld(escape, (db, take) =>
          Effect.gen(function* () {
            const options = { within: { placedAt: { gte: MARCH_10 } }, limit: 2 }
            const first = yield* db.aggregates.Sales.list(undefined, options)
            const decoded = decodeCursor(Option.getOrThrow(first.cursor))!
            expect(decoded.k).toBeDefined()
            const injected = encodeV2({ ...decoded, k: { ...decoded.k, injected: { S: "x" } } })
            take()
            const error = yield* Effect.flip(
              db.aggregates.Sales.list(undefined, { ...options, cursor: injected }),
            )
            expect(error).toBeInstanceOf(ValidationError)
            expect(String((error as ValidationError).cause)).toContain("[EDD-9094]")
            expect(take()).toStrictEqual([])
          }),
        ),
      )

      it.effect("a planned cursor on a plain call", () =>
        withWorld(escape, (db, take) =>
          Effect.gen(function* () {
            const first = yield* db.aggregates.Sales.list(undefined, {
              within: { placedAt: { gte: MARCH_10 } },
              limit: 2,
            })
            take()
            const error = yield* Effect.flip(
              db.aggregates.Sales.list(undefined, { cursor: Option.getOrThrow(first.cursor) }),
            )
            expect(String((error as ValidationError).cause)).toContain("[EDD-9094]")
            expect(take()).toStrictEqual([])
          }),
        ),
      )

      it.effect("within: {} and every key undefined on a sharded list read as without it", () =>
        withWorld(escape, (db) =>
          Effect.gen(function* () {
            const plain = yield* db.aggregates.Sharded.list(undefined, { limit: 3 })
            for (const within of [{}, { placedAt: undefined }]) {
              const same = yield* db.aggregates.Sharded.list(undefined, { limit: 3, within })
              expect(ids(same)).toStrictEqual(ids(plain))
            }
          }),
        ),
      )
    })

    it.effect("a root row with no readable value for a checked composite fails the call", () =>
      withWorld(escape, (db, take) =>
        Effect.gen(function* () {
          const client = yield* DynamoClient
          // A root row of the list index without `placedAt`: the row check has no text to compare.
          yield* client.updateItem({
            TableName: "list-ranges",
            Key: { pk: { S: "$lrg#v1#sales#s21" }, sk: { S: "$lrg#v1#salesroot" } },
            UpdateExpression: "REMOVE #p",
            ExpressionAttributeNames: { "#p": "placedAt" },
          })
          take()
          for (const limit of [undefined, 2]) {
            const error = yield* Effect.flip(
              db.aggregates.Sales.list(undefined, {
                within: { placedAt: { gte: MARCH_10 } },
                maxSkips: 0,
                ...(limit === undefined ? {} : { limit }),
              }),
            )
            expect(error).toBeInstanceOf(ValidationError)
            expect((error as ValidationError).entityType).toBe("SalesRoot")
            expect((error as ValidationError).operation).toBe("list")
            expect(String((error as ValidationError).cause)).toContain("[EDD-9168]")
          }
        }),
      ),
    )

    it.effect("a root row's unreadable value stays out of the error", () =>
      withWorld(escape, (db) =>
        Effect.gen(function* () {
          const client = yield* DynamoClient
          yield* client.updateItem({
            TableName: "list-ranges",
            Key: { pk: { S: "$lrg#v1#sales#s21" }, sk: { S: "$lrg#v1#salesroot" } },
            UpdateExpression: "SET #p = :p",
            ExpressionAttributeNames: { "#p": "placedAt" },
            ExpressionAttributeValues: { ":p": { M: { secret: { S: "TOP_SECRET" } } } },
          })
          const error = yield* Effect.flip(
            db.aggregates.Sales.list(undefined, {
              within: { placedAt: { gte: MARCH_10 } },
              maxSkips: 0,
            }),
          )
          expect(String((error as ValidationError).cause)).toContain("[EDD-9168]")
          expect(JSON.stringify(error)).not.toContain("TOP_SECRET")
          expect(((error as ValidationError).cause as { value?: unknown }).value).toBeUndefined()
        }),
      ),
    )

    it.effect("a bound takes a stored-form value as a key value does", () =>
      Effect.gen(function* () {
        const w = requestWorld(escape)
        const table = makeRecordingTable({ indexes: indexesOf(Table.definition(w.MainTable)) })
        yield* Effect.gen(function* () {
          const db = yield* DynamoClient.make({
            entities: { Anchors: w.Anchors },
            aggregates: w.aggregates,
            tables: { MainTable: w.MainTable },
          })
          for (const [id, tenant, region, city, seq, code] of ORDERS) {
            yield* db.aggregates.Coded.create({ id, tenant, region, city, seq, code })
          }
          // `code` is a `StringFromBase64`: a list key value is given in its stored form (§4.3).
          for (const code of ["YWJj", "abc"]) {
            const pinned = yield* db.aggregates.Coded.list({ region: "eu", code })
            const bounded = yield* db.aggregates.Coded.list(
              { region: "eu" },
              { within: { code: { eq: code } } },
            )
            expect(ids(bounded)).toStrictEqual(ids(pinned))
            const folded = yield* db.aggregates.Coded.list(
              { code },
              { within: { seq: { gte: 0 } } },
            )
            expect(ids(folded)).toStrictEqual(ids(yield* db.aggregates.Coded.list({ code })))
          }
          expect(
            ids(
              yield* db.aggregates.Coded.list(
                { region: "eu" },
                { within: { code: { eq: "YWJj" } } },
              ),
            ),
          ).not.toStrictEqual([])
        }).pipe(Effect.provide(Layer.merge(table.layer, w.MainTable.layer({ name: "coded" }))))
      }),
    )
  })
}

describe("a date stored as an epoch in a list key", () => {
  const AT = DateTime.makeUnsafe("2026-01-01T00:00:01.000Z")
  for (const escape of ["off", "on"] as const) {
    for (const [unit, codec, stored] of [
      ["DateEpochMs", DynamoModel.DateEpochMs, DateTime.toEpochMillis(AT)],
      ["DateEpochSeconds", DynamoModel.DateEpochSeconds, DateTime.toEpochMillis(AT) / 1000],
    ] as const) {
      const model = Schema.Struct({
        id: Schema.String,
        t: Schema.String,
        group: Schema.String,
        n: Schema.Number,
        at: Schema.DateTimeUtc.pipe(DynamoModel.storedAs(codec)),
      })
      it.effect(`${escape}, ${unit}: bounds and folded values find the key a write composed`, () =>
        Effect.gen(function* () {
          const m = mini(escape, model, {
            index: "gsi1",
            name: "dated",
            pk: { field: "gsi1pk", composite: ["t"] },
            sk: { field: "gsi1sk", composite: ["group", "at"] },
          })
          yield* Effect.gen(function* () {
            const Minis = (yield* m.client).aggregates.Minis
            yield* Minis.create({ id: "one", t: "x", group: "eu", n: 1, at: AT })
            for (const at of [AT, stored]) {
              for (const bound of [{ gte: at }, { eq: at }, { lte: at }]) {
                const found = yield* Minis.list({ t: "x" }, { within: { at: bound } })
                expect(ids(found)).toStrictEqual(["one"])
              }
              const folded = yield* Minis.list({ t: "x", at }, { within: { group: { gte: "a" } } })
              expect(ids(folded)).toStrictEqual(["one"])
              const pinned = yield* Minis.list(
                { t: "x", group: "eu" },
                { within: { at: { eq: at } } },
              )
              expect(ids(pinned)).toStrictEqual(["one"])
            }
            expect(
              ids(yield* Minis.list({ t: "x" }, { within: { at: { gt: AT } } })),
            ).toStrictEqual([])
          }).pipe(Effect.provide(m.layer))
        }),
      )

      it.effect(`${escape}, ${unit}: a Z-order prefix value finds the key a write composed`, () =>
        Effect.gen(function* () {
          const m = mini(escape, model, {
            index: "gsi1",
            name: "dated",
            pk: { field: "gsi1pk", composite: ["t"] },
            sk: { field: "gsi1sk", prefix: ["at"], zorder: [{ field: "n", min: 0, max: 8 }] },
          })
          yield* Effect.gen(function* () {
            const Minis = (yield* m.client).aggregates.Minis
            yield* Minis.create({ id: "one", t: "x", group: "eu", n: 1, at: AT })
            for (const at of [AT, stored]) {
              const bounded = yield* Minis.list({ t: "x" }, { within: { at, n: { gte: 0 } } })
              expect(ids(bounded)).toStrictEqual(["one"])
              expect(ids(yield* Minis.list({ t: "x", at }))).toStrictEqual(["one"])
            }
          }).pipe(Effect.provide(m.layer))
        }),
      )
    }
  }
})

describe("a list key over a date keyed through its encoder, on a plain call", () => {
  for (const escape of ["off", "on"] as const) {
    for (const scenario of DATE_KEY_SCENARIOS) {
      for (const list of DATE_KEY_LISTS) {
        it.effect(`${escape}, ${scenario.name}, ${list.name}: every call finds the root`, () =>
          Effect.gen(function* () {
            const m = mini(escape, dateKeyModel(scenario), list.list)
            yield* Effect.gen(function* () {
              const Minis = (yield* m.client).aggregates.Minis
              yield* expectDateKeys(Minis, scenario, list)
            }).pipe(Effect.provide(m.layer))
          }),
        )
      }
    }
  }
})

describe("a value folded from the key, escapeKeys off", () => {
  it.effect(
    "is checked on each row, so an earlier composite holding # can't imitate its segment",
    () =>
      Effect.gen(function* () {
        const m = mini(
          "off",
          Schema.Struct({
            id: Schema.String,
            t: Schema.String,
            channel: Schema.String,
            status: Schema.Literals(["paid", "open"]),
            day: Schema.String,
          }),
          {
            index: "gsi1",
            name: "orders",
            pk: { field: "gsi1pk", composite: ["t"] },
            sk: { field: "gsi1sk", composite: ["channel", "status", "day"] },
          },
        )
        yield* Effect.gen(function* () {
          const Minis = (yield* m.client).aggregates.Minis
          yield* Minis.create({
            id: "right",
            t: "x",
            channel: "web",
            status: "paid",
            day: "2026-03-06",
          })
          // Its key, `…#web#paid#open#2026-03-05`, is under the prefix `…#web#paid#`.
          yield* Minis.create({
            id: "wrong",
            t: "x",
            channel: "web#paid",
            status: "open",
            day: "2026-03-05",
          })
          expect(ids(yield* Minis.list({ t: "x", status: "paid" }))).toStrictEqual(["right"])
          for (const maxSkips of [0, 1, 32]) {
            const options = { within: { channel: { eq: "web" } }, maxSkips }
            const explained = yield* Minis.explainList({ t: "x", status: "paid" }, options)
            expect(explained.rowChecks).toContain("status")
            const found = yield* Minis.list({ t: "x", status: "paid" }, options)
            expect(ids(found)).toStrictEqual(["right"])
          }
        }).pipe(Effect.provide(m.layer))
      }),
  )
})
