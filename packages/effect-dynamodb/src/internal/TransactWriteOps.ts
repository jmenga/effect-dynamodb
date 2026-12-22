/**
 * @internal Shared `TransactWriteItems` item-building for `Transaction.transactWrite`
 * and `EventStore.append`'s `additionalItems`.
 *
 * Both call sites assemble items before deciding what to do with them
 * (execute directly, or merge into a larger transaction). A put of a versioned
 * or unique-constrained entity reads the item it replaces (#133), so the
 * builder needs `DynamoClient` as well as `TableConfig`.
 *
 * The workflow's claim and park use both options together, planning updates
 * as `transactWrite` does and expanding stream appends as `additionalItems` does.
 */

import type { TransactWriteItem } from "@aws-sdk/client-dynamodb"
import type {
  BlobStoreError,
  ConcurrentModification,
  OptimisticLockError,
  StreamSealed,
  UniqueConstraintViolation,
  VersionConflict,
} from "@effect-dynamodb/schema/Errors.js"
import { ValidationError } from "@effect-dynamodb/schema/Errors.js"
import { Effect, Option } from "effect"
import type { DynamoClient, DynamoClientError } from "../DynamoClient.js"
import type {
  Entity,
  EntityDelete,
  EntityPut,
  EntityUpdate,
  PlanDeleteError,
  PlanUpdateError,
  PutVerdict,
  TransactableInfo,
  WriteCancellationReason,
} from "../Entity.js"
import { extractTransactable, refuseLifecycleOps } from "../Entity.js"
import type { ConditionInput, ExpressionResult } from "../Expression.js"
import { toAttributeMap } from "../Marshaller.js"
import { resolveTtlAttributeName, type TableConfig } from "../Table.js"
import type { BoundUpdateOp, BoundWriteOp } from "./BoundCrud.js"
import { type PutKind, withGuard } from "./EntityOps.js"
import {
  compileExpr,
  type Expr,
  emptyPartProblem,
  isExpr,
  operandsAsStored,
  parseShorthand,
  unsentIn,
} from "./Expr.js"
import {
  andRaw,
  composePrimaryKeyOrFail,
  marshalPutItem,
  type RawCondition,
  rejectUnsupportedOp,
  resolveTableNames,
  underCaptured,
  validateAndBuildPutItem,
} from "./TransactableOps.js"
import { conditionCheckItem, type TransactPlan } from "./TransactPlan.js"
import {
  type KeyAttributes,
  keyAttributesOf,
  mergeKeyAttributes,
  type TransactItemTarget,
  transactItemTarget,
} from "./WriteDiagnosis.js"

// ---------------------------------------------------------------------------
// ConditionCheck — composable from EntityGet + condition expression
// ---------------------------------------------------------------------------

/** @internal */
export const ConditionCheckTypeId: unique symbol = Symbol.for("effect-dynamodb/ConditionCheck")
export type ConditionCheckTypeId = typeof ConditionCheckTypeId

/**
 * A condition-check operation for use inside a `TransactWriteItems` call.
 * Created via `Transaction.check` from an EntityGet intermediate + a condition
 * expression. The EntityGet is never executed — used purely as a typed key resolver.
 */
export interface ConditionCheckOp {
  readonly [ConditionCheckTypeId]: ConditionCheckTypeId
  readonly _entity: Entity
  readonly _key: Record<string, unknown>
  readonly _condition: ExpressionResult
  /** @internal A lifecycle descriptor passed to the synchronous `Transaction.check`. */
  readonly _lifecycleRefusal?: ValidationError
}

/** A single marshalled entry of a `TransactWriteItems` call. */
export type { TransactWriteItem }

export { type TransactItemTarget, transactItemTarget }

/**
 * Union of operations accepted by `transactWrite` and by `append`'s
 * `additionalItems`. The `any` positions are deliberate: op intermediates are
 * heterogeneous by design, and each element is narrowed at the call site (the
 * trailing one is an op's offload state, #179).
 *
 * Bound-CRUD builders (`db.entities.X.put(...)` / `.create(...)` /
 * `.delete(...)`) are accepted alongside the unbound intermediates. They are the
 * only write descriptor available for entities authored with the pure,
 * AWS-free `@effect-dynamodb/schema` `Entity.make` (#100).
 */
export type TransactWriteOp =
  | EntityPut<any, any, any, any, any>
  | EntityDelete<any, any, void, unknown, any>
  | BoundWriteOp
  | ConditionCheckOp

// ---------------------------------------------------------------------------
// StreamAppendOp — a stream append carried in a larger transaction
// ---------------------------------------------------------------------------

/** @internal */
export const StreamAppendTypeId: unique symbol = Symbol.for("effect-dynamodb/StreamAppendOp")
export type StreamAppendTypeId = typeof StreamAppendTypeId

/**
 * @internal The items of a {@link StreamAppendOp}, built by the inner
 * stream's own append builder: its version-contiguity check (0 or 1), its
 * event puts and its inline snapshot, in that order.
 */
