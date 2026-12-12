/**
 * Cursor codecs against DynamoDB Local (DESIGN §10 "Cursor codecs"): a sealed
 * cursor resumes a real filtered, page-limited query; an empty filtered page
 * still returns one; a changed, misplaced or other-scope cursor is refused
 * before any request; and a clock-relative range pages correctly when its
 * first bound travels in the cursor's context.
 *
 * Prerequisites:
 *   docker run -p 8000:8000 amazon/dynamodb-local
 *   (or set DYNAMODB_ENDPOINT to another port)
 */

import { it } from "@effect/vitest"
import * as DynamoSchema from "@effect-dynamodb/schema/DynamoSchema.js"
import { ValidationError } from "@effect-dynamodb/schema/Errors.js"
import { Config, Effect, Layer, Option, Redacted, Schema } from "effect"
import { afterAll, beforeAll, beforeEach, describe, expect } from "vitest"
import * as CursorCodec from "../src/CursorCodec.js"
import { DynamoClient, type DynamoClientService } from "../src/DynamoClient.js"
import * as Entity from "../src/Entity.js"
import * as Cursor from "../src/internal/Cursor.js"
import * as Table from "../src/Table.js"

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

const schema = DynamoSchema.make({ name: "cursorcodec", version: 1 })
const tableName = `cursor-codec-test-${Date.now()}`

class Device extends Schema.Class<Device>("Device")({
  accountId: Schema.String,
  deviceId: Schema.String,
  fleet: Schema.String,
  seenAt: Schema.String,
}) {}

const Devices = Entity.make({
  model: Device,
  entityType: "Device",
  primaryKey: {
    pk: { field: "pk", composite: ["deviceId"] },
    sk: { field: "sk", composite: [] },
  },
  indexes: {
    byAccount: {
      name: "gsi1",
      pk: { field: "gsi1pk", composite: ["accountId"] },
      sk: { field: "gsi1sk", composite: ["seenAt"] },
    },
  },
})

const MainTable = Table.make({ schema, entities: { Devices } })

const log = { requests: 0 }

const countingClient = (client: DynamoClientService): DynamoClientService => ({
  ...client,
  query: (input) => {
    log.requests++
    return client.query(input)
  },
})

const ClientLayer = Layer.effect(
  DynamoClient,
  Effect.map(DynamoClient, (client) => countingClient(client)),
).pipe(
  Layer.provide(
    DynamoClient.layer({
      region: "us-east-1",
      endpoint: ENDPOINT,
      credentials: { accessKeyId: "local", secretAccessKey: "local" },
    }),
  ),
)

const SealedLayer = CursorCodec.layerSealed({
  keys: [{ id: "k1", key: Redacted.make(new Uint8Array(32).fill(9)) }],
})

const provide = Effect.provide(
  Layer.mergeAll(ClientLayer, MainTable.layer({ name: tableName }), SealedLayer),
)

const gateway = DynamoClient.make({ entities: { Devices }, tables: { MainTable } })

type Db = Effect.Success<typeof gateway>

/** The cursor problem of a terminal's failure, as an application reads it. */
const problemOf = (error: { readonly _tag: string }): string | undefined =>
  error instanceof ValidationError ? error.cursorProblem : undefined

/** Account a1: hour-stamped devices, fleets alternating f1 (own) and f2 (another fleet). */
const DEVICES = Array.from({ length: 12 }, (_, i) => ({
  accountId: "a1",
  deviceId: `d${String(i).padStart(2, "0")}`,
  fleet: i < 6 ? "f2" : "f1",
  seenAt: `2026-12-10T${String(i).padStart(2, "0")}:00:00Z`,
}))

const F1 = DEVICES.filter((d) => d.fleet === "f1").map((d) => d.deviceId)

