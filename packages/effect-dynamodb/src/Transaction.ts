/**
 * Transaction — TransactGetItems and TransactWriteItems for atomic multi-item operations.
 *
 * DynamoDB transactions support up to 100 items. TransactWriteItems costs 2x WCU.
 * Each item can appear only once per transaction.
 *
 * v2 API: accepts Entity operation intermediates directly (EntityGet, EntityPut,
 * EntityDelete) instead of manual { entity, key/item } objects.
 * transactGet returns a typed tuple inferred per-position.
 */

import type { AttributeValue } from "@aws-sdk/client-dynamodb"
import {
  type BlobStoreError,
  type ConcurrentModification,
  type ConditionalCheckFailed,
  DynamoError,
  type ItemNotFound,
  isAwsTransactionCancelled,
  type OptimisticLockError,
  type RefNotFound,
  TransactionCancelled,
  type TransactionOverflow,
  type UniqueConstraintViolation,
  ValidationError,
} from "@effect-dynamodb/schema/Errors.js"
import { Effect, Function as Fn } from "effect"
import type { DynamoClient, DynamoClientError } from "./DynamoClient.js"
import type { TransactableInfo } from "./Entity.js"
import { extractTransactable, lifecycleRefusal, refuseLifecycleOps } from "./Entity.js"
import type { ExpressionResult } from "./Expression.js"
import * as BlobLedger from "./internal/BlobLedger.js"
import type { AnyGet, GetBlobErrors, GetSuccess, WriteOpBlobErrors } from "./internal/BoundCrud.js"
import * as Capacity from "./internal/Capacity.js"
import {
  comparedOperandsOf,
  markUnsent,
  operandAsStored,
  type StoredFormAt,
  unsentIn,
} from "./internal/Expr.js"
import { packedCompiledRefusal } from "./internal/Packed.js"
import {
  composePrimaryKeyOrFail,
  getRejectReason,
  isProjectionTombstone,
  loadGetRows,
  resolveTableNames,
  underCaptured,
} from "./internal/TransactableOps.js"
import {
  type AppendWriteOp,
  buildTransactWriteItems,
  type ConditionCheckOp,
  ConditionCheckTypeId,
  GUARDED_TRANSACTION_ATTEMPTS,
  judgeCancellation,
  planTransactWriteOps,
  prepareTransactWriteOps,
  type TransactWriteOp,
  type TransactWriteUpdateOp,
} from "./internal/TransactWriteOps.js"
import {
  type Diagnosis,
  diagnosedValidationError,
  diagnoseFailure,
  diagnosisOf,
  transactItemTarget,
  withCause,
  withDiagnosis,
} from "./internal/WriteDiagnosis.js"
import { fromAttributeMap, toAttributeMap, toAttributeValue } from "./Marshaller.js"
import type { TableConfig } from "./Table.js"

// ---------------------------------------------------------------------------
// ConditionCheck — composable from EntityGet + condition expression
//
// Defined in `internal/TransactWriteOps.ts` (shared with EventStore's
// `additionalItems`) and re-exported here so the public surface is unchanged.
// ---------------------------------------------------------------------------

export {
  ConditionCheckTypeId,
  type ConditionCheckOp,
  type TransactWriteOp,
  type TransactWriteUpdateOp,
}

/**
 * Create a conditionCheck operation from a get descriptor and a condition.
 * The descriptor is never executed — it is used purely as a typed key resolver.
 *
 * Accepts the unbound `EntityGet` intermediate or the `BoundGet` returned by
 * `db.entities.X.get(...)`. The bound form is the only read descriptor an
 * entity authored with the pure `@effect-dynamodb/schema` `Entity.make` can
 * produce, and a condition check on a row you are not writing is the standard
 * way to assert a cross-entity invariant inside one transaction (#108).
 *
 * A lifecycle descriptor such as `getVersion` cannot check the live row.
 * The enclosing write fails with `ValidationError` (`[EDD-9202]`).
 *
 * Works in pipe: `Users.get(key).pipe(Transaction.check(expr))`
 * Or data-first: `Transaction.check(db.entities.Users.get(key), expr)`
 */