export interface BuiltStreamAppend {
  readonly items: ReadonlyArray<TransactWriteItem>
  /** The event marker of the inner stream, for provenance. */
  readonly entityType: string
  /** Parallel to `items`: what names each one in a diagnosed rejection. */
  readonly targets: () => ReadonlyArray<TransactItemTarget>
  /** The key attributes the inner stream's items write. */
  readonly keys: () => KeyAttributes
  /**
   * What a cancellation means for the nested append, from the reasons of its
   * own items only (a slice parallel to `items`): `StreamSealed` when a check
   * returned a sealed item, `VersionConflict` for any other failure of its
   * contiguity check or event puts, `undefined` otherwise.
   */
  readonly verdict: (
    reasons: ReadonlyArray<WriteCancellationReason | undefined>,
  ) => StreamSealed | VersionConflict | undefined
}

/**
 * An append built by `EventStream.appendOp` (or the bound stream's).
 * It commits with another stream's append (through `additionalItems` on
 * `EventStream.append` or `commandHandler`) or with an activation hook's writes.
 *
 * Public `Transaction.transactWrite` refuses it by type and at runtime
 * with `ValidationError`.
 */
export interface StreamAppendOp<E = never> {
  readonly [StreamAppendTypeId]: StreamAppendTypeId
  /** The inner stream's name. */
  readonly streamName: string
  /** @internal The hook checks even a bound op against its declared tables. */
  readonly _tableTag: { readonly key: string }
  /** @internal First-use check for services the unbound stream needs. */
  readonly _check?: Effect.Effect<void>
  /**
   * @internal Build the nested append's items. `source` names the op in a
   * diagnosed rejection (`"operation 0"`). `E` is the inner stream's own
   * build errors: the `BlobStoreError` of a stream that offloads (#179) —
   * its events' `data` and inline snapshot's `state` are uploaded here —
   * which the outer append's errors carry (`WriteOpBlobErrors`).
   */
  readonly _build: (
    source: string,
  ) => Effect.Effect<
    BuiltStreamAppend,
    ValidationError | DynamoClientError | E,
    TableConfig | DynamoClient
  >
}

/** @internal Whether `op` is a {@link StreamAppendOp}. */
export const isStreamAppendOp = (op: unknown): op is StreamAppendOp<any> =>
  typeof op === "object" && op !== null && StreamAppendTypeId in op

/**
 * The ops an `EventStore` append's `additionalItems` accept: every
 * {@link TransactWriteOp}, plus another stream's append ({@link StreamAppendOp}).
 * The workflow's internal `transactWriteAppends` also accepts these ops.
 */
export type AppendWriteOp = TransactWriteOp | StreamAppendOp<any>

/**
 * An `update` requires the transaction planner.
 *
 * Kept out of {@link TransactWriteOp} because compiling an update reads, in
 * {@link planTransactWriteOps}. `transactWrite` runs that pre-pass;
 * `EventStore.append({ additionalItems })` does not, and `Batch.write` cannot
 * express an update at all, so neither accepts one at the type level.
 */
export type TransactWriteUpdateOp = EntityUpdate<any, any, any, any, any, any> | BoundUpdateOp

/**
 * Compile an op-attached condition (`Entity.create()`'s `attribute_not_exists`,
 * `.condition(...)`, `Entity.condition(...)`) into a DynamoDB expression.
 * `resolveDbName` maps domain field names to their stored attribute names.
 */
const compileOpCondition = (
  entity: Entity,
  cond: Expr | ConditionInput | undefined,
): ExpressionResult | undefined => {
  if (cond === undefined) return undefined
  const expr = isExpr(cond) ? cond : parseShorthand(cond as Record<string, unknown>)
  // Its operands in the form the attribute holds, as the entity's own write sends them (#242), and
  // an entry of a sparse map a `field:` rename stores whole asked where the row holds it (#238). A
  // path below its field is named as stored (#238).
  return compileExpr(
    entity._entryForms(operandsAsStored(expr, entity._storedFormAt)),
    entity._resolveDbName,
    entity._storedBelow,
  ) as ExpressionResult
}

/**
 * An op's condition with an empty part where none may be (#133) is refused
 * before anything is sent — see `emptyPartProblem`.
 */
const refuseEmptyParts = (
  entity: Entity,
  operation: string,
  opType: string,
  cond: Expr | ConditionInput | undefined,
): Effect.Effect<void, ValidationError> => {
  const problem =
    cond === undefined
      ? undefined
      : emptyPartProblem(isExpr(cond) ? cond : parseShorthand(cond as Record<string, unknown>))
  return problem === undefined
    ? Effect.void
    : Effect.fail(
        new ValidationError({
          entityType: entity.entityType,
          operation: `${operation}.condition`,
          cause: `${operation} (${opType}): ${problem} Nothing was sent.`,
        }),
      )
}

/**
 * Spread a compiled condition onto a `Put` / `Delete` / `ConditionCheck` entry.
 * `ExpressionAttributeValues` is omitted when empty — DynamoDB rejects an empty
 * map, and value-free conditions (`attribute_not_exists`, `attribute_exists`)
 * produce one.
 */
const conditionFields = (condition: ExpressionResult | undefined) =>
  condition === undefined
    ? {}
    : {
        ConditionExpression: condition.expression,
        ExpressionAttributeNames: condition.names,
        ...(Object.keys(condition.values).length > 0
          ? { ExpressionAttributeValues: condition.values }
          : {}),
      }

