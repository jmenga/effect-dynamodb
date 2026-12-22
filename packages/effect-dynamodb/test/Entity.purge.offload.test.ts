/**
 * `Entity.purge` of an offloading entity (#179, design §11.6): the item's
 * versions are deleted only after every DynamoDB delete succeeded, from a
 * bracketed re-read of the family; a partial purge leaves the store
 * untouched; a write racing the purge (a `create`, a time-series `append`)
 * keeps its new versions; young unnamed versions are left for the sweep; a
 * family whose live row never settles is left to the sweep whole; a store
 * without `list` deletes only what the purged rows named. Foreign versions
 * survive. Each attempt reports or refuses them before its first delete.
 */

import { describe, expect, it } from "@effect/vitest"
import * as DynamoModel from "@effect-dynamodb/schema/DynamoModel.js"
import * as DynamoSchema from "@effect-dynamodb/schema/DynamoSchema.js"
import { BlobStoreError, DynamoError, ValidationError } from "@effect-dynamodb/schema/Errors.js"
import type { BlobRef } from "@effect-dynamodb/schema/internal/BlobPointer.js"
import { crc64nvme } from "@effect-dynamodb/schema/internal/Crc64Nvme.js"
import { Effect, Layer, Logger, Random, References, Schema } from "effect"
import { TestClock } from "effect/testing"
import { beforeEach } from "vitest"
import { BlobStore, type BlobStoreService } from "../src/BlobStore.js"
import { DynamoClient, type DynamoClientService } from "../src/DynamoClient.js"
import * as Entity from "../src/Entity.js"
import { ForeignVersionsFound } from "../src/index.js"
import { familyPrefix } from "../src/internal/BlobKeys.js"
import { pointerOf } from "../src/internal/GcSupport.js"
import type { MemoryBlobStore } from "../src/internal/MemoryBlobStore.js"
import * as Table from "../src/Table.js"
import {
  calls,
  hooks,
  InMemoryClient,
  type Item,
  keyOf,
  resetCalls,
  resetStore,
  store as rows,
} from "./helpers/InMemoryTables.js"
import { makeRecordingTable } from "./helpers/RecordingTable.js"

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const AppSchema = DynamoSchema.make({ name: "purge", version: 1, escapeKeys: true })
const MAIN = "main"
const SOURCE = "source"

const Text = Schema.Struct({ text: Schema.String })
const text = (jsonBytes: number, fill = "x") => ({ text: fill.repeat(jsonBytes - 11) })
const bytes = (n: number, fill = 7) => new Uint8Array(n).fill(fill)
const overflow = DynamoModel.Packed({ format: "json", external: { threshold: 16 } })

class Doc extends Schema.Class<Doc>("Doc")({
  docId: Schema.String,
  title: Schema.String,
  body: Schema.optional(Text),
}) {}
const docKey = {
  pk: { field: "pk", composite: ["docId"] },
  sk: { field: "sk", composite: [] },
} as const

/** Retain and soft delete: the item's versions are shared across its rows. */
const Kept = Entity.make({
  model: DynamoModel.configure(Doc, { body: { storedAs: overflow } }),
  entityType: "Kept",
  primaryKey: docKey,
  versioned: { retain: true },
  softDelete: true,
})

const Reserved = Entity.make({
  model: DynamoModel.configure(
    Schema.Struct({ ...Doc.fields, scan: Schema.optional(Schema.Uint8Array) }),
    { body: { field: "payload", storedAs: overflow }, scan: { storedAs: DynamoModel.External() } },
  ),
  entityType: "Reserved",
  primaryKey: docKey,
  unique: { title: ["title"] },
  versioned: { retain: true },
  softDelete: { preserveUnique: true },
})

const Plain = Entity.make({ model: Doc, entityType: "Plain", primaryKey: docKey })

class Reading extends Schema.Class<Reading>("Reading")({
  sensorId: Schema.String,
  at: Schema.Number,
  raw: Schema.optional(Schema.Uint8Array),
}) {}
const Readings = Entity.make({
  model: DynamoModel.configure(Reading, { raw: { storedAs: DynamoModel.External() } }),
  entityType: "Reading",
  primaryKey: {
    pk: { field: "pk", composite: ["sensorId"] },
    sk: { field: "sk", composite: [] },
  },
  timeSeries: {
    orderBy: "at",
    appendInput: Schema.Struct({
      sensorId: Schema.String,
      at: Schema.Number,
      raw: Schema.optional(Schema.Uint8Array),
    }),
  },
})

