/**
 * Aggregate lists with a Z-order sort key against DynamoDB Local (#305 design §11.3), under
 * `escapeKeys` off and on: the binary key every root write stores in a `B` index attribute, the
 * whole-partition read, `within` under every strategy and both directions, paging to the drain,
 * roots sharing one whole key (ties, which the recording table refuses), and `rekey` backfilling a
 * root and reporting one it can't place, each returning every root exactly once.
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
  client,
  type Escape,
  ORDERS,
  type OrderRow,
  seeded,
  tableLayer,
  world,
} from "./helpers/AggregateListZOrder.js"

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
const FEB_1 = at("2026-02-01T00:00:00.000Z")
const ids = (result: { readonly data: ReadonlyArray<{ readonly id: string }> }) =>
  result.data.map((row) => row.id)
const sorted = (values: ReadonlyArray<string>) => [...values].sort()
const idsOf = (rows: ReadonlyArray<OrderRow>) => sorted(rows.map((row) => row.id))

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
    for (let page = 0; page < 200; page++) {
      const result = yield* call(cursor)
      out.push(...ids(result))
      if (Option.isNone(result.cursor)) return out
      cursor = Option.getOrThrow(result.cursor)
    }
    throw new Error("paging didn't end")
  })

const CASES: ReadonlyArray<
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
    "a date bound",
    { tenant: "t1" },
    { placedAt: { gte: FEB_1 } },
    (o) => DateTime.toEpochMillis(o.placedAt) >= DateTime.toEpochMillis(FEB_1),
  ],
]

for (const escape of ["off", "on"] as Array<Escape>) {
  describeConnected(`Aggregate.list on a Z-order list, escapeKeys ${escape}`, () => {
    const w = world(escape)
    const tableName = `list-zorder-${escape}-${Date.now()}`
    const layer = tableLayer(w, ClientLayer, tableName)
    const run = <A, E>(effect: Effect.Effect<A, E, DynamoClient | any>) =>
      Effect.provide(effect, layer) as Effect.Effect<A, E, never>

    beforeAll(async () => {
      await Effect.runPromise(
        run(
          Effect.gen(function* () {
            const db = yield* client(w)
            yield* db.tables.MainTable.create()
            yield* seeded(w)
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

    it.effect("the whole partition, paged, returns every root once", () =>
      run(
        Effect.gen(function* () {
          const db = yield* client(w)
          const all = yield* db.aggregates.Orders.list({ tenant: "t1" })
          expect(sorted(ids(all))).toStrictEqual(idsOf(ORDERS))
          const paged = yield* pages((cursor) =>
            db.aggregates.Orders.list(
              { tenant: "t1" },
              { limit: 4, ...(cursor === undefined ? {} : { cursor }) },
            ),
          )
          expect(paged).toStrictEqual(ids(all))
        }),
      ),
    )

    for (const [name, key, within, keep] of CASES) {
      it.effect(`${name}: every strategy and direction returns what a filtered read returns`, () =>
        run(
          Effect.gen(function* () {
            const db = yield* client(w)
            const expected = idsOf(ORDERS.filter(keep))
            expect(expected.length).toBeGreaterThan(0)
            for (const reverse of [false, true]) {
              let order: ReadonlyArray<string> | undefined
              for (const strategy of ["auto", "naive", "jump", "precise"] as const) {
                const options = { within, reverse, zorder: { strategy } }
                const result = yield* db.aggregates.Orders.list(key, options)
                expect(sorted(ids(result))).toStrictEqual(expected)
                if (order === undefined) order = ids(result)
                else expect(ids(result)).toStrictEqual(order)
                const paged = yield* pages((cursor) =>
                  db.aggregates.Orders.list(key, {
                    ...options,
                    limit: 2,
                    ...(cursor === undefined ? {} : { cursor }),
                  }),
                )
                expect(paged).toStrictEqual(order)
              }
            }
          }),
        ),
      )
    }

    it.effect("roots sharing one whole key page through once each (ties)", () =>
      run(
        Effect.gen(function* () {
          const db = yield* client(w)
          const web = idsOf(ORDERS.filter((o) => o.channel === "web"))
          for (const reverse of [false, true]) {
            const paged = yield* pages((cursor) =>
              db.aggregates.Channels.list(
                { tenant: "t1" },
                {
                  within: { channel: { eq: "web" } },
                  reverse,
                  limit: 3,
                  ...(cursor === undefined ? {} : { cursor }),
                },
              ),
            )
            expect(sorted(paged)).toStrictEqual(web)
            expect(new Set(paged).size).toBe(paged.length)
          }
        }),
      ),
    )

    it.effect("a transforming dimension under a mixed-case prefix: write and read agree", () =>
      run(
        Effect.gen(function* () {
          const db = yield* client(w)
          for (const order of ORDERS.slice(0, 6)) {
            const found = yield* db.aggregates.Ranks.list({
              tenant: "t1",
              region: order.region.toUpperCase(),
              rank: order.rank,
            })
            expect(ids(found)).toContain(order.id)
          }
        }),
      ),
    )

    it.effect("each prefix value is its own key, whatever characters it holds", () =>
      run(
        Effect.gen(function* () {
          const db = yield* client(w)
          const base = ORDERS.find((order) => order.office !== undefined)!
          const offices = ["new york", "50%", "%23", "a", "a#b", "a b", "Zürich", "🚀 launch"]
          for (const [n, office] of offices.entries()) {
            yield* db.aggregates.Offices.create({ ...base, id: `cx${n}`, office })
          }
          for (const [n, office] of offices.entries()) {
            const pinned = yield* db.aggregates.Offices.list({
              tenant: base.tenant,
              region: base.region,
              office,
            })
            expect(ids(pinned)).toStrictEqual([`cx${n}`])
            const bounded = yield* db.aggregates.Offices.list(
              { tenant: base.tenant, region: base.region },
              { within: { office, total: { gte: 0 } } },
            )
            expect(ids(bounded)).toStrictEqual([`cx${n}`])
          }
        }),
      ),
    )

    it.effect("rekey: a quiet table, then a backfill and a root it can't place", () =>
      run(
        Effect.gen(function* () {
          const db = yield* client(w)
          const quiet = yield* db.tables.MainTable.rekey()
          expect(quiet.indexKeysRewritten).toBe(0)
          expect(quiet.conflicts).toStrictEqual([])
          const raw = yield* DynamoClient
          const scanned = yield* raw.scan({ TableName: tableName, ConsistentRead: true })
          const root = (collection: string, id: string, rootType: string) =>
            (scanned.Items ?? []).find(
              (row) =>
                row.pk?.S?.endsWith(`#${collection}#${id}`) === true &&
                row.__edd_e__?.S === rootType,
            )!
          const { gsi1sk: stored, ...withoutKey } = root("orders", "o05", "OrdersRoot")
          yield* raw.putItem({ TableName: tableName, Item: withoutKey })
          yield* raw.putItem({
            TableName: tableName,
            Item: { ...root("listed", "o00", "ListedRoot"), tier: { S: "lead" } },
          })
          const report = yield* db.tables.MainTable.rekey()
          expect(report.indexKeysRewritten).toBe(1)
          expect(report.conflicts).toStrictEqual([
            expect.objectContaining({ member: "ListedRoot", reason: "uncomposable" }),
          ])
          const back = yield* raw.getItem({
            TableName: tableName,
            Key: { pk: withoutKey.pk!, sk: withoutKey.sk! },
          })
          expect(back.Item?.gsi1sk).toStrictEqual(stored)
        }),
      ),
    )
  })
}