// ---------------------------------------------------------------------------
// buildTransactWriteItems
// ---------------------------------------------------------------------------

/**
 * What an emitted transact item was produced by, so a positional cancellation
 * reason can be attributed back to the caller op that caused it.
 *
 * Before #113 this was implicit: one caller op produced exactly one item, so
 * `itemIndex === opIndex`. A guarded put (#133) expands into several items,
 * and the mapping has to be carried rather than assumed — that is what this
 * array is for.
 */
export interface ItemProvenance {
  /** Index into the caller's `operations` array. */
  readonly opIndex: number
  /**
   * `"main"`: the op's own item. `"guarded"`: one of the items of a guarded put
   * or of a planned update or delete — see {@link GuardedWrite}, which reads
   * their cancellation reasons. `"stream"`: one of the items of a nested
   * stream append — see {@link NestedStreamAppend}.
   */
  readonly kind: "main" | "guarded" | "stream"
  /**
   * The entity the op targeted (a nested stream append: its event marker), so
   * consumers can name it in an error.
   */
  readonly entityType: string
}

/**
 * A write planned from a fresh read, exactly as the entity's own op plans it:
 *
 * - a put of a versioned or unique-constrained entity (#133): the item
 *   continued (or created past any retained history), its sentinels rotated —
 *   releasing only those it owns — and its retain snapshot;
 * - an update, or a delete of a `unique` / `retain` / `softDelete` entity
 *   (`Transaction.transactWrite` only): the op itself, run with its write
 *   recorded instead of sent (`internal/TransactPlan.planWrite`).
 */
export interface GuardedWrite {
  /** Index into the caller's `operations` array. */
  readonly opIndex: number
  /** Where the plan's items start in `items`. */
  readonly start: number
  /**
   * A guarded put's plan (`Entity._planPut`), or a planned update or delete
   * (`Entity._planUpdate` / `_planDelete`): its items and their verdict.
   */
  readonly plan: TransactPlan
}

/**
 * A nested stream append ({@link StreamAppendOp}) among the items: where its
 * items are, and how to read their cancellation reasons.
 */
export interface NestedStreamAppend {
  /** Index into the caller's `operations` array. */
  readonly opIndex: number
  /** Where its items start in `items`. */
  readonly start: number
  readonly count: number
  readonly verdict: BuiltStreamAppend["verdict"]
}

/** Compiled items plus the caller-op attribution for each one. */
export interface BuiltTransactWriteItems {
  readonly items: Array<TransactWriteItem>
  /** Parallel to `items`: `provenance[i]` describes `items[i]`. */
  readonly provenance: Array<ItemProvenance>
  /**
   * Parallel to `items`: the item each one writes, to name it in a diagnosed
   * rejection (`internal/WriteDiagnosis.ts`) — two entries naming one item, an
   * oversized item, an over-long sort key. A thunk: needed only on failure.
   */
  readonly targets: () => ReadonlyArray<TransactItemTarget>
  readonly guarded: ReadonlyArray<GuardedWrite>
  /** The nested stream appends, in op order (only with `{ streams: true }`). */
  readonly streams: ReadonlyArray<NestedStreamAppend>
  /**
   * The caller ops (indices into `operations`) that carry a condition of
   * their own — `.condition()`, `create()`'s, `Transaction.check`'s. A
   * guarded put's read guard is not one: it is the op's, not the caller's.
   * Nor is a nested stream append: its conditions are its stream's.
   */
  readonly conditioned: ReadonlySet<number>
  /**
   * The key attributes the ops' entities write (primary and index, partition
   * and sort), for diagnosing a rejected key size. A thunk: needed only on
   * failure.
   */
  readonly keys: () => KeyAttributes
}

/** A put's item, built and validated (`validateAndBuildPutItem`). */
type BuiltPut = Effect.Success<ReturnType<typeof validateAndBuildPutItem>>

/** One caller op, with everything its items need that takes no read. */
interface PreparedOp {
  readonly type: "put" | "delete" | "conditionCheck" | "planned"
  readonly putKind?: PutKind | undefined
  readonly entity: Entity
  /** A bound op's captured blob store and compressors (§3.6). */
  readonly captured?: TransactableInfo["captured"] | undefined
  /** Index into the caller's `operations` array — preserved for provenance. */
  readonly opIndex: number
  readonly input?: Record<string, unknown> | undefined
  readonly condition?: ExpressionResult | undefined
  /** The caller's own condition — what a `create` over a tombstone keeps. */
  readonly callerCondition?: Expr | ConditionInput | undefined
  /** A put's item. */
  readonly built?: BuiltPut | undefined
  /** A delete's or a check's primary key. */
  readonly primaryKey?: Record<string, unknown> | undefined
  /** A planned op's plan, from its own read: its key is already encoded and composed. */
  readonly plan?:
    | (() => Effect.Effect<
        TransactPlan,
        ValidationError | PlanUpdateError | PlanDeleteError,
        DynamoClient | TableConfig
      >)
    | undefined
}

/**
 * A transaction's ops checked and composed with nothing read
 * ({@link prepareTransactWriteOps}): every refusal an op's own values decide,
 * its keys and put items included, comes before the first read of any op.
 */
