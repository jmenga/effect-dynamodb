/**
 * #308, docs/designs/stream-purge.md §4. The oldest event and the head
 * carry the fence until they disappear together. Delete the middle from
 * the low end in transactions, so every unmarked event keeps its successor.
 * No cursor, decoded value or change to the append protocol is needed.
 */
import type { AttributeValue, QueryCommandInput, TransactWriteItem } from "@aws-sdk/client-dynamodb"
import {
  type BlobStoreError,
  isAwsTransactionCancelled,
  TRANSACT_WRITE_ITEMS_LIMIT,
  TransactionCancelled,
  ValidationError,
  VersionConflict,
} from "@effect-dynamodb/schema/Errors.js"
import { Clock, Effect, Option, Schedule } from "effect"
import { type BlobRef, BlobStore } from "../BlobStore.js"
import type { DynamoClient, DynamoClientError, DynamoClientService } from "../DynamoClient.js"
import type { PurgeOptions, PurgeReport } from "../EventStore.js"
import { toAttributeMap } from "../Marshaller.js"
import { blobError } from "./BlobCalls.js"
import { STREAM_FAMILY_SK } from "./BlobKeys.js"
import * as Capacity from "./Capacity.js"
import * as Gc from "./GcSupport.js"
import { BASE_DELAY_MS, MAX_RETRIES } from "./Hydrate.js"
import { GUARDED_TRANSACTION_ATTEMPTS } from "./TransactWriteOps.js"
import {
  type Diagnosis,
  diagnosedValidationError,
  diagnoseFailure,
  type KeyAttributes,
  targetsFor,
} from "./WriteDiagnosis.js"

const operation = "EventStore.purge"
const pieceSize = TRANSACT_WRITE_ITEMS_LIMIT - 1
type Row = Record<string, AttributeValue>
type Stream = {
  readonly member: Gc.StreamGcSupport
  readonly table: string
  readonly pk: string
  readonly streamId: string
  readonly commandType: string
  readonly eventSk: (version: number) => string
  readonly eventSkPrefix: string
  readonly commandSkPrefix: string
  readonly snapshotSk: string
  readonly sealed: string
  readonly keys: () => KeyAttributes
}

type End = { readonly row: Row; readonly version: number; readonly mark: boolean | undefined }
type Fence = { readonly oldest: End; readonly head: End; readonly snapshot: Row | undefined }
type Range = { readonly prefix: string } | { readonly low: string; readonly high: string }

const key = (s: Stream, sk: string): Row => ({ pk: { S: s.pk }, sk: { S: sk } })
const keyOf = (row: Row): Row => ({ pk: row.pk!, sk: row.sk! })