const entities = { Kept, Readings, Reserved, Plain }
const MainTable = Table.make({ schema: AppSchema, entities })

/** What runs right after a `BatchWriteItem` lands; whether the next one fails. */
const afterBatch: Array<Effect.Effect<void>> = []
const batchScript = { failAt: 0, seen: 0 }

const HookedClient = Layer.effect(
  DynamoClient,
  Effect.map(
    Effect.service(DynamoClient),
    (inner): DynamoClientService => ({
      ...inner,
      batchWriteItem: (input) =>
        Effect.suspend(() => {
          batchScript.seen++
          if (batchScript.failAt === batchScript.seen) {
            return Effect.fail(
              new DynamoError({ operation: "BatchWriteItem", cause: new Error("unavailable") }),
            )
          }
          return Effect.tap(inner.batchWriteItem(input), () =>
            Effect.forEach(afterBatch.splice(0), (effect) => effect, { discard: true }),
          )
        }),
    }),
  ),
).pipe(Layer.provide(InMemoryClient))

let blobs: MemoryBlobStore = BlobStore.memory()
/** How many rows were left when the store was first asked to delete. */
let rowsAtFirstDelete: number | undefined

const freshStore = () =>
  BlobStore.memory({
    failures: (call) => {
      if (call.action === "delete" && rowsAtFirstDelete === undefined) rowsAtFirstDelete = rows.size
      return undefined
    },
  })

const warnings: Array<{
  readonly message: string
  readonly annotations: Readonly<Record<string, unknown>>
  readonly batches: number
  readonly transactions: number
}> = []
const logger = Logger.make((options) => {
  if (options.logLevel !== "Warn") return
  const message = Array.isArray(options.message) ? options.message[0] : options.message
  warnings.push({
    message: String(message),
    annotations: options.fiber.getRef(References.CurrentLogAnnotations),
    batches: batchScript.seen,
    transactions: calls.transactWriteItems,
  })
})
const layers = (store: BlobStoreService) =>
  Layer.mergeAll(
    HookedClient,
    MainTable.layer({ name: MAIN }),
    BlobStore.layer(store),
    Logger.layer([logger]),
  )
const withStore = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.suspend(() => effect.pipe(Effect.provide(layers(blobs), { local: true })))

beforeEach(() => {
  resetStore()
  afterBatch.length = 0
  batchScript.failAt = 0
  batchScript.seen = 0
  warnings.length = 0
  rowsAtFirstDelete = undefined
  blobs = freshStore()
})

const client = DynamoClient.make({ entities, tables: { MainTable } })
const source = client.pipe(Effect.provide(MainTable.layer({ name: SOURCE }), { local: true }))
const rowsIn = (table: string) =>
  [...rows].filter(([key]) => key.startsWith(`${table}|`)).map(([, row]) => row)

/** Import the rows unchanged, including any snapshots, tombstones and sentinels. */
const copyRows = () => {
  for (const row of rowsIn(SOURCE)) rows.set(keyOf(MAIN, row), structuredClone(row))
}

const exists = (ref: BlobRef) =>
  blobs.inspect().versions.some((v) => v.ref.key === ref.key && v.ref.version === ref.version)
const refsOf = (entityType: string, attribute: string): Array<BlobRef> => {
  const out: Array<BlobRef> = []
  for (const row of rows.values()) {
    if (row.__edd_e__?.S !== entityType) continue
    const pointer = pointerOf(row[attribute])
    if (pointer !== undefined) out.push(pointer.ref)
  }
  return out
}
const liveRow = (entityType: string): Item =>
  [...rows.values()].find(
    (row) => row.__edd_e__?.S === entityType && !/#(v|deleted|e)#/.test(row.sk!.S!),
  )!

