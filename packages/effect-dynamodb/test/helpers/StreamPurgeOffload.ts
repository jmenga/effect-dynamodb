/** #308 store scenarios run unchanged against memory and a versioned MinIO bucket. */
import { expect, it } from "@effect/vitest"
import * as DynamoModel from "@effect-dynamodb/schema/DynamoModel.js"
import { isAwsTransactionCancelled } from "@effect-dynamodb/schema/Errors.js"
import { crc64nvme } from "@effect-dynamodb/schema/internal/Crc64Nvme.js"
import { Context, Effect, Layer, Stream } from "effect"
import { TestClock } from "effect/testing"
import * as BlobGc from "../../src/BlobGc.js"
import {
  type BlobRef,
  BlobStore,
  BlobStoreFailure,
  type BlobStoreService,
} from "../../src/BlobStore.js"
import { DynamoClient } from "../../src/DynamoClient.js"
import * as EventStore from "../../src/EventStore.js"
import { familyPrefix, STREAM_FAMILY_SK } from "../../src/internal/BlobKeys.js"
import { pointerOf, refsOfRows } from "../../src/internal/GcSupport.js"
import type { TableConfig } from "../../src/Table.js"
import {
  at,
  base,
  cleared,
  consistent,
  empty,
  event,
  Inline,
  id,
  Main,
  type OnTable,
  partition,
  pause,
  phase,
  pk,
  sk,
  snap,
  state,
  stored,
  withGate,
} from "./StreamPurge.js"

const overflow = DynamoModel.Packed({ format: "json", external: { threshold: 128 } })
export const offloading = {
  ...base,
  storedAs: { data: overflow },
  snapshot: { schema: state, mode: "inline", storedAs: overflow },
} as const
export const Files = EventStore.makeStream(offloading)
const long = "big".repeat(150)
const large = (n: number) => event(n, long)
export const mixed = Files.append(id, [large(1), large(2), event(3), large(4), large(5)], 0, {
  snapshot: { n: 5, text: long },
  idempotency: { commandId: "written" },
})
const expectedRows = { events: 5, snapshots: 1, commands: 1 }

const family = (table: string, prefix: string) =>
  familyPrefix(prefix, { table, pk: { S: pk }, familySk: STREAM_FAMILY_SK })

const list = (store: BlobStoreService, prefix: string) =>
  Stream.runCollect(store.list!(prefix)).pipe(Effect.map((items) => items.map((item) => item.ref)))

/** A completed upload whose row never landed. */
const stray = (store: BlobStoreService, prefix: string) => {
  const body = new TextEncoder().encode("unreferenced")
  return Effect.map(
    store.put({
      key: `${prefix}${"a".repeat(32)}`,
      body,
      contentLength: body.length,
      checksum: Effect.succeed({ algorithm: "crc64nvme", value: crc64nvme(body) }),
      contentType: "application/json",
      metadata: { "edd-v": "1" },
    }),
    (result) => result.ref,
  )
}

const unavailable = () => new BlobStoreFailure({ reason: "Unavailable", cause: "injected" })
const failing = (
  store: BlobStoreService,
  where: "delete" | "partial" | "list",
): BlobStoreService =>
  where === "list"
    ? { ...store, list: () => Stream.fail(unavailable()) }
    : {
        ...store,
        delete: (refs) =>
          Effect.gen(function* () {
            if (where === "partial") {
              expect(refs).toHaveLength(2)
              yield* store.delete(refs.slice(0, 1))
            }
            return yield* unavailable()
          }),
      }