/** Read raw attributes, including pointers left by a previous storage config. */
const reads = (s: Stream, client: DynamoClientService) => {
  const { table: TableName, member, sealed } = s
  const get = (sk: string) =>
    Effect.map(
      client.getItem({ TableName, Key: key(s, sk), ConsistentRead: true }),
      (out) => out.Item,
    )
  const snapshot = () =>
    Effect.map(get(s.snapshotSk), (row) =>
      row?.__edd_e__?.S === member.snapshotType ? row : undefined,
    )

  // A filter can leave a page empty, even a Limit: 1 page. Fill one
  // transaction across pages and carry only the continuation key forward.
  const take = (type: string, range: Range, limit: number, start?: Row, forward = true) =>
    Effect.gen(function* () {
      const rows: Array<Row> = []
      const prefix = "prefix" in range
      const isEnd = prefix && type === member.eventType
      let cursor = start
      do {
        const page = yield* client.query({
          TableName,
          ConsistentRead: true,
          ScanIndexForward: forward,
          Limit: limit - rows.length,
          ...(cursor === undefined ? {} : { ExclusiveStartKey: cursor }),
          KeyConditionExpression: prefix
            ? "#pk = :pk AND begins_with(#sk, :prefix)"
            : "#pk = :pk AND #sk BETWEEN :low AND :high",
          FilterExpression: "#type = :type",
          ProjectionExpression: `#pk, #sk, #type, #version, #data${isEnd ? ", #sealed" : ""}`,
          ExpressionAttributeNames: {
            "#pk": "pk",
            "#sk": "sk",
            "#type": "__edd_e__",
            "#version": "version",
            "#data": "data",
            ...(isEnd ? { "#sealed": sealed } : {}),
          },
          ExpressionAttributeValues: toAttributeMap({
            ":pk": s.pk,
            ":type": type,
            ...(prefix ? { ":prefix": range.prefix } : { ":low": range.low, ":high": range.high }),
          }),
        })
        rows.push(...(page.Items ?? []))
        cursor = page.LastEvaluatedKey
      } while (cursor !== undefined && rows.length < limit)
      return { rows, cursor }
    })

  const end = (forward: boolean) =>
    Effect.map(
      take(member.eventType, { prefix: s.eventSkPrefix }, 1, undefined, forward),
      ({ rows }) => {
        const row = rows[0]
        return row === undefined
          ? undefined
          : { row, version: Number(row.version!.N), mark: row[sealed]?.BOOL }
      },
    )
  const ends = Effect.gen(function* () {
    const head = yield* end(false)
    const state = yield* snapshot()
    // Last, so this sight of the fence also guards the closing's objects.
    const oldest = yield* end(true)
    return { head, snapshot: state, oldest }
  })

  const partition = (
    read: (rows: ReadonlyArray<Row>) => void,
    fields?: Partial<QueryCommandInput>,
  ) =>
    Effect.gen(function* () {
      let cursor: Row | undefined
      do {
        const page = yield* client.query({
          TableName,
          ConsistentRead: true,
          KeyConditionExpression: "#pk = :pk",
          ExpressionAttributeNames: { "#pk": "pk" },
          ExpressionAttributeValues: { ":pk": { S: s.pk } },
          ...fields,
          ...(cursor === undefined ? {} : { ExclusiveStartKey: cursor }),
        })
        read(page.Items ?? [])
        cursor = page.LastEvaluatedKey
      } while (cursor !== undefined)
    })

  const referenced = Effect.gen(function* () {
    const refs = new Map<string, BlobRef>()
    yield* partition((rows) => {
      for (const [k, ref] of Gc.refsOfRows(rows)) refs.set(k, ref)
    })
    return refs
  })

  const finalRead = Effect.gen(function* () {
    let found = false
    let recreated = false
    yield* partition(
      (rows) => {
        for (const row of rows) {
          const sk = row.sk!.S!
          const type = row.__edd_e__!.S
          if (type === member.eventType && sk.startsWith(s.eventSkPrefix)) {
            found = true
            if (sk === s.eventSk(1)) recreated = true
          } else if (
            (type === member.snapshotType && sk === s.snapshotSk) ||
            (type === s.commandType && sk.startsWith(s.commandSkPrefix))
          )
            found = true
        }
      },
      {
        FilterExpression: "#type IN (:event, :snapshot, :command)",
        ProjectionExpression: "#sk, #type",
        ExpressionAttributeNames: { "#pk": "pk", "#sk": "sk", "#type": "__edd_e__" },
        ExpressionAttributeValues: toAttributeMap({
          ":pk": s.pk,
          ":event": member.eventType,
          ":snapshot": member.snapshotType,
          ":command": s.commandType,
        }),
      },
    )
    return { complete: !found || recreated, recreated }
  })
  return { ends, get, take, snapshot, referenced, finalRead }
}

const absent = (s: Stream, version: number): TransactWriteItem => ({
  ConditionCheck: {
    TableName: s.table,
    Key: key(s, s.eventSk(version)),
    ConditionExpression: "attribute_not_exists(#pk)",
    ExpressionAttributeNames: { "#pk": "pk" },
  },
})

const marked = (s: Stream, end: End) => ({
  TableName: s.table,
  Key: keyOf(end.row),
  ConditionExpression: "#sealed = :mark",
  ExpressionAttributeNames: { "#sealed": s.sealed },
  ExpressionAttributeValues: { ":mark": { BOOL: end.mark! } },
})

