/**
 * #308, docs/designs/stream-purge.md §4. The oldest event and the head
 * carry one purge token until they disappear together. Delete the middle from
 * the low end in transactions, so every unmarked event keeps its successor.
 * No cursor, decoded value or change to the append protocol is needed.
 */
import type { AttributeValue, QueryCommandInput, TransactWriteItem } from "@aws-sdk/client-dynamodb"
import {
  type BlobStoreError,
  isAwsTransactionCancelled,
  TRANSACT_WRITE_ITEMS_LIMIT,
  TransactionCancelled,
  UncoveredForeignVersions,
  ValidationError,
  VersionConflict,
} from "@effect-dynamodb/schema/Errors.js"
import { Clock, Effect, Option, Schedule } from "effect"
import { type BlobRef, BlobStore } from "../BlobStore.js"
import type { DynamoClient, DynamoClientError, DynamoClientService } from "../DynamoClient.js"
import type { PurgeOptions, PurgeReport } from "../EventStore.js"
import { toAttributeMap } from "../Marshaller.js"
import { blobError } from "./BlobCalls.js"
import { HASHED_KEY_BYTES, objectKey, STREAM_FAMILY_SK } from "./BlobKeys.js"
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
/** A seal can recur under a reused id. Only the purge writes this token. */
export const PURGE_TOKEN_ATTRIBUTE = "__edd_pt__"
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
  readonly makeToken: Effect.Effect<string>
  readonly keys: () => KeyAttributes
}

type End = { readonly row: Row; readonly version: number; readonly mark: boolean | undefined }
type Fence = { readonly oldest: End; readonly head: End; readonly snapshot: Row | undefined }
type Range = { readonly prefix: string } | { readonly low: string; readonly high: string }

const key = (s: Stream, sk: string): Row => ({ pk: { S: s.pk }, sk: { S: sk } })
const keyOf = (row: Row): Row => ({ pk: row.pk!, sk: row.sk! })
const tokenOf = (row: Row | undefined) => row?.[PURGE_TOKEN_ATTRIBUTE]?.S
const sealedWith = (s: Stream, row: Row, token: string) =>
  row[s.sealed]?.BOOL === true && tokenOf(row) === token

