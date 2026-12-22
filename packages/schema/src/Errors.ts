import { Data, type Option } from "effect"
import type { CompressionCodec } from "./DynamoModel.js"
import type { BlobRef } from "./internal/BlobPointer.js"

/**
 * A tagged error's `toJSON` without one field. Effect prints an error through `toJSON`
 * (`JSON.stringify`, `inspect`, its loggers), which copies the arguments the error was made with,
 * so a whole item there reached logs, a `Schema.RedactedFromValue` field in plaintext among them.
 * The field stays an own, enumerable property: code reads it, and a copy, `Object.keys`, `Equal`
 * and test equality see it, as they always did.
 */
const printedJson = (json: unknown, field: string): unknown => {
  if (typeof json !== "object" || json === null) return json
  const printed = { ...(json as Record<string, unknown>) }
  delete printed[field]
  return printed
}

/** Wraps AWS SDK errors from DynamoDB operations */
export class DynamoError extends Data.TaggedError("DynamoError")<{
  readonly operation: string
  readonly cause: unknown
}> {}

/** DynamoDB throttling — request rate too high */
export class ThrottlingError extends Data.TaggedError("ThrottlingError")<{
  readonly operation: string
  readonly cause: unknown
}> {}

/** DynamoDB validation error — malformed request */
export class DynamoValidationError extends Data.TaggedError("DynamoValidationError")<{
  readonly operation: string
  readonly cause: unknown
}> {}

/** DynamoDB internal server error — transient failure */
export class InternalServerError extends Data.TaggedError("InternalServerError")<{
  readonly operation: string
  readonly cause: unknown
}> {}

/** DynamoDB resource not found — table doesn't exist */
export class ResourceNotFoundError extends Data.TaggedError("ResourceNotFoundError")<{
  readonly operation: string
  readonly cause: unknown
}> {}

/** GetItem returned no item for the given key */
export class ItemNotFound extends Data.TaggedError("ItemNotFound")<{
  readonly entityType: string
  readonly key: Record<string, unknown>
}> {}

/**
 * `Entity.insert()` found an item at its primary key. Nothing was written.
 *
 * `key` holds the primary key composites. There is no current item: DynamoDB
 * returns none when a PartiQL `INSERT` finds the key taken.
 */
export class ItemAlreadyExists extends Data.TaggedError("ItemAlreadyExists")<{
  readonly entityType: string
  readonly key: Record<string, unknown>
}> {}

/**
 * PutItem/DeleteItem/UpdateItem conditional check failed.
 *
 * On `Entity.append()` (time-series), this is surfaced when a user-supplied
 * `condition` rejected the write while the CAS predicate held. In that case
 * `current` is `Option.some(<decoded post-state>)` carrying the live current
 * item snapshot read via the follow-up GetItem. For non-append paths and for
 * append calls that opted out via `.skipFollowUp()`, `current` is omitted /
 * `Option.none()` (no follow-up GetItem was issued). `current` is read, never
 * printed: `toJSON`, which `JSON.stringify`, `inspect` and Effect's loggers
 * print an error through, leaves it out.
 *
 * On the `.skipFollowUp()` path of `.append()`, user-condition failures cannot
 * be distinguished from CAS failures, so they are reported as
 * {@link StaleAppend} instead — see that error's docs.
 */
export class ConditionalCheckFailed extends Data.TaggedError("ConditionalCheckFailed")<{
  readonly entityType: string
  readonly key: Record<string, unknown>
  readonly current?: Option.Option<unknown>
}> {
  override toJSON(): unknown {
    return printedJson(super.toJSON(), "current")
  }
}

/**
 * An update computed part of what it writes from the item it read — a value
 * an `.add()` / `.subtract()` / `.append()` / `.deleteFromSet()` derives from,
 * an index key composed from stored composites, a unique sentinel keyed by the
 * stored value — and another writer changed one of those inputs before the
 * write landed. Nothing was written. Raised for entities without a version
 * attribute (a versioned entity reports the race as {@link OptimisticLockError}).
 *
 * `attributes` names the inputs that changed; `current` carries the item as
 * stored when the write was rejected (decoded, when it decodes). Retrying the
 * update re-reads the item and recomputes from its new values. `current` is
 * read, never printed: `toJSON`, which `JSON.stringify`, `inspect` and
 * Effect's loggers print an error through, leaves it out.
 *
 * An aggregate's `update` (#168) raises it when a row it sends changed since its read: `entityType`
 * is the aggregate, `attributes` names each changed row by its member path and attribute
 * (`"team1.lines[b].copy"`; a root attribute alone, a row that appeared or vanished by its path),
 * `current` is `None`. `committed`, set only for a write past one transaction, names the
 * sub-aggregates its earlier transactions already committed.
 */
export class ConcurrentModification extends Data.TaggedError("ConcurrentModification")<{
  readonly entityType: string
  readonly key: Record<string, unknown>
  readonly attributes: ReadonlyArray<string>
  readonly current: Option.Option<unknown>
  readonly committed?: ReadonlyArray<string>
}> {
  override toJSON(): unknown {
    return printedJson(super.toJSON(), "current")
  }
}

/**
 * The update WAS applied — committed at `version` — but the item it wrote could
 * not be read back: another write replaced it before the read, and left no
 * snapshot that provably holds this write's result. Do not retry a
 * non-idempotent update (`pathAdd`, `pathAppend`, …) on this error: it would
 * apply twice. Read the item to see its current state.
 */