/** Upload a stray version into a family, as a write whose DynamoDB request never landed. */
const stray = (prefix: string, content: string) =>
  Effect.gen(function* () {
    const body = new TextEncoder().encode(content)
    return (yield* blobs.put({
      key: `${prefix}${"0".repeat(32)}`,
      body,
      contentLength: body.length,
      checksum: Effect.succeed({ algorithm: "crc64nvme", value: crc64nvme(body) }),
      contentType: "application/json",
      metadata: { "edd-v": "1" },
    })).ref
  })

/** A Kept item with three versions, held by its live row, snapshots and a tombstone. */
const seedKept = Effect.gen(function* () {
  const db = yield* client
  yield* db.entities.Kept.put({ docId: "k-1", title: "t", body: text(100, "a") })
  yield* db.entities.Kept.update({ docId: "k-1" }).set({ body: text(100, "b") })
  yield* db.entities.Kept.update({ docId: "k-1" }).set({ body: text(100, "c") })
  const live = liveRow("Kept")
  const prefix = familyPrefix("", {
    table: MAIN,
    pk: live.pk as { S: string },
    familySk: live.sk as { S: string },
  })
  yield* db.entities.Kept.delete({ docId: "k-1" })
  return { db, prefix }
})

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("Entity.purge — offloaded versions", () => {
  it.effect("deletes the item's versions only after every row delete succeeded", () =>
    withStore(
      Effect.gen(function* () {
        const { db } = yield* seedKept
        const named = refsOf("Kept", "body")
        expect(new Set(named.map((r) => r.version)).size).toBe(3)
        yield* db.entities.Kept.purge({ docId: "k-1" })
        expect(rows.size).toBe(0)
        expect(rowsAtFirstDelete).toBe(0)
        expect(blobs.inspect().versions).toHaveLength(0)
        expect(blobs.inspect().calls.delete).toBe(1)
      }),
    ),
  )

  it.effect("a partial purge leaves the store untouched", () =>
    withStore(
      Effect.gen(function* () {
        const db = yield* client
        yield* db.entities.Kept.put({ docId: "k-1", title: "t", body: text(100) })
        // 26 snapshots and the live row: two batches, the second fails.
        for (let i = 0; i < 26; i++) {
          yield* db.entities.Kept.update({ docId: "k-1" }).set({ title: `t${i}` })
        }
        const versions = blobs.inspect().versions.length
        batchScript.failAt = 2
        const error = yield* Effect.flip(db.entities.Kept.purge({ docId: "k-1" }))
        expect(error).toBeInstanceOf(DynamoError)
        expect(rows.size).toBe(2)
        expect(blobs.inspect().versions).toHaveLength(versions)
        expect(blobs.inspect().calls.delete).toBe(0)
      }),
    ),
  )

  it.effect("a create racing the purge keeps its version; young strays are left", () =>
    withStore(
      Effect.gen(function* () {
        const { db, prefix } = yield* seedKept
        const named = refsOf("Kept", "body")
        const young = yield* stray(prefix, '{"text":"young"}')
        // A writer re-creates the item between the row deletes and the store step.
        afterBatch.push(
          Effect.orDie(
            db.entities.Kept.put({ docId: "k-1", title: "again", body: text(100, "z") }).asEffect(),
          ),
        )
        yield* db.entities.Kept.purge({ docId: "k-1" })
        // The re-created live row and its first snapshot hold one new version.
        const recreated = refsOf("Kept", "body")
        expect(new Set(recreated.map((ref) => ref.version)).size).toBe(1)
        expect(exists(recreated[0]!)).toBe(true)
        for (const ref of named) expect(exists(ref)).toBe(false)
        // Unnamed and too young to be settled: left for the sweep.
        expect(exists(young)).toBe(true)
      }),
    ),
  )

  it.effect("old unnamed versions are deleted; a time-series append racing it is kept", () =>
    withStore(
      Effect.gen(function* () {
        const db = yield* client
        yield* db.entities.Readings.append({ sensorId: "r-1", at: 1, raw: bytes(4, 1) })
        yield* db.entities.Readings.append({ sensorId: "r-1", at: 2, raw: bytes(4, 2) })
        const named = refsOf("Reading", "raw")
        const prefix = familyPrefix("", {
          table: MAIN,
          pk: liveRow("Reading").pk as { S: string },
          familySk: liveRow("Reading").sk as { S: string },
        })
        const old = yield* stray(prefix, '{"text":"old"}')
        yield* TestClock.adjust("2 hours")
        // An append lands once the current item is gone (its CAS passes); by
        // the store step its version is old enough to be settled, so only the
        // re-read of the family keeps it.
        afterBatch.push(
          Effect.orDie(
            Effect.asVoid(
              db.entities.Readings.append({ sensorId: "r-1", at: 3, raw: bytes(4, 3) }).asEffect(),
            ),
          ).pipe(Effect.andThen(TestClock.adjust("2 hours"))),
        )
        yield* db.entities.Readings.purge({ sensorId: "r-1" })
        for (const ref of named) expect(exists(ref)).toBe(false)
        expect(exists(old)).toBe(false)
        const appended = refsOf("Reading", "raw")
        expect(appended).toHaveLength(2)
        expect(exists(appended[0]!)).toBe(true)
      }),
    ),
  )

  it.effect("a writer churning the live row leaves every version to the sweep, logged", () => {
    return withStore(
      Effect.gen(function* () {
        const { db } = yield* seedKept
        const named = refsOf("Kept", "body")
        // A writer re-creates the item once its rows are gone, then changes
        // the live row after every read of it: the re-read never settles.
        let n = 0
        const churn = () => {
          const row = liveRow("Kept")
          rows.set(keyOf(MAIN, row), { ...row, title: { S: `t${n++}` } })
          hooks.afterGet.push(churn)
        }
        afterBatch.push(
          Effect.orDie(
            db.entities.Kept.put({ docId: "k-1", title: "again", body: text(100, "z") }).asEffect(),
          ),
          Effect.sync(() => hooks.afterGet.push(churn)),
        )
        yield* db.entities.Kept.purge({ docId: "k-1" })
        hooks.afterGet = []
        expect(n).toBe(6)
        for (const ref of named) expect(exists(ref)).toBe(true)
        for (const ref of refsOf("Kept", "body")) expect(exists(ref)).toBe(true)
        expect(blobs.inspect().calls.delete).toBe(0)
        expect(blobs.inspect().calls.list).toBe(0)
        expect(warnings).toHaveLength(1)
        expect(warnings[0]!.message).toContain("left its offloaded versions to the sweep")
        expect(warnings[0]!.annotations).toMatchObject({ table: MAIN })
      }),
    )
  })

  it.effect("a store without list deletes only the versions the purged rows named", () =>
    Effect.gen(function* () {
      const db = yield* client
      yield* db.entities.Kept.put({ docId: "k-1", title: "t", body: text(100) })
      const named = refsOf("Kept", "body")
      const prefix = familyPrefix("", {
        table: MAIN,
        pk: liveRow("Kept").pk as { S: string },
        familySk: liveRow("Kept").sk as { S: string },
      })
      const old = yield* stray(prefix, '{"text":"old"}')
      yield* TestClock.adjust("2 hours")
      yield* db.entities.Kept.purge({ docId: "k-1" })
      for (const ref of named) expect(exists(ref)).toBe(false)
      expect(exists(old)).toBe(true)
    }).pipe(
      Effect.provide(
        Layer.suspend(() => {
          const { list: _, ...withoutList } = blobs
          return layers(withoutList as BlobStoreService)
        }),
      ),
    ),
  )

  it.effect("without a store, an offloading entity's purge deletes nothing", () =>
    Effect.gen(function* () {
      yield* Kept.put({ docId: "k-1", title: "t" }).asEffect()
      const before = rows.size
      const error = yield* Effect.flip(Kept.purge({ docId: "k-1" }).asEffect())
      expect(error).toBeInstanceOf(BlobStoreError)
      expect((error as BlobStoreError).reason).toBe("NotProvided")
      expect(rows.size).toBe(before)
    }).pipe(Effect.provide(Layer.mergeAll(HookedClient, MainTable.layer({ name: MAIN })))),
  )
})

