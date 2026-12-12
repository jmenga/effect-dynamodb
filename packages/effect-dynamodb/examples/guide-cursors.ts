/**
 * Cursors Guide Example — effect-dynamodb
 *
 * Demonstrates page cursors handed to a client:
 *   - Why a plain cursor discloses a row a filter hid
 *   - The sealed codec: opaque, tamper-evident cursors bound to their query
 *   - Scoping cursors to a tenant, per request
 *   - A refused cursor, before anything is sent
 *   - A clock-relative range, its first bound carried in the cursor's context
 *
 * Prerequisites:
 *   docker run -p 8000:8000 amazon/dynamodb-local
 *
 * Run:
 *   npx tsx examples/guide-cursors.ts
 */

import { Config, Console, Effect, Layer, Option, Redacted, Schema } from "effect"

// Import from source (use "effect-dynamodb" when published)
import * as DynamoSchema from "@effect-dynamodb/schema/DynamoSchema.js"
import * as CursorCodec from "../src/CursorCodec.js"
import { DynamoClient } from "../src/DynamoClient.js"
import * as Entity from "../src/Entity.js"
import type * as Query from "../src/Query.js"
import * as Table from "../src/Table.js"

// =============================================================================
// 1. Domain — devices of an account, in fleets
// =============================================================================

class Device extends Schema.Class<Device>("Device")({
  accountId: Schema.String,
  deviceId: Schema.String,
  fleet: Schema.String,
  seenAt: Schema.String,
}) {}

const AppSchema = DynamoSchema.make({ name: "cursors-demo", version: 1 })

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

const MainTable = Table.make({ schema: AppSchema, entities: { Devices } })

// =============================================================================
// 2. Layers
// =============================================================================

const tableName = "cursors-demo"

const ClientLayer = DynamoClient.layerConfig({
  region: Config.succeed("us-east-1"),
  endpoint: Config.String("DYNAMODB_ENDPOINT").pipe(Config.withDefault("http://localhost:8000")),
  credentials: Config.succeed({ accessKeyId: "local", secretAccessKey: "local" }),
})

// #region sealed-layer
// Cursors sealed with AES-256-GCM. The first key seals new cursors; every key
// listed opens the cursors it sealed. Keep the key in your secret store: here
// it is read from CURSOR_KEY (32 bytes, base64), with a fixed demo fallback.
const SealedCursors = CursorCodec.layerSealed(
  Config.all({
    key: Config.Redacted("CURSOR_KEY").pipe(
      Config.withDefault(Redacted.make("AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=")),
    ),
  }).pipe(Config.map(({ key }) => ({ keys: [{ id: "2026-12", key }] as const }))),
)
// #endregion

const AppLayer = Layer.mergeAll(ClientLayer, MainTable.layer({ name: tableName }))

const assertEq = <T>(actual: T, expected: T, label: string): void => {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a !== e) throw new Error(`Assertion failed [${label}]: expected ${e}, got ${a}`)
}

/** Account a-1: the first six devices are fleet f-2's, the last six fleet f-1's. */
const devices = Array.from({ length: 12 }, (_, i) => ({
  accountId: "a-1",
  deviceId: `d-${String(i).padStart(2, "0")}`,
  fleet: i < 6 ? "f-2" : "f-1",
  seenAt: `2026-12-10T${String(i).padStart(2, "0")}:00:00Z`,
}))

// =============================================================================
// 3. Program
// =============================================================================