const fenceItems = (s: Stream, { oldest, head, snapshot }: Fence): Array<TransactWriteItem> => {
  const mark = (row: Row, seal: boolean): TransactWriteItem => ({
    Update: {
      TableName: s.table,
      Key: keyOf(row),
      UpdateExpression: seal
        ? "SET #sealed = :true"
        : "SET #sealed = if_not_exists(#sealed, :false)",
      ConditionExpression: "attribute_exists(#pk)",
      ExpressionAttributeNames: { "#pk": "pk", "#sealed": s.sealed },
      ExpressionAttributeValues: { [seal ? ":true" : ":false"]: { BOOL: seal } },
    },
  })
  const items: Array<TransactWriteItem> = []
  if (oldest.version !== head.version && oldest.mark === undefined)
    items.push(mark(oldest.row, false))
  if (snapshot !== undefined && snapshot[s.sealed]?.BOOL !== true) items.push(mark(snapshot, true))
  if (head.mark === true && items.length === 0) return []
  items.unshift(absent(s, head.version + 1))
  if (head.mark !== true) items.unshift(mark(head.row, true))
  return items
}

const deleteSnapshot = (s: Stream, row: Row): TransactWriteItem => {
  const marker = row[s.sealed]
  return {
    Delete: {
      TableName: s.table,
      Key: keyOf(row),
      ConditionExpression:
        "#asOfVersion = :version AND #timestamp = :time AND " +
        (marker === undefined ? "attribute_not_exists(#sealed)" : "#sealed = :mark"),
      ExpressionAttributeNames: {
        "#asOfVersion": "asOfVersion",
        "#timestamp": "timestamp",
        "#sealed": s.sealed,
      },
      ExpressionAttributeValues: {
        ":version": row.asOfVersion!,
        ":time": row.timestamp!,
        ...(marker === undefined ? {} : { ":mark": marker }),
      },
    },
  }
}

/** D23. A single conditional failure or transaction conflict wins over any
 * throttle. Only a purely throttled cancellation is resent without a read. */
const throttled = (error: TransactionCancelled) => {
  let found = false
  for (const reason of error.reasons) {
    if (reason.code === "ThrottlingError" || reason.code === "ProvisionedThroughputExceeded")
      found = true
    else if (reason.code !== undefined && reason.code !== "None") return false
  }
  return found
}

const transact = (
  s: Stream,
  client: DynamoClientService,
  items: Array<TransactWriteItem>,
  committed: () => string | undefined,
) => {
  const skAt = (i: number) => {
    const item = items[i]!
    return (item.Update ?? item.Delete ?? item.ConditionCheck)!.Key!.sk!.S!
  }
  const sent = () => ({
    _tag: "Transaction" as const,
    items,
    targets: () =>
      targetsFor(
        items,
        ["pk", "sk"],
        (i) => {
          const sk = skAt(i)
          return sk === s.snapshotSk
            ? s.member.snapshotType
            : sk.startsWith(s.commandSkPrefix)
              ? s.commandType
              : s.member.eventType
        },
        (i, item) => {
          const sk = skAt(i)
          if (sk === s.snapshotSk) return "the snapshot"
          if (sk.startsWith(s.commandSkPrefix)) return "the command sentinel"
          const version = Number(sk.slice(s.eventSkPrefix.length))
          return `the ${item.ConditionCheck ? "check on " : ""}event at version ${version}`
        },
      ),
  })
  const rewrite = (diagnosis: Diagnosis, original: unknown) =>
    diagnosedValidationError(diagnosis, original, {
      operation,
      entityType: s.member.eventType,
      committed: committed(),
    })
  return Effect.suspend(() => client.transactWriteItems({ TransactItems: items })).pipe(
    Effect.as(true),
    diagnoseFailure({ sent, keys: s.keys, only: ["RepeatedItem"], rewrite }),
    Effect.catchTag(
      "DynamoError",
      (error): Effect.Effect<boolean, DynamoClientError | TransactionCancelled> => {
        if (!isAwsTransactionCancelled(error.cause)) return Effect.fail(error)
        const raw = error.cause.CancellationReasons ?? []
        if (
          raw.some((r) => r?.Code === "ConditionalCheckFailed") ||
          raw.some((r) => r?.Code === "TransactionConflict")
        )
          return Effect.succeed(false)
        return Effect.fail(
          new TransactionCancelled({
            operation: "TransactWriteItems",
            cause: error.cause,
            reasons: raw.map((r) => ({ code: r?.Code, message: r?.Message })),
          }),
        )
      },
    ),
    diagnoseFailure({ sent, keys: s.keys, rewrite }),
    Effect.retry({
      while: (error) => error._tag === "TransactionCancelled" && throttled(error),
      times: MAX_RETRIES,
      schedule: Schedule.jittered(Schedule.exponential(BASE_DELAY_MS)),
    }),
  )
}