export class UpdateAppliedButUnreadable extends Data.TaggedError("UpdateAppliedButUnreadable")<{
  readonly entityType: string
  readonly key: Record<string, unknown>
  readonly version: number
  readonly reason: string
}> {}

/**
 * The delete WAS applied, but the item it removed — asked for with
 * `returnValues("allOld")` — could not be decoded. `item` is the removed item
 * as stored. Do not retry the delete expecting the item back: it is gone.
 * `item` is read, never printed: `toJSON`, which `JSON.stringify`, `inspect`
 * and Effect's loggers print an error through, leaves it out.
 */
export class DeleteAppliedButUnreadable extends Data.TaggedError("DeleteAppliedButUnreadable")<{
  readonly entityType: string
  readonly key: Record<string, unknown>
  readonly item: Record<string, unknown>
  readonly cause: unknown
}> {
  override toJSON(): unknown {
    return printedJson(super.toJSON(), "item")
  }
}

/**
 * `Entity.append()` was rejected because the CAS predicate
 * (`attribute_not_exists(pk) OR <orderBy> < :newOrderBy`) did not hold —
 * i.e. another writer has already advanced the current item past
 * `attemptedOrderBy`. This is an EXPECTED outcome under newer-wins
 * concurrency; callers typically `Effect.catchTag("StaleAppend", ...)` and
 * treat it as a no-op.
 *
 * `current` carries the winning state when the follow-up GetItem ran:
 * - `Option.some(<raw decoded item>)` on the default path.
 * - `Option.none()` when the caller opted out via `.skipFollowUp()`.
 *
 * The value is typed as `unknown` because `StaleAppend` has no model
 * generic; callers that need a typed value can decode it with the entity's
 * record schema themselves.
 *
 * NOTE on the `skipFollowUp` path: a user-supplied `.condition()` failure
 * also raises `StaleAppend` (not {@link ConditionalCheckFailed}) because no
 * follow-up GetItem ran, so the two cancellation modes are
 * indistinguishable. If you need the disambiguation, do not call
 * `.skipFollowUp()`.
 *
 * `current` is read, never printed: `toJSON`, which `JSON.stringify`,
 * `inspect` and Effect's loggers print an error through, leaves it out.
 */
export class StaleAppend extends Data.TaggedError("StaleAppend")<{
  readonly entityType: string
  readonly orderByField: string
  readonly attemptedOrderBy: unknown
  readonly current: Option.Option<unknown>
}> {
  override toJSON(): unknown {
    return printedJson(super.toJSON(), "current")
  }
}

/** Schema decode/encode validation failed */
export class ValidationError extends Data.TaggedError("ValidationError")<{
  readonly entityType: string
  readonly operation: string
  readonly cause: unknown
}> {}

/** TransactWriteItems or TransactGetItems cancelled by DynamoDB */
export class TransactionCancelled extends Data.TaggedError("TransactionCancelled")<{
  readonly operation: string
  readonly reasons: ReadonlyArray<{
    readonly code?: string | undefined
    readonly message?: string | undefined
  }>
  readonly cause: unknown
}> {}

/**
 * Unique constraint violation — field value already exists. `fields` holds the
 * constrained values, by field. It is read, never printed: `toJSON`, which
 * `JSON.stringify`, `inspect` and Effect's loggers print an error through,
 * leaves it out, since a value is the caller's and may be a
 * `Schema.RedactedFromValue` field's plaintext.
 */
export class UniqueConstraintViolation extends Data.TaggedError("UniqueConstraintViolation")<{
  readonly entityType: string
  readonly constraint: string
  readonly fields: Record<string, string>
}> {
  override toJSON(): unknown {
    return printedJson(super.toJSON(), "fields")
  }
}

/**
 * Optimistic concurrency conflict — item was modified since last read.
 *
 * `attributes`, when present, names what changed without the version moving: a sparse map whose
 * stored form another writer changed between this write's read and its write, on every attempt
 * (#238). Retrying the write re-reads the item.
 *
 * A `versioned` aggregate's `update` (#168) raises it when the root's version or incarnation moved
 * since its read (or differs from the `expectedVersion` passed), and, with `attributes` named as
 * `ConcurrentModification` names them, when a row it sends changed without the version moving.
 * `committed`, set only for a write past one transaction, names the sub-aggregates its earlier
 * transactions already committed.
 */
export class OptimisticLockError extends Data.TaggedError("OptimisticLockError")<{
  readonly entityType: string
  readonly key: Record<string, unknown>
  readonly expectedVersion: number
  readonly actualVersion: number
  readonly attributes?: ReadonlyArray<string>
  readonly committed?: ReadonlyArray<string>
}> {}

// ---------------------------------------------------------------------------
// AWS error shape interfaces and type guards (internal)
// ---------------------------------------------------------------------------

/** @internal Shape of AWS SDK TransactionCanceledException */
export interface AwsTransactionCancelled {
  readonly name: "TransactionCanceledException"
  readonly CancellationReasons?: ReadonlyArray<{
    readonly Code?: string
    readonly Message?: string
    /** The item as stored, when the request asked for `ALL_OLD` on a failed condition. */
    readonly Item?: Readonly<Record<string, unknown>>
  }>
}