export const check: {
  (condition: ExpressionResult): (self: AnyGet) => ConditionCheckOp
  (self: AnyGet, condition: ExpressionResult): ConditionCheckOp
} = Fn.dual(2, (self: AnyGet, condition: ExpressionResult): ConditionCheckOp => {
  const info = extractTransactable(self)
  const refusal = lifecycleRefusal([self], "Transaction.check")
  if (info && refusal) {
    // This is a synchronous descriptor. Fail on the enclosing write's error
    // channel, even when an untyped caller supplied a delete-shaped purge.
    return {
      [ConditionCheckTypeId]: ConditionCheckTypeId,
      _entity: info.entity,
      _key: info.key!,
      _condition: condition,
      _lifecycleRefusal: refusal,
    }
  }
  if (!info || info.opType !== "get") {
    // Sync API — there is no error channel to fail into, so this stays a throw.
    throw new Error(getRejectReason("Transaction.check"))
  }
  // A value that is no compiled condition (a string) goes on as given, refused where it's sent,
  // as on 1.40.0.
  const stored =
    typeof condition?.expression === "string"
      ? storedOperands(
          info.entity._storedFormAt,
          condition,
          storedNames(info.entity._resolveDbName, condition),
        )
      : condition
  // A condition compiled without a `__proto__` entry (`EDD-9165`) stays refused when sent.
  const unsent = unsentIn(condition)
  if (unsent !== undefined) markUnsent(stored, unsent)
  // A packed field may be tested only as a whole (`[EDD-9076]`, #147).
  const refused = packedCompiledRefusal(
    stored.expression,
    stored.names,
    info.entity._packedGuards ?? [],
    "condition check",
  )
  if (refused !== undefined) throw new Error(refused)
  return {
    [ConditionCheckTypeId]: ConditionCheckTypeId,
    _entity: info.entity,
    _key: info.key!,
    _condition: stored,
  }
})

/**
 * A compiled condition naming the attributes the entity stores (#236). The expression builders
 * (`Expression.condition`) have no entity, so a name is the one they were given: a model field
 * stored under another name (`field: "renamed"`) was named as the field, which no row holds.
 * A name placeholder used only at the start of a document path (an attribute, not a property
 * below one) whose name is such a field names its stored attribute; every other name is sent as
 * given, as is a condition holding none.
 */
