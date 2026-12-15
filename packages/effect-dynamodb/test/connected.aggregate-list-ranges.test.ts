/**
 * `Aggregate.list`'s `within` against DynamoDB Local (#305 design §11.3), under `escapeKeys` off
 * and on: the issue's three queries, both directions, paging to the drain, empty values, folded gap
 * values, and roots that share a whole list sort key (ties, which the recording table refuses), each
 * returning every root exactly once.
 *
 * Prerequisites:
 *   docker run -p 8000:8000 amazon/dynamodb-local
 *   (or set DYNAMODB_ENDPOINT to another port)
 */

import { it } from "@effect/vitest"
import { Config, DateTime, Effect, Option } from "effect"
import { afterAll, beforeAll, describe, expect } from "vitest"
import { DynamoClient } from "../src/DynamoClient.js"
import {
  DATE_KEY_LISTS,
  DATE_KEY_SCENARIOS,
  dateKeyModel,
  expectDateKeys,
} from "./helpers/AggregateListDateKeys.js"
import { miniOn } from "./helpers/AggregateListMini.js"
import {
  client,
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

const ENDPOINT = Effect.runSync(
  Config.String("DYNAMODB_ENDPOINT").pipe(Config.withDefault("http://localhost:8000")),
)

let dynamoAvailable = false
try {
  const res = await fetch(ENDPOINT, { method: "POST", signal: AbortSignal.timeout(1000) }).catch(
    () => null,
  )
  dynamoAvailable = res !== null
} catch {
  dynamoAvailable = false
}
const describeConnected = dynamoAvailable ? describe : describe.skip

const ClientLayer = DynamoClient.layer({
  region: "us-east-1",
  endpoint: ENDPOINT,
  credentials: { accessKeyId: "local", secretAccessKey: "local" },
})

const at = (text: string) => DateTime.makeUnsafe(text)
const MARCH_10 = at("2026-03-10T00:00:00.000Z")
const placedFrom = (row: SaleRow, date: DateTime.Utc) =>
  DateTime.toEpochMillis(row.placedAt) >= DateTime.toEpochMillis(date)
const saleKey = (row: SaleRow) => [row.region, row.channel, row.status, iso(row.placedAt)]
const ids = (result: { readonly data: ReadonlyArray<{ readonly id: string }> }) =>
  result.data.map((row) => row.id)

/** Roots sharing one whole list sort key, `(t, x)`: ties at one key. */
const TIED = ["t1", "t2", "t3", "t4"].map((id) => ({ id, group: "t", name: "x" }))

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
      cursor = Option.getOrThrow(result.cursor)
    }
    throw new Error("paging didn't end")
  })