/** @internal Shape of AWS SDK ConditionalCheckFailedException */
export interface AwsConditionalCheckFailed {
  readonly name: "ConditionalCheckFailedException"
  /** The item as stored, when the request asked for `ALL_OLD` on a failed condition. */
  readonly Item?: Readonly<Record<string, unknown>>
}

/** @internal */
export const isAwsTransactionCancelled = (cause: unknown): cause is AwsTransactionCancelled =>
  cause != null &&
  typeof cause === "object" &&
  "name" in cause &&
  (cause as { name: unknown }).name === "TransactionCanceledException"

/** @internal */
export const isAwsConditionalCheckFailed = (cause: unknown): cause is AwsConditionalCheckFailed =>
  cause != null &&
  typeof cause === "object" &&
  "name" in cause &&
  (cause as { name: unknown }).name === "ConditionalCheckFailedException"

/** @internal A PartiQL `INSERT` found the key taken. DynamoDB Local names it `DuplicateItem`. */
export const isAwsDuplicateItem = (cause: unknown): boolean =>
  cause != null &&
  typeof cause === "object" &&
  "name" in cause &&
  ((cause as { name: unknown }).name === "DuplicateItemException" ||
    (cause as { name: unknown }).name === "DuplicateItem")

/**
 * @internal An `INSERT` in a transaction found the key taken. DynamoDB Local
 * reports it as a `ValidationError` carrying the same message.
 */
export const isDuplicateItemReason = (
  reason: { readonly Code?: string; readonly Message?: string } | undefined,
): boolean =>
  reason?.Code === "DuplicateItem" ||
  (reason?.Code === "ValidationError" && reason.Message === "Duplicate primary key exists in table")

/** @internal */
export const isAwsThrottling = (cause: unknown): boolean =>
  cause != null &&
  typeof cause === "object" &&
  "name" in cause &&
  ((cause as { name: string }).name === "ThrottlingException" ||
    (cause as { name: string }).name === "ProvisionedThroughputExceededException")

/** @internal */
export const isAwsValidationError = (cause: unknown): boolean =>
  cause != null &&
  typeof cause === "object" &&
  "name" in cause &&
  (cause as { name: string }).name === "ValidationException"

/** @internal */
export const isAwsInternalServerError = (cause: unknown): boolean =>
  cause != null &&
  typeof cause === "object" &&
  "name" in cause &&
  (cause as { name: string }).name === "InternalServerError"

/** @internal */
export const isAwsResourceNotFound = (cause: unknown): boolean =>
  cause != null &&
  typeof cause === "object" &&
  "name" in cause &&
  (cause as { name: string }).name === "ResourceNotFoundException"

/**
 * An entity's `TransactWriteItems` was rejected by DynamoDB for exceeding its
 * 100-item limit. Not pre-checked: DynamoDB's rejection is confirmed by
 * counting the request, and kept as `cause`. Nothing was written.
 */
export class TransactionOverflow extends Data.TaggedError("TransactionOverflow")<{
  readonly entityType: string
  readonly operation: string
  readonly itemCount: number
  readonly limit: number
  /** DynamoDB's rejection, when the overflow was diagnosed from it. */
  readonly cause?: unknown
}> {}

/** Referenced entity not found during ref hydration */
export class RefNotFound extends Data.TaggedError("RefNotFound")<{
  readonly entity: string
  readonly field: string
  readonly refEntity: string
  readonly refId: string
}> {}

/** Item is soft-deleted and cannot be modified without restore */
export class ItemDeleted extends Data.TaggedError("ItemDeleted")<{
  readonly entityType: string
  readonly key: Record<string, unknown>
  readonly deletedAt: string
}> {}

/** Item is not soft-deleted — restore requires a deleted item */
export class ItemNotDeleted extends Data.TaggedError("ItemNotDeleted")<{
  readonly entityType: string
  readonly key: Record<string, unknown>
}> {}

/** Aggregate assembly failed — missing items, structural violations, or decode errors */
export class AggregateAssemblyError extends Data.TaggedError("AggregateAssemblyError")<{
  readonly aggregate: string
  readonly reason: string
  readonly key: Record<string, unknown>
}> {}

/** Aggregate decomposition failed — schema validation or structural error during write path */
export class AggregateDecompositionError extends Data.TaggedError("AggregateDecompositionError")<{
  readonly aggregate: string
  readonly member: string
  readonly reason: string
}> {}

/** The fields of {@link AggregateTransactionOverflow}. */
export type AggregateTransactionOverflowFields = {
  readonly aggregate: string
  readonly subgraph: string
  readonly itemCount: number
  readonly limit: number
  /**
   * The sub-aggregates earlier transactions of the same write already
   * committed (a write past one transaction is sent as several, so it is not
   * atomic; #168). Empty: nothing was written.
   */
  readonly committed?: ReadonlyArray<string> | undefined
  /**
   * The write that failed, when known. A failed `create` past one transaction
   * may leave its root committed (the root is in the first request), which its
   * `message` says.
   */
  readonly operation?: "create" | "update" | undefined
  /**
   * The group's rows under the sort key text published 1.40.0 composed for an `entity:` edge under
   * `escapeKeys: true`, which the write deletes in its own transaction (#241). Present only when the
   * group fits without them: `db.tables.<Table>.rekey()` moves them, and the write then fits.
   */
  readonly previousKeyText?: number | undefined
  /** DynamoDB's rejection, when the overflow was diagnosed from it. */
  readonly cause?: unknown
}

