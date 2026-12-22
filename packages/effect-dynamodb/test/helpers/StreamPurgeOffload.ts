/** #308 store scenarios run unchanged against memory and a versioned MinIO bucket. */
import { expect, it } from "@effect/vitest"
import * as DynamoModel from "@effect-dynamodb/schema/DynamoModel.js"
import { isAwsTransactionCancelled } from "@effect-dynamodb/schema/Errors.js"
import * as BlobPointer from "@effect-dynamodb/schema/internal/BlobPointer.js"
import { crc64nvme } from "@effect-dynamodb/schema/internal/Crc64Nvme.js"
import { Cause, Context, Effect, Exit, Layer, Option, Stream } from "effect"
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
import { UncoveredForeignVersions, ValidationError } from "../../src/index.js"
import { refKey } from "../../src/internal/BlobCalls.js"
import { familyPrefix, objectKey, STREAM_FAMILY_SK } from "../../src/internal/BlobKeys.js"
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
const upload = (store: BlobStoreService, key: string) => {
  const body = new TextEncoder().encode("unreferenced")
  return Effect.map(
    store.put({
      key,
      body,
      contentLength: body.length,
      checksum: Effect.succeed({ algorithm: "crc64nvme", value: crc64nvme(body) }),
      contentType: "application/json",
      metadata: { "edd-v": "1" },
    }),
    (result) => result.ref,
  )
}

const stray = (store: BlobStoreService, prefix: string) =>
  upload(store, `${prefix}${"a".repeat(32)}`)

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
type Scenario<A> = (
  setup: A,
) => Effect.Effect<void, unknown, DynamoClient | TableConfig | BlobStore>

// A restore copies the rows, preserving their pointers and the source's
// different leading prefix. Only the physical table name changes the hashes.
const copyRows = (source: string, setup: Setup) =>
  Effect.gen(function* () {
    const prefix = `${setup.store.prefix}original/`
    const stream = EventStore.makeStream({ ...offloading, offload: { prefix } })
    const original = yield* EventStore.bind(stream).pipe(
      Effect.provide(Main.layer({ name: source }), { local: true }),
    )
    yield* original.append(id, [large(1), large(2), large(3)], 0, {
      snapshot: { n: 3, text: long },
    })
    const client = yield* DynamoClient
    const sourceRows = yield* partition(source)
    const foreign = [...refsOfRows(sourceRows).values()]
    expect(foreign).toHaveLength(4)
    for (const row of sourceRows) yield* client.putItem({ TableName: setup.table, Item: row })
    return { ...setup, source, original, foreign, sourcePrefix: family(source, prefix) }
  })

// The copy appends under its own table name. Both the middle (2, 3, 4) and
// closing (1, 5, snapshot) name two foreign versions and one young own version.
const restore = (source: string, setup: Setup) =>
  Effect.gen(function* () {
    const copy = yield* copyRows(source, setup)
    yield* Files.append(id, [large(4), large(5)], 3)
    expect(yield* list(setup.store, setup.prefix)).toHaveLength(2)
    return copy
  })

// Restore just one row. Any events needed to reach it stay inline.
const copyOne = (source: string, table: string, position: number | "snapshot") =>
  Effect.gen(function* () {
    const stream = yield* EventStore.bind(Files).pipe(
      Effect.provide(Main.layer({ name: source }), { local: true }),
    )
    if (position === "snapshot") yield* stream.writeSnapshot(id, { n: 2, text: long }, 2)
    else {
      const earlier = Array.from({ length: position - 1 }, (_, i) => event(i + 1))
      yield* stream.append(id, [...earlier, large(position)], 0)
    }
    const row = (yield* stored(source, position === "snapshot" ? snap : sk(position)))!
    const client = yield* DynamoClient
    yield* client.putItem({ TableName: table, Item: row })
    return row
  })