describe("Entity.purge — foreign versions", () => {
  const key = { docId: "copy" }
  const doc = { ...key, title: "t", body: text(100) }
  const copied = Effect.gen(function* () {
    const original = yield* source
    yield* original.entities.Kept.put(doc)
    const live = liveRow("Kept")
    const ref = pointerOf(live.body)!.ref
    copyRows()
    resetCalls()
    return { live, ref, original, db: yield* client }
  })

  it.effect(
    "purge(key) logs the refs before the first batch, returns undefined and keeps the objects",
    () =>
      withStore(
        Effect.gen(function* () {
          const { live, ref, original, db } = yield* copied
          expect(yield* db.entities.Kept.purge(key)).toBeUndefined()
          expect(warnings).toEqual([
            {
              message: expect.stringMatching(/Kept.*foreign/),
              annotations: expect.objectContaining({
                table: MAIN,
                pk: live.pk!.S,
                sk: live.sk!.S,
                refs: [ref],
              }),
              batches: 0,
              transactions: 0,
            },
          ])
          expect(rowsIn(MAIN)).toHaveLength(0)
          expect(exists(ref)).toBe(true)
          expect((yield* original.entities.Kept.get(key)).body).toEqual(doc.body)

          // Explicit undefined from an untyped caller is the key-only form too.
          copyRows()
          expect(yield* Kept.purge(key, undefined as never)).toBeUndefined()
          expect(warnings).toHaveLength(2)
          expect(warnings[1]!.annotations.refs).toEqual([ref])
        }),
      ),
  )

  it.effect("an empty options object reports the live row and snapshot's shared ref once", () =>
    withStore(
      Effect.gen(function* () {
        const { ref } = yield* copied
        expect(rowsIn(MAIN).map((row) => pointerOf(row.body)!.ref)).toEqual([ref, ref])
        expect(yield* Kept.purge(key, {})).toEqual({ foreign: [ref] })
        expect(warnings.map((line) => line.annotations.refs)).toEqual([[ref]])
        expect(exists(ref)).toBe(true)
        expect(rowsIn(MAIN)).toHaveLength(0)
      }),
    ),
  )

  it.effect("a store without list deletes only the own ref and keeps the source version", () =>
    withStore(
      Effect.gen(function* () {
        const { ref, db } = yield* copied
        yield* db.entities.Kept.update(key).set({ body: text(100, "y") })
        expect(blobs.inspect().versions).toHaveLength(2)
        const { list: _, ...withoutList } = blobs
        const report = yield* Kept.purge(key, {})
          .asEffect()
          .pipe(Effect.provideService(BlobStore, withoutList))
        expect(report.foreign).toEqual([ref])
        expect(blobs.inspect().calls.list).toBe(0)
        expect(blobs.inspect().versions.map((v) => v.ref)).toEqual([ref])
      }),
    ),
  )

  it.effect("a copied scan and a new body on one item: only the new version is deleted", () =>
    withStore(
      Effect.gen(function* () {
        const original = yield* source
        const db = yield* client
        yield* original.entities.Reserved.put({ ...key, title: "t", scan: bytes(8) })
        const foreign = pointerOf(liveRow("Reserved").scan)!.ref
        copyRows()
        yield* db.entities.Reserved.update(key).set({ body: doc.body })
        const live = rowsIn(MAIN).find((row) => row.payload && !row.sk!.S!.includes("#v#"))!
        expect(pointerOf(live.scan)!.ref).toEqual(foreign)
        const own = pointerOf(live.payload)!.ref
        resetCalls()
        const report = yield* db.entities.Reserved.purge(key, { onForeign: "report" })
        expect(report).toEqual({ foreign: [foreign] })
        expect(warnings).toMatchObject([
          { transactions: 0, batches: 0, annotations: { refs: [foreign] } },
        ])
        expect(rowsIn(MAIN)).toHaveLength(0)
        expect(exists(foreign)).toBe(true)
        expect(exists(own)).toBe(false)
      }),
    ),
  )

  it.effect(
    "fail lists all versions on a deleted item and leaves every row and object until report",
    () =>
      withStore(
        Effect.gen(function* () {
          const original = yield* source
          yield* original.entities.Kept.put(doc)
          yield* original.entities.Kept.update(key).set({ body: text(100, "y") })
          yield* original.entities.Kept.delete(key)
          const refs = blobs.inspect().versions.map((v) => v.ref)
          expect(refs).toHaveLength(2)
          expect(refs[0]!.key).toBe(refs[1]!.key)
          copyRows()
          const before = structuredClone(rowsIn(MAIN))
          const storeBefore = blobs.inspect()
          resetCalls()
          const error = yield* Kept.purge(key, { onForeign: "fail" }).asEffect().pipe(Effect.flip)
          expect(error).toBeInstanceOf(ValidationError)
          const cause = (error as ValidationError).cause
          expect(cause).toBeInstanceOf(ForeignVersionsFound)
          expect(cause).toMatchObject({
            _tag: "ForeignVersionsFound",
            entityType: "Kept",
            refs: expect.arrayContaining(refs),
            message: expect.stringMatching(
              /^\[EDD-9200\].*2 foreign.*Nothing was deleted.*Delete or record.*onForeign: "report"/,
            ),
          })
          expect(cause).toHaveProperty("refs.length", 2)
          expect(calls.query).toBe(1)
          expect(batchScript.seen).toBe(0)
          expect(rowsIn(MAIN)).toEqual(before)
          expect(blobs.inspect()).toEqual(storeBefore)
          expect(warnings).toEqual([])

          const report = yield* Kept.purge(key, { onForeign: "report" })
          expect(report.foreign).toEqual(expect.arrayContaining(refs))
          expect(report.foreign).toHaveLength(2)
          expect(rowsIn(MAIN)).toHaveLength(0)
          expect(refs.every(exists)).toBe(true)
        }),
      ),
  )

  it.effect(
    "fail on a unique item precedes its transaction and keeps its sentinel and own versions",
    () =>
      withStore(
        Effect.gen(function* () {
          const original = yield* source
          const db = yield* client
          yield* original.entities.Reserved.put({ ...doc, scan: bytes(8) })
          const refs = blobs.inspect().versions.map((v) => v.ref)
          expect(refs).toHaveLength(2)
          copyRows()
          // Now the source body is named only in history.
          yield* db.entities.Reserved.update(key).set({ body: text(100, "y") })
          const before = structuredClone(rowsIn(MAIN))
          expect(before.some((row) => row._entity_pk !== undefined)).toBe(true)
          const storeBefore = blobs.inspect()
          resetCalls()
          const error = yield* db.entities.Reserved.purge(key, { onForeign: "fail" }).pipe(
            Effect.flip,
          )
          expect(error).toMatchObject({
            _tag: "ValidationError",
            cause: {
              _tag: "ForeignVersionsFound",
              entityType: "Reserved",
              refs: expect.arrayContaining(refs),
            },
          })
          expect(error).toHaveProperty("cause.refs.length", 2)
          expect(calls).toMatchObject({
            getItem: 1,
            query: 1,
            transactWriteItems: 0,
            deleteItem: 0,
          })
          expect(batchScript.seen).toBe(0)
          expect(rowsIn(MAIN)).toEqual(before)
          expect(blobs.inspect()).toEqual(storeBefore)
          expect(warnings).toEqual([])

          const report = yield* db.entities.Reserved.purge(key, { onForeign: "report" })
          expect(report.foreign).toEqual(expect.arrayContaining(refs))
          expect(report.foreign).toHaveLength(2)
          expect(warnings).toMatchObject([
            { transactions: 0, annotations: { refs: report.foreign } },
          ])
          expect(rowsIn(MAIN)).toHaveLength(0)
          expect(blobs.inspect().versions.map((v) => v.ref)).toEqual(refs)
        }),
      ),
  )

  it.effect("fail purges a unique item with only own versions normally", () =>
    withStore(
      Effect.gen(function* () {
        const db = yield* client
        yield* db.entities.Reserved.put(doc)
        expect(blobs.inspect().versions).toHaveLength(1)
        expect(yield* db.entities.Reserved.purge(key, { onForeign: "fail" })).toEqual({
          foreign: [],
        })
        expect(rows.size).toBe(0)
        expect(blobs.inspect().versions).toHaveLength(0)
        expect(warnings).toEqual([])
      }),
    ),
  )

  it.effect("report has already logged the whole item when the second batch fails", () =>
    withStore(
      Effect.gen(function* () {
        const original = yield* source
        yield* original.entities.Kept.put(doc)
        for (let i = 0; i < 25; i++) {
          yield* original.entities.Kept.update(key).set({ body: text(100 + i) })
        }
        const refs = blobs.inspect().versions.map((v) => v.ref)
        copyRows()
        batchScript.failAt = 2
        const error = yield* Kept.purge(key, { onForeign: "report" }).asEffect().pipe(Effect.flip)
        expect(error).toBeInstanceOf(DynamoError)
        expect(rowsIn(MAIN)).toHaveLength(1)
        expect(warnings).toMatchObject([
          { batches: 0, annotations: { refs: expect.arrayContaining(refs) } },
        ])
        expect(warnings[0]!.annotations.refs).toHaveLength(26)
        expect(blobs.inspect().calls.delete).toBe(0)
      }),
    ),
  )

  for (const onForeign of ["report", "fail"] as const) {
    it.effect(`a lost race on a unique item checks the new rows afresh in ${onForeign} mode`, () =>
      withStore(
        Effect.gen(function* () {
          const original = yield* source
          const db = yield* client
          yield* original.entities.Reserved.put(doc)
          const first = pointerOf(liveRow("Reserved").payload)!.ref
          if (onForeign === "report") copyRows()
          else yield* db.entities.Reserved.put(doc)

          // The import of v2 beats the first transaction. Only the retry sees its new ref.
          yield* original.entities.Reserved.update(key).set({ body: text(100, "z") })
          const refs = rowsIn(SOURCE)
            .filter((row) => row.payload !== undefined)
            .map((row) => pointerOf(row.payload)!.ref)
          expect(refs).toHaveLength(2)
          resetCalls()
          hooks.afterQueryEffect.push(() => Effect.sync(() => copyRows()))
          const outcome = yield* Effect.result(db.entities.Reserved.purge(key, { onForeign }))
          if (onForeign === "fail") {
            expect(outcome).toMatchObject({
              _tag: "Failure",
              failure: {
                _tag: "ValidationError",
                cause: { _tag: "ForeignVersionsFound", refs: expect.arrayContaining(refs) },
              },
            })
            expect(calls.transactWriteItems).toBe(1)
            expect(rowsIn(MAIN)).toEqual(rowsIn(SOURCE))
            expect(warnings).toEqual([])
          } else {
            expect(outcome).toMatchObject({
              _tag: "Success",
              success: { foreign: expect.arrayContaining(refs) },
            })
            expect(warnings).toMatchObject([
              { transactions: 0, annotations: { refs: [first] } },
              { transactions: 1, annotations: { refs: expect.arrayContaining(refs) } },
            ])
            expect(calls.transactWriteItems).toBe(2)
            expect(rowsIn(MAIN)).toHaveLength(0)
          }
          expect(refs.every(exists)).toBe(true)
        }),
      ),
    )
  }

  it.effect(
    "101 distinct refs across query pages are logged in groups of 100 and returned together",
    () =>
      withStore(
        Effect.gen(function* () {
          const original = yield* source
          const sensor = { sensorId: "s" }
          for (let at = 1; at <= 101; at++) {
            yield* original.entities.Readings.append({ ...sensor, at, raw: bytes(8, at) })
          }
          const refs = blobs.inspect().versions.map((v) => v.ref)
          expect(refs).toHaveLength(101)
          copyRows()
          const inner = yield* DynamoClient
          let pagesBeforeDelete = 0
          const report = yield* Readings.purge(sensor, { onForeign: undefined })
            .asEffect()
            .pipe(
              Effect.provideService(DynamoClient, {
                ...inner,
                query: (input) => {
                  if (batchScript.seen === 0) pagesBeforeDelete++
                  return inner.query({ ...input, Limit: 40 })
                },
              }),
            )
          expect(pagesBeforeDelete).toBe(3)
          expect(report.foreign).toEqual(expect.arrayContaining(refs))
          expect(report.foreign).toHaveLength(101)
          expect(warnings.map((line) => line.batches)).toEqual([0, 0])
          expect(warnings[0]!.annotations.refs).toHaveLength(100)
          expect(warnings[1]!.annotations.refs).toHaveLength(1)
          expect(warnings.flatMap((line) => line.annotations.refs)).toEqual(report.foreign)
          expect(refs.every(exists)).toBe(true)
        }),
      ),
  )

  for (const foreign of [false, true]) {
    it.effect(`report sends the key-only requests in order (foreign: ${foreign})`, () => {
      const run = (report: boolean) => {
        const table = makeRecordingTable()
        const requests: Array<{ readonly command: string } | { readonly action: string }> = []
        table.hooks.onRequest = (request) => requests.push(request)
        const store = BlobStore.memory({
          failures: (call) => {
            requests.push(call)
            return undefined
          },
        })
        return Effect.gen(function* () {
          const db = yield* client
          const writer = foreign ? yield* source : db
          yield* writer.entities.Reserved.put(doc)
          // The seed below fixes the object version. The incarnation UUID is
          // independent of it. Give both runs the same rows, guard included.
          for (const item of [...table.items.values()]) {
            const row = structuredClone(item)
            if (row.__edd_i__) row.__edd_i__ = { S: "4b289b96-235a-4a84-9694-eb3498927981" }
            table.seed(MAIN, row)
          }
          requests.length = 0
          const result = report
            ? yield* db.entities.Reserved.purge(key, { onForeign: "report" })
            : yield* db.entities.Reserved.purge(key)
          if (report) expect(result).toHaveProperty("foreign.length", foreign ? 1 : 0)
          else expect(result).toBeUndefined()
          expect(store.inspect().calls.delete).toBe(foreign ? 0 : 1)
          return requests
        }).pipe(
          Random.withSeed("same object version"),
          Effect.provide(
            Layer.mergeAll(
              table.layer,
              MainTable.layer({ name: MAIN }),
              BlobStore.layer(store),
              Logger.layer([logger]),
            ),
            { local: true },
          ),
        )
      }
      return Effect.gen(function* () {
        const before = yield* run(false)
        expect(before.map((r) => ("command" in r ? r.command : r.action))).toEqual([
          "GetItem",
          "Query",
          "GetItem",
          "TransactWriteItems",
          "Query",
          "BatchWriteItem",
          "GetItem",
          "Query",
          "GetItem",
          "list",
          ...(foreign ? [] : ["delete"]),
        ])
        expect(yield* run(true)).toEqual(before)
      })
    })
  }

  it.effect("malformed options fail with EDD-9201 before any read", () =>
    withStore(
      Effect.gen(function* () {
        const db = yield* client
        yield* db.entities.Reserved.put(doc)
        resetCalls()
        const before = blobs.inspect()
        for (const invalid of [
          null,
          false,
          "report",
          [],
          { onForeign: null },
          { onForeign: "delete" },
        ]) {
          const error = yield* db.entities.Reserved.purge(key, invalid as never).pipe(Effect.flip)
          expect(error).toMatchObject({
            _tag: "ValidationError",
            cause: expect.stringContaining("[EDD-9201]"),
          })
        }
        expect(Object.values(calls).every((count) => count === 0)).toBe(true)
        expect(blobs.inspect()).toEqual(before)
      }),
    ),
  )

  it.effect("purge passed as a callback purges every key, ignoring the index it is given", () =>
    withStore(
      Effect.gen(function* () {
        const { Kept: bound } = (yield* client).entities
        const keys = [{ docId: "a" }, { docId: "b" }]
        const seeded = Effect.forEach(keys, (k) => bound.put({ ...k, title: "t" }).asEffect(), {
          discard: true,
        })
        const runs: ReadonlyArray<Effect.Effect<ReadonlyArray<void>, unknown>> = [
          Effect.forEach(keys, bound.purge),
          Effect.all(keys.map(bound.purge)),
          Effect.provide(
            Effect.all(keys.map(Kept.purge).map((op) => op.asEffect())),
            layers(blobs),
            {
              local: true,
            },
          ),
        ]
        for (const run of runs) {
          yield* seeded
          expect(rows.size).toBeGreaterThan(0)
          expect(yield* run).toEqual([undefined, undefined])
          expect(rows.size).toBe(0)
        }
      }),
    ),
  )

  it.effect("an entity that offloads nothing returns an empty report without a store", () =>
    Effect.gen(function* () {
      for (const onForeign of ["report", "fail"] as const) {
        yield* Plain.put(doc)
        expect(yield* Plain.purge(key, { onForeign })).toEqual({ foreign: [] })
        expect(rows.size).toBe(0)
      }
    }).pipe(
      Effect.provide(Layer.mergeAll(HookedClient, MainTable.layer({ name: MAIN })), {
        local: true,
      }),
    ),
  )
})