/** The readable message of an {@link AggregateTransactionOverflow}. */
const aggregateTransactionOverflowMessage = (
  fields: AggregateTransactionOverflowFields,
): string => {
  const committed = fields.committed ?? []
  const head =
    `Aggregate "${fields.aggregate}": the transaction of sub-aggregate "${fields.subgraph}" ` +
    `holds ${fields.itemCount} items, over DynamoDB's limit of ${fields.limit} for one ` +
    "transaction, and DynamoDB rejected it."
  const previous =
    fields.previousKeyText === undefined
      ? ""
      : ` The group holds ${fields.previousKeyText} row${fields.previousKeyText === 1 ? "" : "s"} ` +
        "under the previous key text. The write moves each in the same transaction, a delete " +
        `beside its write under the new text, so ${fields.previousKeyText} of these ` +
        `${fields.itemCount} items are those deletes, and without them it fits. Run ` +
        "`db.tables.<Table>.rekey()` to move them, then write again."
  if (committed.length === 0) return `${head} Nothing was written.${previous}`
  const already =
    ` Each sub-aggregate is its own transaction, and earlier ones of this write were ` +
    `already committed: ${committed.map((name) => `"${name}"`).join(", ")}.`
  return fields.operation === "create"
    ? `${head}${already} The root may be among them, so a retried create fails its root ` +
        "guard (ConditionalCheckFailed): update or delete the partial aggregate instead."
    : `${head}${already}${previous}`
}

/**
 * A sub-aggregate's transaction exceeds DynamoDB's 100-item limit. Not
 * pre-checked: DynamoDB rejects that group whole, and the rejection is
 * confirmed by counting it. Groups written before it stay written —
 * `committed` names them, and `message` says so.
 */
export class AggregateTransactionOverflow extends Data.TaggedError(
  "AggregateTransactionOverflow",
)<AggregateTransactionOverflowFields> {
  constructor(fields: AggregateTransactionOverflowFields) {
    super(fields)
    this.message = aggregateTransactionOverflowMessage(fields)
  }
}

/** Cascade update partially failed (eventual mode) */
export class CascadePartialFailure extends Data.TaggedError("CascadePartialFailure")<{
  readonly sourceEntity: string
  readonly sourceId: string
  readonly succeeded: number
  readonly failed: number
  readonly errors: ReadonlyArray<unknown>
}> {}

/**
 * Embedding generation failed on the vector-search write path.
 *
 * Raised either by the user's `Embedder.embed` implementation (`cause` carries
 * the underlying failure) or by the library when an entity declares
 * `vectorIndexes` but no `Embedder` was resolvable at `DynamoClient.make` time
 * and the write did not supply `.withVector(...)`. The `index` field names the
 * logical vector index the embedding was being produced for.
 */
export class EmbeddingError extends Data.TaggedError("EmbeddingError")<{
  readonly entityType: string
  readonly index: string
  readonly reason: string
  readonly cause?: unknown
}> {}

/**
 * Why a {@link BlobStoreError} was raised:
 *
 * - `NotProvided` — no `BlobStore` in context;
 * - `Unversioned` — a `PutObject` / `CopyObject` / `CompleteMultipartUpload`
 *   response carried no real `VersionId` (missing or `"null"`);
 * - `NotFound` — the object version does not exist (`NoSuchVersion` /
 *   `NoSuchKey`, or `AccessDenied` without `s3:ListBucket`);
 * - `AccessDenied`, `Throttled`;
 * - `ChecksumMismatch` — upload validation, or read verification;
 * - `TooLarge`;
 * - `SourceFailed` — the input `Stream` failed;
 * - `Expired` — the upload finished after the store's `maxUploadAge`; nothing
 *   was written to DynamoDB;
 * - `Unsupported` — a capability the store lacks (`presign`, `list`, `head`,
 *   `marks`), or a presigned URL for an inline handle;
 * - `Unavailable` — a 5xx or transport failure after retries;
 * - `Rejected` — any other store refusal.
 */
export type BlobStoreReason =
  | "NotProvided"
  | "Unversioned"
  | "NotFound"
  | "AccessDenied"
  | "Throttled"
  | "ChecksumMismatch"
  | "TooLarge"
  | "SourceFailed"
  | "Expired"
  | "Unsupported"
  | "Unavailable"
  | "Rejected"

/** The store action a {@link BlobStoreError} failed in. */
export type BlobStoreAction =
  | "put"
  | "get"
  | "delete"
  | "copy"
  | "list"
  | "head"
  | "mark"
  | "presign"

/** The fields of a {@link BlobStoreError}. */
export type BlobStoreErrorFields = {
  /** The entity type, or `"<stream>.event"` / `"<stream>.snapshot"` for an EventStore stream. */
  readonly entityType: string
  /** The stored attribute name. */
  readonly attribute: string
  /** The operation, e.g. `"put"`, `"get.offload"`, `"EventStore.append"`. */
  readonly operation: string
  readonly action: BlobStoreAction
  readonly reason: BlobStoreReason
  /** The object version involved, when there is one. */
  readonly ref?: BlobRef | undefined
  /**
   * The DynamoDB write committed; only reading its result back failed. Do not
   * retry a non-idempotent write.
   */
  readonly committed: boolean
  /** The store's failure (its own cause: the SDK error). */
  readonly cause: unknown
}