export interface PreparedTransactWrite {
  readonly count: number
  readonly ops: ReadonlyArray<PreparedOp>
  /** The nested stream appends, built, by caller op index. */
  readonly streamOps: ReadonlyMap<number, BuiltStreamAppend>
}

/**
 * Check and compose every op of a transaction without reading: refuse what an
 * op can't carry, compile its condition, build a put's item, compose a
 * delete's or a check's key and build a nested stream append — so a value
 * with no key text, a put or an event its schema refuses, or an append op
 * with no events, fails the transaction before any op reads, whatever its
 * place in it.
 *
 * With `plan`, `Transaction.transactWrite` carries the ops the build step
 * cannot: every `update`, and every `delete` of an entity whose delete writes
 * more than its own row (`unique`, `versioned: { retain: true }`,
 * `softDelete` — EDD-9048). Each is planned by the entity's own op
 * (`Entity._planUpdate` / `_planDelete`) in {@link planTransactWriteOps}; here
 * its key is encoded and composed (`Entity._encodeKey`), what it can't carry
 * refused (EDD-9059 – EDD-9061, `rejectUnsupportedOp`), and an update's own
 * operands decided (`Entity._prepareUpdate`: its payload, and the keys the
 * payload composes), which its plan reuses. Without `plan`
 * (`EventStore.append`), such ops are refused.
 */
export const prepareTransactWriteOps = (
  operations: ReadonlyArray<AppendWriteOp | TransactWriteUpdateOp>,
  operation: string,
  options?:
    | {
        readonly streams?: boolean | undefined
        readonly plan?: boolean | undefined
      }
    | undefined,
): Effect.Effect<
  PreparedTransactWrite,
  ValidationError | DynamoClientError,
  TableConfig | DynamoClient
> =>
  Effect.gen(function* () {
    // A preceding nested append can already upload an event while building.
    yield* refuseLifecycleOps(operations, operation)
    const ops: Array<PreparedOp> = []
    const streamOps = new Map<number, BuiltStreamAppend>()

    for (let opIndex = 0; opIndex < operations.length; opIndex++) {
      const op = operations[opIndex]!
      if (isStreamAppendOp(op)) {
        if (options?.streams !== true) {
          return yield* new ValidationError({
            entityType: "unknown",
            operation,
            cause:
              `${operation}: operation ${opIndex} is a stream append op (appendOp of stream ` +
              `"${op.streamName}"): a stream append op rides only in an EventStore append's ` +
              "additionalItems or an activation hook's writes. Nothing was sent.",
          })
        }
        // Built by its own stream, reading nothing: its refusals (no events, an
        // event its schema refuses) come before any op reads.
        streamOps.set(opIndex, yield* op._build(`operation ${opIndex}`))
        continue
      }
      // Check for ConditionCheckOp first (has its own TypeId)
      if (op != null && typeof op === "object" && ConditionCheckTypeId in op) {
        const checkOp = op as ConditionCheckOp
        // A check that asserts nothing (`Expression.condition({})`) would be
        // sent as an empty ConditionExpression, which DynamoDB rejects (#134).
        if (checkOp._condition.expression.trim() === "") {
          return yield* new ValidationError({
            entityType: checkOp._entity.entityType,
            operation: `${operation}.check`,
            cause: `${operation}: Transaction.check() was given an empty condition. Nothing was sent.`,
          })
        }
        // `Expression.condition` compiled an operand without its map entry keyed `__proto__`
        // (`EDD-9165`), as 1.40.0 did, and DynamoDB refused what that left on every path.
        const unsent = unsentIn(checkOp._condition)
        if (unsent !== undefined) {
          return yield* new ValidationError({
            entityType: checkOp._entity.entityType,
            operation: `${operation}.check`,
            cause:
              `${operation}: Transaction.check()'s condition compares with a value DynamoDB ` +
              `can't store: ${unsent.describe()} Nothing was sent.`,
          })
        }
        ops.push({
          type: "conditionCheck",
          entity: checkOp._entity,
          opIndex,
          condition: checkOp._condition,
          primaryKey: yield* composePrimaryKeyOrFail(
            checkOp._entity,
            checkOp._key,
            `${operation}.check`,
          ),
        })
        continue
      }

      const info = extractTransactable(op)
      if (!info) {
        return yield* new ValidationError({
          entityType: "unknown",
          operation,
          cause: `${operation}: unrecognized operation type. Use EntityPut, EntityDelete, or Transaction.check().`,
        })
      }
      // A bound op is prepared wholly under its binding's captured services (§3.6, #287): its
      // keys compose with its binding's shard tables and its item packs with its compressors,
      // whatever the caller's context holds. An unbound op captured none: the caller's apply.
      ops.push(
        yield* underCaptured(info.captured, prepareEntityOp(info, opIndex, operation, options)),
      )
    }
    return { count: operations.length, ops, streamOps }
  })

/**
 * One entity op of {@link prepareTransactWriteOps}, prepared in the context it runs in: its
 * binding's captured services for a bound op (`underCaptured`), else the caller's.
 */