// D14. Replay the writer's key derivation for this field. A restore can
// change the leading prefix. An empty version would add a delete marker on S3.
const pinnedSourceVersion = (
  ref: BlobRef,
  row: Row,
  attribute: "data" | "state",
  fromTables: ReadonlyArray<string>,
) => {
  if (ref.version === "") return false
  const hashes = ref.key.slice(-HASHED_KEY_BYTES)
  const target = {
    pk: { S: row.pk!.S! },
    familySk: STREAM_FAMILY_SK,
    rowSk: { S: row.sk!.S! },
    attribute,
  }
  return fromTables.some((table) => objectKey("", { table, ...target }) === hashes)
}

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
          ProjectionExpression: `#pk, #sk, #type, #version, #data${isEnd ? ", #sealed, #pt" : ""}`,
          ExpressionAttributeNames: {
            "#pk": "pk",
            "#sk": "sk",
            "#type": "__edd_e__",
            "#version": "version",
            "#data": "data",
            ...(isEnd ? { "#sealed": sealed, "#pt": PURGE_TOKEN_ATTRIBUTE } : {}),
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

const absent = (s: Stream, sk: string): TransactWriteItem => ({
  ConditionCheck: {
    TableName: s.table,
    Key: key(s, sk),
    ConditionExpression: "attribute_not_exists(#pk)",
    ExpressionAttributeNames: { "#pk": "pk" },
  },
})

// Match reads().snapshot(): another member's row at this key may stay.
const noSnapshot = (s: Stream): TransactWriteItem => ({
  ConditionCheck: {
    TableName: s.table,
    Key: key(s, s.snapshotSk),
    ConditionExpression: "attribute_not_exists(#pk) OR #type <> :snapshotType",
    ExpressionAttributeNames: { "#pk": "pk", "#type": "__edd_e__" },
    ExpressionAttributeValues: { ":snapshotType": { S: s.member.snapshotType } },
  },
})

const marked = (s: Stream, end: End, token: string) => ({
  TableName: s.table,
  Key: keyOf(end.row),
  ConditionExpression: "#sealed = :mark AND #pt = :token",
  ExpressionAttributeNames: { "#sealed": s.sealed, "#pt": PURGE_TOKEN_ATTRIBUTE },
  ExpressionAttributeValues: { ":mark": { BOOL: end.mark! }, ":token": { S: token } },
})

const fenceItems = (
  s: Stream,
  { oldest, head, snapshot }: Fence,
  token: string,
): Array<TransactWriteItem> => {
  const mark = (row: Row, seal: boolean): TransactWriteItem => ({
    Update: {
      TableName: s.table,
      Key: keyOf(row),
      UpdateExpression: seal
        ? "SET #sealed = :true, #pt = :token"
        : "SET #sealed = if_not_exists(#sealed, :false), #pt = :token",
      ConditionExpression: "attribute_exists(#pk) AND attribute_not_exists(#pt)",
      ExpressionAttributeNames: { "#pk": "pk", "#sealed": s.sealed, "#pt": PURGE_TOKEN_ATTRIBUTE },
      ExpressionAttributeValues: {
        [seal ? ":true" : ":false"]: { BOOL: seal },
        ":token": { S: token },
      },
    },
  })
  // D32. An opener must claim even an already sealed row. An extension
  // must still own L when it stamps a new head or replacement snapshot.
  const opening = tokenOf(oldest.row) === undefined
  const distinct = oldest.version !== head.version
  const markHead = opening || (distinct && !sealedWith(s, head.row, token))
  const markSnapshot = snapshot !== undefined && !sealedWith(s, snapshot, token)
  if (!markHead && !markSnapshot) return []
  const items: Array<TransactWriteItem> = [absent(s, s.eventSk(head.version + 1))]
  if (markHead) items.unshift(mark(head.row, true))
  if (!opening) items.push({ ConditionCheck: marked(s, oldest, token) })
  else if (distinct) items.push(mark(oldest.row, false))
  if (markSnapshot) items.push(mark(snapshot, true))
  return items
}

const deleteSnapshot = (s: Stream, row: Row, token?: string): TransactWriteItem => {
  const marker = row[s.sealed]
  return {
    Delete: {
      TableName: s.table,
      Key: keyOf(row),
      ConditionExpression:
        "#asOfVersion = :version AND #timestamp = :time AND " +
        (marker === undefined ? "attribute_not_exists(#sealed)" : "#sealed = :mark") +
        (token === undefined ? "" : " AND #pt = :token"),
      ExpressionAttributeNames: {
        "#asOfVersion": "asOfVersion",
        "#timestamp": "timestamp",
        "#sealed": s.sealed,
        ...(token === undefined ? {} : { "#pt": PURGE_TOKEN_ATTRIBUTE }),
      },
      ExpressionAttributeValues: {
        ":version": row.asOfVersion!,
        ":time": row.timestamp!,
        ...(marker === undefined ? {} : { ":mark": marker }),
        ...(token === undefined ? {} : { ":token": { S: token } }),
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

type Guard =
  | { readonly kind: "piece"; readonly oldest: End; readonly token: string }
  | { readonly kind: "strays" }

type Binding = Guard | { readonly kind: "closing"; readonly fence: Fence; readonly token: string }

const deletes = (
  s: Stream,
  rows: ReadonlyArray<Row>,
  binding: Binding,
): Array<TransactWriteItem> => {
  if (binding.kind === "closing") {
    const { oldest, head, snapshot } = binding.fence
    const items: Array<TransactWriteItem> = [{ Delete: marked(s, oldest, binding.token) }]
    if (oldest.version !== head.version) items.push({ Delete: marked(s, head, binding.token) })
    // A snapshot can appear and even acquire this token after our last read.
    // Retry with it inside the fence instead of leaving it behind on a reused id.
    items.push(
      snapshot === undefined ? noSnapshot(s) : deleteSnapshot(s, snapshot, binding.token),
      absent(s, s.eventSk(head.version + 1)),
    )
    return items
  }
  const items = rows.map(
    (row): TransactWriteItem =>
      row.__edd_e__?.S === s.member.snapshotType
        ? deleteSnapshot(s, row)
        : { Delete: { TableName: s.table, Key: keyOf(row) } },
  )
  items.push(
    binding.kind === "strays"
      ? absent(s, s.eventSk(1))
      : { ConditionCheck: marked(s, binding.oldest, binding.token) },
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
    const fromTables = options.deleteForeign?.fromTables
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
    const storeContext = (state: boolean) => ({
      operation,
      entityType: state ? s.member.snapshotType : s.member.eventType,
      attribute: state ? "state" : "data",
      committed: wrote(),
    })

    // D27. The closing reads L last and checks all its rows together.
    const stillBound = (binding: Guard) =>
      Effect.gen(function* () {
        if (binding.kind === "strays") return (yield* read.get(s.eventSk(1))) === undefined
        const current = yield* read.get(s.eventSk(binding.oldest.version))
        return (
          current?.[s.sealed]?.BOOL === binding.oldest.mark && tokenOf(current) === binding.token
        )
      })

    // D8, D14. Free pinned versions while the rows still name them on
    // resumption. A copy may share versions with its source. Only an explicit
    // opt-in includes those refs, never their prefixes, in the store work.
    const remove = (batch: ReadonlyArray<Row>, binding: Binding) =>
      Effect.gen(function* () {
        const own: Array<BlobRef> = []
        const copied: Array<BlobRef> = []
        const retained: Array<BlobRef> = []
        const families = new Set<string>()
        let state = false
        for (const row of batch) {
          if (row.__edd_e__?.S === s.commandType) continue
          const isState = row.__edd_e__?.S === s.member.snapshotType
          const attribute = isState ? "state" : "data"
          const pointer = Gc.pointerOf(row[attribute])
          if (pointer === undefined) continue
          const { ref } = pointer
          const leading = Gc.leadingPrefix(ref.key, segment(), Gc.FAMILY_REST)
          // Use the first ref sent to the store for error context, own first.
          if (leading !== undefined) {
            if (own.length === 0) state = isState
            own.push(ref)
            families.add(leading + segment())
          } else if (
            fromTables !== undefined &&
            pinnedSourceVersion(ref, row, attribute, fromTables)
          ) {
            if (own.length === 0 && copied.length === 0) state = isState
            copied.push(ref)
          } else retained.push(ref)
        }
        const refs = copied.length > 0 ? own.concat(copied) : own
        // D33. A stale call must neither delete nor report a replacement's refs.
        const refuse = options.onForeign === "fail" && retained.length > 0
        if (
          (refuse || refs.length > 0) &&
          binding.kind !== "closing" &&
          !(yield* stillBound(binding))
        )
          return false
        if (refuse) {
          return yield* new ValidationError({
            operation,
            entityType: s.member.eventType,
            cause: new UncoveredForeignVersions({
              streamName: s.member.name,
              streamId: s.streamId,
              refs: retained,
              committed: committed(),
            }),
          })
        }
        if (refs.length > 0) {
          const ctx = storeContext(state)
          const store = yield* Effect.serviceOption(BlobStore)
          if (Option.isNone(store))
            return yield* blobError(ctx, "delete", "NotProvided", refs[0], undefined)
          // BlobStore.delete is idempotent. A retry counts even a version
          // the interrupted call already removed. Never fetch it first.
          yield* Gc.deleteRefs(store.value, ctx, refs)
          versions.deleted += refs.length
        }
        if (refs.length + retained.length > 0) sawPointer = true
        if (!(yield* transact(s, client, deletes(s, batch, binding), committed))) return false
        races[binding.kind] = 0
        for (const row of batch) {
          if (row.__edd_e__?.S === s.member.eventType) rows.events++
          else if (row.__edd_e__?.S === s.member.snapshotType) rows.snapshots++
          else rows.commands++
        }
        if (binding.kind !== "closing") remaining -= batch.length
        foreign.push(...retained)
        named.push(...own)
        for (const prefix of families) prefixes.add(prefix)
        return true
      })

    // Only spend the budget on committed pieces. At zero, probe for one
    // more row so a call that spent its last slot can still close.
    const drain = (type: string, range: Range, binding: Guard, snapshot?: Row) =>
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
          if (remaining === 0) return "bounded" as const
          if (!(yield* remove(batch, binding))) return "race" as const
          if (!full && cursor === undefined) return "done" as const
        }
      })

    const finish = Effect.gen(function* () {
      if (offloads || sawPointer) {
        // An inline definition may have seen only retained foreign pointers.
        // Still clean up its own family if a listing is available.
        const store = Option.getOrUndefined(yield* Effect.serviceOption(BlobStore))
        if (store?.list !== undefined) {
          const ctx = storeContext(s.member.event === undefined && s.member.snapshot !== undefined)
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
    })

    // At maxRows and after the last lost race there is no next transaction
    // to check the fence. Never invite a caller to loop on a replacement.
    const stop = (guard: Guard) =>
      Effect.flatMap(stillBound(guard), (active) => (active ? Effect.succeed(incomplete) : finish))

    const commands = { prefix: s.commandSkPrefix }
    const noEvents = { kind: "strays" } as const
    let heldToken: string | undefined
    let closed = false
    for (;;) {
      const { head, oldest, snapshot } = yield* read.ends
      if (closed || head === undefined || oldest === undefined) {
        // Once empty, never start purging a stream that appeared meanwhile.
        if (oldest !== undefined) break
        closed = true
        const result = yield* drain(s.commandType, commands, noEvents, snapshot)
        if (result === "done") break
        if (result === "race" && retry("strays")) continue
        return yield* stop(noEvents)
      }
      // The three reads can straddle a close and re-creation. Keep the
      // first token observed, even if it was on the head or snapshot.
      heldToken ??= tokenOf(head.row) ?? tokenOf(snapshot) ?? tokenOf(oldest.row)
      if (heldToken !== tokenOf(oldest.row)) break
      if (
        !wrote() &&
        heldToken === undefined &&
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
      // A proposed token belongs to this call only if the opening commits.
      // On a lost race read again and adopt the winner's token.
      const token = heldToken ?? (yield* s.makeToken)
      const binding: Guard = {
        kind: "piece",
        oldest: { ...oldest, mark: oldest.version === head.version || (oldest.mark ?? false) },
        token,
      }
      const fence = fenceItems(s, { head, oldest, snapshot }, token)
      if (fence.length > 0) {
        if (!(yield* transact(s, client, fence, committed))) {
          if (retry("fence")) continue
          if (heldToken === undefined) return incomplete
          return yield* stop(binding)
        }
        fences++
        races.fence = 0
      }
      heldToken = token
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
          return yield* stop(binding)
        }
      }
      const sentinels = yield* drain(s.commandType, commands, binding)
      if (sentinels !== "done") {
        if (sentinels === "race" && retry("piece")) continue
        return yield* stop(binding)
      }

      // Re-read before closing. A writer outside the append protocol can
      // move the head or replace the snapshot. Re-fence and drain again.
      const last = yield* read.ends
      if (last.oldest !== undefined && tokenOf(last.oldest.row) !== token) break
      if (
        last.oldest === undefined ||
        last.head === undefined ||
        last.oldest.version !== oldest.version ||
        last.oldest.mark !== binding.oldest.mark ||
        last.head.version !== head.version ||
        !sealedWith(s, last.head.row, token) ||
        (last.snapshot !== undefined && !sealedWith(s, last.snapshot, token))
      ) {
        if (retry("closing")) continue
        return yield* stop(binding)
      }
      const ends = [last.oldest.row]
      if (last.head.version !== last.oldest.version) ends.push(last.head.row)
      if (last.snapshot !== undefined) ends.push(last.snapshot)
      if (
        !(yield* remove(ends, {
          kind: "closing",
          fence: { oldest: last.oldest, head: last.head, snapshot: last.snapshot },
          token,
        }))
      ) {
        if (retry("closing")) continue
        return yield* stop(binding)
      }
      closed = true
      const strays = yield* drain(s.commandType, commands, noEvents, yield* read.snapshot())
      if (strays === "done") break
      if (strays === "race" && retry("strays")) continue
      return yield* stop(noEvents)
    }

    return yield* finish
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