type Setup = { table: string; store: BlobStoreService; prefix: string }
export const offloadSuite = (
  onTable: OnTable,
  layer: (prefix: string) => Layer.Layer<BlobStore>,
) => {
  const run = (
    body: (setup: Setup) => Effect.Effect<void, unknown, DynamoClient | TableConfig | BlobStore>,
  ) =>
    onTable((table) =>
      Effect.gen(function* () {
        // S3 timestamps uploads with wall time. Only move the reader's clock
        // after the uploads that should count as old.
        yield* TestClock.setTime(Date.now())
        const store = yield* BlobStore
        yield* body({ table, store, prefix: family(table, store.prefix) })
      }).pipe(
        Effect.provide(Layer.merge(Main.layer({ name: table }), layer(`current/${table}/`)), {
          local: true,
        }),
      ),
    )

  it.effect(
    "frees the named versions of each bounded piece and closes over the ends and snapshot",
    () =>
      run(({ table, store, prefix }) =>
        Effect.gen(function* () {
          yield* mixed
          const rows = yield* partition(table)
          expect(rows).toHaveLength(7)
          expect(refsOfRows(rows).size).toBe(5)
          expect(yield* list(store, prefix)).toHaveLength(5)
          const bound = yield* EventStore.bind(Files)
          const first = yield* bound.purge(id, { maxRows: 2 })
          expect(first).toEqual({
            complete: false,
            recreated: false,
            rows: { events: 2, snapshots: 0, commands: 0 },
            versions: { listed: 0, deleted: 1, retainedYoung: 0 },
            foreign: [],
          })
          expect(yield* list(store, prefix)).toHaveLength(4)
          expect(yield* bound.purge(id)).toEqual({
            ...empty,
            rows: { events: 3, snapshots: 1, commands: 1 },
            versions: { listed: 0, deleted: 4, retainedYoung: 0 },
            foreign: [],
          })
          expect(yield* partition(table)).toEqual([])
          expect(yield* list(store, prefix)).toEqual([])
          yield* cleared()
        }),
      ),
  )

  it.effect("leaves young uploads and frees them on a later purge with no event", () =>
    run(({ store, prefix }) =>
      Effect.gen(function* () {
        yield* mixed
        const pending = yield* stray(store, prefix)
        expect(yield* Files.purge(id)).toMatchObject({
          ...empty,
          rows: expectedRows,
          versions: { listed: 1, deleted: 5, retainedYoung: 1 },
        })
        expect(yield* list(store, prefix)).toEqual([pending])
        yield* TestClock.adjust("2 hours")
        expect(yield* Files.purge(id, { expectedVersion: 9 })).toMatchObject({
          ...empty,
          rows: { events: 0, snapshots: 0, commands: 0 },
          versions: { listed: 1, deleted: 1, retainedYoung: 0 },
        })
        expect(yield* list(store, prefix)).toEqual([])
      }),
    ),
  )

  it.effect("a two-pass partition sweep also frees a young upload left by purge", () =>
    run(({ store, prefix }) =>
      Effect.gen(function* () {
        yield* stray(store, prefix)
        expect((yield* Files.purge(id)).versions.retainedYoung).toBe(1)
        const gc = yield* BlobGc.make({ streams: { Files } })
        yield* TestClock.adjust("2 hours")
        expect(yield* gc.sweepPartition("Files", id)).toMatchObject({ marked: 1, deleted: 0 })
        yield* TestClock.adjust("25 hours")
        expect(yield* gc.sweepPartition("Files", id)).toMatchObject({ deleted: 1 })
        expect(yield* list(store, prefix)).toEqual([])
      }),
    ),
  )

  it.effect("GC ignores the purge token and keeps every version named by a fenced row", () =>
    run(({ table, store, prefix }) =>
      Effect.gen(function* () {
        yield* mixed
        const before = yield* partition(table)
        const held = yield* pause(Files.purge(id), at("fence"), "after")
        const after = yield* partition(table)
        const changes = after.flatMap((row, i) =>
          row.__edd_pt__ === undefined
            ? []
            : [
                {
                  eventName: "MODIFY" as const,
                  dynamodb: {
                    StreamViewType: "NEW_AND_OLD_IMAGES" as const,
                    OldImage: before[i]!,
                    NewImage: row,
                  },
                },
              ],
        )
        expect(changes).toHaveLength(3)
        const gc = yield* BlobGc.make({ streams: { Files }, reaper: { gracePeriod: 0 } })
        expect(yield* gc.reap(changes)).toMatchObject({ candidates: 0, freed: 0 })
        yield* TestClock.adjust("2 hours")
        expect(yield* gc.sweepPartition("Files", id)).toMatchObject({
          listed: 5,
          referenced: 5,
          marked: 0,
          deleted: 0,
        })
        expect(yield* list(store, prefix)).toHaveLength(5)
        expect(yield* held.resume).toMatchObject(empty)
      }),
    ),
  )

  for (const where of ["delete", "partial", "list"] as const) {
    it.effect(
      `resumes after a ${where} store failure, with the row and store outcomes visible`,
      () =>
        run(({ table, store, prefix }) =>
          Effect.gen(function* () {
            yield* mixed
            const error = yield* Files.purge(id).pipe(
              Effect.provideService(BlobStore, failing(store, where)),
              Effect.flip,
            )
            expect(error).toMatchObject({
              _tag: "BlobStoreError",
              reason: "Unavailable",
              action: where === "list" ? "list" : "delete",
            })
            expect(yield* partition(table)).toHaveLength(where === "list" ? 0 : 7)
            expect(yield* list(store, prefix)).toHaveLength(
              where === "list" ? 0 : where === "partial" ? 4 : 5,
            )
            if (where === "partial") {
              expect(yield* Files.read(id, consistent).pipe(Effect.flip)).toMatchObject({
                _tag: "BlobStoreError",
                reason: "NotFound",
              })
            }
            const resumed = yield* Files.purge(id)
            expect(resumed).toMatchObject(empty)
            expect(resumed.versions.deleted).toBe(where === "list" ? 0 : 5)
            expect(yield* list(store, prefix)).toEqual([])
            expect(yield* partition(table)).toEqual([])
          }),
        ),
    )
  }

  for (const point of ["piece", "closing"] as const) {
    it.effect(`resumes with the ${point} held between the row and store work`, () =>
      run(({ table, store, prefix }) =>
        Effect.gen(function* () {
          yield* mixed
          const held = yield* pause(
            Files.purge(id),
            at(point),
            point === "piece" ? "before" : "after",
          )
          expect(yield* partition(table)).toHaveLength(point === "piece" ? 7 : 0)
          expect(yield* list(store, prefix)).toHaveLength(point === "piece" ? 3 : 0)
          yield* held.interrupt
          expect(yield* Files.purge(id)).toMatchObject(empty)
          expect(yield* partition(table)).toEqual([])
          expect(yield* list(store, prefix)).toEqual([])
        }),
      ),
    )
  }

  it.effect(
    "a non-cooperative head after the closing's object deletes keeps its version until re-fenced",
    () =>
      run(({ table, store, prefix }) =>
        Effect.gen(function* () {
          yield* mixed
          const held = yield* pause(Files.purge(id), at("closing"))
          expect(yield* list(store, prefix)).toEqual([])
          yield* Files.append(id, [large(6)], 5, { headProof: "none" })
          const next = pointerOf((yield* stored(table, sk(6)))?.data)!.ref
          expect(yield* list(store, prefix)).toEqual([next])
          expect((yield* Files.readFrom(id, 5, consistent))[0]?.data).toEqual(large(6))
          const result = yield* held.resume
          expect(result).toMatchObject({ ...empty, rows: { ...expectedRows, events: 6 } })
          expect(yield* partition(table)).toEqual([])
          expect(yield* list(store, prefix)).toEqual([])
        }),
      ),
  )

  for (const point of ["query", "transaction"] as const) {
    it.effect(`never frees a new stream's objects when held before a piece's ${point}`, () =>
      run(({ table, store, prefix }) =>
        Effect.gen(function* () {
          yield* mixed
          const held = yield* pause(
            Files.purge(id),
            point === "query"
              ? (op, input) => op === "query" && input.KeyConditionExpression.includes("BETWEEN")
              : at("piece"),
          )
          expect(yield* Files.purge(id)).toMatchObject(empty)
          yield* mixed
          const fresh = yield* list(store, prefix)
          expect(fresh).toHaveLength(5)
          // Even now old enough to be listed for deletion, all have holders.
          yield* TestClock.adjust("2 hours")
          expect(yield* held.resume).toMatchObject({
            complete: true,
            recreated: true,
            rows: { events: 0, commands: 0, snapshots: 0 },
            versions: { listed: 5, deleted: point === "query" ? 0 : 2, retainedYoung: 0 },
          })
          expect(yield* list(store, prefix)).toEqual(fresh)
          expect(yield* partition(table)).toHaveLength(7)
          expect(yield* Files.read(id, consistent)).toHaveLength(5)
          expect((yield* Files.readSnapshot(id))._tag).toBe("Some")
        }),
      ),
    )
  }

  it.effect("distinguishes a single sealed event from a purge fence at the same version", () =>
    run(({ table, store, prefix }) =>
      Effect.gen(function* () {
        // With no snapshot or sentinel, only the event's purge token can
        // distinguish the streams. A seal still requires the version check.
        const stream = EventStore.makeStream({ ...base, storedAs: offloading.storedAs })
        const write = stream.append(id, [large(1)], 0, { seal: true })
        yield* write
        const before = yield* stream.readLatest(id, consistent)
        expect(before.events).toHaveLength(1)
        const purge = stream.purge(id, { expectedVersion: 2 })
        expect(yield* purge.pipe(Effect.flip)).toMatchObject({
          _tag: "VersionConflict",
          actualVersion: 1,
        })
        const opener = yield* pause(stream.purge(id), at("fence"), "after")
        yield* opener.interrupt
        expect(yield* stream.readLatest(id, consistent)).toStrictEqual(before)
        const held = yield* pause(purge, at("closing"))
        expect(yield* stream.purge(id)).toMatchObject(empty)
        yield* write
        const row = (yield* stored(table, sk(1)))!
        expect(row.__edd_sealed__).toEqual({ BOOL: true })
        expect(row.__edd_pt__).toBeUndefined()
        const version = pointerOf(row.data)!.ref
        expect(yield* held.resume).toMatchObject({
          complete: true,
          recreated: true,
          rows: { events: 0, snapshots: 0, commands: 0 },
        })
        expect(yield* partition(table)).toEqual([row])
        expect(yield* list(store, prefix)).toEqual([version])
        expect((yield* stream.read(id, consistent))[0]?.data).toEqual(large(1))
      }),
    ),
  )

  // Reuse the keys, seal marks, versions, command id and snapshot timestamp.
  // The old call must also stop when a third purge has fenced the replacement
  // but has yet to drain its middle.
  for (const replacement of ["one sealing event", "another fence"] as const) {
    for (const stage of ["closing", "piece", "object check"] as const) {
      it.effect(`a stale ${stage} leaves every row and version under ${replacement}`, () =>
        run(({ table, store, prefix }) =>
          Effect.gen(function* () {
            const single = replacement === "one sealing event"
            const write = (seal: boolean) =>
              single
                ? Files.append(id, [large(1)], 0, {
                    seal,
                    snapshot: { n: 1, text: long },
                    idempotency: { commandId: "written" },
                  })
                : mixed
            yield* write(false)
            const cancellations: Array<string> = []
            const purge = withGate(Files.purge(id), (op, input, send) => {
              if (op !== "transactWriteItems") return send
              return Effect.tapError(send, (error) =>
                Effect.sync(() => {
                  const cause: unknown = error.cause
                  if (
                    isAwsTransactionCancelled(cause) &&
                    cause.CancellationReasons?.some((r) => r?.Code === "ConditionalCheckFailed")
                  )
                    cancellations.push(phase(input))
                }),
              )
            })
            // Stall *before* reading the replacement's pointers to exercise
            // D27, or *after* freeing the original versions to test DynamoDB.
            let heads = 0
            const held = yield* pause(
              purge,
              stage === "object check"
                ? (op, input) =>
                    op === "query" &&
                    (single
                      ? input.ScanIndexForward === false && ++heads === 2
                      : input.ExpressionAttributeValues[":low"] !== undefined)
                : at(stage),
            )
            const old = (yield* stored(table, sk(1)))!.__edd_pt__?.S
            expect(yield* Files.purge(id)).toMatchObject(empty)
            yield* write(true)
            const next = single ? undefined : yield* pause(Files.purge(id), at("fence"), "after")
            const before = yield* partition(table)
            const versions = yield* list(store, prefix)
            expect(versions).toHaveLength(single ? 2 : 5)
            yield* TestClock.adjust("2 hours")
            const result = yield* held.resume
            expect(result).toMatchObject({ complete: true, recreated: true })
            expect(cancellations).toEqual(stage === "object check" ? [] : [stage])
            if (stage === "object check") expect(result.versions.deleted).toBe(0)
            expect(yield* partition(table)).toEqual(before)
            expect(yield* list(store, prefix)).toEqual(versions)
            expect(yield* Files.read(id, consistent)).toHaveLength(single ? 1 : 5)
            expect((yield* Files.readSnapshot(id))._tag).toBe("Some")
            expect(old).toMatch(/^[0-9a-f]{32}$/)
            const fresh = (yield* stored(table, sk(1)))!.__edd_pt__?.S
            if (next === undefined) expect(fresh).toBeUndefined()
            else {
              expect(fresh).toMatch(/^[0-9a-f]{32}$/)
              expect(fresh).not.toBe(old)
              expect(yield* next.resume).toMatchObject({ ...empty, rows: expectedRows })
              expect(yield* list(store, prefix)).toEqual([])
            }
          }),
        ),
      )
    }
  }

  it.effect(
    "a stream begun after closing is reported and its event, snapshot and sentinel survive",
    () =>
      run(({ table, store, prefix }) =>
        Effect.gen(function* () {
          yield* mixed
          const held = yield* pause(Files.purge(id), at("closing"), "after")
          yield* mixed
          expect(yield* held.resume).toMatchObject({
            complete: true,
            recreated: true,
            versions: { listed: 5, deleted: 5, retainedYoung: 0 },
          })
          expect(yield* partition(table)).toHaveLength(7)
          expect(yield* list(store, prefix)).toHaveLength(5)
          expect(yield* Files.read(id, consistent)).toHaveLength(5)
          expect((yield* Files.readSnapshot(id))._tag).toBe("Some")
        }),
      ),
  )

  it.effect(
    "a call adopting a one-event fence leaves a different head after its store delete",
    () =>
      run(({ store, prefix }) =>
        Effect.gen(function* () {
          yield* Files.append(id, [large(1)], 0, { seal: true, snapshot: { n: 1, text: long } })
          const opener = yield* pause(Files.purge(id), at("fence"), "after")
          yield* opener.interrupt
          const held = yield* pause(Files.purge(id, { expectedVersion: 1 }), at("closing"))
          expect(yield* list(store, prefix)).toEqual([])
          expect(yield* Files.purge(id)).toMatchObject(empty)
          yield* Files.append(id, [large(1), large(2)], 0)
          expect(yield* held.resume).toMatchObject({
            complete: true,
            recreated: true,
            rows: { events: 0, snapshots: 0 },
            versions: { deleted: 2 },
          })
          expect(yield* Files.read(id, consistent)).toHaveLength(2)
          expect(yield* list(store, prefix)).toHaveLength(2)
        }),
      ),
  )

  it.effect("without list, named versions go once and even an old stray remains", () =>
    run(({ store, prefix }) =>
      Effect.gen(function* () {
        yield* mixed
        const old = yield* stray(store, prefix)
        yield* TestClock.adjust("2 hours")
        const removed: Array<BlobRef> = []
        const withoutList: BlobStoreService = {
          ...store,
          list: undefined,
          delete: (refs) => {
            removed.push(...refs)
            return store.delete(refs)
          },
        }
        let scanned = 0
        const report = yield* withGate(Files.purge(id), (op, input, send) => {
          if (op === "query" && input.FilterExpression === undefined) scanned++
          return send
        }).pipe(Effect.provideService(BlobStore, withoutList))
        expect(scanned).toBe(0)
        expect(report).toMatchObject({
          ...empty,
          rows: expectedRows,
          versions: { listed: 0, deleted: 5, retainedYoung: 0 },
        })
        expect(removed).toHaveLength(5)
        expect(yield* list(store, prefix)).toEqual([old])
      }),
    ),
  )

  it.effect(
    "a restored table frees its own writes, reports every foreign ref and leaves the source readable",
    () =>
      onTable((source) =>
        run(({ table, store, prefix }) =>
          Effect.gen(function* () {
            const original = yield* EventStore.bind(Files).pipe(
              Effect.provide(Main.layer({ name: source }), { local: true }),
            )
            yield* original.append(id, [large(1), large(2)], 0, { snapshot: { n: 2, text: long } })
            const raw = yield* DynamoClient
            const sourceRows = yield* partition(source)
            expect(sourceRows).toHaveLength(3)
            const foreign = [...refsOfRows(sourceRows).values()]
            for (const row of sourceRows) yield* raw.putItem({ TableName: table, Item: row })
            yield* Files.append(id, [large(3)], 2)
            expect(yield* list(store, prefix)).toHaveLength(1)
            yield* TestClock.adjust("2 hours")
            const report = yield* Files.purge(id)
            expect(report).toMatchObject({
              ...empty,
              rows: { events: 3, snapshots: 1 },
              versions: { deleted: 1 },
            })
            expect(foreign).toHaveLength(3)
            expect(report.foreign).toHaveLength(3)
            expect(report.foreign).toEqual(expect.arrayContaining(foreign))
            expect(yield* list(store, prefix)).toEqual([])
            expect(yield* partition(table)).toEqual([])
            expect(yield* original.read(id, consistent)).toHaveLength(2)
            expect((yield* original.readSnapshot(id))._tag).toBe("Some")
          }),
        ),
      ),
  )

  it.effect("a stream that stopped offloading needs a store only upon meeting a pointer", () =>
    run(({ store, table, prefix }) =>
      Effect.gen(function* () {
        yield* mixed
        const missing = yield* Inline.purge(id).pipe(
          Effect.updateContext((context: Context.Context<DynamoClient | TableConfig>) =>
            Context.omit(BlobStore)(context),
          ),
          Effect.flip,
        )
        expect(missing).toMatchObject({
          _tag: "ValidationError",
          cause: { _tag: "BlobStoreError", reason: "NotProvided" },
        })
        expect(yield* partition(table)).toHaveLength(7)
        const failed = yield* Inline.purge(id).pipe(
          Effect.provideService(BlobStore, failing(store, "delete")),
          Effect.flip,
        )
        expect(failed).toMatchObject({
          _tag: "ValidationError",
          cause: { _tag: "BlobStoreError", reason: "Unavailable" },
        })
        expect(yield* partition(table)).toHaveLength(7)
        expect(yield* list(store, prefix)).toHaveLength(5)
        expect(yield* Inline.purge(id)).toMatchObject({ ...empty, versions: { deleted: 5 } })
        expect(yield* list(store, prefix)).toEqual([])
      }),
    ),
  )

  it.effect("a stopped stream also wraps list failure after deleting the last row", () =>
    run(({ store, table }) =>
      Effect.gen(function* () {
        yield* mixed
        const failed = yield* Inline.purge(id).pipe(
          Effect.provideService(BlobStore, failing(store, "list")),
          Effect.flip,
        )
        expect(failed).toMatchObject({
          _tag: "ValidationError",
          cause: { _tag: "BlobStoreError", reason: "Unavailable", action: "list" },
        })
        expect(yield* partition(table)).toEqual([])
      }),
    ),
  )

  it.effect("lists an earlier leading prefix once when a deleted pointer names it", () =>
    run(({ store, table, prefix }) =>
      Effect.gen(function* () {
        const old = `earlier/${table}/`
        const previous = EventStore.makeStream({ ...offloading, offload: { prefix: old } })
        yield* previous.append(id, [large(1), large(2)], 0)
        yield* Files.append(id, [large(3)], 2)
        const before = family(table, old)
        yield* stray(store, before)
        yield* stray(store, prefix)
        yield* TestClock.adjust("2 hours")
        const listed: Array<string> = []
        const report = yield* Files.purge(id).pipe(
          Effect.provideService(BlobStore, {
            ...store,
            list: (p, opts) => {
              listed.push(p)
              return store.list!(p, opts)
            },
          }),
        )
        expect(listed.sort()).toEqual([prefix, before].sort())
        expect(report).toMatchObject({
          ...empty,
          versions: { listed: 2, deleted: 5, retainedYoung: 0 },
        })
        expect(yield* list(store, before)).toEqual([])
        expect(yield* list(store, prefix)).toEqual([])
      }),
    ),
  )

  it.effect("treats every attribute of every type as a holder in the final reference read", () =>
    run(({ store, table, prefix }) =>
      Effect.gen(function* () {
        const raw = yield* DynamoClient
        yield* Files.append(id, [large(1)], 0)
        const row = (yield* stored(table, sk(1)))!
        const ref = pointerOf(row.data)!.ref
        yield* raw.putItem({
          TableName: table,
          Item: {
            pk: row.pk!,
            sk: { S: "unrelated" },
            __edd_e__: { S: "unrelated" },
            attachment: row.data!,
          },
        })
        yield* raw.deleteItem({ TableName: table, Key: { pk: row.pk!, sk: row.sk! } })
        yield* TestClock.adjust("2 hours")
        expect(yield* Files.purge(id)).toMatchObject({
          ...empty,
          versions: { listed: 1, deleted: 0, retainedYoung: 0 },
        })
        expect(yield* list(store, prefix)).toEqual([ref])
        expect(yield* partition(table)).toHaveLength(1)
      }),
    ),
  )

  it.effect("re-checks event 1 before freeing the objects of a stray snapshot", () =>
    run(({ store, table, prefix }) =>
      Effect.gen(function* () {
        yield* Files.writeSnapshot(id, { n: 2, text: long }, 2)
        const held = yield* pause(
          Files.purge(id),
          (op, input) => op === "getItem" && input.Key.sk.S === sk(1),
        )
        yield* Files.append(id, [large(1)], 0, { idempotency: { commandId: "new" } })
        expect(yield* held.resume).toMatchObject({
          complete: true,
          recreated: true,
          versions: { deleted: 0 },
        })
        expect((yield* stored(table, snap))?.state).toBeDefined()
        expect((yield* Files.readSnapshot(id))._tag).toBe("Some")
        expect(yield* list(store, prefix)).toHaveLength(2)
      }),
    ),
  )

  it.effect("takes the age cutoff before reading references, even if that read stalls", () =>
    run(({ store, prefix }) =>
      Effect.gen(function* () {
        const young = yield* stray(store, prefix)
        let scanned = 0
        const report = yield* withGate(Files.purge(id), (op, input, send) => {
          if (op === "query" && input.FilterExpression === undefined) {
            scanned++
            return Effect.andThen(TestClock.adjust("2 hours"), send)
          }
          return send
        })
        expect(scanned).toBe(1)
        expect(report).toMatchObject({
          ...empty,
          versions: { listed: 1, deleted: 0, retainedYoung: 1 },
        })
        expect(yield* list(store, prefix)).toEqual([young])
      }),
    ),
  )
}