/**
 * The blob store failed for an offloaded field (#179): an upload, a read of a
 * pointer, a delete, copy, list, head, mark or presign.
 *
 * Carried only in the error channels of members that declare an offloaded
 * field (`DynamoModel.Packed({ external })` or `DynamoModel.External()`), and
 * on reads only where the effective read mode reaches the store. See
 * `DESIGN.md §7 "Offloaded Storage"`.
 */
export class BlobStoreError extends Data.TaggedError("BlobStoreError")<BlobStoreErrorFields> {
  constructor(fields: BlobStoreErrorFields) {
    super(fields)
    this.message =
      `${fields.entityType}: the blob store failed to ${fields.action} attribute ` +
      `"${fields.attribute}" (${fields.operation}): ${fields.reason}` +
      (fields.ref === undefined
        ? ""
        : ` — object "${fields.ref.key}"` +
          (fields.ref.version === "" ? "" : ` version "${fields.ref.version}"`)) +
      (fields.committed
        ? ". The DynamoDB write committed; only reading its result back failed — do not retry it."
        : "")
  }
}

/** The fields of a {@link CompressorNotRegistered}. */
export type CompressorNotRegisteredFields = {
  /** The codec no compressor is registered for. */
  readonly codec: CompressionCodec
  /** `"compress"` on a write over the threshold; `"decompress"` on a read of a `B` value. */
  readonly direction: "compress" | "decompress"
  /** The entity type, or `"<stream>.event"` / `"<stream>.snapshot"` for an EventStore stream. */
  readonly entityType: string
  /** The stored attribute name. */
  readonly attribute: string
  /** The operation that packed or unpacked the value. */
  readonly operation: string
}

/**
 * A packed value needs a compression codec that has no registered
 * `Compressor`: a write whose JSON crossed its `compression.threshold`, or a
 * read of a `B` value whose header names the codec.
 *
 * Never a member of an operation's error channel: packed storage is opt-in, so
 * it surfaces as the `cause` of the operation's existing `ValidationError`
 * (whose `entityType` and `operation` match). Inspect it to tell a deployment
 * misconfiguration from an undecodable value:
 *
 * ```ts
 * Effect.catchTag("ValidationError", (e) =>
 *   e.cause instanceof CompressorNotRegistered ? alertOps(e.cause) : Effect.fail(e))
 * ```
 *
 * Register the codec through the `Compression`
 * service — `Compression.layer([...])` merged into the application layer,
 * or `DynamoClient.make({ compressors })` — for Node with
 * `effect-dynamodb/compression/zlib`. Keep registering a codec for as
 * long as values written with it exist.
 */
export class CompressorNotRegistered extends Data.TaggedError(
  "CompressorNotRegistered",
)<CompressorNotRegisteredFields> {
  constructor(fields: CompressorNotRegisteredFields) {
    super(fields)
    this.message =
      `${fields.entityType}: attribute "${fields.attribute}" needs the "${fields.codec}" ` +
      `compressor to ${fields.direction} its packed value (${fields.operation}), but none is ` +
      `registered. Register one through the Compression service — e.g. ` +
      `Compression.layer([...]) merged into the application layer, with ` +
      `effect-dynamodb/compression/zlib.`
  }
}

/** The fields of a {@link ForeignVersionsFound}. */
export type ForeignVersionsFoundFields = {
  readonly entityType: string
  /** The distinct foreign versions named by all the item's rows. */
  readonly refs: ReadonlyArray<BlobRef>
}

/**
 * An entity purge with `onForeign: "fail"` found object versions under
 * another table's keys. No row, sentinel or object was deleted.
 *
 * Never in an error channel. This is the `cause` of the purge's
 * `ValidationError` (`[EDD-9200]`).
 *
 * ```ts
 * Effect.catchTag("ValidationError", (e) =>
 *   e.cause instanceof ForeignVersionsFound ? record(e.cause.refs) : Effect.fail(e))
 * ```
 *
 * Delete a version only once no other table needs it. The purge never does.
 */
export class ForeignVersionsFound extends Data.TaggedError(
  "ForeignVersionsFound",
)<ForeignVersionsFoundFields> {
  constructor(fields: ForeignVersionsFoundFields) {
    super(fields)
    this.message =
      `[EDD-9200] This "${fields.entityType}" item names ${fields.refs.length} foreign ` +
      `version${fields.refs.length === 1 ? "" : "s"}. Nothing was deleted. ` +
      'Delete or record these versions, then purge with onForeign: "report".'
  }
}

/** The fields of an {@link UncoveredForeignVersions}. */
export type UncoveredForeignVersionsFields = {
  readonly streamName: string
  readonly streamId: string
  /** Only the refs this piece would leave behind. */
  readonly refs: ReadonlyArray<BlobRef>
  /** What this call already wrote, if anything. */
  readonly committed?: string | undefined
}

/**
 * A stream purge with `onForeign: "fail"` found foreign versions that
 * `deleteForeign.fromTables` doesn't cover. The stream is already fenced
 * unless only strays remain. Earlier pieces may be gone. This piece keeps
 * its rows and objects.
 *
 * Never in an error channel. This is the `cause` of the purge's
 * `ValidationError` (`[EDD-9199]`).
 *
 * ```ts
 * Effect.catchTag("ValidationError", (e) =>
 *   e.cause instanceof UncoveredForeignVersions ? record(e.cause.refs) : Effect.fail(e))
 * ```
 *
 * Name a source table only if it can lose these versions. No table covers
 * an empty version or a key that doesn't match the row and attribute.
 */