const prepareEntityOp = (
  info: TransactableInfo,
  opIndex: number,
  operation: string,
  options:
    | {
        readonly streams?: boolean | undefined
        readonly plan?: boolean | undefined
      }
    | undefined,
): Effect.Effect<PreparedOp, ValidationError | DynamoClientError, TableConfig | DynamoClient> =>
  Effect.gen(function* () {
    // A provided shard table (#287) comes from the context the op runs in: one missing is
    // `EDD-9181` before any op reads or anything is sent, whether or not this op composes that
    // index.
    info.entity._requireShardTables?.(operation)

    if (options?.plan === true && info.opType === "update" && info.updateState !== undefined) {
      const { entity, key, updateState } = info
      yield* rejectUnsupportedOp(entity, operation, "update", undefined, undefined, {
        updateState,
      })
      // Its condition, refused here as every op's is, before any op of the transaction reads:
      // planning compiles it only after the reads (#236).
      yield* refuseEmptyParts(entity, operation, "update", updateState.condition)
      const encoded = yield* entity._encodeKey(key, `${operation}.update.decodeKey`)
      // What the update decides from its own operands: refused here, and planned from.
      const prepared = yield* entity._prepareUpdate(key, updateState, encoded)
      // No `condition` here, so a planned op is never in `conditioned`, even
      // with a `.condition()` of its own: its verdict reports that as
      // `"Condition"`. Only `EventStore.append` reads `conditioned`, and it
      // plans nothing — if it ever does, add planned ops to it.
      return {
        type: "planned",
        entity,
        opIndex,
        // Run later, by `planTransactWriteOps`: under the op's captured services again, so
        // the plan composes, packs and uploads as the standalone update would.
        plan: () => underCaptured(info.captured, entity._planUpdate(key, updateState, prepared)),
      } satisfies PreparedOp
    }
    if (
      options?.plan === true &&
      info.opType === "delete" &&
      info.deleteRequest !== undefined &&
      info.entity._multiItemWriteFeatures.length > 0
    ) {
      const { entity, key, deleteRequest } = info
      yield* rejectUnsupportedOp(entity, operation, "delete", undefined, undefined, {
        returnValues: deleteRequest.returnValues,
        readsStoredRow: true,
      })
      yield* refuseEmptyParts(entity, operation, "delete", deleteRequest.condition)
      const encoded = yield* entity._encodeKey(key, `${operation}.delete.decodeKey`)
      return {
        type: "planned",
        entity,
        opIndex,
        plan: () =>
          underCaptured(
            info.captured,
            entity._planDelete(
              key,
              { condition: deleteRequest.condition, mustExist: deleteRequest.mustExist },
              encoded,
            ),
          ),
      } satisfies PreparedOp
    }

    if (info.opType === "put") {
      yield* rejectUnsupportedOp(info.entity, operation, "put", info.putKind, info.input)
      yield* refuseEmptyParts(info.entity, operation, "put", info.condition)
      return {
        type: "put",
        putKind: info.putKind,
        entity: info.entity,
        opIndex,
        input: info.input!,
        condition: compileOpCondition(info.entity, info.condition),
        callerCondition: info.callerCondition,
        // Its reads, its guarded plan and its upload run under them too
        // (`buildTransactWriteItems`).
        captured: info.captured,
        built: yield* validateAndBuildPutItem(info.entity, info.input!, `${operation}.put`),
      } satisfies PreparedOp
    }
    if (info.opType === "delete") {
      yield* rejectUnsupportedOp(info.entity, operation, "delete", undefined, undefined, {
        returnValues: info.deleteRequest?.returnValues,
      })
      yield* refuseEmptyParts(info.entity, operation, "delete", info.condition)
      return {
        type: "delete",
        entity: info.entity,
        opIndex,
        condition: compileOpCondition(info.entity, info.condition),
        primaryKey: yield* composePrimaryKeyOrFail(info.entity, info.key!, `${operation}.delete`),
      } satisfies PreparedOp
    }
    return yield* new ValidationError({
      entityType: info.entity.entityType,
      operation,
      cause:
        info.opType === "update"
          ? `${operation}: update is not supported here — compiling an update reads the ` +
            "stored row, which this path does not do. Transaction.transactWrite accepts " +
            "updates; otherwise run the update as its own operation."
          : `${operation}: unsupported operation type "${info.opType}". Use EntityPut, EntityDelete, or Transaction.check().`,
    })
  })

/**
 * The read pass that lets `Transaction.transactWrite` carry its planned ops
 * ({@link prepareTransactWriteOps}): each is the standalone op itself, run
 * with its write recorded instead of sent, so the transaction writes exactly
 * what the standalone op would have — every read, item and guard included.
 * Returns the plans keyed by index into the caller's operations. Run on every
 * attempt, so a transaction cancelled by a lost race is planned again from
 * fresh reads.
 *
 * A planned update uploads its offloaded values as the standalone update
 * would (#179, design §6.7) — under a bound op's captured blob store — into
 * the caller's ledger. Its write is recorded, never sent, so nothing settles
 * until the transaction does; a re-plan with the same content hits the
 * ledger's memo, and a superseded attempt's uploads are rolled back at exit.
 */