const refusal = (error: unknown, refs: ReadonlyArray<BlobRef>) => {
  expect(error).toBeInstanceOf(ValidationError)
  expect(error).toMatchObject({ operation: "EventStore.purge", entityType: "totals.event" })
  const cause = (error as ValidationError).cause as UncoveredForeignVersions
  expect(cause).toBeInstanceOf(UncoveredForeignVersions)
  expect(cause).toMatchObject({
    _tag: "UncoveredForeignVersions",
    streamName: base.streamName,
    streamId: id.id,
  })
  expect(cause.refs).toEqual(refs)
  expect(cause.message).toMatch(/^\[EDD-9199\]/)
  expect(cause.message).toContain(`${refs.length} uncovered foreign ref`)
  expect(cause.message).toContain("This call deleted none of these rows or their objects")
  expect(cause.message).toContain("stream is fenced")
  expect(cause.message).toContain("deleteForeign.fromTables")
  expect(cause.message).toContain('with lazy reads, then finish with onForeign: "report"')
  return cause.message
}

export const offloadSuite = (
  onTable: OnTable,
  layer: (prefix: string) => Layer.Layer<BlobStore>,
) => {
  const run = (body: Scenario<Setup>) =>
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

  const onCopy = (body: Scenario<Effect.Success<ReturnType<typeof restore>>>) =>
    onTable((source) =>
      run((setup) => Effect.flatMap(restore(source, setup), (copy) => body(copy))),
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

  it.effect("a concurrent purge cannot strand a newly fenced snapshot at closing", () =>
    run(({ table, store, prefix }) =>
      Effect.gen(function* () {
        yield* Files.append(id, [event(1)], 0)
        const writes: Array<string> = []
        const held = yield* pause(
          withGate(Files.purge(id), (op, input, send) => {
            if (op === "transactWriteItems") writes.push(phase(input))
            return send
          }),
          at("closing"),
        )
        // Another purge stamps the snapshot after the first saw its key empty.
        yield* Files.writeSnapshot(id, { n: 1, text: long }, 1)
        const other = yield* pause(Files.purge(id), at("fence"), "after")
        yield* other.interrupt
        const token = (yield* stored(table, sk(1)))!.__edd_pt__!.S
        expect((yield* stored(table, snap))?.__edd_pt__?.S).toBe(token)
        expect(yield* list(store, prefix)).toHaveLength(1)
        expect(yield* held.resume).toMatchObject({
          ...empty,
          rows: { events: 1, snapshots: 1 },
          versions: { deleted: 1 },
        })
        expect(writes).toEqual(["fence", "closing", "closing"])
        expect(yield* partition(table)).toEqual([])
        expect(yield* list(store, prefix)).toEqual([])
        yield* Files.append(id, [large(1)], 0)
        expect(yield* Files.purge(id)).toMatchObject({ ...empty, rows: { events: 1 } })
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

  for (const policy of ["by default", "when fromTables names another table"] as const) {
    it.effect(
      `a restored table frees only its own writes and reports all foreign refs ${policy}`,
      () =>
        onCopy(({ table, store, prefix, original, foreign }) =>
          Effect.gen(function* () {
            yield* TestClock.adjust("2 hours")
            const report = yield* Files.purge(
              id,
              policy === "by default" ? undefined : { deleteForeign: { fromTables: ["another"] } },
            )
            expect(report).toMatchObject({
              ...empty,
              rows: { events: 5, snapshots: 1 },
              versions: { listed: 0, deleted: 2, retainedYoung: 0 },
            })
            expect(report.foreign).toHaveLength(4)
            expect(report.foreign).toEqual(expect.arrayContaining(foreign))
            expect(yield* list(store, prefix)).toEqual([])
            expect(yield* partition(table)).toEqual([])
            expect(yield* original.read(id, consistent)).toHaveLength(3)
            expect((yield* original.readSnapshot(id))._tag).toBe("Some")
          }),
        ),
    )
  }

  for (const [where, position] of [
    ["middle", 2],
    ["oldest", 1],
    ["head", 5],
    ["snapshot", "snapshot"],
  ] as const) {
    it.effect(`onForeign refuses the ${where} ref and resumes when both sources are named`, () =>
      onTable((earlier) =>
        onCopy(({ table, store, source }) =>
          Effect.gen(function* () {
            // One own, one covered and one uncovered version in the
            // refused piece. Remove the versions displaced by this setup.
            const key = position === "snapshot" ? snap : sk(position)
            const replaced = [(yield* stored(table, key))!]
            const copied = yield* copyOne(earlier, table, position)
            if (where === "head") {
              replaced.push((yield* stored(table, snap))!)
              yield* Files.writeSnapshot(id, { n: 5, text: long }, 5)
            }
            yield* store.delete([...refsOfRows(replaced).values()])
            const missing = pointerOf(position === "snapshot" ? copied.state : copied.data)!.ref
            const all = yield* partition(table)
            const middle = where === "middle"
            const ends = [sk(1), sk(5), snap]
            const left = middle ? all : all.filter((row) => ends.includes(row.sk!.S!))
            expect(refsOfRows(all).size).toBe(6)
            const gets: Array<string> = []
            const writes: Array<string> = []
            const purge = withGate(
              Files.purge(id, { onForeign: "fail", deleteForeign: { fromTables: [source] } }),
              (op, input, send) => {
                if (op === "getItem") gets.push(input.Key.sk.S)
                if (op === "transactWriteItems") writes.push(phase(input))
                return send
              },
            )
            for (const first of [true, false]) {
              const message = refusal(yield* purge.pipe(Effect.flip), [missing])
              if (first) {
                const count = middle ? 0 : 3
                expect(message).toContain(`already wrote 1 fence(s) and deleted ${count} event(s)`)
                expect(message).toContain(`and ${count} version(s)`)
              } else expect(message).not.toContain("already wrote")
              const rows = yield* partition(table)
              expect(rows).toMatchObject(left)
              const token = rows[0]!.__edd_pt__!.S
              expect(token).toMatch(/^[0-9a-f]{32}$/)
              for (const row of rows) {
                expect(row.__edd_pt__?.S).toBe(ends.includes(row.sk!.S!) ? token : undefined)
              }
              expect((yield* list(store, store.prefix)).map(refKey).sort()).toEqual(
                [...refsOfRows(left).keys()].sort(),
              )
            }
            expect(writes).toEqual(middle ? ["fence"] : ["fence", "piece"])
            // Closing has already read the oldest event last. Only the
            // middle needs a separate guard read, including on refusal.
            expect(gets).toEqual(
              middle ? [snap, sk(1), snap, sk(1)] : [snap, sk(1), snap, snap, snap],
            )
            expect(
              yield* Files.purge(id, {
                onForeign: "fail",
                deleteForeign: { fromTables: [source, earlier] },
              }),
            ).toMatchObject({ ...empty, versions: { deleted: left.length }, foreign: [] })
            expect(yield* partition(table)).toEqual([])
            expect(yield* list(store, store.prefix)).toEqual([])
          }),
        ),
      ),
    )
  }

  it.effect("onForeign keeps a stray snapshot and its version until the source is named", () =>
    onTable((source) =>
      run(({ table, store }) =>
        Effect.gen(function* () {
          const row = yield* copyOne(source, table, "snapshot")
          const ref = pointerOf(row.state)!.ref
          for (let attempt = 0; attempt < 2; attempt++) {
            const error = yield* Files.purge(id, { onForeign: "fail" }).pipe(Effect.flip)
            expect(refusal(error, [ref])).not.toContain("already wrote")
            expect(yield* partition(table)).toEqual([row])
            expect(yield* list(store, store.prefix)).toEqual([ref])
          }
          expect(
            yield* Files.purge(id, { onForeign: "fail", deleteForeign: { fromTables: [source] } }),
          ).toMatchObject({
            ...empty,
            rows: { snapshots: 1 },
            versions: { deleted: 1 },
            foreign: [],
          })
          expect(yield* partition(table)).toEqual([])
          expect(yield* list(store, store.prefix)).toEqual([])
        }),
      ),
    ),
  )

  it.effect("onForeign checks for event 1 before refusing a stray snapshot", () =>
    onTable((source) =>
      run(({ table, store }) =>
        Effect.gen(function* () {
          const row = yield* copyOne(source, table, "snapshot")
          const held = yield* pause(
            Files.purge(id, { onForeign: "fail" }),
            (op, input) => op === "getItem" && input.Key.sk.S === sk(1),
          )
          yield* Files.append(id, [large(1)], 0)
          const rows = yield* partition(table)
          expect(rows).toHaveLength(2)
          expect(rows).toContainEqual(row)
          expect(yield* held.resume).toMatchObject({
            complete: true,
            recreated: true,
            versions: { deleted: 0 },
            foreign: [],
          })
          expect(yield* partition(table)).toEqual(rows)
          expect((yield* list(store, store.prefix)).map(refKey).sort()).toEqual(
            [...refsOfRows(rows).keys()].sort(),
          )
        }),
      ),
    ),
  )

  it.effect("onForeign refuses before a stopped stream needs a store, even for a mixed piece", () =>
    onCopy(({ table, store, foreign }) =>
      Effect.gen(function* () {
        const rows = yield* partition(table)
        const error = yield* Inline.purge(id, { onForeign: "fail" }).pipe(
          Effect.updateContext((context: Context.Context<DynamoClient | TableConfig>) =>
            Context.omit(BlobStore)(context),
          ),
          Effect.flip,
        )
        refusal(error, foreign.slice(1, 3))
        expect(yield* partition(table)).toMatchObject(rows)
        expect((yield* list(store, store.prefix)).map(refKey).sort()).toEqual(
          [...refsOfRows(rows).keys()].sort(),
        )
      }),
    ),
  )

  it.effect("after a refusal, lazy reads list every ref still named without a fetch", () =>
    onCopy(({ store, foreign }) =>
      Effect.gen(function* () {
        const error = yield* Files.purge(id, { onForeign: "fail" }).pipe(Effect.flip)
        // The error names the middle piece only, not the closing's refs.
        refusal(error, foreign.slice(1, 3))
        const lazy = { offloaded: "lazy", consistentRead: true } as const
        const [events, latest] = yield* Effect.all([
          Files.read(id, lazy),
          Files.readSnapshot(id, lazy),
        ]).pipe(
          Effect.provideService(BlobStore, {
            ...store,
            get: () => Stream.die("a lazy read fetched an object"),
          }),
        )
        const refs = [
          ...events.map((read) => read.data.ref),
          Option.flatMap(latest, (read) => read.state.ref),
        ]
        const named = refs.flatMap((ref) => Option.toArray(ref))
        for (const ref of foreign) expect(named).toContainEqual(ref)
      }),
    ),
  )

  it.effect("onForeign fail preserves the refs an interrupted report loses", () =>
    onCopy(({ table, store, foreign }) =>
      Effect.gen(function* () {
        const middle = foreign.slice(1, 3)
        const fail = Files.purge(id, { onForeign: "fail" })
        const fenced = yield* pause(fail, at("fence"), "after")
        yield* fenced.interrupt
        const rows = yield* partition(table)
        refusal(yield* fail.pipe(Effect.flip), middle)
        expect(yield* partition(table)).toEqual(rows)

        // Now let that same piece commit and lose the answer.
        const report = Files.purge(id, { onForeign: "report" })
        const committed = yield* pause(report, at("piece"), "after")
        yield* committed.interrupt
        expect(yield* stored(table, sk(2))).toBeUndefined()
        expect(yield* stored(table, sk(3))).toBeUndefined()
        expect((yield* report).foreign).toEqual([foreign[0], foreign[3]])
        expect((yield* report).foreign).toEqual([])
        expect(yield* partition(table)).toEqual([])
        expect((yield* list(store, store.prefix)).map(refKey).sort()).toEqual(
          foreign.map(refKey).sort(),
        )
      }),
    ),
  )

  it.effect("onForeign report and a fully covered fail send the default requests in order", () =>
    onTable((source) =>
      run((setup) =>
        Effect.gen(function* () {
          const { table, store, foreign } = yield* copyRows(source, setup)
          const rows = yield* partition(table)
          const client = yield* DynamoClient
          const trace = (options?: EventStore.PurgeOptions) =>
            Effect.gen(function* () {
              // Replay identical rows, including version ids. Deleting a
              // version that already went through the store succeeds too.
              for (const row of rows) yield* client.putItem({ TableName: table, Item: row })
              const requests: Array<unknown> = []
              const report = yield* withGate(Files.purge(id, options), (op, input, send) => {
                requests.push([op, input])
                return send
              }).pipe(
                Effect.provideService(BlobStore, {
                  ...store,
                  delete: (refs) => {
                    requests.push(["delete", refs])
                    return store.delete(refs)
                  },
                  list: (prefix, opts) => {
                    requests.push(["list", prefix, opts])
                    return store.list!(prefix, opts)
                  },
                }),
              )
              // Only the random token differs between openings.
              const sent = JSON.stringify(requests, (key, value) =>
                key === ":token" ? "<token>" : value,
              )
              return { report, sent }
            })
          const kept = yield* trace()
          expect(kept.report).toMatchObject({ ...empty, versions: { deleted: 0 } })
          expect(kept.report.foreign).toHaveLength(foreign.length)
          expect(yield* trace({ onForeign: "report" })).toEqual(kept)
          const deleteForeign = { fromTables: [source] }
          const covered = yield* trace({ deleteForeign })
          expect(covered.report).toMatchObject({ ...empty, versions: { deleted: 4 }, foreign: [] })
          expect(yield* trace({ deleteForeign, onForeign: "fail" })).toEqual(covered)
          expect(yield* trace({ deleteForeign, onForeign: "report" })).toEqual(covered)
        }),
      ),
    ),
  )

  it.effect("a caller cannot add a source to a purge already in progress", () =>
    onCopy(({ source, original, foreign }) =>
      Effect.gen(function* () {
        const fromTables = ["another"]
        const held = yield* pause(Files.purge(id, { deleteForeign: { fromTables } }), at("fence"))
        fromTables.push(source)
        const report = yield* held.resume
        expect(report).toMatchObject({ ...empty, versions: { deleted: 2 } })
        expect(report.foreign).toHaveLength(foreign.length)
        expect(report.foreign).toEqual(expect.arrayContaining(foreign))
        expect(yield* original.read(id, consistent)).toHaveLength(3)
        expect((yield* original.readSnapshot(id))._tag).toBe("Some")
      }),
    ),
  )

  for (const withStore of [false, true]) {
    it.effect(
      `retaining only foreign refs skips the object check ${withStore ? "with" : "without"} a store`,
      () =>
        onTable((source) =>
          run((setup) =>
            Effect.gen(function* () {
              const { table, store, prefix, foreign, original } = yield* copyRows(source, setup)
              if (withStore) yield* stray(store, prefix)
              const gets: Array<string> = []
              const purge = withGate(Inline.purge(id), (op, input, send) => {
                if (op === "getItem") gets.push(input.Key.sk.S)
                return send
              })
              const report = yield* withStore
                ? purge
                : purge.pipe(
                    Effect.updateContext((context: Context.Context<DynamoClient | TableConfig>) =>
                      Context.omit(BlobStore)(context),
                    ),
                  )
              expect(gets).toEqual([snap, snap, snap])
              expect(report).toMatchObject({
                ...empty,
                rows: { events: 3, snapshots: 1, commands: 0 },
                versions: {
                  listed: withStore ? 1 : 0,
                  deleted: 0,
                  retainedYoung: withStore ? 1 : 0,
                },
              })
              expect(report.foreign).toHaveLength(4)
              expect(report.foreign).toEqual(expect.arrayContaining(foreign))
              expect(yield* partition(table)).toEqual([])
              expect(yield* original.read(id, consistent)).toHaveLength(3)
              expect((yield* original.readSnapshot(id))._tag).toBe("Some")
            }),
          ),
        ),
    )
  }

  it.effect(
    "fromTables deletes only pinned source versions across prefixes, counting one already gone",
    () =>
      onCopy(({ table, store, prefix, source, sourcePrefix, foreign }) =>
        Effect.gen(function* () {
          const other = yield* upload(store, foreign[0]!.key)
          expect(other.version).not.toBe(foreign[0]!.version)
          yield* store.delete([foreign[1]!])
          // The other version is old enough for a listing to delete it.
          yield* TestClock.adjust("2 hours")
          const listed: Array<string> = []
          const bound = yield* EventStore.bind(Files).pipe(
            Effect.provideService(BlobStore, {
              ...store,
              list: (p, opts) => {
                listed.push(p)
                return store.list!(p, opts)
              },
            }),
          )
          expect(
            yield* bound.purge(id, { deleteForeign: { fromTables: ["another", source] } }),
          ).toEqual({
            ...empty,
            rows: { events: 5, snapshots: 1, commands: 0 },
            versions: { listed: 0, deleted: 6, retainedYoung: 0 },
            foreign: [],
          })
          expect(listed).toEqual([prefix])
          expect(yield* partition(table)).toEqual([])
          expect(yield* list(store, prefix)).toEqual([])
          expect(yield* list(store, sourcePrefix)).toEqual([other])
        }),
      ),
  )

  it.effect(
    "a planted pointer to another stream in a named source leaves that stream readable",
    () =>
      onCopy(({ table, source, original, store }) =>
        Effect.gen(function* () {
          const other = { id: "other" }
          yield* original.append(other, [large(1)], 0)
          const victim = (yield* stored(source, sk(1), "$purge#v1#totals#other"))!
          const ref = pointerOf(victim.data)!.ref
          const row = (yield* stored(table, sk(1)))!
          const client = yield* DynamoClient
          yield* client.putItem({ TableName: table, Item: { ...row, data: victim.data! } })

          const report = yield* Files.purge(id, { deleteForeign: { fromTables: [source] } })
          expect(report).toEqual({
            ...empty,
            rows: { events: 5, snapshots: 1, commands: 0 },
            versions: { listed: 0, deleted: 5, retainedYoung: 0 },
            foreign: [ref],
          })
          expect(yield* partition(table)).toEqual([])
          expect(yield* Stream.runCollect(store.list!(ref.key))).toMatchObject([
            { ref, isLatest: true },
          ])
          expect(yield* original.read(other, consistent)).toMatchObject([{ data: large(1) }])
        }),
      ),
  )

  for (const reason of [
    "an empty version",
    "a non-library key",
    "a filename after the hashes",
    "another table",
    "another family",
    "another row sort key",
    "another attribute",
    "the right object hash under a different family",
  ] as const) {
    it.effect(`deleteForeign keeps and reports a foreign pointer with ${reason}`, () =>
      onCopy(({ table, store, source, sourcePrefix, original: stream, foreign }) =>
        Effect.gen(function* () {
          // Exercise a middle piece and the closing, both with valid deletes alongside.
          const middle = reason === "an empty version" || reason === "another row sort key"
          const rowSk = middle ? sk(2) : snap
          const row = (yield* stored(table, rowSk))!
          const field = middle ? "data" : "state"
          const original = pointerOf(row[field])!
          let target = original.ref
          if (reason === "a non-library key") {
            target = yield* upload(store, `${sourcePrefix}report.json`)
          } else if (reason === "a filename after the hashes") {
            target = yield* upload(store, `${original.ref.key}.json`)
          } else if (reason === "the right object hash under a different family") {
            const object = original.ref.key.slice(sourcePrefix.length)
            target = yield* upload(store, family("another", store.prefix) + object)
          } else if (reason !== "an empty version") {
            // Valid P/F/O hashes, with exactly one input changed.
            const key = objectKey(stream.offload!.prefix!, {
              table: reason === "another table" ? "another" : source,
              pk: { S: pk },
              familySk: reason === "another family" ? { S: snap } : STREAM_FAMILY_SK,
              rowSk: { S: reason === "another row sort key" ? sk(9) : rowSk },
              attribute: reason === "another attribute" ? "data" : field,
            })
            target = yield* upload(store, key)
          }
          expect(target.version).not.toBe("")
          const ref = reason === "an empty version" ? { key: target.key, version: "" } : target
          const pointer = BlobPointer.make({ ...original, ref })
          if (typeof pointer === "string") return yield* Effect.die(pointer)
          const client = yield* DynamoClient
          yield* client.putItem({
            TableName: table,
            Item: { ...row, [field]: { B: BlobPointer.encode(pointer) } },
          })
          if (middle) {
            // Neither an empty version nor a key for another row can
            // ever qualify, even with the actual source named.
            const rows = yield* partition(table)
            const versions = yield* list(store, store.prefix)
            const strict = Files.purge(id, {
              onForeign: "fail",
              deleteForeign: { fromTables: [source] },
            })
            for (let attempt = 0; attempt < 2; attempt++) {
              refusal(yield* strict.pipe(Effect.flip), [ref])
              expect(yield* partition(table)).toMatchObject(rows)
              expect(yield* list(store, store.prefix)).toEqual(versions)
            }
          }
          const sent: Array<BlobRef> = []
          const report = yield* Files.purge(id, { deleteForeign: { fromTables: [source] } }).pipe(
            Effect.provideService(BlobStore, {
              ...store,
              delete: (refs) => {
                sent.push(...refs)
                return store.delete(refs)
              },
            }),
          )
          // A version can survive under an S3 delete marker. It must still be current.
          expect(yield* Stream.runCollect(store.list!(target.key))).toMatchObject([
            { ref: target, isLatest: true },
          ])
          expect(sent).not.toContainEqual(ref)
          expect(sent).toHaveLength(5)
          expect(sent).toEqual(
            expect.arrayContaining(foreign.filter((f) => f.key !== original.ref.key)),
          )
          expect(report).toEqual({
            ...empty,
            rows: { events: 5, snapshots: 1, commands: 0 },
            versions: { listed: 0, deleted: 5, retainedYoung: 0 },
            foreign: [ref],
          })
          expect(yield* partition(table)).toEqual([])
        }),
      ),
    )
  }

  for (const onForeign of [undefined, "fail"] as const) {
    it.effect(
      `a stale purge leaves a replacement's foreign versions alone with ${onForeign ? "onForeign fail" : "deleteForeign"}`,
      () =>
        onTable((source) =>
          run((setup) =>
            Effect.gen(function* () {
              yield* mixed
              // Resume at the first middle read. It now returns a foreign pointer
              // from a copy under a different fence with identical end marks.
              const writes: Array<string> = []
              const held = yield* pause(
                withGate(
                  Files.purge(id, {
                    deleteForeign: onForeign ? undefined : { fromTables: [source] },
                    onForeign,
                    maxRows: 1,
                  }),
                  (op, input, send) => {
                    if (op === "transactWriteItems") writes.push(phase(input))
                    return send
                  },
                ),
                (op, input) => op === "query" && input.KeyConditionExpression.includes("BETWEEN"),
              )
              expect(yield* Files.purge(id)).toMatchObject(empty)
              const { table, store, original, foreign } = yield* restore(source, setup)
              const next = yield* pause(Files.purge(id), at("fence"), "after")
              const rows = yield* partition(table)
              const versions = yield* list(store, store.prefix)
              expect(yield* held.resume).toMatchObject({
                complete: true,
                recreated: true,
                rows: { events: 0, commands: 0, snapshots: 0 },
                versions: { deleted: 0 },
                foreign: [],
              })
              expect(writes).toEqual(["fence"])
              expect(yield* partition(table)).toEqual(rows)
              expect(yield* list(store, store.prefix)).toEqual(versions)
              expect((yield* next.resume).foreign).toEqual(expect.arrayContaining(foreign))
              expect(yield* original.read(id, consistent)).toHaveLength(3)
            }),
          ),
        ),
    )
  }

  it.effect("a failed foreign delete leaves the row and its pointer for retry", () =>
    onCopy(({ table, store, source }) =>
      Effect.gen(function* () {
        const row = yield* stored(table, sk(2))
        const deleteForeign = { fromTables: [source] }
        const error = yield* Files.purge(id, { maxRows: 1, deleteForeign }).pipe(
          Effect.provideService(BlobStore, failing(store, "delete")),
          Effect.flip,
        )
        expect(error).toMatchObject({
          _tag: "BlobStoreError",
          reason: "Unavailable",
          action: "delete",
        })
        expect(yield* stored(table, sk(2))).toEqual(row)
        expect(yield* list(store, store.prefix)).toHaveLength(6)
        expect(yield* Files.purge(id, { deleteForeign })).toMatchObject({
          ...empty,
          versions: { deleted: 6 },
        })
        expect(yield* partition(table)).toEqual([])
        expect(yield* list(store, store.prefix)).toEqual([])
      }),
    ),
  )

  it.effect("resumes a copied stray snapshot after its foreign version is gone", () =>
    onTable((source) =>
      run(({ table, store }) =>
        Effect.gen(function* () {
          const row = yield* copyOne(source, table, "snapshot")
          expect(yield* list(store, store.prefix)).toEqual([pointerOf(row.state)!.ref])
          // The current definition no longer offloads. The pointer still
          // names a version the purge can delete through the supplied store.
          const purge = Inline.purge(id, { deleteForeign: { fromTables: [source] } })
          const held = yield* pause(purge, at("strays"))
          expect(yield* stored(table, snap)).toEqual(row)
          expect(yield* list(store, store.prefix)).toEqual([])
          yield* held.interrupt
          expect(yield* purge).toEqual({
            ...empty,
            rows: { events: 0, snapshots: 1, commands: 0 },
            versions: { listed: 0, deleted: 1, retainedYoung: 0 },
            foreign: [],
          })
          expect(yield* partition(table)).toEqual([])
        }),
      ),
    ),
  )

  for (const optedIn of [false, true]) {
    it.effect(
      `a bounded foreign-only piece ${optedIn ? "deletes" : "keeps"} source versions on each call`,
      () =>
        onCopy(({ store, source, sourcePrefix, table }) =>
          Effect.gen(function* () {
            const row = (yield* stored(table, sk(2)))!
            const ref = pointerOf(row.data)!.ref
            const deleteForeign = optedIn ? { fromTables: [source] } : undefined
            const first = yield* Files.purge(id, { maxRows: 1, deleteForeign })
            expect(first).toEqual({
              complete: false,
              recreated: false,
              rows: { events: 1, snapshots: 0, commands: 0 },
              versions: { listed: 0, deleted: deleteForeign ? 1 : 0, retainedYoung: 0 },
              foreign: deleteForeign ? [] : [ref],
            })
            expect(yield* stored(table, sk(2))).toBeUndefined()
            expect(yield* list(store, sourcePrefix)).toHaveLength(deleteForeign ? 3 : 4)
            const last = yield* Files.purge(id, { deleteForeign })
            expect(last).toMatchObject({ ...empty, versions: { deleted: deleteForeign ? 5 : 2 } })
            expect(last.foreign).toHaveLength(deleteForeign ? 0 : 3)
            expect(yield* list(store, store.prefix)).toHaveLength(deleteForeign ? 0 : 4)
          }),
        ),
    )
  }

  // Interrupt at every boundary of a three-version batch. No listing on
  // either run can hide a version whose row was removed too soon.
  for (const stage of ["piece", "closing"] as const) {
    for (const point of [0, 1, 2, "before", "after"] as const) {
      const where =
        typeof point === "number"
          ? `after deleting ${point} of 3 versions`
          : `${point} its transaction`
      it.effect(`resumes a copied stream interrupted inside the ${stage} ${where}`, () =>
        onCopy(({ store, table, source }) =>
          Effect.gen(function* () {
            const all = yield* partition(table)
            const ends = all.filter((row) => [sk(1), sk(5), snap].includes(row.sk!.S!))
            const batch = stage === "closing" ? ends : all.filter((row) => !ends.includes(row))
            const named = refsOfRows(batch)
            expect(named.size).toBe(3)
            const withoutList = { ...store, list: undefined }
            const purge = Files.purge(id, { deleteForeign: { fromTables: [source] } })
            if (typeof point === "number") {
              const stopped = yield* purge.pipe(
                Effect.provideService(BlobStore, {
                  ...withoutList,
                  delete: (refs) =>
                    Effect.gen(function* () {
                      if (!named.has(refKey(refs[0]!))) return yield* store.delete(refs)
                      expect(refs.map((ref) => refKey(ref)).sort()).toEqual(
                        [...named.keys()].sort(),
                      )
                      if (point > 0) yield* store.delete(refs.slice(0, point))
                      return yield* Effect.interrupt
                    }),
                }),
                Effect.exit,
              )
              expect(Exit.isFailure(stopped) && Cause.hasInterruptsOnly(stopped.cause)).toBe(true)
            } else {
              const held = yield* pause(
                Effect.provideService(purge, BlobStore, withoutList),
                at(stage),
                point,
              )
              yield* held.interrupt
            }

            const rows = yield* partition(table)
            const remaining = stage === "piece" ? ends : []
            const expected = point === "after" ? remaining : stage === "piece" ? all : ends
            const holders = refsOfRows(rows)
            expect(holders).toEqual(refsOfRows(expected))
            const versions = yield* list(store, store.prefix)
            const partial = typeof point === "number" ? 3 - point : 0
            expect(versions).toHaveLength(remaining.length + partial)
            expect(versions.filter((ref) => named.has(refKey(ref)))).toHaveLength(partial)
            for (const ref of versions) expect(holders.has(refKey(ref))).toBe(true)

            const resumed = yield* Effect.provideService(purge, BlobStore, withoutList)
            expect(resumed).toMatchObject({
              ...empty,
              versions: { listed: 0, deleted: rows.length, retainedYoung: 0 },
              foreign: [],
            })
            expect(yield* partition(table)).toEqual([])
            expect(yield* list(store, store.prefix)).toEqual([])
          }),
        ),
      )
    }
  }

  it.effect("a stream that stopped offloading needs a store to delete its own versions", () =>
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