export class UncoveredForeignVersions extends Data.TaggedError(
  "UncoveredForeignVersions",
)<UncoveredForeignVersionsFields> {
  constructor(fields: UncoveredForeignVersionsFields) {
    super(fields)
    this.message =
      `[EDD-9199] This piece of "${fields.streamName}" has ${fields.refs.length} uncovered ` +
      `foreign ref${fields.refs.length === 1 ? "" : "s"}. ` +
      "This call deleted none of these rows or their objects" +
      (fields.committed === undefined ? ". " : ` (${fields.committed}). `) +
      "The stream is fenced unless only strays remain. " +
      "If the source can lose these versions, name the source table in deleteForeign.fromTables and retry. " +
      "These refs are one piece's. If no table covers them, first record every ref the stream still names " +
      'with lazy reads, then finish with onForeign: "report".'
  }
}

/**
 * `SearchVectors` was called against a vector index that is still backfilling.
 *
 * DynamoDB rejects searches until a newly created index reports `ACTIVE` with
 * `Backfilling: false`. Wait for it with
 * `db.tables.<Table>.waitForVectorIndex(indexName)` before searching.
 */
export class VectorIndexBackfilling extends Data.TaggedError("VectorIndexBackfilling")<{
  readonly tableName: string
  readonly indexName: string
  readonly cause: unknown
}> {}

/**
 * Optimistic concurrency conflict — the stream was not at the version the
 * writer expected.
 *
 * - `expectedVersion` is the version the write was conditioned on.
 * - `actualVersion` is the stream's version when the library has read it.
 *   `EventStore.commandHandler` sets it when a caller-supplied
 *   `expectedVersion` does not match the loaded state (the check that runs
 *   before `decide`), so an API can render a useful `412 Precondition Failed`
 *   — including after a `verifySnapshot: false` load, whose If-Match answers
 *   are checked against the head. Any other conflict detected by the append
 *   transaction itself leaves it unset, because DynamoDB does not report the
 *   stream's head.
 *
 * `streamName` / `streamId` name the stream whose version check failed. That
 * is usually the appending stream, but a failure of another stream's
 * `appendOp` carried in the append's `additionalItems` names that op's
 * stream: compare them with the stream you appended to before treating the
 * conflict as your own.
 */
export class VersionConflict extends Data.TaggedError("VersionConflict")<{
  readonly streamName: string
  readonly streamId: string
  readonly expectedVersion: number
  readonly actualVersion?: number | undefined
}> {}

/**
 * The stream is sealed. A sealing append (including an `appendOp` carried
 * in another append) marked its final event, or a `stream.purge` in progress
 * sealed the stream for deletion. After the purge the id is free again.
 *
 * Terminal for this stream. `EventStore.commandHandler` never retries it.
 * The usual next step is the stream that succeeds it (for example the
 * next generation of an account's ledger).
 *
 * - `streamName` / `streamId` name the sealed stream. For a failure of a
 *   stream's `appendOp` carried in another append's `additionalItems`, that is
 *   the inner stream, not the appending one.
 * - `sealedVersion` is the version of the sealing event. During a purge a
 *   marked snapshot can report its own version, even if it lags the head.
 *
 * An append diagnoses it from the transaction's cancellation reasons, never
 * from a pre-read: the version-contiguity check, the first event put and a
 * snapshot head proof return the item they failed on, and a sealed item
 * carries the marker. A writer several versions behind the seal gets
 * `VersionConflict` instead, and learns of the seal when it reloads.
 * `EventStore.commandHandler` also raises it before folding the events or
 * calling `decide` when a load shows the seal (the sealing event, a marked
 * snapshot, or the `sealedVersion` a `loadState` returns).
 *
 * Precedence is per stream. Within one stream's items,
 * {@link DuplicateCommand} is reported ahead of it (a redelivered sealing
 * command is a duplicate), and it is reported ahead of that stream's
 * {@link VersionConflict}. Across streams, the appending stream's own verdict
 * comes first (so a `VersionConflict` of the appending stream masks a seal of
 * a nested `appendOp`'s stream), then each nested `appendOp`'s verdict in op
 * order (the first failing op wins, even over a later op's seal), then the
 * other additional-item errors.
 */
export class StreamSealed extends Data.TaggedError("StreamSealed")<{
  readonly streamName: string
  readonly streamId: string
  /** Version of the seal as seen on the event, snapshot or loaded state. */
  readonly sealedVersion: number
}> {}

/**
 * DynamoDB's hard cap on the number of items in a single
 * `TransactWriteItems` request.
 */
export const TRANSACT_WRITE_ITEMS_LIMIT = 100