export const planTransactWriteOps = (
  prepared: PreparedTransactWrite,
): Effect.Effect<
  ReadonlyMap<number, TransactPlan>,
  ValidationError | PlanUpdateError | PlanDeleteError,
  DynamoClient | TableConfig
> =>
  Effect.gen(function* () {
    const plans = new Map<number, TransactPlan>()
    for (const op of prepared.ops) {
      if (op.plan !== undefined) plans.set(op.opIndex, yield* op.plan())
    }
    return plans
  })

/**
 * Compile a list of Entity write ops into marshalled `TransactWriteItems` entries,
 * preserving caller order.
 *
 * **One caller op may emit several items.** A put of a versioned or
 * unique-constrained entity is a guarded put (#133): it reads the item, and
 * emits the item guarded on what was read, plus its sentinel reservations and
 * releases and its retain snapshot (see {@link GuardedWrite}). `provenance`
 * records which caller op each emitted item belongs to; consumers that map
 * cancellation reasons positionally MUST use it instead of assuming 1:1, and
 * read a guarded put's reasons through {@link judgeCancellation}.
 *
 * DynamoDB's rules (one operation per item, 100 items, 4 MB, 400 KB per
 * item, 2048-byte partition and 1024-byte sort keys, the limits on one expression) are not
 * pre-checked: the caller sends the transaction and diagnoses DynamoDB's
 * rejection through `internal/WriteDiagnosis.ts`, which counts the EXPANDED
 * items and names the culprit through `targets` (and `keys`) — two ops
 * touching one item included, among them two puts that swap unique values
 * and so release and claim the same sentinels. A caller adding items of its
 * own appends their targets to these.
 *
 * Every put's item is built first, in {@link prepareTransactWriteOps} — local
 * work, so an op refused there leaves nothing read or uploaded — then the
 * `plans` pre-pass runs, then each put does its own reads (a tombstone's, a
 * guarded put's row). Offloaded fields (#179, design §6.7): each put uploads
 * its offloaded values, after its tombstone read, under a bound op's captured
 * blob store (§3.6), into the caller's ledger, whose transaction settles them,
 * and its item is marshalled after. A caller that builds the items again (a
 * re-plan after a lost race) hits the ledger's memo for unchanged content.
 *
 * A {@link StreamAppendOp} is accepted only with `{ streams: true }` for
 * `additionalItems` or an activation hook's writes, and is refused with
 * `ValidationError` otherwise. Its items are built by the inner stream
 * (provenance `kind: "stream"`), recorded in `streams`, and left out of
 * `conditioned`.
 *
 * The ops are checked and composed first ({@link prepareTransactWriteOps}), or
 * come so (`prepared`, with `plans`, from `transactWrite`), so nothing is read
 * before every op's own refusals.
 */
export const buildTransactWriteItems = (
  operations: ReadonlyArray<AppendWriteOp | TransactWriteUpdateOp>,
  operation: string,
  options?:
    | {
        readonly streams?: boolean | undefined
        /**
         * `operations` prepared with `plan` ({@link prepareTransactWriteOps}),
         * and its planned ops' plans ({@link planTransactWriteOps}).
         */
        readonly prepared?: PreparedTransactWrite | undefined
        readonly plans?: ReadonlyMap<number, TransactPlan> | undefined
      }
    | undefined,
): Effect.Effect<
  BuiltTransactWriteItems,
  ValidationError | DynamoClientError | BlobStoreError,
  TableConfig | DynamoClient