describeConnected("cursor codecs (DynamoDB Local)", () => {
  beforeAll(async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* gateway
        yield* db.tables.MainTable.create()
        for (const device of DEVICES) yield* db.entities.Devices.put(device)
      }).pipe(provide, Effect.scoped),
    )
  }, 60000)

  afterAll(async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* DynamoClient
        yield* client.deleteTable({ TableName: tableName })
      }).pipe(
        provide,
        Effect.scoped,
        Effect.catchTag("ResourceNotFoundError", () => Effect.void),
      ),
    )
  }, 15000)

  beforeEach(() => {
    log.requests = 0
  })

  /** One fleet's page: own fleet only, at most `pageSize` rows examined, one request. */
  const fleetPage = (db: Db, cursor?: string) => {
    const query = db.entities.Devices.byAccount({ accountId: "a1" })
      .cursorScope("fleet-f1")
      .filter({ fleet: "f1" })
      .pageSize(4)
      .maxPages(1)
    return (cursor === undefined ? query : query.startFrom(cursor)).fetch()
  }

  it.effect(
    "a sealed cursor pages a filtered maxPages query to the end, empty pages included",
    () =>
      Effect.gen(function* () {
        const db = yield* gateway
        const seen: Array<string> = []
        const pages: Array<number> = []
        let cursor: string | undefined
        for (let i = 0; i < 10; i++) {
          const page = yield* fleetPage(db, cursor)
          pages.push(page.items.length)
          seen.push(...page.items.map((d) => d.deviceId))
          if (Option.isNone(page.cursor)) break
          cursor = page.cursor.value
          expect(cursor?.startsWith("s1.k1.")).toBe(true)
          // Opaque: the sealed bytes don't show the key text the position holds.
          const sealedBytes = Cursor.fromBase64(cursor!.slice("s1.k1.".length), true)
          expect(new TextDecoder("latin1").decode(sealedBytes)).not.toContain("$cursorcodec#v1#")
        }
        expect(seen).toEqual(F1)
        // The first page examined only another fleet's devices: empty, yet it handed back a cursor.
        expect(pages[0]).toBe(0)
      }).pipe(provide),
  )

  it.effect("a cursor resumes under another filter with the same key condition and scope", () =>
    Effect.gen(function* () {
      const db = yield* gateway
      const first = yield* fleetPage(db)
      const next = yield* db.entities.Devices.byAccount({ accountId: "a1" })
        .cursorScope("fleet-f1")
        .filter({ fleet: "f2" })
        .startFrom(Option.getOrThrow(first.cursor))
        .fetch()
      expect(next.items.map((d) => d.deviceId)).toEqual(["d04", "d05"])
    }).pipe(provide),
  )

  it.effect("a changed cursor is refused as forged, with no request sent", () =>
    Effect.gen(function* () {
      const db = yield* gateway
      const first = yield* fleetPage(db)
      const text = Option.getOrThrow(first.cursor)
      const changed = text.slice(0, -2) + (text.endsWith("AA") ? "BB" : "AA")
      log.requests = 0
      const error = yield* Effect.flip(fleetPage(db, changed))
      expect(problemOf(error)).toBe("forged")
      expect(log.requests).toBe(0)
    }).pipe(provide),
  )

  it.effect(
    "another account's or another scope's query refuses the cursor, with no request sent",
    () =>
      Effect.gen(function* () {
        const db = yield* gateway
        const first = yield* fleetPage(db)
        const cursor = Option.getOrThrow(first.cursor)
        log.requests = 0
        const otherAccount = yield* Effect.flip(
          db.entities.Devices.byAccount({ accountId: "a2" })
            .cursorScope("fleet-f1")
            .startFrom(cursor)
            .fetch(),
        )
        expect(problemOf(otherAccount)).toBe("otherQuery")
        const otherScope = yield* Effect.flip(
          db.entities.Devices.byAccount({ accountId: "a1" })
            .cursorScope("fleet-f2")
            .startFrom(cursor)
            .fetch(),
        )
        expect(problemOf(otherScope)).toBe("otherScope")
        expect(log.requests).toBe(0)
      }).pipe(provide),
  )

  it.effect(
    "a clock-relative range: a recomputed bound is refused; the bound carried in the context pages on",
    () =>
      Effect.gen(function* () {
        const db = yield* gateway
        const since = (bound: string) =>
          db.entities.Devices.byAccount({ accountId: "a1" })
            .where((t, { gte }) => gte(t.seenAt, bound))
            .pageSize(3)
            .maxPages(1)
        // First page: the bound computed once, and carried in the cursor.
        const firstBound = "2026-12-10T03:00:00Z"
        const first = yield* since(firstBound).cursorContext(firstBound).fetch()
        const cursor = Option.getOrThrow(first.cursor)

        // Recomputing "now minus 24 hours" moves the bound: another query, refused cleanly.
        const moved = yield* Effect.flip(since("2026-12-10T05:00:00Z").startFrom(cursor).fetch())
        expect(problemOf(moved)).toBe("otherQuery")

        // Reading the first bound back keeps every later page on the same range.
        const carried = Option.getOrThrow(yield* CursorCodec.contextOf(cursor))
        expect(carried).toBe(firstBound)
        const second = yield* since(carried).cursorContext(carried).startFrom(cursor).fetch()
        expect([...first.items, ...second.items].map((d) => d.deviceId)).toEqual([
          "d03",
          "d04",
          "d05",
          "d06",
          "d07",
          "d08",
        ])
      }).pipe(provide),
  )
})