/**
 * `EventStore.append` exceeded DynamoDB's {@link TRANSACT_WRITE_ITEMS_LIMIT}
 * (100 items per `TransactWriteItems`). An append is always one atomic
 * transaction — it is never split, because splitting would break append
 * atomicity — so DynamoDB rejects an oversized one whole and nothing is
 * written. The limit is not pre-checked: DynamoDB's rejection is confirmed by
 * counting the request and reported as this error, with DynamoDB's error as
 * `cause`.
 *
 * `count` is the total number of transact items the append requires: one Put
 * per event, one `ConditionCheck` (the version-contiguity guard) when
 * `expectedVersion > 0`, every item the `additionalItems` compile to, and the
 * idempotency sentinel and inline snapshot when present. In practice a single
 * append of events alone therefore holds up to 100 events at
 * `expectedVersion === 0` and up to 99 events otherwise.
 *
 * A command whose decision is legitimately larger is split by the application
 * into stepped commands — each an ordinary, atomic `commandHandler` call
 * covering a fixed number of entities, chained by `expectedVersion` — so a
 * failure partway leaves the stream at a real, consistent intermediate state.
 * `count` against `limit` then tells the caller its configured step size is
 * too large.
 *
 * DynamoDB's 4 MB aggregate cap on one transaction and its 400 KB item limit
 * are diagnosed the same way, from DynamoDB's rejection: a `ValidationError`
 * naming the item(s) at fault.
 */
export class AppendTooLarge extends Data.TaggedError("AppendTooLarge")<{
  readonly streamName: string
  readonly streamId: string
  /** Total transact items required (see the class description). */
  readonly count: number
  /** The DynamoDB limit ({@link TRANSACT_WRITE_ITEMS_LIMIT}). */
  readonly limit: number
  /** DynamoDB's rejection, when the overflow was diagnosed from it. */
  readonly cause?: unknown
}> {}

/**
 * A caller-supplied `additionalItems` condition failed during `EventStore.append`.
 *
 * Distinct from {@link VersionConflict}: the stream version was fine, but one of
 * the caller's own transact items (a conditional `EntityPut`/`EntityDelete`, or a
 * `Transaction.check`) had its condition evaluate to false, so the whole
 * transaction — events included — was cancelled.
 *
 * Retrying is only useful if the caller's condition can become true; unlike a
 * version conflict, a blind read-decide-retry loop will not resolve it.
 *
 * Precedence: {@link DuplicateCommand}, {@link StreamSealed} and
 * {@link VersionConflict} (of the appending stream, or of a nested `appendOp`'s
 * stream) are reported in preference to this error when a conditional failure
 * occurs at those positions in the same transaction.
 */
export class AdditionalItemConditionFailed extends Data.TaggedError(
  "AdditionalItemConditionFailed",
)<{
  readonly streamName: string
  readonly streamId: string
  /** 0-based indices into the caller's `additionalItems` array whose conditions failed. */
  readonly indices: ReadonlyArray<number>
  /** Full positional cancellation reasons, for diagnostics. */
  readonly reasons: ReadonlyArray<{
    readonly code?: string | undefined
    readonly message?: string | undefined
  }>
}> {}

/**
 * A command with this `commandId` was already applied to this stream.
 *
 * Raised when `EventStore.append` (or a `commandHandler` configured with
 * `idempotency`) finds an existing command-dedup sentinel for the supplied
 * `commandId`. Terminal — retrying the same `commandId` can never succeed.
 *
 * Precedence: reported ahead of {@link VersionConflict} when both the sentinel
 * guard and an event-put guard fail in the same transaction, because a duplicate
 * is terminal whereas a version conflict invites a retry.
 */
export class DuplicateCommand extends Data.TaggedError("DuplicateCommand")<{
  readonly streamName: string
  readonly streamId: string
  readonly commandId: string
}> {}

/**
 * A multi-source projection's row keeps `source`'s checkpoint in a scalar
 * field owned by one stream instance (`recorded`), and another instance
 * (`arriving`) addressed the row. The projection declares no checkpoint map
 * to hold a second instance, so its events can't be guarded: nothing was
 * written. Add a map field (`checkpoints.field`), or `rebuild` the row.
 */
export class ProjectionSourceConflict extends Data.TaggedError("ProjectionSourceConflict")<{
  readonly entityType: string
  readonly source: string
  readonly recorded: string
  readonly arriving: string
}> {}

/**
 * A change-feed record to report in a partial batch response has no
 * identifier — `dynamodb.SequenceNumber` for a Lambda event source mapping,
 * `eventID` for an EventBridge Pipe, or whatever a caller's `identifier`
 * accessor reads (a Pipe input template that drops it, say). An empty
 * identifier would fail the whole batch, so none is guessed: fail the
 * invocation instead, and the source redelivers the batch.
 */
export class StreamRecordIdentifierMissing extends Data.TaggedError(
  "StreamRecordIdentifierMissing",
)<{
  /** The record's position among the failed records. */
  readonly index: number
  /** What was read: `dynamodb.SequenceNumber`, `eventID`, or `identifier`. */
  readonly member: string
}> {}