> =>
  Effect.gen(function* () {
    if (operations.length === 0) {
      return {
        items: [],
        provenance: [],
        targets: () => [],
        guarded: [],
        streams: [],
        conditioned: new Set(),
        keys: () => mergeKeyAttributes(),
      }
    }

    const prepared =
      options?.prepared ??
      (yield* prepareTransactWriteOps(operations, operation, { streams: options?.streams }))
    const opInfos = prepared.ops
    const streamOps = prepared.streamOps

    const tableNames = yield* resolveTableNames(opInfos)

    const items: Array<TransactWriteItem> = []
    const provenance: Array<ItemProvenance> = []
    // What names each item, kept so its target is built only on failure.
    const naming: Array<() => TransactItemTarget> = []
    const guarded: Array<GuardedWrite> = []
    const streams: Array<NestedStreamAppend> = []
    const streamKeys: Array<() => KeyAttributes> = []
    const conditioned = new Set<number>()
    for (const op of opInfos) {
      if (op.condition !== undefined) conditioned.add(op.opIndex)
    }
    let tableName = ""
    let keyFields: ReadonlyArray<string> = []
    const push = (item: TransactWriteItem, from: ItemProvenance, derived = false) => {
      items.push(item)
      provenance.push(from)
      const [table, fields] = [tableName, keyFields]
      naming.push(() =>
        transactItemTarget(
          item,
          table,
          fields,
          from.entityType,
          `operation ${from.opIndex} (${from.entityType}${
            derived ? ", through a uniqueness sentinel or version snapshot it writes" : ""
          })`,
        ),
      )
    }

    // The nested stream appends, built by their own streams, are pushed in
    // caller op order between the entity ops' items.
    const pushStreamOp = (opIndex: number): void => {
      const nested = streamOps.get(opIndex)!
      streams.push({
        opIndex,
        start: items.length,
        count: nested.items.length,
        verdict: nested.verdict,
      })
      streamKeys.push(nested.keys)
      // Built once, on failure, then indexed.
      let built: ReadonlyArray<TransactItemTarget> | undefined
      const nestedTarget = (i: number): TransactItemTarget => {
        if (built === undefined) built = nested.targets()
        return built[i]!
      }
      for (const [i, item] of nested.items.entries()) {
        items.push(item)
        provenance.push({ opIndex, kind: "stream", entityType: nested.entityType })
        naming.push(() => nestedTarget(i))
      }
    }
    let nextOpIndex = 0
    const flushStreamOpsBefore = (opIndex: number): void => {
      for (; nextOpIndex < opIndex; nextOpIndex++) {
        if (streamOps.has(nextOpIndex)) pushStreamOp(nextOpIndex)
      }
      nextOpIndex = opIndex + 1
    }

    for (const op of opInfos) {
      flushStreamOpsBefore(op.opIndex)
      tableName = tableNames.get(op.entity)!
      const primary = op.entity.indexes.primary!
      keyFields = [primary.pk.field, primary.sk.field]

      if (op.type === "planned") {
        // Already marshalled and table-resolved; read like a guarded put's.
        const plan = options?.plans?.get(op.opIndex)
        if (plan === undefined) {
          return yield* Effect.die(
            new Error(`${operation}: operation ${op.opIndex} was not planned`),
          )
        }
        guarded.push({ opIndex: op.opIndex, start: items.length, plan })
        for (const [i, item] of plan.items.entries()) {
          push(
            item,
            { opIndex: op.opIndex, kind: "guarded", entityType: op.entity.entityType },
            i > 0,
          )
        }
        continue
      }

      if (op.type === "put") {
        // Its reads, its guarded plan (which composes its keys again with what it carries over),
        // its upload and its item run under a bound op's captured services (§3.6, #287), as
        // its item was built.
        const put = yield* underCaptured(op.captured, buildPut(op, tableName, operation))
        if (put._tag === "guarded") {
          const { plan } = put
          guarded.push({ opIndex: op.opIndex, start: items.length, plan })
          for (const [i, item] of plan.items.entries()) {
            push(
              item,
              { opIndex: op.opIndex, kind: "guarded", entityType: op.entity.entityType },
              i > 0,
            )
          }
          continue
        }
        push(put.item, { opIndex: op.opIndex, kind: "main", entityType: op.entity.entityType })
      } else if (op.type === "delete") {
        push(
          {
            Delete: {
              TableName: tableName,
              Key: toAttributeMap(op.primaryKey!),
              ...conditionFields(op.condition),
            },
          },
          { opIndex: op.opIndex, kind: "main", entityType: op.entity.entityType },
        )
      } else {
        push(
          conditionCheckItem({
            TableName: tableName,
            Key: toAttributeMap(op.primaryKey!),
            ConditionExpression: op.condition!.expression,
            ExpressionAttributeNames: op.condition!.names,
            ExpressionAttributeValues: op.condition!.values,
          }),
          { opIndex: op.opIndex, kind: "main", entityType: op.entity.entityType },
        )
      }
    }

    flushStreamOpsBefore(operations.length)

    const keys = () =>
      mergeKeyAttributes(
        ...opInfos.map((op) => keyAttributesOf(op.entity.indexes as never)),
        ...streamKeys.map((nested) => nested()),
      )
    const targets = () => naming.map((name) => name())
    return { items, provenance, targets, guarded, streams, conditioned, keys }
  })

/**
 * A prepared put's transact item, or its guarded plan ({@link buildTransactWriteItems}): the reads
 * it makes, the plan, the upload and the item, in the context it runs in.
 */
const buildPut = (
  op: PreparedOp,
  tableName: string,
  operation: string,
): Effect.Effect<
  | { readonly _tag: "guarded"; readonly plan: TransactPlan }
  | { readonly _tag: "main"; readonly item: TransactWriteItem },
  ValidationError | DynamoClientError | BlobStoreError,
  TableConfig | DynamoClient
> =>
  Effect.gen(function* () {
    const built = op.built!
    const guardedPut =
      op.entity._incarnationToken || op.entity._multiItemWriteFeatures.includes("unique")
    // `create` over a projection tombstone (#154): take its place,
    // carrying its checkpoints over, guarded on that tombstone.
    const over =
      !guardedPut && op.putKind === "create"
        ? yield* op.entity._overTombstone(built.item)
        : Option.none<{
            readonly guard: ConditionInput
            readonly term: RawCondition | undefined
          }>()
    // Offloaded fields (#179, design §6.7): routed and uploaded as the
    // entity's own put does — after the tombstone read, before the
    // guarded put's read. The uploads settle by the transaction that carries
    // their pointers.
    if (op.entity._offloads) {
      yield* op.entity._offloadItem(built.item, tableName, `${operation}.put`)
    }
    if (guardedPut) {
      const plan = yield* op.entity._planPut({
        tableName,
        ttlAttrName: resolveTtlAttributeName(yield* op.entity._tableTag),
        now: built.now,
        item: built.item,
        createdAtSupplied: built.createdAtSupplied,
        userCondition: op.condition,
        create: op.putKind === "create",
        operation,
        composeKeys: built.composeKeys,
      })
      return { _tag: "guarded", plan } as const
    }
    return {
      _tag: "main",
      item: {
        Put: {
          TableName: tableName,
          // Routed above, or taken over a tombstone: marshalled again.
          Item:
            op.entity._offloads || Option.isSome(over)
              ? yield* marshalPutItem(op.entity, built.item, `${operation}.put`)
              : built.marshalled,
          ...conditionFields(
            Option.isSome(over)
              ? andRaw(
                  compileOpCondition(op.entity, withGuard(over.value.guard, op.callerCondition)),
                  over.value.term,
                )
              : op.condition,
          ),
        },
      },
    } as const
  })