const program = Effect.gen(function* () {
  const client = yield* DynamoClient
  const db = yield* DynamoClient.make({ entities: { Devices }, tables: { MainTable } })
  yield* db.tables.MainTable.create()
  for (const device of devices) yield* db.entities.Devices.put(device)

  // ---------- The disclosure ----------
  // #region disclosure
  // One fleet's page: at most 4 rows examined, one request.
  const plainPage = yield* db.entities.Devices.byAccount({ accountId: "a-1" })
    .filter({ fleet: "f-1" })
    .pageSize(4)
    .maxPages(1)
    .fetch()

  // plainPage.items  → []   (the 4 rows examined were all fleet f-2's)
  // plainPage.cursor → Some("eyJzayI6eyJTIjoiJGN1cnNvcnMtZGVtbyN2MSNkZXZpY2Ui...")
  // atob(cursor)     → {..., "pk":{"S":"$cursors-demo#v1#device#d-03"}, ...}: a device of fleet f-2,
  //                    which this caller was never given
  // #endregion
  assertEq(plainPage.items.length, 0, "the plain page returned nothing")
  const disclosed = atob(Option.getOrThrow(plainPage.cursor))
  assertEq(disclosed.includes("d-03"), true, "the plain cursor names a filtered-out row")
  yield* Console.log(`plain cursor discloses: ${disclosed.slice(0, 60)}...`)

  yield* Effect.gen(function* () {
    // A client bound under the sealed layer keeps it.
    const sealedDb = yield* DynamoClient.make({ entities: { Devices }, tables: { MainTable } })

    // ---------- Sealed, scoped cursors ----------
    // #region sealed-page
    const fleetPage = (cursor?: string) => {
      const query = sealedDb.entities.Devices.byAccount({ accountId: "a-1" })
        .filter({ fleet: "f-1" })
        .pageSize(4)
        .maxPages(1)
      return (cursor === undefined ? query : query.startFrom(cursor)).fetch()
    }

    // Set the scope once per request (here, the caller's fleet): every cursor
    // made or read inside is bound to it.
    const first = yield* fleetPage().pipe(CursorCodec.withScope("fleet:f-1"))
    // first.items  → []          (still an empty page: nothing else changed)
    // first.cursor → Some("s1.2026-12.Xq3…")   (opaque: nothing in it is readable)
    // #endregion
    assertEq(first.items.length, 0, "the sealed page is empty too")
    const cursor = Option.getOrThrow(first.cursor)
    assertEq(cursor.startsWith("s1.2026-12."), true, "sealed cursor")

    // ---------- Paging on ----------
    const seen: Array<string> = []
    let next: string | undefined = cursor
    while (next !== undefined) {
      const page: Query.Page<Device> = yield* fleetPage(next).pipe(
        CursorCodec.withScope("fleet:f-1"),
      )
      seen.push(...page.items.map((device) => device.deviceId))
      next = Option.getOrUndefined(page.cursor)
    }
    assertEq(seen, ["d-06", "d-07", "d-08", "d-09", "d-10", "d-11"], "fleet f-1, every page")

    // ---------- A refused cursor ----------
    // #region refused
    const refused = yield* fleetPage(cursor).pipe(
      CursorCodec.withScope("fleet:f-2"),
      Effect.flip,
    )
    // refused._tag          → "ValidationError"
    // refused.cursorProblem → "otherScope"   (log it; tell the client only "invalid cursor")
    // Nothing was sent to DynamoDB.
    // #endregion
    assertEq(refused._tag, "ValidationError", "refused")
    assertEq((refused as { cursorProblem?: string }).cursorProblem, "otherScope", "otherScope")

    // ---------- A clock-relative range ----------
    // #region clock-relative
    const lastDay = (since: string) =>
      sealedDb.entities.Devices.byAccount({ accountId: "a-1" })
        .where((t, { gte }) => gte(t.seenAt, since))
        .cursorContext(since)
        .pageSize(3)
        .maxPages(1)

    // First page: compute the bound once (in production, now minus 24 hours).
    const firstDay = yield* lastDay("2026-12-10T03:00:00Z").fetch()
    const dayCursor = Option.getOrThrow(firstDay.cursor)

    // Later pages: read the first page's bound back from the cursor, rather
    // than recomputing it, so every page reads the same range.
    const since = Option.getOrThrow(yield* CursorCodec.contextOf(dayCursor))
    const secondDay = yield* lastDay(since).startFrom(dayCursor).fetch()
    // since              → "2026-12-10T03:00:00Z"
    // secondDay.items    → d-06, d-07, d-08
    // #endregion
    assertEq(since, "2026-12-10T03:00:00Z", "the first bound travels in the cursor")
    assertEq(
      [...firstDay.items, ...secondDay.items].map((device) => device.deviceId),
      ["d-03", "d-04", "d-05", "d-06", "d-07", "d-08"],
      "two pages of one range",
    )
    yield* Console.log(`sealed pages read: ${seen.length} devices of fleet f-1`)
  }).pipe(Effect.provide(SealedCursors))

  yield* client.deleteTable({ TableName: tableName })
})

Effect.runPromise(program.pipe(Effect.provide(AppLayer))).then(() => console.log("\nDone."))