/**
 * EDD-9024 — DEPRECATED in v1.7.1.
 *
 * @deprecated Since v1.7.1, this error is no longer thrown at runtime. It is
 *   kept as an exported class for back-compat with consumers who type-imported
 *   it (e.g. inside `Effect.catchTag("CompositeKeyHoleError", ...)` blocks).
 *   No code path constructs or throws this error anymore.
 *
 * **Why deprecated.** v1.7.0's "throw under preserve on hole pattern" was a
 * defensive runtime safety net for a case the type system already catches:
 * required composites can't be omitted under `exactOptionalPropertyTypes`
 * since v1.7.0 reverted the v1.6 NullishOr widening. The only remaining
 * runtime "hole" shape is "optional leading composite absent + present
 * trailing composite," which is a normal write the consumer expressly chose.
 *
 * **What replaces it.** Hole patterns now collapse into the unified per-half
 * can't-compose rule:
 * - `'sparse'` half → REMOVE that half's key (drops the half).
 * - `'preserve'` half + composite of the half is in `Entity.remove([...])`
 *   → REMOVE that half's key (cascade override fires).
 * - `'preserve'` half + no composite in `Entity.remove([...])` → noop (the
 *   stored key is left untouched; may be stale until the next write that
 *   touches the half supplies enough composites to recompose, or an
 *   `Entity.remove` cascade fires).
 *
 * See `DESIGN.md §7 Policy-Aware GSI Composition` (v1.7.1 unified rule).
 *
 * **Migration.** Remove any `Effect.catchTag("CompositeKeyHoleError", ...)`
 * handlers — the throw site is gone and the catch is dead code. If you were
 * relying on the throw to detect bad payloads, switch to declaring the
 * relevant GSI half as `'sparse'` (the consumer-side semantic that always
 * matches the throw's intent — drop the index entry on can't-compose) or
 * supply the surviving composites via `set` in the same update.
 */
export class CompositeKeyHoleError extends Data.TaggedError("CompositeKeyHoleError")<{
  readonly entityType: string
  readonly indexName: string
  readonly clearedComposite: string
  readonly trailingComposite: string
  readonly clearedPosition: number
  readonly trailingPosition: number
  /** Which GSI key attribute the hole is in — `"pk"` (gsiNpk) or `"sk"` (gsiNsk). */
  readonly key: "pk" | "sk"
  /** Human-readable description, prefixed with `EDD-9024`. */
  readonly message: string
}> {}

/**
 * Build a {@link CompositeKeyHoleError} with a formatted message.
 *
 * @deprecated Since v1.7.1 this builder is unused — no code path raises EDD-9024
 *   at runtime. Kept exported only for back-compat with consumers who imported
 *   the helper. See {@link CompositeKeyHoleError} for the migration path.
 */
export const makeCompositeKeyHoleError = (params: {
  readonly entityType: string
  readonly indexName: string
  readonly clearedComposite: string
  readonly trailingComposite: string
  readonly clearedPosition: number
  readonly trailingPosition: number
  readonly key: "pk" | "sk"
}): CompositeKeyHoleError =>
  new CompositeKeyHoleError({
    ...params,
    message:
      `[EDD-9024 — DEPRECATED] Composite key hole on GSI "${params.indexName}" of entity "${params.entityType}": ` +
      `composite "${params.clearedComposite}" at ${params.key} position ${params.clearedPosition} is absent, ` +
      `but composite "${params.trailingComposite}" at ${params.key} position ${params.trailingPosition} is still present. ` +
      `Since v1.7.1 this error is no longer thrown — hole patterns collapse into the unified per-half can't-compose rule ` +
      `(REMOVE the half under 'sparse' or removedSet cascade; noop under 'preserve' without removedSet).`,
  })

/**
 * EDD-9025 — A composite attribute on `primaryKey`, `indexes`, or a `unique`
 * constraint has a Schema whose type union includes `null`. Composites
 * participate in string composition (`acc#X#alert#Y`); `null` is not a
 * meaningful slot value — only present-with-value or absent. Allowing
 * `Schema.NullOr` / `Schema.NullishOr` / `Schema.Union([..., Schema.Null])`
 * on a composite would let `set({ composite: null })` typecheck, then either
 * blow up at runtime or silently produce a key with the literal string
 * `"null"` as a slot.
 *
 * Raised at `Entity.make()` time. The error names the entity, the
 * surface where the composite is declared (primary key / a GSI / a unique
 * constraint), the offending composite attribute, and the resolved Schema
 * path that contains `null`.
 *
 * Resolution: declare the attribute as `Schema.optional(...)` (which
 * produces `T | undefined` without `null`). Sparse-pattern usage is fully
 * supported under v3's two-way payload classification — `undefined` is
 * "absent" for GSI composition purposes.
 *
 * See `DESIGN.md §7 Policy-Aware GSI Composition` (EDD-9025 footgun gate).
 */
export class CompositeNullableError extends Data.TaggedError("CompositeNullableError")<{
  readonly entityType: string
  /** "primaryKey" | "index:<name>" | "unique:<name>" */
  readonly surface: string
  readonly compositeAttribute: string
  /** Resolved schema path that revealed the `null` branch. */
  readonly schemaPath: string
  /** Human-readable description, prefixed with `EDD-9025`. */
  readonly message: string
}> {}

/**
 * Build a {@link CompositeNullableError} with a formatted message. Centralises
 * the message format so call sites (Entity.make validation paths) stay
 * consistent.
 */
export const makeCompositeNullableError = (params: {
  readonly entityType: string
  readonly surface: string
  readonly compositeAttribute: string
  readonly schemaPath: string
}): CompositeNullableError =>
  new CompositeNullableError({
    ...params,
    message:
      `[EDD-9025] Entity "${params.entityType}": composite attribute "${params.compositeAttribute}" ` +
      `on ${params.surface} resolves to a Schema that includes \`null\` (${params.schemaPath}). ` +
      `Composites participate in string composition and cannot be null — only present-with-value or absent. ` +
      `Replace the nullable wrapper with \`Schema.optional(...)\` (T | undefined) to express the sparse ` +
      `pattern, or supply a non-nullable schema for "${params.compositeAttribute}".`,
  })