// ---------------------------------------------------------------------------
// judgeCancellation
// ---------------------------------------------------------------------------

/**
 * Whether caller op `opIndex`'s OWN condition rejected the write, from the
 * transaction's positional reasons (`offset`: where `built`'s items start). A
 * guarded put is read through its plan's verdict, so a race it lost is not a
 * condition failure.
 */
export const opConditionFailed = (
  built: BuiltTransactWriteItems,
  reasons: ReadonlyArray<WriteCancellationReason | undefined>,
  opIndex: number,
  offset = 0,
): boolean => {
  const guarded = built.guarded.find((g) => g.opIndex === opIndex)
  if (guarded !== undefined) {
    const { start, plan } = guarded
    return (
      plan.verdict(reasons.slice(offset + start, offset + start + plan.items.length))?._tag ===
      "Condition"
    )
  }
  return built.provenance.some(
    (from, i) => from.opIndex === opIndex && reasons[offset + i]?.Code === "ConditionalCheckFailed",
  )
}

/** Attempts a transaction with guarded puts makes before it reports a lost race. */
export const GUARDED_TRANSACTION_ATTEMPTS = 3

/**
 * What a cancelled transaction of {@link buildTransactWriteItems} items means,
 * from its positional reasons (`offset`: where those items start in the
 * request). In order of precedence:
 *
 * - `stream` — a nested stream append's verdict (`StreamSealed` or
 *   `VersionConflict` naming the inner stream), the first in op order.
 * - `fail` — a guarded put's final verdict: a unique value is taken
 *   (`UniqueConstraintViolation`) or its history conflicts (`ValidationError`).
 *   Never a caller-condition error: the caller set none.
 * - `conditions` — the caller ops whose OWN condition (`.condition()`,
 *   `create()`'s, `Transaction.check`'s) rejected the write.
 * - `retry` — a guarded put lost a race to a concurrent write (or met retained
 *   history its read did not see): build and write the transaction again. Its
 *   `error` is what to report when every attempt loses.
 *
 * `undefined`: no conditional failure among these items explains it.
 */
export const judgeCancellation = (
  built: BuiltTransactWriteItems,
  reasons: ReadonlyArray<WriteCancellationReason | undefined>,
  offset = 0,
):
  | {
      readonly _tag: "stream"
      readonly opIndex: number
      readonly error: StreamSealed | VersionConflict
    }
  | {
      readonly _tag: "fail"
      readonly opIndex: number
      readonly error: UniqueConstraintViolation | ValidationError
    }
  | { readonly _tag: "conditions"; readonly opIndices: ReadonlyArray<number> }
  | {
      readonly _tag: "retry"
      readonly error: OptimisticLockError | ConcurrentModification
      readonly stored: Extract<PutVerdict, { readonly _tag: "Retry" }>["stored"]
    }
  | undefined => {
  // A nested stream append's items are its stream's: they are judged by its
  // own verdict, never as caller conditions.
  const inStream = new Set<number>()
  for (const { opIndex, start, count, verdict } of built.streams) {
    for (let i = 0; i < count; i++) inStream.add(start + i)
    const error = verdict(reasons.slice(offset + start, offset + start + count))
    if (error !== undefined) return { _tag: "stream", opIndex, error }
  }
  const conditions = new Set<number>()
  let retry: Extract<PutVerdict, { readonly _tag: "Retry" }> | undefined
  const inGuarded = new Set<number>()
  for (const { opIndex, start, plan } of built.guarded) {
    for (let i = 0; i < plan.items.length; i++) inGuarded.add(start + i)
    const verdict = plan.verdict(reasons.slice(offset + start, offset + start + plan.items.length))
    if (verdict === undefined) continue
    if (verdict._tag === "Fail") return { _tag: "fail", opIndex, error: verdict.error }
    if (verdict._tag === "Condition") conditions.add(opIndex)
    else retry ??= verdict
  }
  for (let i = 0; i < built.items.length; i++) {
    if (inGuarded.has(i) || inStream.has(i)) continue
    if (reasons[offset + i]?.Code !== "ConditionalCheckFailed") continue
    const from = built.provenance[i]
    if (from !== undefined) conditions.add(from.opIndex)
  }
  if (conditions.size > 0) {
    return { _tag: "conditions", opIndices: [...conditions].sort((a, b) => a - b) }
  }
  if (retry !== undefined) return { _tag: "retry", error: retry.error, stored: retry.stored }
  return undefined
}