type Binding =
  | { readonly kind: "piece"; readonly oldest: End }
  | { readonly kind: "closing"; readonly fence: Fence }
  | { readonly kind: "strays" }

const deletes = (
  s: Stream,
  rows: ReadonlyArray<Row>,
  binding: Binding,
): Array<TransactWriteItem> => {
  if (binding.kind === "closing") {
    const { oldest, head, snapshot } = binding.fence
    const items: Array<TransactWriteItem> = [{ Delete: marked(s, oldest) }]
    if (oldest.version !== head.version) items.push({ Delete: marked(s, head) })
    if (snapshot !== undefined) items.push(deleteSnapshot(s, snapshot))
    items.push(absent(s, head.version + 1))
    return items
  }
  const items = rows.map(
    (row): TransactWriteItem =>
      row.__edd_e__?.S === s.member.snapshotType
        ? deleteSnapshot(s, row)
        : { Delete: { TableName: s.table, Key: keyOf(row) } },
  )
  items.push(
    binding.kind === "strays" ? absent(s, 1) : { ConditionCheck: marked(s, binding.oldest) },
  )
  return items
}

type PurgeFailure =
  | DynamoClientError
  | TransactionCancelled
  | ValidationError
  | VersionConflict
  | BlobStoreError

export const purgeStream = (
  s: Stream,
  options: PurgeOptions,
): Effect.Effect<PurgeReport, PurgeFailure, DynamoClient> => {
  const offloads = s.member.event !== undefined || s.member.snapshot !== undefined
  return Effect.gen(function* () {
    const client = yield* Capacity.client
    const read = reads(s, client)
    const rows = { events: 0, snapshots: 0, commands: 0 }
    const versions = { listed: 0, deleted: 0, retainedYoung: 0 }
    const foreign: Array<BlobRef> = []
    const incomplete: PurgeReport = { complete: false, recreated: false, rows, versions, foreign }
    let remaining = options.maxRows ?? Infinity
    // A new piece has a fresh budget. A successful re-fence after the
    // head moved, for example, must not reset the closing's attempts.
    const races = { fence: 0, piece: 0, closing: 0, strays: 0 }
    const retry = (stage: keyof typeof races) => ++races[stage] < GUARDED_TRANSACTION_ATTEMPTS
    let fences = 0
    const wrote = () => fences + rows.events + rows.commands + rows.snapshots + versions.deleted > 0
    const committed = () =>
      wrote()
        ? `this call already wrote ${fences} fence(s) and deleted ${rows.events} event(s), ` +
          `${rows.snapshots} snapshot(s), ${rows.commands} sentinel(s) and ${versions.deleted} version(s)`
        : undefined

    // No store (or even store lookup) for an inline stream until it meets a
    // pointer. A definition that stopped offloading still owns its old data.
    const named: Array<BlobRef> = []
    const prefixes = new Set<string>()
    let sawPointer = false
    let family: string | undefined
    const segment = () => (family ??= Gc.familySegment(s.table, { S: s.pk }, STREAM_FAMILY_SK))
    const storeFor = (state: boolean, ref?: BlobRef) =>
      Effect.gen(function* () {
        const ctx = {
          operation,
          entityType: state ? s.member.snapshotType : s.member.eventType,
          attribute: state ? "state" : "data",
          committed: wrote(),
        }
        const store = yield* Effect.serviceOption(BlobStore)
        if (Option.isNone(store))
          return yield* blobError(ctx, "delete", "NotProvided", ref, undefined)
        return { store: store.value, ctx }
      })

    // A version is owned by one row. Free it while that row can still name
    // it on resumption, but only after observing the fence AFTER the row
    // read. The closing already did this by reading the oldest event last.
    const remove = (batch: ReadonlyArray<Row>, binding: Binding) =>
      Effect.gen(function* () {
        const own: Array<BlobRef> = []
        const copied: Array<BlobRef> = []
        const families = new Set<string>()
        let state = false
        for (const row of batch) {
          if (row.__edd_e__?.S === s.commandType) continue
          const isState = row.__edd_e__?.S === s.member.snapshotType
          const pointer = Gc.pointerOf(isState ? row.state : row.data)
          if (pointer === undefined) continue
          sawPointer = true
          if (own.length === 0) state = isState
          const leading = Gc.leadingPrefix(pointer.ref.key, segment(), Gc.FAMILY_REST)
          if (leading === undefined) copied.push(pointer.ref)
          else {
            own.push(pointer.ref)
            families.add(leading + segment())
          }
        }
        if (own.length + copied.length > 0) {
          const { store, ctx } = yield* storeFor(state, own[0] ?? copied[0])
          if (own.length > 0) {
            if (binding.kind === "piece") {
              const current = yield* read.get(s.eventSk(binding.oldest.version))
              if (current?.[s.sealed]?.BOOL !== binding.oldest.mark) return false
            } else if (binding.kind === "strays" && (yield* read.get(s.eventSk(1))) !== undefined) {
              return false
            }
            yield* Gc.deleteRefs(store, ctx, own)
            versions.deleted += own.length
          }
        }
        if (!(yield* transact(s, client, deletes(s, batch, binding), committed))) return false
        races[binding.kind] = 0
        for (const row of batch) {
          if (row.__edd_e__?.S === s.member.eventType) rows.events++
          else if (row.__edd_e__?.S === s.member.snapshotType) rows.snapshots++
          else rows.commands++
        }
        if (binding.kind !== "closing") remaining -= batch.length
        foreign.push(...copied)
        named.push(...own)
        for (const prefix of families) prefixes.add(prefix)
        return true
      })

    // Only spend the budget on committed pieces. At zero, probe for one
    // more row so a call that spent its last slot can still close.
    const drain = (type: string, range: Range, binding: Binding, snapshot?: Row) =>
      Effect.gen(function* () {
        let cursor: Row | undefined
        let state = snapshot
        for (;;) {
          const limit = Math.min(pieceSize, Math.max(1, remaining))
          const batch: Array<Row> = []
          if (state !== undefined) {
            batch.push(state)
            state = undefined
          }
          const full = batch.length === limit
          if (!full) {
            const page = yield* read.take(type, range, limit - batch.length, cursor)
            cursor = page.cursor
            batch.push(...page.rows)
          }
          if (batch.length === 0) return "done" as const
          if (remaining === 0) {
            // No transaction will check event 1. Don't invite a caller to
            // loop on the new stream's snapshot or command sentinels.
            if (binding.kind === "strays" && (yield* read.get(s.eventSk(1))) !== undefined)
              return "done" as const
            return "bounded" as const
          }
          if (!(yield* remove(batch, binding))) return "race" as const
          if (!full && cursor === undefined) return "done" as const
        }
      })

    const commands = { prefix: s.commandSkPrefix }
    let retired = false
    let closed = false
    for (;;) {
      const { head, oldest, snapshot } = yield* read.ends
      if (closed || head === undefined || oldest === undefined) {
        // Once empty, never start purging a stream that appeared meanwhile.
        if (oldest !== undefined) break
        closed = true
        const result = yield* drain(s.commandType, commands, { kind: "strays" }, snapshot)
        if (result === "done") break
        if (result === "race" && retry("strays")) continue
        return incomplete
      }
      const inProgress = oldest.mark !== undefined && oldest.version !== head.version
      if (
        !wrote() &&
        !inProgress &&
        options.expectedVersion !== undefined &&
        options.expectedVersion !== head.version
      ) {
        return yield* new VersionConflict({
          streamName: s.member.name,
          streamId: s.streamId,
          expectedVersion: options.expectedVersion,
          actualVersion: head.version,
        })
      }
      if (retired && oldest.mark === undefined) break
      // An existing fence counts even when a new head or snapshot still
      // needs marking and another call closes first.
      if (oldest.mark !== undefined) retired = true
      const fence = fenceItems(s, { head, oldest, snapshot })
      if (fence.length > 0) {
        if (!(yield* transact(s, client, fence, committed))) {
          if (retry("fence")) continue
          return incomplete
        }
        fences++
        races.fence = 0
      }
      retired = true
      const binding: Binding = {
        kind: "piece",
        oldest: { ...oldest, mark: oldest.version === head.version || (oldest.mark ?? false) },
      }
      if (head.version - oldest.version >= 2) {
        const middle = yield* drain(
          s.member.eventType,
          {
            low: s.eventSk(oldest.version + 1),
            high: s.eventSk(head.version - 1),
          },
          binding,
        )
        if (middle !== "done") {
          if (middle === "race" && retry("piece")) continue
          return incomplete
        }
      }
      const sentinels = yield* drain(s.commandType, commands, binding)
      if (sentinels !== "done") {
        if (sentinels === "race" && retry("piece")) continue
        return incomplete
      }

      // Re-read before closing. A writer outside the append protocol can
      // move the head or replace the snapshot. Re-fence and drain again.
      const last = yield* read.ends
      if (last.oldest !== undefined && last.oldest.mark === undefined) break
      if (
        last.oldest === undefined ||
        last.head === undefined ||
        last.oldest.version !== oldest.version ||
        last.head.version !== head.version ||
        last.head.mark !== true ||
        (last.snapshot !== undefined && last.snapshot[s.sealed]?.BOOL !== true)
      ) {
        if (retry("closing")) continue
        return incomplete
      }
      const ends = [last.oldest.row]
      if (last.head.version !== last.oldest.version) ends.push(last.head.row)
      if (last.snapshot !== undefined) ends.push(last.snapshot)
      if (
        !(yield* remove(ends, {
          kind: "closing",
          fence: { oldest: last.oldest, head: last.head, snapshot: last.snapshot },
        }))
      ) {
        if (retry("closing")) continue
        return incomplete
      }
      closed = true
      const strays = yield* drain(
        s.commandType,
        commands,
        { kind: "strays" },
        yield* read.snapshot(),
      )
      if (strays === "done") break
      if (strays === "race" && retry("strays")) continue
      return incomplete
    }

    if (offloads || sawPointer) {
      const { store, ctx } = yield* storeFor(
        s.member.event === undefined && s.member.snapshot !== undefined,
      )
      // Without list, the pieces already freed the named versions (D8, D15).
      // Only a listing needs the partition's remaining references.
      if (store.list !== undefined) {
        // A concurrent upload may land during a long read. Judge its age
        // at the START of that read. Every type in the partition protects refs.
        const now = yield* Clock.currentTimeMillis
        const referenced = yield* read.referenced
        prefixes.add((s.member.prefix ?? store.prefix) + segment())
        const result = yield* Gc.purgeVersions({ store, ctx, named, prefixes, referenced, now })
        versions.listed = result.listed
        versions.deleted += result.deleted
        versions.retainedYoung = result.retainedYoung
      }
    }
    return { rows, versions, foreign, ...(yield* read.finalRead) }
  }).pipe(
    Effect.catchTag(
      "BlobStoreError",
      (cause): Effect.Effect<never, ValidationError | BlobStoreError> =>
        Effect.fail(
          offloads
            ? cause
            : new ValidationError({ operation, entityType: s.member.eventType, cause }),
        ),
    ),
  )
}