const storedNames = (
  resolve: (domainName: string) => string,
  condition: ExpressionResult,
): ExpressionResult => {
  const heads = new Set<string>()
  const below = new Set<string>()
  for (const match of condition.expression.matchAll(/#[A-Za-z0-9_]+/g)) {
    const before = condition.expression.slice(0, match.index).trimEnd()
    ;(before.endsWith(".") ? below : heads).add(match[0])
  }
  let names: Record<string, string> | undefined
  for (const [key, name] of Object.entries(condition.names)) {
    if (!heads.has(key) || below.has(key)) continue
    const attribute: unknown = resolve(name)
    if (typeof attribute !== "string" || attribute === name) continue
    names ??= { ...condition.names }
    names[key] = attribute
  }
  return names === undefined ? condition : { ...condition, names }
}

/**
 * A compiled condition with each operand that is one of Effect's instances (a `DateTime`, a
 * `BigDecimal`, a `Duration`, an `Option`, a `Redacted`, …), a `Date` or a primitive its field
 * stores as another type (`3` on a `NumberFromString`) in the form its field stores it (#236), as a
 * condition on the entity sends it (`operandAsStored`, #242). The builder has no entity, so it
 * marshalled the instance as its own map, which no row holds. Only a
 * condition `Expression.condition` built carries its operands (`comparedOperandsOf`); every other
 * operand, every other condition, and one whose field's stored form the schema doesn't determine
 * are sent as given.
 */
const storedOperands = (
  storedAt: StoredFormAt,
  built: ExpressionResult,
  condition: ExpressionResult,
): ExpressionResult => {
  let values: Record<string, AttributeValue> | undefined
  for (const { placeholder, name, value } of comparedOperandsOf(built) ?? []) {
    const stored = operandAsStored(storedAt, [name], value, "value")
    if (Object.is(stored, value)) continue
    values ??= { ...condition.values }
    values[placeholder] = toAttributeValue(stored)
  }
  return values === undefined ? condition : { ...condition, values }
}

// ---------------------------------------------------------------------------
// TransactGet — typed tuple return
// ---------------------------------------------------------------------------

/**
 * Map a tuple of get descriptors to a tuple of (A | undefined) results.
 * Each position extracts the model type A from whichever descriptor it holds.
 */
type TransactGetResult<T extends ReadonlyArray<AnyGet>> = {
  -readonly [K in keyof T]: GetSuccess<T[K]> | undefined
}

/**
 * Atomically get up to 100 items across entities/tables.
 * Returns a typed tuple where each position is `ModelType | undefined`.
 *
 * Accepts the unbound `EntityGet` intermediate or the `BoundGet` returned by
 * `db.entities.X.get(...)` — the latter is the only read descriptor available
 * for entities authored with the pure `@effect-dynamodb/schema` `Entity.make`
 * (#108).
 *
 * ```typescript
 * const [user, post] = yield* Transaction.transactGet([
 *   Users.get({ userId: "u-1" }),
 *   db.entities.Posts.get({ postId: "p-1" }),
 * ])
 * // user: User | undefined, post: Post | undefined
 * ```
 */
export const transactGet = <const T extends ReadonlyArray<AnyGet>>(
  items: T,
): Effect.Effect<
  TransactGetResult<T>,
  DynamoClientError | ValidationError | TransactionCancelled | GetBlobErrors<T[number]>,
  DynamoClient | TableConfig
> =>
  Capacity.operation("Transaction.transactGet", undefined, transactGetCore(items)) as Effect.Effect<
    TransactGetResult<T>,
    DynamoClientError | ValidationError | TransactionCancelled | GetBlobErrors<T[number]>,
    DynamoClient | TableConfig
  >

const transactGetCore = <const T extends ReadonlyArray<AnyGet>>(
  items: T,
): Effect.Effect<
  TransactGetResult<T>,
  DynamoClientError | ValidationError | TransactionCancelled | BlobStoreError,
  DynamoClient | TableConfig
> =>
  Effect.gen(function* () {
    // Cast rationale: same as Batch.get — empty array satisfies any mapped tuple type
    if (items.length === 0) return [] as unknown as TransactGetResult<T>
    const client = yield* Capacity.client

    // Unwrap each position to its get descriptor. A rejection belongs on the
    // error channel, not as a defect — the caller can neither catch nor
    // discriminate a thrown Error.
    yield* refuseLifecycleOps(items, "transactGet")
    const infos: Array<TransactableInfo> = []
    for (const item of items) {
      const info = extractTransactable(item)
      if (!info || info.opType !== "get") {
        return yield* new ValidationError({
          entityType: "unknown",
          operation: "transactGet",
          cause: getRejectReason("Transaction.transactGet"),
        })
      }
      infos.push(info)
    }

    const tableNames = yield* resolveTableNames(infos)

    const transactItems = yield* Effect.forEach(infos, (info) =>
      Effect.map(composePrimaryKeyOrFail(info.entity, info.key!, "transactGet"), (key) => ({
        Get: { TableName: tableNames.get(info.entity)!, Key: toAttributeMap(key) },
      })),
    )

    const result = yield* client.transactGetItems({ TransactItems: transactItems }).pipe(
      Effect.mapError((error) => {
        if (isAwsTransactionCancelled(error.cause)) {
          return new TransactionCancelled({
            operation: "TransactGetItems",
            reasons: (error.cause.CancellationReasons ?? []).map((r) => ({
              code: r?.Code,
              message: r?.Message,
            })),
            cause: error.cause,
          }) as DynamoClientError | TransactionCancelled
        }
        return error as DynamoClientError | TransactionCancelled
      }),
      // Over DynamoDB's 100 items, or one item read twice: rejected by
      // DynamoDB, confirmed against the request (#144).
      diagnoseFailure({
        sent: () => ({
          _tag: "TransactGet",
          count: transactItems.length,
          targets: () =>
            transactItems.map((item, index) => {
              const entity = infos[index]!.entity
              const primary = entity.indexes.primary!
              return transactItemTarget(
                item,
                item.Get.TableName,
                [primary.pk.field, primary.sk.field],
                entity.entityType,
                `get ${index} (${entity.entityType})`,
              )
            }),
        }),
        rewrite: (diagnosis, original) =>
          diagnosis._tag === "TooManyItems"
            ? new DynamoError({
                operation: "TransactGetItems",
                cause: withCause(
                  `TransactGetItems supports a maximum of ${diagnosis.limit} items; ` +
                    `the request holds ${diagnosis.count}`,
                  original,
                ),
              })
            : diagnosis._tag === "RepeatedItem"
              ? new DynamoError({
                  operation: "TransactGetItems",
                  cause: withCause(
                    `TransactGetItems reads one item more than once — ${diagnosis.first.source} ` +
                      `and ${diagnosis.second.source} both read the item at ` +
                      `${diagnosis.second.key}. DynamoDB allows one operation per item in a ` +
                      "transaction, and rejected it. Read the item once.",
                    original,
                  ),
                })
              : (original as DynamoClientError),
      }),
    )

    const responses = result.Responses ?? []
    const rows = infos.map((info, i) => {
      const response = responses[i]
      // A projection tombstone (#154) is no row.
      return response?.Item && !isProjectionTombstone(response.Item, info.entity.entityType)
        ? (fromAttributeMap(response.Item) as Record<string, unknown>)
        : undefined
    })
    // Offloaded fields (#179): every get's rows resolve together, per entity
    // and per the get's own modes, before any decode.
    yield* loadGetRows(infos, rows, "Transaction.transactGet")
    const decoded: Array<unknown> = []
    for (let i = 0; i < infos.length; i++) {
      const raw = rows[i]
      if (raw === undefined) {
        decoded.push(undefined)
        continue
      }
      const info = infos[i]!
      // Under a bound get's captured services (§3.6), as its row was loaded.
      decoded.push(
        yield* underCaptured(
          info.captured,
          info.entity._decodeRecord(raw, info.offloadModes, "Transaction.transactGet.decode"),
        ),
      )
    }

    // Cast rationale: decoded is built as Array<A | undefined> by iterating
    // Responses in order. The mapped tuple type captures per-position entity types
    // which the runtime array construction preserves but TypeScript cannot verify.
    return decoded as unknown as TransactGetResult<T>
  })

// ---------------------------------------------------------------------------
// TransactWrite — accepts Entity operation intermediates
// ---------------------------------------------------------------------------

/**
 * Whether `error` is `transactWrite`'s rejection of a transaction over
 * DynamoDB's item limit: the `DynamoError` its `TooManyItems` diagnosis
 * becomes (#144), recognised by a mark the diagnosis carries rather than by
 * its message (#302). A count rejection the request doesn't confirm passes
 * through as DynamoDB's own error, and isn't one.
 */
export const isTooManyItems = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  (error as { readonly _tag?: unknown })._tag === "DynamoError" &&
  (error as { readonly operation?: unknown }).operation === "TransactWriteItems" &&
  diagnosisOf(error) === "TooManyItems"

/**
 * Atomically write up to 100 items across entities/tables.
 * Accepts EntityPut, EntityDelete, and ConditionCheckOp (via Transaction.check).
 *
 * A put of a versioned or unique-constrained entity is guarded, exactly as the
 * entity's own `put` (#133): the item is read first, a replaced item continues
 * its version, incarnation and `createdAt` (and is snapshotted under `retain`),
 * a created one continues after any retained history, and changed unique
 * values rotate their sentinels — releasing only those the item owns. A race
 * between that read and the transaction (or retained history the read did not
 * see) cancels the transaction, which is then built and written again; a race
 * lost on every attempt fails with `OptimisticLockError` /
 * `ConcurrentModification`. A caller's own condition failing is
 * `TransactionCancelled`; a taken unique value is `UniqueConstraintViolation`.
 *
 * DynamoDB's rules are not pre-checked (#144): a transaction breaking one is
 * sent, rejected whole, and reported naming the culprit — over 100 items
 * (counted after expansion) as `DynamoError`; two ops touching one item, an
 * oversized item, a payload over 4 MB, a sort key over 1024 bytes or a
 * condition over DynamoDB's expression limits as `ValidationError` — with
 * DynamoDB's error as the cause. Nothing is written, and a repeated item is
 * never retried as a lost race.
 *
 * **Updates and multi-item deletes.** An `update` (or `patch`), and a delete of
 * an entity with `unique`, `versioned: { retain: true }` or `softDelete`, write
 * exactly what the same op writes on its own: the op is run with its write
 * recorded instead of sent, and the recorded items join the transaction —
 * guarded, sentinel rotations and releases, snapshot and tombstone included.
 * Each reads first wherever the standalone op does, so the read's outcomes
 * surface before anything is sent: `ItemNotFound`, `ConditionalCheckFailed`
 * (`patch` of a missing item), `OptimisticLockError` (a stale
 * `expectedVersion`), `RefNotFound`. A race with that read is retried as for a
 * guarded put. Refused: an update `.cascade()` (EDD-9059), `.returnValues()`
 * that returns an item (EDD-9060), and an update of a vector-indexed entity
 * (EDD-9061).
 *
 * **Offloaded fields** (#179). A put routes and uploads its entity's offloaded
 * values, and an update plans its own as the standalone update does; the
 * uploads settle by the transaction — a cancelled attempt's are deleted, and
 * an attempt planned again with the same content uploads nothing new. A bound
 * builder's values go to the blob store (and pack with the compressors) its
 * `DynamoClient.make` bundled. An op over a member that offloads a field adds
 * `BlobStoreError` to the error type; an op typed `any` adds nothing.
 *
 * ```typescript
 * yield* Transaction.transactWrite([
 *   Users.put({ userId: "u-1", ... }),
 *   Users.update({ userId: "u-2" }).pipe(Entity.set({ email: "b@example.com" })),
 *   Posts.delete({ postId: "p-3" }),
 *   Users.get({ userId: "u-1" }).pipe(Transaction.check(expr)),
 * ])
 * ```
 */
export const transactWrite = <
  const T extends ReadonlyArray<TransactWriteOp | TransactWriteUpdateOp>,
>(
  operations: T,
): Effect.Effect<
  void,
  TransactWriteError | WriteOpBlobErrors<T[number]>,
  DynamoClient | TableConfig
> =>
  Capacity.operation(
    "Transaction.transactWrite",
    undefined,
    BlobLedger.root(transactWriteCore(operations)),
  ) as Effect.Effect<
    void,
    TransactWriteError | WriteOpBlobErrors<T[number]>,
    DynamoClient | TableConfig
  >

/**
 * What `transactWrite` fails with whatever its ops — beside the
 * `BlobStoreError` of an op over a member that offloads a field (#179).
 */
type TransactWriteError =
  | DynamoClientError
  | ValidationError
  | TransactionCancelled
  | UniqueConstraintViolation
  | OptimisticLockError
  | ConcurrentModification
  | ConditionalCheckFailed
  | ItemNotFound
  | TransactionOverflow
  | RefNotFound

/** @internal For a workflow budget refusal before the client sends the request. */
export const markNotSent = Capacity.markNotSent

/** @internal The workflow's claim or park can carry stream appends alongside its own items. */
export const transactWriteAppends = (
  operations: ReadonlyArray<AppendWriteOp | TransactWriteUpdateOp>,
): Effect.Effect<void, TransactWriteError | BlobStoreError, DynamoClient | TableConfig> =>
  Capacity.operation(
    "Transaction.transactWrite",
    undefined,
    BlobLedger.root(transactWriteCore(operations, true)),
  )

const transactWriteCore = (
  operations: ReadonlyArray<AppendWriteOp | TransactWriteUpdateOp>,
  streams = false,
): Effect.Effect<void, TransactWriteError | BlobStoreError, DynamoClient | TableConfig> =>
  Effect.gen(function* () {
    if (operations.length === 0) return

    const client = yield* Capacity.client
    let lost: OptimisticLockError | ConcurrentModification | undefined
    for (let attempt = 0; attempt < GUARDED_TRANSACTION_ATTEMPTS; attempt++) {
      // Every op is checked and composed before anything is read; then the
      // planned ops are planned, every attempt, so a lost race is planned
      // again from fresh reads.
      const prepared = yield* prepareTransactWriteOps(operations, "transactWrite", {
        plan: true,
        streams,
      })
      const plans = yield* planTransactWriteOps(prepared)
      const built = yield* buildTransactWriteItems(operations, "transactWrite", {
        prepared,
        plans,
      })
      const transactItems = built.items
      // Every op resolved to no write — as a standalone no-op update does.
      // DynamoDB rejects an empty TransactItems list.
      if (transactItems.length === 0) return

      // Named once, for both diagnoses below.
      const sent = () => ({
        _tag: "Transaction" as const,
        items: transactItems,
        targets: built.targets,
      })
      const diagnosed = (diagnosis: Diagnosis, original: unknown) =>
        diagnosis._tag === "TooManyItems"
          ? new DynamoError({
              operation: "TransactWriteItems",
              cause: withDiagnosis(
                `TransactWriteItems supports a maximum of ${diagnosis.limit} items; ` +
                  `${operations.length} operation(s) expanded to ${diagnosis.count} items ` +
                  "(uniqueness sentinels, version snapshots and the existence checks of updates " +
                  "that set nothing each occupy one" +
                  (built.streams.length > 0
                    ? ", as do the checks, events and snapshots of nested appends"
                    : "") +
                  ")",
                original,
                "TooManyItems",
              ),
            })
          : diagnosedValidationError(diagnosis, original, {
              operation: "transactWrite",
              entityType: "unknown",
            })

      const outcome = yield* client.transactWriteItems({ TransactItems: transactItems }).pipe(
        Effect.as(undefined),
        // One operation per item (#133, #144): a transaction that touches one
        // item twice is DynamoDB's to reject, and is diagnosed BEFORE the
        // conditional mapping — DynamoDB can report a repeat as a conditional
        // failure, which would read as a lost race and be retried.
        diagnoseFailure({ sent, only: ["RepeatedItem"], rewrite: diagnosed }),
        Effect.catch(
          (
            error: DynamoClientError | ValidationError,
          ): Effect.Effect<
            OptimisticLockError | ConcurrentModification,
            DynamoClientError | ValidationError | UniqueConstraintViolation | TransactionCancelled
          > => {
            // Not a cancellation — a `BlobStoreError` (`Expired`, an upload
            // over the store's `maxUploadAge` refused before the request was
            // sent, design §6.1) among them — passes through as it is.
            if (!isAwsTransactionCancelled(error.cause)) return Effect.fail(error)
            const rawReasons = error.cause.CancellationReasons ?? []
            const judged = judgeCancellation(built, rawReasons)
            // A taken unique value or a history conflict is precisely what the
            // entity's own `put` reports for the same item.
            if (judged?._tag === "fail") return Effect.fail(judged.error)
            if (judged?._tag === "retry") return Effect.succeed(judged.error)
            return Effect.fail(
              new TransactionCancelled({
                operation: "TransactWriteItems",
                reasons: rawReasons.map((r) => ({ code: r?.Code, message: r?.Message })),
                cause: error.cause,
              }),
            )
          },
        ),
        // DynamoDB's limits are not pre-checked: a rejection is diagnosed
        // here, after the conditional mapping, naming the item at fault. The
        // 100-item limit counts the EXPANDED items — one op can emit several
        // (uniqueness sentinels, version snapshots) — and keeps its #113 tag.
        diagnoseFailure({ sent, keys: built.keys, rewrite: diagnosed }),
      )
      if (outcome === undefined) return
      lost = outcome
    }
    return yield* Effect.fail(lost!)
  })