for (const escape of ["off", "on"] as Array<Escape>) {
  describeConnected(`Aggregate.list within, escapeKeys ${escape}`, () => {
    const w = world(escape)
    const layer = tableLayer(w, ClientLayer, `list-ranges-${escape}-${Date.now()}`)
    const run = <A, E>(effect: Effect.Effect<A, E, DynamoClient | any>) =>
      Effect.provide(effect, layer) as Effect.Effect<A, E, never>

    beforeAll(async () => {
      await Effect.runPromise(
        run(
          Effect.gen(function* () {
            const db = yield* client(w)
            yield* db.tables.MainTable.create()
            yield* seeded(w)
            for (const named of TIED) yield* db.aggregates.Names.create(named)
          }),
        ),
      )
    }, 120_000)

    afterAll(async () => {
      await Effect.runPromise(
        run(
          Effect.gen(function* () {
            const db = yield* client(w)
            yield* db.tables.MainTable.delete()
          }),
        ),
      )
    })

    it.effect("the issue's three queries return what a filtered read returns", () =>
      run(
        Effect.gen(function* () {
          const db = yield* client(w)
          const within = { placedAt: { gte: MARCH_10 } }
          for (const reverse of [false, true]) {
            const two = idsInKeyOrder(
              SALES.filter((s) => s.region === "eu" && placedFrom(s, MARCH_10)),
              saleKey,
            )
            const three = idsInKeyOrder(
              SALES.filter((s) => placedFrom(s, MARCH_10)),
              saleKey,
            )
            const order = (list: ReadonlyArray<string>) => (reverse ? [...list].reverse() : list)
            expect(
              ids(yield* db.aggregates.Sales.list({ region: "EU" }, { within, reverse })),
            ).toStrictEqual(order(two))
            expect(
              ids(yield* db.aggregates.Sales.list(undefined, { within, reverse })),
            ).toStrictEqual(order(three))
            const one = yield* db.aggregates.Sales.list(
              { region: "eu", channel: "store", status: "paid" },
              {
                within: { placedAt: { between: [MARCH_10, at("2026-03-31T00:00:00.000Z")] } },
                reverse,
              },
            )
            expect(ids(one)).toStrictEqual(
              order(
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
              ),
            )
            for (const maxSkips of [0, 1, 32]) {
              for (const limit of [1, 3]) {
                const paged = yield* pages((cursor) =>
                  db.aggregates.Sales.list(undefined, {
                    within,
                    reverse,
                    maxSkips,
                    limit,
                    ...(cursor === undefined ? {} : { cursor }),
                  }),
                )
                expect(paged).toStrictEqual(order(three))
              }
            }
          }
        }),
      ),
    )

    it.effect("a key value after a gap matches as without within", () =>
      run(
        Effect.gen(function* () {
          const db = yield* client(w)
          const year = at("2026-01-01T00:00:00.000Z")
          const plain = ids(yield* db.aggregates.Cities.list({ city: "new" }))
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

    it.effect("an empty value and roots tied at one key are each read once", () =>
      run(
        Effect.gen(function* () {
          const db = yield* client(w)
          const all = [...NAMED.map((n) => n.id)]
          for (const reverse of [false, true]) {
            for (const maxSkips of [0, 1, 32]) {
              for (const limit of [1, 2]) {
                const paged = yield* pages((cursor) =>
                  db.aggregates.Names.list(undefined, {
                    within: { name: { lte: "z" } },
                    reverse,
                    maxSkips,
                    limit,
                    // A filter dropping one tied root: a filtered over-read among ties.
                    filterBy: (row) => row.id !== "t2",
                    ...(cursor === undefined ? {} : { cursor }),
                  }),
                )
                // Ties have no order among themselves: compare as sets, each root once.
                expect([...paged].sort()).toStrictEqual([...all, "t1", "t3", "t4"].sort())
                expect(new Set(paged).size).toBe(paged.length)
                const untied = paged.filter((id) => id.startsWith("n"))
                expect(untied).toStrictEqual(reverse ? [...all].reverse() : all)
              }
            }
          }
          const empty = yield* db.aggregates.Names.list(undefined, { within: { name: { lt: "" } } })
          expect(empty.data).toStrictEqual([])
        }),
      ),
    )
  })
}

// A list key over a date keyed through its encoder (#305 §19, I10): every list call finds the root a
// write composed, for the date and its stored form, on DynamoDB Local.
for (const escape of ["off", "on"] as Array<Escape>) {
  describeConnected(
    `Aggregate.list over a date keyed through its encoder, escapeKeys ${escape}`,
    () => {
      for (const scenario of DATE_KEY_SCENARIOS) {
        for (const list of DATE_KEY_LISTS) {
          it.effect(`${scenario.name}, ${list.name}: every call finds the root`, () => {
            const name = `list-date-keys-${escape}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
            const m = miniOn(escape, dateKeyModel(scenario), list.list, ClientLayer, name)
            return Effect.gen(function* () {
              const db = yield* m.client
              yield* db.tables.MainTable.create()
              yield* expectDateKeys(db.aggregates.Minis, scenario, list).pipe(
                Effect.ensuring(Effect.ignore(db.tables.MainTable.delete())),
              )
            }).pipe(Effect.provide(m.layer))
          })
        }
      }
    },
  )
}
