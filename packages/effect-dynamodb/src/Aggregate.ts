/**
 * Aggregate — Graph-based composite domain model for DynamoDB.
 *
 * An Aggregate binds a Schema.Class hierarchy to a graph of underlying entities
 * sharing a partition key. The read path queries the collection, discriminates
 * items by entity type + discriminators, and assembles them leaves-to-root into
 * a Schema.Class instance.
 *
 * Created via {@link make}. Sub-aggregates compose recursively via `.with()`.
 */

import type { AttributeValue, TransactWriteItem } from "@aws-sdk/client-dynamodb"
import {
  type ListCollectionConfig,
  type ListEntriesGuard,
  TypeId as SchemaAggregateTypeId,
} from "@effect-dynamodb/schema/Aggregate.js"
import { Compression } from "@effect-dynamodb/schema/Compression.js"
import type {
  DynamoEncoding,
  NoOffload,
  OffloadFields,
} from "@effect-dynamodb/schema/DynamoModel.js"
import * as DynamoModel from "@effect-dynamodb/schema/DynamoModel.js"
import type * as DynamoSchemaModule from "@effect-dynamodb/schema/DynamoSchema.js"
import {
  composeCollectionKey,
  composeKey,
  composeUniqueKey,
  KEY_DELIMITER,
} from "@effect-dynamodb/schema/DynamoSchema.js"
import type { EntityDefinition } from "@effect-dynamodb/schema/Entity.js"
import {
  AggregateAssemblyError,
  AggregateDecompositionError,
  type AggregateTransactionOverflow,
  type BlobStoreError,
  type ConcurrentModification,
  ConditionalCheckFailed,
  DynamoError,
  DynamoValidationError,
  type ItemNotFound,
  isAwsTransactionCancelled,
  OptimisticLockError,
  RefNotFound,
  type TransactionCancelled,
  ValidationError,
} from "@effect-dynamodb/schema/Errors.js"
import {
  fieldAtPath,
  type KindTargets,
  kindReadingOf,
  kindTargets,
  makeCompositeKeyForm,
  readBackAs,
  readBackUnsure,
  readsBackOtherwise,
  refuseInexact,
  storedNaNKeyForm,
  toCompositeKeyRecord,
} from "@effect-dynamodb/schema/internal/CompositeCodec.js"
import type { TimestampsConfig } from "@effect-dynamodb/schema/internal/EntityConfig.js"
import { refOffloadRefusal } from "@effect-dynamodb/schema/internal/EntityOffload.js"
import {
  buildDateTransform,
  containedKindOf,
  containedOperand,
  containsWireTransform,
  type DeepSubstitutionOptions,
  entityRefsOf,
  type HeldRefs,
  heldRefMember,
  keepsAsGiven,
  matchDateRepresentation,
  optionalField,
  refHeldTarget,
  resolveSystemFields,
  substituteSchemaDeep,
  unionHoldsRef,
  validateNoTransformOverride,
} from "@effect-dynamodb/schema/internal/EntitySchemas.js"
import type { WriteBlobErrors } from "@effect-dynamodb/schema/internal/EntityTypes.js"
import { failingAsBefore, issueDecoding } from "@effect-dynamodb/schema/internal/FailingAsBefore.js"
import { readingInstances } from "@effect-dynamodb/schema/internal/InstanceReads.js"
import { keyReadings } from "@effect-dynamodb/schema/internal/KeyReadings.js"
import * as KeyText136 from "@effect-dynamodb/schema/internal/KeyText136.js"
import { lostIn } from "@effect-dynamodb/schema/internal/LostValues.js"
import { KeyValueError } from "@effect-dynamodb/schema/internal/NumericKey.js"
import {
  declaredCopy,
  givenEntry,
  given as givenValue,
  hasOwnName,
  ownValue,
  setOwn,
} from "@effect-dynamodb/schema/internal/OwnNames.js"
import {
  binaryShapeRefusal,
  isDispatchEligible,
} from "@effect-dynamodb/schema/internal/PackedCodec.js"
import {
  extractArrayElement,
  extractKeyedValue,
  getSchemaFields,
  hasEncodingTransformation,
  holdsCustomDeclaration,
  holdsUntyped,
  refuseUnreadable,
  storedBelowFields,
} from "@effect-dynamodb/schema/internal/SchemaAccessors.js"
import { refuseAggregateKeyInTableKey } from "@effect-dynamodb/schema/internal/SharedKeyAttribute.js"
import {
  isJarInstance,
  isZoneInstance,
  jarValuesWritten,
  zoneEntriesWritten,
} from "@effect-dynamodb/schema/internal/StoredForm.js"
import {
  type DimensionStorage,
  ZOrderValueError,
} from "@effect-dynamodb/schema/internal/ZOrderCurve.js"
import { givenZoneReading } from "@effect-dynamodb/schema/internal/ZoneKeyText.js"
import * as KeyComposer from "@effect-dynamodb/schema/KeyComposer.js"
import {
  BigDecimal,
  Cause,
  Chunk,
  Context,
  DateTime,
  Effect,
  Equal,
  Exit,
  HashMap,
  HashSet,
  type Optic,
  Option,
  Redacted,
  Result,
  Schema,
  SchemaAST,
  Stream,
} from "effect"
import * as Batch from "./Batch.js"
import { BlobStore } from "./BlobStore.js"
import type { DynamoClient, DynamoClientError, DynamoClientService } from "./DynamoClient.js"
import { type EntityGet, fromDefinition as entityFromDefinition } from "./Entity.js"
import * as AggregateWrite from "./internal/AggregateWrite.js"
import * as BlobLedger from "./internal/BlobLedger.js"
import {
  type DimensionBound,
  entityNaming,
  type RangeBound,
  type SkOperand,
} from "./internal/BoundQuery.js"
import * as Capacity from "./internal/Capacity.js"
import { compositeValues } from "./internal/CompositeValues.js"
import { decodeKeyCursor, encodeKeyCursor } from "./internal/Cursor.js"
import { digest } from "./internal/Digest.js"
import { offloaded as offloadedCombinator } from "./internal/EntityCombinators.js"
import {
  and as andExpr,
  type CompileResult,
  type ConditionOps,
  type ConditionShorthand,
  compileExpr,
  createConditionOps,
  type Expr,
  emptyPartProblem,
  isEmptyExpr,
  parseSimpleShorthand,
  type StoredFormAt,
} from "./internal/Expr.js"
import {
  asReadGuard,
  preferredGuard,
  type UnprovableRow,
  wholeRowGuard,
} from "./internal/ExpressionLimits.js"
import * as GcSupport from "./internal/GcSupport.js"
import { packRequests, transactWriteShape, transactWriteUnit } from "./internal/ItemSize.js"
import * as ListPlan from "./internal/ListPlan.js"
import { isBlobSource } from "./internal/OffloadInput.js"
import * as OffloadRead from "./internal/OffloadRead.js"
import { isBlobHandle, isOffloadedValue } from "./internal/OffloadValues.js"
import * as OffloadWrite from "./internal/OffloadWrite.js"
import {
  codecRequirements,
  hasStoredForm,
  packItemSync,
  unpackItemSync,
  unregisteredCodecError,
  withRegistry,
} from "./internal/Packed.js"
import { type PathBuilder, pathBuilderOf, type StoredBelow } from "./internal/PathBuilder.js"
import { displayKeyCondition } from "./internal/RangePlanner.js"
import * as Rekey from "./internal/Rekey.js"
import { asRead, notReadBack, notStoredForm, readBackRefusal } from "./internal/RoundTrip.js"
import {
  composePrimaryKeyOrFail,
  freshIncarnationToken,
  generateTimestampPrimitive,
  INCARNATION_TOKEN,
  KEY_TEXT,
  marshalOrFail,
  OUTBOX_CLAIM,
  OUTBOX_CLAIMED_UNTIL,
  OUTBOX_READ_MODEL,
  OUTBOX_ROW_PK,
  OUTBOX_ROW_SK,
  outboxMarkInUse,
  ROW_TOKEN,
  rowTokened,
  rowTokenInUse,
} from "./internal/TransactableOps.js"
import { compareBytes } from "./internal/Utf8Order.js"
import * as WithinPlan from "./internal/WithinPlan.js"
import {
  type Diagnosis,
  diagnoseFailure,
  explainDiagnosis,
  type KeyAttributes,
  mergeKeyAttributes,
  withCause,
} from "./internal/WriteDiagnosis.js"
import {
  fromAttributeMap,
  isCachedNormal,
  toAttributeMap,
  toAttributeValue,
  type UnstorableValue,
  unstorableIn,
} from "./Marshaller.js"
import * as Query from "./Query.js"
import { addTableKeyAttributes, resolvePrimaryKey, type Table, type TableConfig } from "./Table.js"

export type {
  Cursor,
  DiscriminatorConfig,
  UpdateContext,
} from "@effect-dynamodb/schema/internal/AggregateCursor.js"
// Internal modules (decomposed from Aggregate.ts)
export {
  type AggregateEdge,
  isManyEdge,
  isOneEdge,
  isRefEdge,
  type ManyEdge,
  type ManyEdgeConfig,
  many,
  type OneEdge,
  type OneEdgeConfig,
  one,
  type RefEdge,
  type RefEntity,
  ref,
} from "@effect-dynamodb/schema/internal/AggregateEdges.js"
export {
  type DerivedAggregateSchemas,
  deriveAggregateSchemas,
  deriveElementInputSchema,
  deriveEntityFieldName,
  extractArrayElement,
  getSchemaFields,
  isFieldOptional,
  isSchemaMatchingEntity,
  unwrapModel,
} from "@effect-dynamodb/schema/internal/AggregateSchemas.js"
export type {
  AggregateCreateInputType,
  AggregateInputType,
  BoundSubAggregate,
  Input,
  Key,
  SubAggregate,
  Type,
  UpdateFn,
} from "@effect-dynamodb/schema/internal/AggregateTypes.js"

import {
  type DiscriminatorConfig,
  makeCursor,
  type UpdateContext,
} from "@effect-dynamodb/schema/internal/AggregateCursor.js"
import type { AggregateEdge, RefEntity } from "@effect-dynamodb/schema/internal/AggregateEdges.js"
import {
  type AggregateVersioned,
  aggregateVersionField,
  declaredValueNames,
  deriveAggregateSchemas,
  deriveEntityFieldName,
  elementHoldsRef,
  given,
  holdsRefId,
  isEntityElement,
  isFieldOptional,
  isSchemaMatchingEntity,
  manyEdgePaths,
  manyElementFields,
  manyElementSchema,
  type ReadRow,
  type RowKeyConfig,
  readRowOf,
  readTakesOff,
  refIdField,
  refIdValue,
  refKeyComposite,
  refKeyComposites,
  refuseAggregateKeyOverMovingValue,
  refuseAggregateKeysOverBothKinds,
  refuseAggregateProtoName,
  refuseAggregateVersioning,
  refuseManySortKeysOverMovingValue,
  resolveAggregateStamps,
  rowKeysOn,
  subAggregateRowKind,
  unwrapModel,
} from "@effect-dynamodb/schema/internal/AggregateSchemas.js"
import type {
  AggregateCreateInputType,
  AggregateEdgesConfig,
  AggregateEdgesGuard,
  AggregateInputType,
  AggregateStampNames,
  AggregateVersionName,
  BoundSubAggregate,
  SchemaFieldsOf,
  SubAggregate,
} from "@effect-dynamodb/schema/internal/AggregateTypes.js"
import type {
  CaseInsensitive,
  DimensionEntryField,
  ModelFieldName,
  ModelFields,
  PrefixFieldNames,
} from "@effect-dynamodb/schema/internal/EntityTypes.js"
import {
  bindListIndex,
  isZOrderList,
  type NormalizedListConfig,
  normalizeListConfig,
} from "@effect-dynamodb/schema/internal/ListZOrder.js"

// ---------------------------------------------------------------------------
// TypeId
// ---------------------------------------------------------------------------

// Re-export the schema package's TypeId rather than declaring a second
// `unique symbol`. Both resolve to the same registered `Symbol.for` at runtime,
// but two separate `unique symbol` declarations are NOMINALLY distinct types —
// which made the runtime `Aggregate` non-assignable to the pure
// `AggregateDefinition` it is meant to extend. Sharing one symbol type closes
// that dual-package hazard.
export const TypeId: typeof SchemaAggregateTypeId = SchemaAggregateTypeId
export type TypeId = typeof SchemaAggregateTypeId

// ---------------------------------------------------------------------------
// Internal: Resolved graph node
// ---------------------------------------------------------------------------

/** How a node's items offload (#179): its edge entity's config, on item attributes. */
interface NodeOffload {
  /** Item attribute → overflow config (`Packed({ external })`). */
  readonly overflow: Readonly<Record<string, DynamoModel.ExternalPackedConfig>>
  /** Item attribute → binary config (`External`). */
  readonly binary: Readonly<Record<string, DynamoModel.ExternalConfig>>
  /** The edge entity's `offload.itemBudget`. */
  readonly itemBudget: number | undefined
  /** The edge entity's `offload.prefix`. */
  readonly prefix: string | undefined
}

interface ResolvedNode {
  readonly fieldName: string | null // null for root
  readonly entityType: string
  /** The fields of the value this node's rows hold: what they declare. */
  readonly ownFields?: Record<string, Schema.Top> | undefined
  /**
   * The attributes this node's rows can hold, where its value exposes no `.fields` (an annotated
   * class, a union's members): walked from its schema ({@link storedFieldNames}).
   */
  readonly storedNames?: ReadonlyArray<string> | undefined
  /** What this node's rows do with each timestamp. Undefined without `timestamps`. */
  readonly rowStamps?: RowStamps | undefined
  /**
   * Edge attributes stored packed (#147): the edge entity's
   * `storedAs: DynamoModel.Packed` fields that are top-level attributes of this
   * node's items (a `one` edge's flattened entity, a `many` edge element that
   * IS the entity). Packed on write, read by stored form on read.
   */
  readonly packed?:
    | Readonly<Record<string, DynamoModel.PackedConfig | DynamoModel.ExternalPackedConfig>>
    | undefined
  /**
   * The attributes of this node's items read by their stored form (#147): every
   * packed one, plus every object- or array-shaped field of the edge entity's
   * item. A value stored packed while the entity configured it so still reads
   * after packing is turned off — readers dispatch on the stored value, not the
   * current config.
   */
  readonly dispatch?: ReadonlyArray<string> | undefined
  /**
   * The edge entity's offloaded fields (#179) that are top-level attributes of
   * this node's items: overflow (`Packed({ external })`) and binary
   * (`External`). `DynamoClient.make()` / `Aggregate.bind()` require a blob
   * store for them (`[EDD-9115]`).
   */
  readonly offloaded?: ReadonlyArray<string> | undefined
  /**
   * How this node's items offload (#179): the edge entity's overflow and binary fields among
   * them, and its `offload` settings. Absent when the edge entity offloads none of the node's
   * item attributes.
   */
  readonly offload?: NodeOffload | undefined
  /**
   * The node's item attributes whose encoded side is bytes (#179, design §4.7), `External` or
   * not: a `~edbp:` text there is a bytes pointer, read through the ambient store when the edge
   * entity no longer offloads it.
   */
  readonly bytes?: ReadonlyArray<string> | undefined
  readonly cardinality: "root" | "one" | "many"
  readonly discriminator?: Record<string, unknown>
  readonly ownDiscriminator?: Record<string, unknown>
  /**
   * What a read knows of this node's rows (#241): their kind, the names their value declares and
   * the key attributes the library writes there. A read takes off what `readTakesOff` says.
   */
  readonly readRow: ReadRow
  /**
   * The names a value of this node holds at its top level under the name it's stored under (#241,
   * {@link placedFields}): `create` judges a value given for an attribute the library writes on the
   * row by them (`EDD-9159`), and `update` gives its result's context copies by them. Undefined
   * where the schema can't place one, or with a custom `decompose` or `assemble`.
   */
  readonly placed?: Placed | undefined
  /**
   * An edge or a sub-aggregate only: the schema of the field holding its value in its parent's
   * (`fieldSchema`), and of the value at one row's place (`valueReadSchema`: a `one` edge's value, a
   * `many` edge's element, a sub-aggregate's value). A read decodes them as assembly does:
   * `create`'s judgement of a value given (`EDD-9159`) reads a value its schema can't place exactly
   * as a whole, and a custom edge's whole field (#241).
   */
  readonly fieldSchema?: Schema.Top | undefined
  readonly valueReadSchema?: Schema.Top | undefined
  /**
   * A `many` edge only: the name `create`'s input holds its value under, where it isn't the field's
   * (`inputField`). See {@link inputFor}.
   */
  readonly inputField?: string | undefined
  readonly children: ReadonlyArray<ResolvedNode>
  readonly assemble?: ((items: ReadonlyArray<unknown>) => unknown) | undefined
  readonly decompose?: ((value: unknown) => ReadonlyArray<unknown>) | undefined
  /**
   * `many` edges with a custom `decompose` only: the value that `decompose` is handed on a write,
   * the caller's own value read as 1.39.0 read it (see {@link storedFormFirst}). Undefined where
   * that's the value itself.
   */
  readonly decomposeInput?: ((written: Written) => Option.Option<unknown>) | undefined
  /**
   * Per-attribute encoders for this node's items, applied on the WRITE path
   * (decompose) so every value with a wire form — a date, a transformed scalar,
   * or a container or hydrated ref holding one — is put into it before
   * marshalling (#72, #133). Built from the schema the decomposed values
   * actually have: a `many` edge's array ELEMENT, a `one` edge's entity model, a
   * sub-aggregate's own schema. Undefined for the root, whose attributes are
   * encoded directly by `decomposeAggregate`.
   */
  readonly attrEncoders?: AttrEncoders | undefined
  /**
   * `many` edges only: the encoder of an element whose schema shows no fields of its own (a union,
   * or a transformation of the whole element such as `Schema.encodeKeys`), which puts the element
   * into its stored form as a whole (#241). See {@link wholeElementEncoder}.
   */
  readonly elementEncoder?: AttrEncoder | undefined
  /**
   * `many` edges only: the encoders whose output the edge's sort-key composites
   * are read from. These are the pre-#133 encoders, kept separate from
   * {@link attrEncoders} so that putting a nested value into its wire form can
   * never change a composed key (see {@link buildKeyAttrEncoders}).
   *
   * An `entity:` edge with a declared sort key whose composite the entity's model encodes (#241,
   * DESIGN.md §11 "An `entity:` edge's sort key"): under `escapeKeys: true` none, so the key is
   * composed from the element's own values as a plain edge's is; under `false` the entity model's,
   * as up to 1.40.0.
   */
  readonly keyAttrEncoders?: Record<string, (value: unknown) => unknown> | undefined
  /**
   * Such an edge only: the encoders of the composition the other setting reads its sort key with
   * (the entity model's under `escapeKeys: true`, none under `false`). `update` deletes a row read
   * under 1.40.0's escaped text with its group's write, and `rekey` looks for a row there too.
   */
  readonly otherCompositionEncoders?: Record<string, (value: unknown) => unknown> | undefined
  /**
   * Such an edge under `escapeKeys: true` only: a 1.40.0 writer leaves an element of a group this
   * release keyed under both texts (it writes the group under 1.40.0's beside the rows this release
   * wrote), so a read can find two rows of one element ({@link copiesOfOneElement}).
   */
  readonly movedKeyText?: true | undefined
  /**
   * Declared sort-key composites for a `many` edge (`Aggregate.many(..., { sk })`).
   * When present these are authoritative: they replace the ref-identifier
   * heuristic, so the edge's element ordering and uniqueness are the user's to
   * decide rather than a consequence of property order (#103). Each entry names
   * an attribute on the decomposed element, and may use a dotted path to reach
   * into a hydrated ref (`"contact.contactId"`).
   */
  readonly skComposite?: ReadonlyArray<string> | undefined
  /**
   * Name of the referenced entity's `DynamoModel.identifier` field, when the edge
   * declares one. Used by {@link extractRefIdentifiers} for the "element IS the
   * ref" shape (`Schema.Array(Player)`), where hydration leaves the entity's own
   * fields flat and there is no nested object to walk.
   */
  readonly refIdentifierField?: string | undefined
}

// ---------------------------------------------------------------------------
// List pagination types
// ---------------------------------------------------------------------------

/**
 * Server-side predicate for {@link ListOptionsBase.filter} — the same two forms
 * `BoundQuery.filter()` takes, so there is one filter vocabulary in the library:
 *
 * - callback: `(t, { gt }) => gt(t.total, 100)`
 * - shorthand: `{ status: "shipped" }` (attribute equality, ANDed)
 */
export type ListFilter<Model> =
  | ((t: PathBuilder<Model, Model, never>, ops: ConditionOps<Model>) => Expr)
  | ConditionShorthand

/**
 * Options for paginated list queries. `TList` is the aggregate's list config as declared: when it
 * is known, the options take `within` (#305), bounds on the list's sort key composites.
 */
export type ListOptions<
  Model = Record<string, unknown>,
  TList = undefined,
> = ListOptionsBase<Model> &
  ([TList] extends [undefined]
    ? unknown
    : {
        /**
         * Bounds on the list's sort key (#305): each sort key composite the key doesn't give, with
         * the bounds an entity accessor's `.within()` takes (`{ eq }`, `{ between: [low, high] }`,
         * `{ gt | gte }` and / or `{ lt | lte }`). The list reads one key condition when the
         * composites before the first bound are given in the key, and skip-scans the distinct values
         * of those left out otherwise (`maxSkips`). Omitted, `{}`, or every key `undefined`: plans
         * nothing, and the list is read as without it.
         */
        readonly within?: ListWithin<Model, TList> | undefined
      } & ListZOrderOption<TList>)

/**
 * `zorder` (#305): how a Z-order list's box is read, as an entity accessor's `.zorder()` takes it.
 * Offered on a list whose sort key is Z-order, or not known; not on a composite list.
 */
type ListZOrderOption<TList> = [TList] extends [
  { readonly sk: { readonly composite: ReadonlyArray<string> } },
]
  ? [TList] extends [{ readonly sk: { readonly zorder: ReadonlyArray<unknown> } }]
    ? ZOrderOption
    : unknown
  : ZOrderOption

interface ZOrderOption {
  /**
   * How a Z-order list's box is read (#305), the options an entity's `.zorder()` takes:
   * `strategy` (`"auto"`, `"naive"`, `"jump"`, `"precise"`), `maxRanges`, `pageSize`,
   * `concurrency`. Inert when nothing is bounded.
   */
  readonly zorder?: Query.ZOrderOptions | undefined
}

/** {@link ListWithin} for a list whose sort key composites aren't known: any model field. */
type WideListWithin<Model> = {
  readonly [F in keyof Model]?:
    | RangeBound<SkOperand<Model[F]>>
    | { readonly in: ReadonlyArray<Model[F]> }
    | undefined
}

/**
 * `ListOptions.within` for list config `TList` (#305): a bound for each of its sort key composites,
 * typed from the root model (a literal union takes any string operand, as an entity's composite
 * `.within()` does). Which composites the key gives isn't known to the types: a `within` key the key
 * also gives is refused when the list runs.
 */
export type ListWithin<Model, TList> = [TList] extends [
  { readonly sk: infer SK extends { readonly zorder: ReadonlyArray<unknown> } },
]
  ? ZOrderListWithin<Model, SK>
  : [TList] extends [{ readonly sk: { readonly composite: infer C extends ReadonlyArray<string> } }]
    ? string extends C[number]
      ? WideListWithin<Model>
      : { readonly [F in C[number] & keyof Model]?: RangeBound<SkOperand<Model[F]>> | undefined }
    : WideListWithin<Model>

/** A model field's type, `never` for a name it lacks. */
type FieldOf<Model, F> = F extends keyof Model ? Model[F] : never

/**
 * `within` on a Z-order list (#305): an optional bound per dimension in the field's model type
 * (`in` on a literals dimension), and an optional exact value per prefix composite, as an entity's
 * Z-order `.within()` takes them.
 */
type ZOrderListWithin<Model, SK extends { readonly zorder: ReadonlyArray<unknown> }> = {
  readonly [D in SK["zorder"][number] as DimensionEntryField<D>]?:
    | DimensionBound<D, FieldOf<Model, DimensionEntryField<D>>>
    | undefined
} & {
  readonly [F in PrefixFieldNames<SK>[number] & keyof Model]?: CaseInsensitive<Model[F]> | undefined
}

/** A list call's options as the runtime reads them: `within` whatever the list's type says. */
type ListCallOptions = ListOptionsBase<any> & { readonly within?: unknown }

/** The list config an aggregate's type carries: the literal one written, else `undefined`. */
export type ListOf<TList> = undefined extends TList ? undefined : TList

/** Options for paginated list queries, whatever the list (see {@link ListOptions}). */
export interface ListOptionsBase<Model = Record<string, unknown>> {
  /**
   * Return at most this many aggregates — a contract on results, not on rows
   * examined. Under {@link ListOptionsBase.filter} the root query accumulates
   * across as many requests as it takes to fill the page. Use
   * {@link ListOptionsBase.pageSize} to size the requests themselves.
   */
  readonly limit?: number
  /**
   * Rows examined per DynamoDB request (`Limit`) — a contract on round trips,
   * not on what comes back. Mostly useful with a selective `filter`, where a
   * request can return nothing and the loop simply asks again.
   */
  readonly pageSize?: number
  /**
   * Opaque cursor from a previous list call to resume pagination. One that
   * can't be decoded fails with a `ValidationError` (`[EDD-9094]`,
   * `operation: "list"`); nothing is sent.
   */
  readonly cursor?: string
  /**
   * `FilterExpression` applied to the **root-item** query, server-side.
   *
   * Worth reaching for beyond ergonomics: `list` assembles each surviving root
   * item with its own partition read, so a predicate applied after the fact
   * pays a full assembly for every aggregate it then discards. Pushing it into
   * the query means the discarded rows are never assembled.
   *
   * Filters the root item's stored attributes only — edge items are not
   * examined by this query.
   */
  readonly filter?: ListFilter<Model>
  /**
   * **Client-side** predicate on the root item, evaluated inside the same
   * accumulate loop `limit` uses — so a page still fills to `limit` and the
   * cursor still resumes after the last aggregate kept (#122). Filtering the
   * returned `data` instead breaks both: the page comes back short, and its
   * cursor points past aggregates the caller never saw.
   *
   * It runs **before assembly**, for the same reason {@link ListOptionsBase.filter}
   * is worth pushing server-side: a rejected root item never pays for its
   * partition read. That is also why it receives the root item as **stored** —
   * DynamoDB attribute names, wire-form values — rather than the assembled
   * aggregate, which does not exist yet at that point.
   *
   * Prefer {@link ListOptionsBase.filter} whenever DynamoDB can express the
   * condition; a `FilterExpression` rejects rows before they cross the wire.
   * Reach for this when it cannot — case-insensitive matching being the usual
   * case, since DynamoDB has no `lower()`:
   *
   * ```ts
   * list(key, { filterBy: (root) => String(root.name).toLowerCase().startsWith("mel") })
   * ```
   */
  readonly filterBy?: (rootItem: Record<string, unknown>) => boolean
  /** Walk the list index in descending order (`ScanIndexForward: false`). */
  readonly reverse?: boolean
  /**
   * Match the last list sort key composite the key gives as a **prefix** of its value, rather than
   * the whole value. For a list keyed `sk: [league, name]`, `list({ league: "big" })` returns the
   * aggregates whose league is `big`; with `prefix: true` it also returns `Big Bash` and
   * `Big Bash League`. Every composite before the last given is still matched whole, so
   * `list({ league: "Big Bash", name: "fin" }, { prefix: true })` returns the `Big Bash` aggregates
   * whose name starts with `fin`.
   *
   * The prefix is composed as the key is, so it follows the schema's casing (case-insensitive
   * under the default lowercase) and `escapeKeys`, and the list pages with its own cursor. A
   * number has no text prefix: on a numeric composite it matches the whole value, as without the
   * option. A date (any composite whose schema transforms its value) is read as a whole value of
   * its type, so this is for text composites. With no list sort key composite given, it changes
   * nothing, and neither does it when a value is given after a composite left out: such a value
   * is matched whole, by its key text, as it would be in the key.
   */
  readonly prefix?: boolean
  /**
   * The skip-scan probe budget of a call with `within` (#305), as an entity's `.within()` takes it:
   * at most this many `Limit: 1` probes find the distinct values of the composites before the first
   * bound, after which the rest is one filtered range. Default 32; `0` never skips (the filter plan).
   * Inert without `within`.
   */
  readonly maxSkips?: number | undefined
  /**
   * Called after each request the call sends to the list index (reads, and a planned call's probes;
   * not the partition reads assembly sends), with the event `BoundQuery.onRequest` receives. Its
   * failure is a defect; DynamoDB calls it makes are not charged to the list. It sends nothing of its
   * own and changes no request.
   */
  readonly onRequest?: ((event: Query.QueryRequestEvent) => Effect.Effect<void>) | undefined
}

/** Result of a paginated list query */
export interface ListResult<T> {
  /** The assembled aggregates for this page */
  readonly data: Array<T>
  /**
   * Opaque cursor for the next page — pass it as `list({ cursor })` — or
   * `None` when there are no more results.
   */
  readonly cursor: Option.Option<string>
}

// ---------------------------------------------------------------------------
// Aggregate interface
// ---------------------------------------------------------------------------

/** Error union for aggregate write operations */
export type AggregateWriteError =
  | AggregateAssemblyError
  | AggregateDecompositionError
  | AggregateTransactionOverflow
  | DynamoClientError
  | ValidationError
  | RefNotFound
  | ItemNotFound
  | TransactionCancelled

/**
 * `create`'s errors: a write's, plus `ConditionalCheckFailed` when the
 * aggregate's root item already exists (#134).
 */
export type AggregateCreateError = AggregateWriteError | ConditionalCheckFailed

/**
 * `update`'s errors (#168): a write's, plus the conflicts its guards report. A row it sends that
 * changed since its read fails it with `ConcurrentModification`; on a `versioned` aggregate, with
 * `OptimisticLockError`, which is also the answer to a root whose version or incarnation moved, or
 * to an `expectedVersion` other than the one read. Nothing was written (a write past one
 * transaction says what earlier transactions committed, in `committed`). Retry by running the
 * update again: it reads afresh.
 */
export type AggregateUpdateError =
  | AggregateWriteError
  | ConcurrentModification
  | OptimisticLockError

/**
 * `update`'s options (#168). `expectedVersion`, on a `versioned` aggregate only (`EDD-9178`
 * otherwise), is the version the caller last saw: compared with the version read before the
 * mutation runs, and a mismatch fails `OptimisticLockError` with nothing written. Such a call reads
 * strongly consistent on a base-table collection; a collection index is read as `consistentRead` says.
 */
export type AggregateUpdateOptions<TVersioned extends boolean = boolean> = [TVersioned] extends [
  false,
]
  ? { readonly expectedVersion?: never }
  : { readonly expectedVersion?: number }

/** Whether a `versioned` option turns versioning on, at the type level. */
type IsVersioned<V> = [AggregateVersionName<V>] extends [never] ? false : true

/**
 * The fields an edge entity offloads (#179) — {@link NoOffload} when none,
 * for an edge without an entity, and for type-erased ones (`any`).
 */
type EdgeOffload<E> = 0 extends 1 & E
  ? NoOffload
  : E extends { readonly _offloadFields?: infer T }
    ? Exclude<T, undefined> extends infer F extends OffloadFields
      ? 0 extends 1 & F
        ? NoOffload
        : F
      : NoOffload
    : NoOffload

/**
 * The blob store errors an aggregate's operations add (#179, design §9.3):
 * `BlobStoreError` when the entity of any `one` or `many` edge — at any depth,
 * through sub-aggregates — offloads a field, `never` otherwise. A ref edge
 * adds nothing: its copy never holds an offloaded field (`[EDD-9143]`) and
 * its target is read without fetching one. Reads are eager for both kinds
 * (§8.4), so `get` and `list` carry it as the writes do; `delete` never
 * reaches the store and carries nothing.
 */
export type AggregateBlobErrors<TEdges> = 0 extends 1 & TEdges
  ? never
  : {
      readonly [K in keyof TEdges]: TEdges[K] extends {
        readonly _tag: "OneEdge" | "ManyEdge"
        readonly entity?: unknown
      }
        ? WriteBlobErrors<EdgeOffload<NonNullable<TEdges[K]["entity"]>>>
        : TEdges[K] extends {
              readonly _tag: "BoundSubAggregate"
              readonly aggregate: { readonly edges: infer Sub }
            }
          ? AggregateBlobErrors<Sub>
          : never
    }[keyof TEdges]

/**
 * What `create` takes for an input of type `I`. An input typed with a string index signature
 * (`Record<string, unknown>`, parsed JSON, a value built at run time) is taken as it is and judged
 * at run time, as 1.39.0's `create` took every input. Any other input (an object literal, a value
 * of a precise type) is checked against `TCreate`, `create`'s input type, which refuses only what
 * 1.39.0's `create` failed on at run time. An input `TCreate` takes is taken with keys it doesn't
 * declare, at any depth, which `create` ignores, as 1.39.0's did: in an object literal too.
 */
export type CreateArgument<I, TCreate> = string extends keyof I
  ? I
  : [I] extends [TCreate]
    ? I
    : TCreate

/**
 * An operational aggregate — returned by `Aggregate.make` with full config.
 * Provides `get`, `create`, `update`, and `delete` for full CRUD lifecycle.
 */
export interface Aggregate<
  TSchema extends Schema.Top,
  TKey extends Record<string, unknown>,
  TInput = unknown,
  // `any` by default, so a type written with three arguments names every aggregate, whatever
  // its `create` takes, and code calling `create` through it compiles as before.
  TCreate = any,
  /**
   * The blob store errors its operations add — {@link AggregateBlobErrors} of its edges (#179,
   * design §9.3), `never` when no edge entity offloads a field.
   */
  TBlobErrors = never,
  /** Whether it is `versioned` (#168): `update` takes an `expectedVersion` only then. */
  TVersioned extends boolean = boolean,
  /** Its list config as declared (#305): `list` takes `within` only when it is known. */
  TList = undefined,
> {
  readonly [TypeId]: TypeId
  readonly _tag: "Aggregate"
  readonly schema: TSchema

  /** @internal Type-only (never set at runtime): the blob store errors its operations add. */
  readonly _blobErrors?: TBlobErrors | undefined

  /**
   * @internal Tag of the table this aggregate is bound to. Used by
   * `DynamoClient.make()` to group aggregates with their table for
   * `db.tables.X.create()` GSI derivation.
   */
  readonly _tableTag: Context.Service<TableConfig, TableConfig>

  /**
   * @internal The packed attributes of each edge entity type's items (stored
   * name → config). `DynamoClient.make()` checks the codecs they name against
   * the registry it binds with (`[EDD-9078]`).
   */
  readonly _packedByType?: ReadonlyMap<
    string,
    Readonly<Record<string, DynamoModel.PackedConfig | DynamoModel.ExternalPackedConfig>>
  >

  /** @internal Whether the aggregate declares `ownsRows`. */
  readonly _ownsRows?: boolean

  /**
   * @internal The attributes this aggregate writes on its rows: what an aggregate declaring
   * `ownsRows` checks at bind (DESIGN.md §7 "Which rows in its partition are an aggregate's").
   */
  readonly _attributeWriters?: ReadonlyArray<AttributeWriter>

  /** @internal What `DynamoClient.make` checks this aggregate's `ownsRows` against. */
  readonly _ownership?: Ownership

  /**
   * @internal The offloaded fields of each edge entity type's items (#179).
   * `DynamoClient.make()` and `Aggregate.bind()` require a blob store for them
   * (`[EDD-9115]`).
   */
  readonly _offloadByType?: ReadonlyMap<string, ReadonlyArray<string>>

  /** @internal The aggregate's name (its root entity type), for bind-time messages. */
  readonly _name?: string | undefined

  /**
   * @internal The schema the aggregate composes its keys under: offloaded edge
   * fields require `escapeKeys: true` (`[EDD-9146]`, checked at bind).
   */
  readonly _keySchema?: DynamoSchemaModule.DynamoSchema | undefined

  /** Primary key field name (e.g., "pk") */
  readonly pkField: string

  /**
   * Collection index config — used for assembling aggregates by partition key.
   * `index` is `undefined` when the aggregate assembles directly off the base table.
   */
  readonly collection: {
    readonly index: string | undefined
    readonly sk: { readonly field: string } | undefined
  }

  /** Whether assembly reads use strongly consistent reads. */
  readonly consistentRead: boolean

  /**
   * List GSI config — used for listing/paginating aggregates. Undefined when not configured.
   * `sk.type` is `"B"` for a Z-order list (#305); absent, the sort key attribute is a string.
   */
  readonly listIndex:
    | {
        readonly index: string
        readonly pk: { readonly field: string }
        readonly sk: { readonly field: string; readonly type?: "B" }
      }
    | undefined

  /**
   * Fetch and assemble the aggregate by its partition key composites. An edge
   * entity's offloaded fields (#179) are read eagerly, both kinds (design
   * §8.4): the assembled value holds their values, never a handle.
   */
  readonly get: (
    key: TKey,
  ) => Effect.Effect<
    Schema.Schema.Type<TSchema>,
    AggregateAssemblyError | DynamoClientError | ValidationError | TBlobErrors,
    DynamoClient | TableConfig
  >

  /**
   * Create a new aggregate from input data, typed as `create` takes it
   * ({@link AggregateCreateInputType}): the aggregate's key composites and its fields, an edge
   * whose entity one id names given its id (`venueId` instead of `venue: Venue`) or the entity
   * whole. Each id is fetched and hydrated. Items are written via sub-aggregate transaction groups.
   *
   * An input typed with a string index signature (`Record<string, unknown>`, parsed JSON) is taken
   * as it is and judged at run time ({@link CreateArgument}).
   *
   * An edge entity's offloaded fields (#179) are routed and uploaded per its own config on the
   * built edge items, before the first transaction; a binary one takes a `Uint8Array` only
   * (`[EDD-9120]`, design §6.9).
   */
  readonly create: <const I = TCreate>(
    input: CreateArgument<I, TCreate>,
  ) => Effect.Effect<
    Schema.Schema.Type<TSchema>,
    AggregateCreateError | TBlobErrors,
    DynamoClient | TableConfig
  >

  /**
   * Update an aggregate: fetch current state, apply mutation, diff, write changes.
   * Only changed sub-aggregate transaction groups are rewritten.
   * Context field changes propagate to all member items.
   *
   * The mutation function receives an {@link UpdateContext} with:
   * - `state` — current state as a plain object
   * - `cursor` — pre-bound optic for navigating and transforming (`cursor.key("x").replace(v)`)
   * - `optic` — composable optic for use with externally-defined lenses (pass `state` explicitly)
   * - `current` — the Schema.Class instance (rarely needed)
   *
   * Return either a class instance or a plain object — the schema decode handles both.
   *
   * A rewritten row re-uploads its edge item's offloaded fields (#179): no pointer read from the
   * current state is written back (design §6.9). An unchanged row uploads nothing.
   *
   * Concurrency (#168): only the rows whose value changed are sent, each guarded on the row as read
   * (a new row on nothing being there), all in one transaction when they fit; a row another writer
   * changed in between fails the update with `ConcurrentModification` (`OptimisticLockError` when
   * `versioned`), with nothing written. The read is strongly consistent on a base-table collection
   * (a collection index is read as `consistentRead` says). Retry by running the update again (`Effect.retry` on the error's tag, bounded and
   * jittered): it reads afresh and runs the mutation on what it reads.
   */
  readonly update: (
    key: TKey,
    mutationFn: (
      context: UpdateContext<TSchema["Iso"], Schema.Schema.Type<TSchema>>,
    ) => Schema.Schema.Type<TSchema> | TSchema["Iso"],
    options?: AggregateUpdateOptions<TVersioned>,
  ) => Effect.Effect<
    Schema.Schema.Type<TSchema>,
    AggregateUpdateError | TBlobErrors,
    DynamoClient | TableConfig
  >

  /**
   * Delete an aggregate: every row in its partition whose entity type is one of the aggregate's
   * own (its root's, each edge's and each sub-aggregate's). Any other row there stays.
   *
   * Concurrency (#168): with `fence` (or `versioned`) the root is deleted first, so no update can
   * commit after it, then the partition is read once, consistently, and the rest deleted, unless the
   * read finds a root (a `create` that reused the key after the root went). Without
   * it, the partition is read, its rows deleted, and read once more (consistently): rows a write
   * added after the first read are deleted too, unless that read finds a root, a `create` that
   * reused the key, whose rows are left as they are.
   */
  readonly delete: (
    key: TKey,
  ) => Effect.Effect<void, AggregateAssemblyError | DynamoClientError, DynamoClient | TableConfig>

  /**
   * List aggregates by querying a list collection GSI for root items and assembling each.
   *
   * Requires `list` config on the aggregate. Queries the list collection GSI using
   * filter as key composites. PK composites are required (or empty for shared
   * partition); leading SK composites narrow the list to those values, each
   * matched whole, or the last one as a prefix with `options.prefix`. A value
   * given after an SK composite left out can't be in the key condition, and
   * matches a root row as it would there: where the key text composed from it
   * is the text composed from the row's value (the schema's casing, `escapeKeys`,
   * number and date key text alike), whole. A number, or any value under a
   * casing that doesn't fold text, is compared in the root-item
   * `FilterExpression`; text under a folding casing (the default `lowercase`) is
   * matched on the root items read, before any is assembled.
   *
   * Supports cursor-based pagination via `options.limit` and `options.cursor`.
   * When `limit` is specified, returns at most that many aggregates plus a cursor
   * for the next page. Without `limit`, returns all matching aggregates. A
   * cursor that can't be decoded fails with `EDD-9094`.
   *
   * `options.filter` adds a server-side `FilterExpression` to the root-item
   * query; `limit` still means "this many aggregates", the loop accumulating
   * across requests until the page fills or the key range ends. A `None` cursor
   * means genuinely exhausted.
   *
   * On a **sharded** list (`list.cardinality`) `limit` bounds the merged result
   * but there is no resumable position across shards, so `cursor` is always
   * `None` and passing one fails with `EDD-9051`.
   */
  readonly list: (
    filter?: Record<string, unknown>,
    options?: ListOptions<Schema.Schema.Type<TSchema>, TList>,
  ) => Effect.Effect<
    ListResult<Schema.Schema.Type<TSchema>>,
    AggregateAssemblyError | DynamoClientError | ValidationError | TBlobErrors,
    DynamoClient | TableConfig
  >

  /**
   * What the same call to {@link Aggregate.list} would read from the list index (#305), described
   * without sending anything: the plan, its key conditions, the bounds checked per row and how
   * requests are sized. `cursor` and `onRequest` are ignored. Fails with the `ValidationError` `list`
   * would fail with before sending anything.
   */
  readonly explainList: (
    filter?: Record<string, unknown>,
    options?: ListOptions<Schema.Schema.Type<TSchema>, TList>,
  ) => Effect.Effect<Query.QueryExplain, ValidationError, TableConfig>

  /**
   * Derived input schema for `create()`.
   *
   * Automatically transforms the domain model for use as an HTTP payload:
   * - Ref fields become `${field}Id: string` (e.g., `venue: Venue` → `venueId: string`)
   * - Date fields accept ISO 8601 strings (via `Schema.toCodecJson`)
   * - PK composites (auto-generated) are omitted
   * - Sub-aggregates and many-edges are recursed
   */
  readonly inputSchema: Schema.Codec<TInput>

  /** Alias for `inputSchema` — consistent with `Entity.createSchema`. */
  readonly createSchema: Schema.Codec<TInput>

  /**
   * Derived update schema — all `inputSchema` fields made optional.
   *
   * Use as the payload schema for HTTP update endpoints. The handler
   * receives a validated partial payload and applies it inside the
   * mutation function.
   */
  readonly updateSchema: Schema.Codec<Partial<TInput>>
}

// ---------------------------------------------------------------------------
// BoundAggregate — Aggregate operations with services pre-resolved (R = never)
// ---------------------------------------------------------------------------

/**
 * An Aggregate whose operations have `DynamoClient` and `TableConfig` already
 * resolved, so all methods return `Effect<A, E, never>`.
 *
 * Created via {@link bind}. Use in service layers to avoid leaking infrastructure
 * requirements through service method signatures.
 */
export interface BoundAggregate<
  TSchema extends Schema.Top,
  TKey extends Record<string, unknown>,
  TInput = unknown,
  // `any` by default, so a type written with three arguments names every aggregate, whatever
  // its `create` takes, and code calling `create` through it compiles as before.
  TCreate = any,
  /** {@link Aggregate}'s blob store errors (#179, design §9.3). */
  TBlobErrors = never,
  /** {@link Aggregate}'s `TVersioned` (#168). */
  TVersioned extends boolean = boolean,
  /** {@link Aggregate}'s `TList` (#305). */
  TList = undefined,
> {
  readonly schema: TSchema

  readonly get: (
    key: TKey,
  ) => Effect.Effect<
    Schema.Schema.Type<TSchema>,
    AggregateAssemblyError | DynamoClientError | ValidationError | TBlobErrors,
    never
  >

  /** {@link Aggregate.create}, with its services resolved. */
  readonly create: <const I = TCreate>(
    input: CreateArgument<I, TCreate>,
  ) => Effect.Effect<Schema.Schema.Type<TSchema>, AggregateCreateError | TBlobErrors, never>

  /** {@link Aggregate.update}, with its services resolved. */
  readonly update: (
    key: TKey,
    mutationFn: (
      context: UpdateContext<TSchema["Iso"], Schema.Schema.Type<TSchema>>,
    ) => Schema.Schema.Type<TSchema> | TSchema["Iso"],
    options?: AggregateUpdateOptions<TVersioned>,
  ) => Effect.Effect<Schema.Schema.Type<TSchema>, AggregateUpdateError | TBlobErrors, never>

  readonly delete: (
    key: TKey,
  ) => Effect.Effect<void, AggregateAssemblyError | DynamoClientError, never>

  readonly list: (
    filter?: Record<string, unknown>,
    options?: ListOptions<Schema.Schema.Type<TSchema>, TList>,
  ) => Effect.Effect<
    ListResult<Schema.Schema.Type<TSchema>>,
    AggregateAssemblyError | DynamoClientError | ValidationError | TBlobErrors,
    never
  >

  /** {@link Aggregate.explainList}, with its services resolved. */
  readonly explainList: (
    filter?: Record<string, unknown>,
    options?: ListOptions<Schema.Schema.Type<TSchema>, TList>,
  ) => Effect.Effect<Query.QueryExplain, ValidationError, never>

  readonly inputSchema: Schema.Codec<TInput>

  /** Alias for `inputSchema` — consistent with `Entity.createSchema`. */
  readonly createSchema: Schema.Codec<TInput>

  /** Derived update schema — all `inputSchema` fields made optional. */
  readonly updateSchema: Schema.Codec<Partial<TInput>>

  /** Eliminate DynamoClient | TableConfig from any effect using the pre-resolved context. */
  readonly provide: <A, E>(
    effect: Effect.Effect<A, E, DynamoClient | TableConfig>,
  ) => Effect.Effect<A, E, never>
}

// ---------------------------------------------------------------------------
// Aggregate.make — sub-aggregate form
// ---------------------------------------------------------------------------

interface SubAggregateConfig<
  TEdges extends Record<string, AggregateEdge | BoundSubAggregate<any, any>> = Record<
    string,
    AggregateEdge | BoundSubAggregate<any, any>
  >,
> {
  readonly root: { readonly entityType: string }
  readonly edges: TEdges
}

// ---------------------------------------------------------------------------
// Aggregate.make — top-level form
// ---------------------------------------------------------------------------

/** `F`: the aggregate schema's fields, which the composites name. */
interface CollectionConfig<F extends string = string> {
  /**
   * Physical index backing the collection query.
   *
   * **Optional.** Aggregate assembly reads the whole partition with a bare
   * `pk = :pk` condition and discriminates items by `__edd_e__` in memory — it
   * issues no sort-key condition and depends on no ordering. When the aggregate's
   * `pk.field` is the table's primary PK, that query runs against the base table
   * and no index is needed; omit `index` and none is provisioned.
   *
   * Supply an index only when the aggregate's `pk.field` is *not* the table's
   * primary PK, where a GSI is genuinely load-bearing.
   *
   * Declared `?: string` rather than `?: string | undefined` — under
   * `exactOptionalPropertyTypes` those differ, and "no index" is expressed by
   * omitting the key, never by passing an explicit `undefined`.
   */
  readonly index?: string
  readonly name: string
  /**
   * Sort key for the collection index. Required with `index`, meaningless without
   * it — the mirror attribute exists only so the index has something to sort by,
   * so a base-table aggregate omits both. Supplying one without the other throws
   * at `make()` time.
   */
  readonly sk?: {
    readonly field: string
    readonly composite: ReadonlyArray<F>
  }
}

/** {@link AggregateConfig} as `make` holds it: its list normalised (#305, `normalizeListConfig`). */
type RuntimeAggregateConfig<TSchema extends Schema.Top> = Omit<AggregateConfig<TSchema>, "list"> & {
  readonly list?: NormalizedListConfig
}

interface AggregateConfig<
  _TSchema extends Schema.Top,
  TEdges extends Record<string, AggregateEdge | BoundSubAggregate<any, any>> = Record<
    string,
    AggregateEdge | BoundSubAggregate<any, any>
  >,
  TPK extends ReadonlyArray<string> = ReadonlyArray<string>,
> {
  readonly table: Table
  readonly schema: DynamoSchemaModule.DynamoSchema
  readonly pk: { readonly field: string; readonly composite: TPK }
  readonly collection: CollectionConfig<ModelFieldName<_TSchema>>
  readonly list?: ListCollectionConfig<ModelFieldName<_TSchema>, ModelFields<_TSchema>>
  /**
   * Use strongly consistent reads when assembling this aggregate (`get`, `list`). Defaults to
   * `false`, matching DynamoDB and `Entity`. Whatever this says, `update`'s read and the read
   * `delete` makes after its root goes (with `fence`) or its sweep read (without) are strongly
   * consistent on a base-table collection (#168): a guarded write built on a stale read
   * fails as a conflict, and a stale sweep misses a row. On a collection index they read as this
   * says: a GSI may be keyed on the table's own partition key, and DynamoDB refuses a consistent
   * read of it, so only `true` here says the index is an LSI.
   *
   * Aggregate writes are transactional, so an eventually consistent read taken shortly
   * after a write can observe a torn item collection — the root may be missing (raising
   * `AggregateAssemblyError`), or an edge may be missing while the root is visible, which
   * for optional or empty-able edges assembles successfully into an aggregate that is
   * quietly incomplete. Enable this when read-after-write correctness matters; it doubles
   * the RCU cost of every assembly read.
   *
   * Only valid where the assembly query can be strongly consistent: the base table (no
   * `collection.index`) or an LSI. DynamoDB rejects consistent reads against a GSI; with
   * a GSI collection index, each assembly read fails with that rejection, named for the
   * aggregate and the index (a `ValidationError`, `operation: "<op>.consistentRead"`;
   * `delete`'s read keeps DynamoDB's `DynamoValidationError` tag). It is not refused at
   * `make()` time (#144).
   */
  readonly consistentRead?: boolean
  /** Aggregate fields whose change rewrites every edge group. */
  readonly context?: ReadonlyArray<ModelFieldName<_TSchema>>
  /**
   * Auto-managed `created` / `updated` attributes on every row this aggregate
   * writes — the root item and all edge items, sub-aggregate groups included.
   *
   * Takes the same {@link TimestampsConfig} as `Entity.make`, so field names and
   * `DynamoModel` storage annotations behave identically (a `schema` without a
   * `DynamoEncoding` annotation throws EDD-9044 at make() time).
   *
   * `updated` is per row: it records when *that* row last changed. A diff-based
   * `update` rewrites only the sub-aggregate groups whose content changed, so
   * rows the mutation left alone keep their stored value. `created` is carried
   * forward from the stored item on rewrite, since aggregate writes are `Put`
   * rather than `UpdateItem`.
   */
  readonly timestamps?: TimestampsConfig
  /**
   * Every row of this aggregate's entity types (its root's, its edges', its sub-aggregates') in its
   * partition is its own (DESIGN.md §7 "Which rows in its partition are an aggregate's"). Off by
   * default: `update` deletes and `rekey` moves only the rows the aggregate's value keys, as 1.39.0
   * did, and a row a custom `decompose` left under a key it no longer composes stays.
   *
   * With it, after its transactions `update` also deletes every other row it read of each node that
   * changed and that the new state doesn't write, in requests of its own (each Delete conditioned
   * on the row being gone or still of the type read). `rekey` moves what it moves without it, and
   * reports any other row of its types: `failed` when the row's own partition key changes,
   * `unrecognizedKey` otherwise. `DynamoClient.make` refuses the aggregate (`EDD-9130`) when another
   * member it can see can write a row of one of its types into its partition; a writer it doesn't
   * bind, here or in another process, isn't seen.
   *
   * Its cleanup `Delete`s are guarded on the row being gone or still as read, and go in the update's
   * own transactions (#168): a row changed since the read fails the update instead of being deleted.
   */
  readonly ownsRows?: boolean
  /**
   * A version on the root row, moved by every update that writes anything, and the entity's hidden
   * incarnation token beside it (#168, `docs/designs/aggregate-concurrency.md` §3.5): `true` keeps it
   * in `"version"`, `{ field }` names the attribute. Every update's transaction then holds the root's
   * version condition, so two updates of one aggregate never both commit on the same read (write skew
   * included), and a deleted and re-created aggregate is never mistaken for the one read. A conflict
   * is `OptimisticLockError`; `update(key, fn, { expectedVersion })` compares the version read first.
   * The root model may declare the field (a number) to read it; `create` writes 1, a root written
   * before the option reads as 0. Implies `fence`. Refused with `retain` / `ttl`, or a field the
   * aggregate already writes (`EDD-9177`). Cost: two attributes on the root, and, on an update that
   * doesn't rewrite the root, one `Update` of the root in its transaction (billed as a transactional
   * write of the root's size). Turn it on once every writer runs a release that has it.
   */
  readonly versioned?: AggregateVersioned
  /**
   * Every update request that doesn't rewrite the root checks that it still exists (a
   * `ConditionCheck` in its transaction), and `delete` deletes the root first (#168). Off by default:
   * the check is one more item per update transaction, billed as a transactional write of the root's
   * size. Without it, an update that only adds rows can commit after a concurrent `delete` and leave
   * rows without a root. Implied by `versioned`, which refuses `fence: false` (`EDD-9179`).
   */
  readonly fence?: boolean
  readonly root: { readonly entityType: string }
  readonly edges: TEdges
}

// ---------------------------------------------------------------------------
// make — overloaded for sub-aggregate and top-level forms
// ---------------------------------------------------------------------------

/**
 * Create an aggregate definition.
 *
 * **Sub-aggregate form** — `Aggregate.make(Schema, { root, edges })`:
 * Returns a composable SubAggregate with `.with()` for discriminator binding.
 *
 * **Top-level form** — `Aggregate.make(Schema, { table, schema, pk, collection, ... })`:
 * Returns an operational Aggregate with `.get()` for reading.
 */
// The top-level form comes first: an editor completing a config takes its
// contextual type from the first overload, and the top-level form is the one
// whose `pk`, `collection`, `list` and `context` name schema fields.
export function make<
  TSchema extends Schema.Top,
  const TEdges extends AggregateEdgesConfig<TSchema>,
  const TPK extends ReadonlyArray<ModelFieldName<TSchema>>,
  const TTimestamps extends TimestampsConfig | undefined = undefined,
  const TVersioned extends AggregateVersioned | undefined = undefined,
  // Last, so a call naming the earlier ones keeps compiling; its default is the constraint, never
  // `undefined`, so the editor completes inside `list` from the model's fields (#305).
  const TList extends
    | ListCollectionConfig<ModelFieldName<TSchema>, ModelFields<TSchema>>
    | undefined = ListCollectionConfig<ModelFieldName<TSchema>, ModelFields<TSchema>> | undefined,
>(
  schema: TSchema,
  config: AggregateConfig<TSchema, TEdges, TPK> & {
    readonly edges: AggregateEdgesGuard<TSchema, TEdges>
    readonly list?: TList & ListEntriesGuard<TList, ModelFields<TSchema>>
    readonly timestamps?: TTimestamps
    readonly versioned?: TVersioned
  },
): Aggregate<
  TSchema,
  Record<string, unknown>,
  AggregateInputType<
    Schema.Schema.Type<TSchema>,
    TEdges,
    TPK,
    AggregateStampNames<Schema.Schema.Type<TSchema>, TTimestamps>,
    SchemaFieldsOf<TSchema>,
    AggregateVersionName<TVersioned>
  >,
  AggregateCreateInputType<
    Schema.Schema.Type<TSchema>,
    TEdges,
    TPK,
    AggregateStampNames<Schema.Schema.Type<TSchema>, TTimestamps>,
    SchemaFieldsOf<TSchema>,
    AggregateVersionName<TVersioned>
  >,
  AggregateBlobErrors<TEdges>,
  IsVersioned<TVersioned>,
  ListOf<TList>
>
export function make<
  TSchema extends Schema.Top,
  const TEdges extends AggregateEdgesConfig<TSchema>,
>(
  schema: TSchema,
  // The top-level form's keys, refused here, so an error in a top-level config
  // is reported against the top-level overload (it fails this one on each key).
  config: SubAggregateConfig<TEdges> & {
    readonly edges: AggregateEdgesGuard<TSchema, TEdges>
    readonly table?: undefined
    readonly schema?: undefined
    readonly pk?: undefined
    readonly collection?: undefined
  },
): SubAggregate<TSchema, TEdges>
export function make<TSchema extends Schema.Top>(
  schema: TSchema,
  config: SubAggregateConfig | AggregateConfig<TSchema>,
): SubAggregate<TSchema> | RuntimeAggregate<TSchema> {
  refuseUnreadable(`Aggregate "${config.root.entityType}"`, "aggregate", unwrapModel(schema), {
    manyEdges: manyEdgePaths(config.edges),
  })
  if (!("table" in config) || config.table === undefined) {
    // Sub-aggregate form
    return makeSubAggregate(schema, config as SubAggregateConfig)
  }
  // A sub-aggregate's rows are written where an aggregate places it, so whether every write
  // stores a name is decided there: the aggregate holding it walks into it (#239).
  refuseAggregateProtoName(config.root.entityType, schema, config.edges)
  // Top-level form
  // A Z-order list's sort key normalised first (#305): every check and composer reads its derived
  // composites (prefix composites, then dimensions).
  const list = normalizeListConfig(config.root.entityType, config.list)
  return makeAggregate(schema, {
    ...(config as AggregateConfig<TSchema>),
    ...(list === undefined ? {} : { list }),
  } as RuntimeAggregateConfig<TSchema>)
}

// ---------------------------------------------------------------------------
// Sub-aggregate construction
// ---------------------------------------------------------------------------

const makeSubAggregate = <TSchema extends Schema.Top>(
  schema: TSchema,
  config: SubAggregateConfig,
): SubAggregate<TSchema> => {
  const sub: SubAggregate<TSchema> = {
    _tag: "SubAggregate",
    schema,
    root: config.root,
    edges: config.edges,
    with: (discConfig: DiscriminatorConfig) => ({
      _tag: "BoundSubAggregate",
      aggregate: sub,
      discriminator: discConfig.discriminator,
    }),
  }
  return sub
}

// ---------------------------------------------------------------------------
// Date encoding inference (handles optional wrappers)
// ---------------------------------------------------------------------------

type ASTNode = Record<string, unknown> & {
  _tag?: string
  annotations?: Record<string, unknown>
  types?: ReadonlyArray<ASTNode>
}

/**
 * The date encodings a schema AST holds, handling Schema.optional() wrappers: one, or one per date
 * member of a union, in the order they're declared.
 * Optional fields have Union AST with [InnerType, Undefined] — unwrap to find dates.
 */
const inferDateEncodings = (ast: Schema.Top["ast"]): ReadonlyArray<DynamoEncoding> => {
  // Try SchemaAST.resolve first (works for non-optional date fields)
  const resolved = SchemaAST.resolve(ast) as ASTNode | undefined
  if (resolved) {
    const direct = matchDateRepresentation(resolved)
    if (direct) return [direct]
  }
  // Handle optional wrapper: Union with Undefined + inner type.
  // SchemaAST.resolve returns undefined for Union ASTs, so check the raw AST.
  const rawAst = ast as unknown as ASTNode
  if (rawAst._tag !== "Union" || !rawAst.types) return []
  return rawAst.types.flatMap((member) => {
    if (member._tag === "Undefined") return []
    // Try SchemaAST.resolve on the inner member (e.g., Declaration for Schema.Date)
    const memberResolved = SchemaAST.resolve(member as unknown as Schema.Top["ast"]) as
      | ASTNode
      | undefined
    // Fallback: check raw member annotations (same record shape, nested under .annotations)
    const encoding =
      (memberResolved ? matchDateRepresentation(memberResolved) : undefined) ??
      matchDateRepresentation(member.annotations)
    return encoding ? [encoding] : []
  })
}

/**
 * A union that holds a date member alongside a member that is neither a date
 * nor `Undefined` / `Null` — `Union([DateTimeUtcFromString, Number])`.
 * `inferDateEncodings` looks through unions to find the date in `optional(date)`,
 * so it reports such a field as a date, and encoding a `5` through a date
 * transform throws. Its stored form is the union's own business: it is encoded
 * member by member through the substituted union instead.
 */
const isMixedDateUnion = (ast: Schema.Top["ast"]): boolean => {
  if (!SchemaAST.isUnion(ast)) return false
  const isDate = (member: SchemaAST.AST): boolean =>
    matchDateRepresentation(SchemaAST.resolve(member) as Record<string, unknown> | undefined) !==
      undefined ||
    matchDateRepresentation(member.annotations as Record<string, unknown> | undefined) !== undefined
  return ast.types.some(
    (member) => !SchemaAST.isUndefined(member) && !SchemaAST.isNull(member) && !isDate(member),
  )
}

/** Resolves a ref field (by schema identity) to the model it should be read as. */
type RefResolver = (name: string, field: Schema.Top) => Schema.Top | undefined

/**
 * A field's attribute encoder. A value it can't put in its stored form is stored as given, and
 * `asGiven` is told, so that the write can refuse it when it wouldn't read back (`EDD-9127`).
 */
type AttrEncoder = (value: unknown, asGiven?: () => void) => unknown

type AttrEncoders = Record<string, AttrEncoder>

/**
 * The date branch shared by both encoder builders: an explicit
 * `DynamoModel.storedAs` annotation, or the inferred default for a standard
 * Effect date schema. It wins over the field's own encode because `storedAs` is
 * precisely an override of it (a `Schema.DateTimeUtc` field marked
 * `storedAs(DateEpochMs)` must store the epoch, not the ISO string its own schema
 * would produce).
 */
const dateAttrEncoder = (
  fieldSchema: Schema.Top,
  options?: { readonly mixedUnions?: boolean; readonly keyText?: boolean },
): ((value: unknown) => unknown) | undefined => {
  if (options?.mixedUnions !== true && isMixedDateUnion(fieldSchema.ast)) return undefined
  const encodings = storedDateEncodings(fieldSchema, options?.keyText === true)
  const last = encodings.at(-1)
  if (!last) return undefined
  // A union of dates of different kinds: a value is stored in the form of the kind it is.
  const earlier = encodings
    .slice(0, -1)
    .map((encoding) =>
      Schema.encodeUnknownOption(buildDateTransform(encoding) as Schema.Codec<any>),
    )
  const encode = Schema.encodeUnknownSync(buildDateTransform(last) as Schema.Codec<any>)
  return (value) => {
    for (const encodeEarlier of earlier) {
      const encoded = encodeEarlier(value)
      if (Option.isSome(encoded)) return encoded.value
    }
    return encode(value)
  }
}

/**
 * The encodings a date field's values are stored in, the last for a value of no earlier one's kind:
 * the field's own annotation, or under `Schema.optional` its value's, as an entity's write reads it,
 * else those its schema's dates imply. A stamp in a field a row declares is stored the same way
 * (`rowStampsOf`).
 *
 * `keyText`: the encodings key text is composed from, read off the field as declared, so an
 * annotation inside `Schema.optional`'s union isn't seen there and such a field's key text is its
 * date's default, ISO text, as 1.39.0 and 1.40.0 composed it (they stored its values that way too,
 * #241). A key never moves with a stored form.
 */
const storedDateEncodings = (
  fieldSchema: Schema.Top,
  keyText = false,
): ReadonlyArray<DynamoEncoding> => {
  const explicit =
    DynamoModel.getEncoding(fieldSchema) ??
    (keyText ? undefined : encodingUnderOptional(fieldSchema))
  return explicit ? [explicit] : inferDateEncodings(fieldSchema.ast)
}

/** The encoding annotated on the value of a `Schema.optional` field, if that value is one schema. */
const encodingUnderOptional = (fieldSchema: Schema.Top): DynamoEncoding | undefined => {
  const optional = optionalField(fieldSchema)
  return optional === undefined || optional.union !== undefined
    ? undefined
    : DynamoModel.getEncoding(optional.inner)
}

/** Whether a value is a date field's stored form: one its date encodings decode. */
const storedDateForm = (fieldSchema: Schema.Top): ((value: unknown) => boolean) => {
  const decoders = storedDateEncodings(fieldSchema).map((encoding) =>
    Schema.decodeUnknownOption(buildDateTransform(encoding) as Schema.Codec<any>),
  )
  return (value) => decoders.some((decode) => Option.isSome(decode(value)))
}

/**
 * The field's own encode, with `decode -> encode` as the fallback so a caller
 * who already supplied wire form round-trips to itself (the same strategy
 * `Entity.put` uses). `None` when neither works: the value is neither Type nor
 * Encoded for this field, and what's stored is the caller's to decide.
 */
const ownAttrEncoder = (fieldSchema: Schema.Top): ((value: unknown) => Option.Option<unknown>) => {
  const codec = fieldSchema as unknown as Schema.Codec<any>
  const encode = Schema.encodeUnknownOption(codec)
  const decode = Schema.decodeUnknownOption(codec)
  return (value) => {
    const direct = encode(value)
    if (Option.isSome(direct)) return direct
    return Option.flatMap(decode(value), encode)
  }
}

/**
 * A write's own value at one place in the aggregate, as the caller gave it: `create`'s input, or the
 * state `update`'s mutation returned, before either is decoded. `present` is false where the
 * caller left the field out.
 */
interface Written {
  readonly present: boolean
  readonly value: unknown
  /** `update`'s new state, which holds what a mutation's plain state holds. */
  readonly update: boolean
}

/**
 * Whether a caller's object holds `field`: as its own property or one its class gives it (a
 * getter, a prototype's property), as `in` says, but never as a member every object inherits
 * (`toString`, `constructor`).
 */
const holdsField = (holder: object, field: string): boolean => {
  for (
    let at: object | null = holder;
    at !== null && at !== Object.prototype;
    at = Object.getPrototypeOf(at)
  ) {
    if (Object.hasOwn(at, field)) return true
  }
  return false
}

/** The caller's value of `field`, under `written`. */
const writtenField = (written: Written | undefined, field: string): Written | undefined => {
  if (written === undefined) return undefined
  const holder = written.present ? written.value : undefined
  const present = holder !== null && typeof holder === "object" && holdsField(holder, field)
  return {
    present,
    value: present ? (holder as Record<string, unknown>)[field] : undefined,
    update: written.update,
  }
}

/**
 * What a `many` edge's custom `decompose` is handed on a write: the caller's own value of the edge
 * read stored form first, once, as 1.39.0 read every write's input. A write's value is otherwise
 * taken as the domain value a caller holds, but a `decompose` written for 1.39.0 was handed this,
 * and what it returns is stored and keyed as it is: handed the domain value instead, a `decompose`
 * that returns a field's stored form (`f / 10` on a field that multiplies by 10) has that encoded
 * once more, its sort key moves, and every `update` compounds the value and adds a row. Handed
 * this, its rows store, key and read exactly as on 1.39.0, and an `update` of a row 1.39.0 wrote
 * finds it. A `decompose` that hands such a field back unchanged stores it decoded once more, as
 * on 1.39.0.
 *
 * It reads what the caller gave, never the value the write already decoded: read again, a decoding
 * default (`5`, read as 50) or a stored form the domain side refuses (`"5"`, read as 50) would be
 * decoded twice, to 500. Only a transformation with one type on both sides reads differently, and
 * a class whose fields hold none reads as given, so undefined when the field holds no
 * transformation beneath its classes: nothing is read again. What was read (update's old state,
 * `rekey`) is handed to `decompose` as it was read, as 1.39.0 did. None where the caller's value
 * doesn't read, and `decompose` is handed the decoded value.
 */
const storedFormFirst = (
  field: string,
  fieldSchema: Schema.Top | undefined,
  resolveRef: RefResolver | undefined,
): ((written: Written) => Option.Option<unknown>) | undefined => {
  if (fieldSchema === undefined || !containsWireTransform(fieldSchema, { throughClasses: true })) {
    return undefined
  }
  const reader = (update: boolean) =>
    Schema.decodeUnknownOption(
      substituteSchemaDeep(Schema.Struct({ [field]: fieldSchema }), {
        tolerantTransforms: true,
        decodeOnly: true,
        resolveRef,
        // A mutation's plain state holds a set as a list and an `Option` as a tagged object.
        ...(update && { plainStateForms: true }),
      }) as unknown as Schema.Codec<any>,
    )
  const readers: { create?: ReturnType<typeof reader>; update?: ReturnType<typeof reader> } = {}
  return (written) => {
    const which = written.update ? "update" : "create"
    const read = readers[which] ?? reader(written.update)
    readers[which] = read
    return Option.map(read(written.present ? { [field]: written.value } : {}), (asRead) =>
      ownValue(asRead as Record<string, unknown>, field),
    )
  }
}

/**
 * Build per-field ATTRIBUTE encoders for a schema's own fields — the write-side
 * equivalent of what `Entity.put` gets for free by encoding its whole input
 * through `inputSchema`.
 *
 * Decomposition works from the schema-DECODED domain object, so every attribute
 * it produces is a Type-side value. Marshalling those directly stores a shape
 * the read path cannot decode: a `DateTime` lands as a marshalled
 * `{ epochMilliseconds, "~effect/DateTime", _tag }` map, a `Date` as `{M:{}}`,
 * a `bigint` as `{N:"5"}`.
 *
 * Exactly ONE encoder per field, so nothing is ever encoded twice:
 *
 * 1. **A date encoding** — see {@link dateAttrEncoder}. With `storedDates`, a value already in
 *    the field's stored form is stored as it is ({@link storedDateForm}).
 * 2. **Anything that holds a wire transform AT ANY DEPTH** — a leaf transform, a
 *    `Schema.Class`, and also an `Array` / `Struct` / `Union` containing one, or
 *    a self date or `Redacted` nested anywhere ({@link containsWireTransform}).
 *    The attribute is encoded through the SAME substituted, tolerant schema the
 *    read path decodes it with (`substituteSchemaDeep` under
 *    `tolerantTransforms`, with the aggregate's ref resolver), so the stored
 *    form is exactly what assembly reads back — nested date leaves included —
 *    and a `DynamoModel.ref`-annotated field is encoded through the ref
 *    target's model. The field's own encode is the fallback. A value none of
 *    them takes is stored as given, and reported through `asGiven`: the write
 *    then stores it only if its rows read back (`refuseNotReadBack`,
 *    `EDD-9127`). A schema that can't encode a value it decodes to, such as a
 *    transformation over itself, gets here with every value a caller holds.
 *
 *    Gating on the TOP-LEVEL node instead (as before #133) skipped every
 *    container, because an `Arrays` / `Objects` node carries no encoding of its
 *    own: `Schema.Array(DateTimeUtcFromString)` and `Schema.Array(SomeClass)`
 *    attributes stored their `DateTime`s as maps.
 * 3. **Nothing to encode** — no encoder at all, so the stored bytes are
 *    identical to before this existed.
 *
 * Encoding stays PER ATTRIBUTE: decomposition and key composition need the
 * Type-side values (`numericTypeWithStringEncoding`), so the aggregate is never
 * encoded as a whole before it is decomposed.
 */
const buildAttrEncoders = (
  fields: Record<string, Schema.Top> | undefined,
  resolveRef?: RefResolver | undefined,
  /**
   * A keyed (`Schema.Record`) `many` edge without an `entity` only: 1.39.0 gave it no encoders, so
   * it stored a date its custom `decompose` returned in the field's stored form as it was.
   */
  storedDates = false,
): AttrEncoders => {
  const encoders: AttrEncoders = {}
  if (!fields) return encoders

  for (const field of Object.keys(fields)) {
    const fieldSchema = fields[field]!

    // 1. Date encoding. With `storedDates`, a value already in the field's stored form (a custom
    //    `decompose` that returns the ISO text of a `DateTimeUtcFromString`) is stored as it is, as
    //    1.39.0 stored it there; anything else is stored as given, and the write refuses it unless
    //    it reads back. Elsewhere a value the encoding doesn't take fails the write, as on 1.39.0.
    const date = dateAttrEncoder(fieldSchema)
    if (date && !storedDates) {
      setOwn<AttrEncoder>(encoders, field, date)
      continue
    }
    if (date) {
      const stored = storedDateForm(fieldSchema)
      setOwn<AttrEncoder>(encoders, field, (value, asGiven) => {
        try {
          return date(value)
        } catch {
          if (!stored(value)) asGiven?.()
          return value
        }
      })
      continue
    }

    // 3. Nothing anywhere in the value has a wire form distinct from its domain form.
    if (!containsWireTransform(fieldSchema)) continue

    // 2. Encode through the read path's own (substituted, tolerant) schema. A
    //    one-field struct carries the field's optionality and lets `resolveRef`
    //    re-point the field itself, exactly as it does inside `decodeSchema`.
    const encoderOver = (options: DeepSubstitutionOptions) => {
      const encode = Schema.encodeUnknownOption(
        substituteSchemaDeep(Schema.Struct({ [field]: fieldSchema }), {
          ...options,
          tolerantTransforms: true,
          resolveRef,
        }) as unknown as Schema.Codec<any>,
      )
      // What the field encodes to: `undefined` where it encodes to no key. A key the struct left
      // out is not read off the result's prototype (`__proto__`, `toString`, …).
      return (value: unknown) => {
        const encoded = encode({ [field]: value })
        return Option.isSome(encoded)
          ? Option.some(ownValue(encoded.value as Record<string, unknown>, field))
          : Option.none()
      }
    }
    const encodeSubstituted = encoderOver({})
    // A read reaches beneath a decoding default and this doesn't, and what it takes there isn't
    // always what the field's own schema takes: a redacted value of another label. What's stored
    // is the first's; this only keeps such a value from being marshalled as it is.
    const encodeAsRead = encoderOver({ decodeOnly: true })
    const own = ownAttrEncoder(fieldSchema)
    setOwn<AttrEncoder>(encoders, field, (value, asGiven) =>
      encodeSubstituted(value).pipe(
        Option.orElse(() => encodeAsRead(value)),
        Option.orElse(() => own(value)),
        Option.getOrElse(() => {
          asGiven?.()
          return value
        }),
      ),
    )
  }
  return encoders
}

/**
 * The encoders sort-key composites are READ from — the encoders as they stood
 * before #133, gated on the field's TOP-LEVEL encoding.
 *
 * A `many` edge's declared `sk.composite` (and a root list index's composites)
 * are read off the item's attributes. Those attributes used to be encoded by
 * these encoders only, so the stored keys were composed from their output: a
 * top-level transformed field from its encoded form, anything nested (a
 * `DateTime` or `NumberFromString` reached through `"umpire.dateOfBirth"`) from
 * its domain form. Composing keys from the new, deeper encoders instead would
 * re-spell those keys — orphaning every stored row and making `update` diff
 * against keys that do not exist. Keys therefore keep this exact behaviour,
 * and only the STORED attribute values gain the deeper encoding.
 */
const buildKeyAttrEncoders = (fields: Record<string, Schema.Top> | undefined): AttrEncoders => {
  const encoders: AttrEncoders = {}
  if (!fields) return encoders
  for (const field of Object.keys(fields)) {
    const fieldSchema = fields[field]!
    const date = dateAttrEncoder(fieldSchema, { mixedUnions: true, keyText: true })
    if (date) {
      // Before, a value this encoder rejects (the `5` of a mixed date union)
      // threw and failed the write, so there is no stored key to stay
      // byte-identical with: compose from the value as it is.
      setOwn<AttrEncoder>(encoders, field, (value) => {
        try {
          return date(value)
        } catch {
          return value
        }
      })
    } else if (hasEncodingTransformation(fieldSchema)) {
      // A key composed from a value no encoder takes is composed from the value as it is.
      const own = ownAttrEncoder(fieldSchema)
      setOwn<AttrEncoder>(encoders, field, (value) => Option.getOrElse(own(value), () => value))
    }
  }
  return encoders
}

/**
 * @internal The one decision of which declared sort key composites of an `entity:` `many` edge
 * escapeKeys moves (#241, DESIGN.md §11 "An `entity:` edge's sort key"). Through 1.40.0 such an
 * edge composed a composite from the entity's encoding of the field the composite starts at (`n`
 * of `n`, `f` of `f.n`) wherever the entity's model encodes that field for keys
 * ({@link buildKeyAttrEncoders}: a field whose schema, optional or not, is a transformation, such
 * as a codec, a date stored as a number or a `Schema.Class`), and from the value elsewhere, as a
 * plain edge composes every composite. These are the composites named here. Under `escapeKeys:
 * true` they are composed from the value; their text changes where the encoded value's text
 * differs from the value's (`5` stored `"5"` composes `5`, the value `0000000000000005`), and a
 * composite not named here never changes. The composer reads it, and `update` and `rekey`, which
 * compose a row's text under the other composition to find and move the rows stored under 1.40.0's
 * text, read the encoders resolved from it.
 */
export const entityEdgeEncodedComposites = (
  entityModel: unknown,
  composites: ReadonlyArray<string> | undefined,
): ReadonlyArray<string> => {
  if (entityModel === undefined || composites === undefined) return []
  const encoders = buildKeyAttrEncoders(fieldsOf(entityModel))
  return composites.filter((path) => Object.hasOwn(encoders, path.split(".")[0]!))
}

/**
 * Whether two values are one value (#241), as `create`'s judgement of a value given (`EDD-9159`),
 * `update`'s test of a stale context copy and the copies an `update` hands back compare them. Strict:
 * a value is one only where a read returning one of them returns the other.
 *
 * - A number by `Object.is` (`NaN` is `NaN`, `-0` is not `0`); a `bigint` only beside a `bigint`.
 * - A `BigDecimal` by its digits and its scale (`1.5` is not `1.50`).
 * - A `Date` or `DateTime` by its instant (and a zoned `DateTime` by its zone too); bytes by their
 *   bytes; a `Redacted` by the value it holds.
 * - A set (and a `HashSet`) by its members, a map (and a `HashMap`) by its entries, whatever their
 *   order; an `Option` by its value; an array (and a `Chunk`) by its elements in order; a cookie
 *   jar by its cookies keyed by name, as it's stored.
 * - Anything else by its prototype and its own fields (a field holding `undefined`, which DynamoDB
 *   can't store, as no field), so a class instance is one only with one of its class.
 *
 * Never `Equal.equals`: a `BigDecimal` caches its normalized form on the instance compared, so
 * comparing would add a property to the value the caller gave.
 */
const sameValue = (a: unknown, b: unknown): boolean => {
  if (typeof a === "number" && typeof b === "number") return Object.is(a, b)
  if (a === b) return true
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false
  if (DateTime.isDateTime(a) || DateTime.isDateTime(b)) {
    if (!DateTime.isDateTime(a) || !DateTime.isDateTime(b)) return false
    if (DateTime.toEpochMillis(a) !== DateTime.toEpochMillis(b)) return false
    if (DateTime.isZoned(a) !== DateTime.isZoned(b)) return false
    return (
      !DateTime.isZoned(a) ||
      DateTime.zoneToString(a.zone) === DateTime.zoneToString((b as DateTime.Zoned).zone)
    )
  }
  if (a instanceof Date || b instanceof Date) {
    if (!(a instanceof Date) || !(b instanceof Date)) return false
    return Object.is(a.getTime(), b.getTime())
  }
  if (a instanceof Uint8Array || b instanceof Uint8Array) {
    if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array)) return false
    return a.length === b.length && a.every((byte, i) => byte === b[i])
  }
  if (BigDecimal.isBigDecimal(a) || BigDecimal.isBigDecimal(b)) {
    if (!BigDecimal.isBigDecimal(a) || !BigDecimal.isBigDecimal(b)) return false
    return a.value === b.value && a.scale === b.scale
  }
  if (Redacted.isRedacted(a) || Redacted.isRedacted(b)) {
    if (!Redacted.isRedacted(a) || !Redacted.isRedacted(b)) return false
    return sameValue(Redacted.value(a), Redacted.value(b))
  }
  const asSet = (x: object) =>
    x instanceof Set ? [...x] : HashSet.isHashSet(x) ? [...x] : undefined
  const [setA, setB] = [asSet(a), asSet(b)]
  if (setA !== undefined || setB !== undefined) {
    if (setA === undefined || setB === undefined || setA.length !== setB.length) return false
    if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false
    return setA.every((member) => setB.some((other) => sameValue(member, other)))
  }
  const asMap = (x: object) =>
    x instanceof Map ? [...x] : HashMap.isHashMap(x) ? [...x] : undefined
  const [mapA, mapB] = [asMap(a), asMap(b)]
  if (mapA !== undefined || mapB !== undefined) {
    if (mapA === undefined || mapB === undefined || mapA.length !== mapB.length) return false
    if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false
    return mapA.every(([key, value]) =>
      mapB.some(([k, v]) => sameValue(key, k) && sameValue(value, v)),
    )
  }
  if (Option.isOption(a) || Option.isOption(b)) {
    if (!Option.isOption(a) || !Option.isOption(b)) return false
    if (Option.isNone(a) || Option.isNone(b)) return Option.isNone(a) && Option.isNone(b)
    return sameValue(a.value, b.value)
  }
  if (Chunk.isChunk(a) || Chunk.isChunk(b)) {
    if (!Chunk.isChunk(a) || !Chunk.isChunk(b)) return false
    return sameValue(Chunk.toReadonlyArray(a), Chunk.toReadonlyArray(b))
  }
  // A jar by what's stored of it, its cookies keyed by name (`jarStored`): a read hands its cookies
  // back in the order the stored map comes back, not the order they were set in.
  if (isJarInstance(a) || isJarInstance(b)) {
    if (!isJarInstance(a) || !isJarInstance(b)) return false
    return sameValue(jarStored(a), jarStored(b))
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    return a.every((element, i) => sameValue(element, b[i]))
  }
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false
  const keys = (x: object) =>
    Object.keys(x).filter((key) => (x as Record<string, unknown>)[key] !== undefined)
  const [aKeys, bKeys] = [keys(a), keys(b)]
  return (
    aKeys.length === bKeys.length &&
    aKeys.every(
      (key) =>
        Object.hasOwn(b, key) &&
        sameValue((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]),
    )
  )
}

/**
 * A value as a refusal shows it (#241), so two that differ show differently: text quoted, a number
 * bare, a `bigint` as `5n`, a `Date` and a `DateTime` with their instant (and zone), a set and a map
 * with their members, bytes as bytes, an `Option` as `Option.some(…)`, a `BigDecimal` with every
 * digit of its scale, a class instance with its class's name, `undefined` as `undefined`. A
 * `Redacted` never shows what it holds.
 */
const rendered = (value: unknown, depth = 0): string => {
  if (depth > 6) return "…"
  const inner = (x: unknown) => rendered(x, depth + 1)
  switch (typeof value) {
    case "string":
      return JSON.stringify(value)
    case "number":
      return Object.is(value, -0) ? "-0" : String(value)
    case "bigint":
      return `${value}n`
    case "undefined":
      return "undefined"
    case "function":
      return "a function"
    case "symbol":
      return String(value)
    case "boolean":
      return String(value)
  }
  if (value === null) return "null"
  if (DateTime.isDateTime(value)) {
    return DateTime.isZoned(value)
      ? `DateTime.Zoned(${DateTime.formatIsoZoned(value)})`
      : `DateTime.Utc(${DateTime.formatIso(value)})`
  }
  if (value instanceof Date) {
    return `Date(${Number.isNaN(value.getTime()) ? "invalid" : value.toISOString()})`
  }
  if (value instanceof Uint8Array) return `Uint8Array [${[...value].join(", ")}]`
  if (BigDecimal.isBigDecimal(value)) return `BigDecimal(${decimalText(value)})`
  // Never the value it holds: a refusal's message may be logged.
  if (Redacted.isRedacted(value)) return "a Redacted value"
  if (value instanceof Set) {
    return `Set {${[...value]
      .map(inner)
      .sort()
      .map((member) => ` ${member}`)
      .join(",")} }`
  }
  if (value instanceof Map) {
    return `Map {${[...value].map(([k, v]) => ` ${inner(k)} => ${inner(v)}`).join(",")} }`
  }
  if (Option.isOption(value)) {
    return Option.isNone(value) ? "Option.none()" : `Option.some(${inner(value.value)})`
  }
  if (Array.isArray(value)) return `[${value.map(inner).join(", ")}]`
  const proto = Object.getPrototypeOf(value)
  const entries = Object.entries(value as object).filter(([, v]) => v !== undefined)
  const body = `{${entries.map(([k, v]) => ` ${JSON.stringify(k)}: ${inner(v)}`).join(",")} }`
  const name = proto === null || proto === Object.prototype ? undefined : proto.constructor?.name
  return name === undefined || name === "" ? body : `${name} ${body}`
}

/** A `BigDecimal` as decimal text with every digit of its scale (`1.50`), without normalizing it. */
const decimalText = (d: BigDecimal.BigDecimal): string => {
  const sign = d.value < 0n ? "-" : ""
  const digits = (d.value < 0n ? -d.value : d.value).toString()
  if (d.scale <= 0) return `${sign}${digits}${"0".repeat(-d.scale)}`
  const padded = digits.padStart(d.scale + 1, "0")
  return `${sign}${padded.slice(0, -d.scale)}.${padded.slice(-d.scale)}`
}

/**
 * Where a value at one place in the aggregate holds what it's given (#241): `"any"`, every name at
 * its top level stored under that name, as given (`Schema.Unknown`, `Schema.Any`); a struct's or
 * class's fields, by name, where its stored side names each as its domain side does. Through an
 * optional field and a union with `null` or `undefined`. Undefined where the schema can't place a
 * name exactly: a union of values, a record, a declaration, a suspended schema, a transformation of
 * the whole value or a renaming of its keys. A read of such a value is the whole value's decode.
 */
type Placed = "any" | Readonly<Record<string, Schema.Top>>

/** The {@link Placed} of a value of `schema`. */
const placedFields = (schema: Schema.Top | undefined): Placed | undefined => {
  if (schema === undefined) return undefined
  const value = unwrapOptionalField(
    DynamoModel.isConfiguredModel(schema) ? (schema.model as Schema.Top) : schema,
  )
  if (SchemaAST.isUnion(value.ast)) {
    const members = (value as { readonly members?: ReadonlyArray<Schema.Top> }).members
    if (!Array.isArray(members)) return undefined
    const held = members.filter(
      (member) => !SchemaAST.isNull(member.ast) && !SchemaAST.isUndefined(member.ast),
    )
    return held.length === 1 ? placedFields(held[0]) : undefined
  }
  if (SchemaAST.isUnknown(value.ast) || SchemaAST.isAny(value.ast)) return "any"
  const fields = getSchemaFields(value)
  if (fields === undefined) return undefined
  const stored = SchemaAST.toEncoded(value.ast)
  if (!SchemaAST.isObjects(stored)) return undefined
  const domain = Object.keys(fields)
  const names = stored.propertySignatures.map((property) => property.name)
  return names.length === domain.length && names.every((name, i) => name === domain[i])
    ? fields
    : undefined
}

/**
 * What a read returns at one name of a member's value (#241): the value (`undefined` for none), or
 * the read's failure there.
 */
type ReadAt = { readonly read: unknown } | { readonly fails: string }

/** A schema's decode as a read takes it: tolerant, absent reads as the value it stands for. */
const readsAs = (schema: Schema.Top, resolveRef: RefResolver | undefined) => {
  const decode = Schema.decodeUnknownResult(
    readingInstances(
      substituteSchemaDeep(schema, {
        tolerantTransforms: true,
        decodeOnly: true,
        resolveRef,
        absentReads: true,
      }),
    ) as unknown as Schema.Codec<unknown>,
  )
  return (value: unknown): { readonly ok: unknown } | { readonly fails: string } => {
    try {
      const result = decode(value)
      return Result.isSuccess(result)
        ? { ok: result.success }
        : { fails: issueText(result.failure) }
    } catch (defect) {
      return { fails: issueText(defect) }
    }
  }
}

/** `EDD-9159`'s reason for a value given at `name` of `member`'s value (#241). */
const givenOverRowReason = (
  member: string,
  name: string,
  givenValue: unknown,
  what: string,
  read: ReadAt,
): string => {
  const returned = "read" in read ? read.read : undefined
  const reads =
    "fails" in read
      ? `fails there (${read.fails})`
      : returned === undefined
        ? "returns nothing for it"
        : `returns ${capped(rendered(returned))} for it`
  return (
    `[EDD-9159] "${member}" gives "${name}" the value ${capped(rendered(givenValue))} at the top ` +
    `of its value, which is also ${what}. The library writes its own value there, and a read of ` +
    `"${member}" ${reads}, so the value would not read back as given. ` +
    ("fails" in read
      ? `Name it something else, or declare "${name}" so a read of "${member}" takes the library's value.`
      : returned === undefined
        ? "Leave it out of the value, or name it something else."
        : `Give it ${capped(rendered(returned))}, leave it out of the value, or name it something else.`)
  )
}

/**
 * `EDD-9159`'s reason for a name `member`'s value gives nothing at, where the library writes its own
 * value and a read of the member fails there (#241): no value given there reads back.
 */
const unreadOverRowReason = (member: string, name: string, what: string, fails: string): string =>
  `[EDD-9159] "${member}" gives "${name}" no value, and "${name}" is also ${what}. The library ` +
  `writes its own value there, and a read of "${member}" fails there (${capped(fails)}), so the ` +
  `row would not read back. Declare "${name}" in "${member}"'s value so it reads the library's ` +
  "value, or name it something else."

/**
 * `EDD-9159`'s reason for a custom `decompose`'s rows that give nothing where the library writes the
 * root's `context` values, a read of which fails (#241).
 */
const customUnreadReason = (
  member: string,
  context: ReadonlyArray<string>,
  fails: string,
): string =>
  `[EDD-9159] "${member}"'s rows hold the root's ${context.map((name) => `"${name}"`).join(", ")}, ` +
  `which the aggregate copies onto every row beneath the root, and a read of "${member}" with ` +
  `them fails (${capped(fails)}), so its rows would not read back. Declare them in its elements ` +
  "so they read the root's values, or name the elements' fields something else."

/** `EDD-9159`'s reason for a row of a custom `decompose` the library writes over (#241). */
const customOverRowReason = (
  member: string,
  name: string,
  own: unknown,
  what: string,
  asReturned: unknown,
  read: ReadAt,
): string =>
  `[EDD-9159] "${member}"'s rows give "${name}" the value ${capped(rendered(own))}, which is ` +
  `also ${what}. The library writes its own value there, and a read of "${member}" ` +
  ("fails" in read
    ? `fails (${read.fails})`
    : `returns ${capped(rendered(read.read))}, not ${capped(rendered(asReturned))}`) +
  ", so the value would not read back as given. Leave it out of the rows, or name it something else."

/** A rendering, cut short. */
const capped = (text: string): string => (text.length > 300 ? `${text.slice(0, 300)}…` : text)

/** A read's failure, on one line. */
const issueText = (issue: unknown): string => {
  const text = String((issue as { message?: unknown })?.message ?? issue)
    .replace(/\s+/g, " ")
    .trim()
  return text.length > 300 ? `${text.slice(0, 300)}…` : text
}

/**
 * The encoder of a `many` edge's element as a whole (#241): one whose schema shows no fields of
 * its own, a union (a member renaming a field among them) or a transformation of the whole element
 * (`Schema.encodeKeys`, a struct decoded to another), so no encoder of {@link buildAttrEncoders}
 * reaches what it transforms. Up to 1.40.0 such an element was stored as the domain value it held
 * (`text` where its schema stores `line`), with only the encoders of the edge entity's fields, by
 * name. This is the encoder {@link buildAttrEncoders} gives a field holding the element, so the
 * element is encoded exactly once, through the schema a read decodes it with, as every other
 * attribute is. A row stored as the domain value still reads, through the same tolerant decode.
 *
 * None for an element that shows its fields (each has its own encoder), an opaque ref (encoded as the
 * entity's model), one with nothing to encode, and an edge with a custom `decompose`, whose rows are
 * what it returns, not elements of the schema.
 */
const wholeElementEncoder = (
  edgeName: string,
  element: Schema.Top | undefined,
  decompose: unknown,
  resolveRef: RefResolver | undefined,
): AttrEncoder | undefined => {
  if (element === undefined || decompose !== undefined) return undefined
  if (getSchemaFields(element) !== undefined || isOpaqueRefField(element)) return undefined
  return buildAttrEncoders({ [edgeName]: element }, resolveRef)[edgeName]
}

/**
 * A `many` element's attributes in their stored form, and the fields stored as given. Exactly one
 * encoding: the element's as a whole where {@link wholeElementEncoder} gave the node one and it
 * takes the element, else the per-field encoders, as every element was stored up to 1.40.0.
 */
const storedElement = (
  elem: unknown,
  node: ResolvedNode,
): { readonly attrs: Record<string, unknown>; readonly storedAsGiven: ReadonlyArray<string> } => {
  if (node.elementEncoder !== undefined) {
    let refused = false
    const encoded = node.elementEncoder(elem, () => {
      refused = true
    })
    if (!refused && encoded !== null && typeof encoded === "object" && !Array.isArray(encoded)) {
      return { attrs: { ...(encoded as Record<string, unknown>) }, storedAsGiven: [] }
    }
  }
  const attrs = rowValues(node, elem)
  return { attrs, storedAsGiven: applyNodeAttrEncoders(attrs, node.attrEncoders) }
}

/**
 * A schema's declared fields, if it exposes them (Schema.Struct / Schema.Class).
 *
 * Unwraps `DynamoModel.configure(...)` first: that returns a `{ model, attributes }`
 * WRAPPER, not a schema, so reading `.fields` off it yields nothing. An edge
 * entity declared with a configured model therefore got NO encoders at all —
 * its dates marshalled as `{M:{...}}` and its transformed fields as their Type
 * values, on every row of that edge. Configured models are the norm (any
 * `identifier: true` / `field:` rename produces one), so this blind spot covered
 * most real edges.
 */
const fieldsOf = (schema: unknown): Record<string, Schema.Top> | undefined => {
  const source = DynamoModel.isConfiguredModel(schema) ? schema.model : schema
  return (source as { readonly fields?: Record<string, Schema.Top> } | undefined)?.fields
}

/** The schema of an edge entity's model, a `DynamoModel.configure` wrapper unwrapped. */
const modelOf = (model: unknown): Schema.Top | undefined =>
  model === undefined
    ? undefined
    : ((DynamoModel.isConfiguredModel(model) ? model.model : model) as Schema.Top)

/**
 * The attribute names a value of `schema` can be stored under, for a node whose value exposes no
 * `.fields` (#240): an object's properties, on its type side and its encoded side, every member of
 * a union, what a declaration (an annotated class) is built from, a suspended schema's body once.
 * Read by `rekey`'s guard, which holds each one a row didn't have still absent.
 */
const storedFieldNames = (schema: Schema.Top): ReadonlyArray<string> => {
  const names = new Set<string>()
  const seen = new Set<SchemaAST.AST>()
  const walk = (ast: SchemaAST.AST): void => {
    if (seen.has(ast)) return
    seen.add(ast)
    switch (ast._tag) {
      case "Objects":
        for (const property of ast.propertySignatures) {
          if (typeof property.name === "string") names.add(property.name)
        }
        walk(SchemaAST.toEncoded(ast))
        return
      case "Union":
        for (const member of ast.types) walk(member)
        return
      case "Suspend":
        walk(ast.thunk())
        return
      case "Declaration":
        for (const parameter of ast.typeParameters) walk(parameter)
        walk(SchemaAST.toEncoded(ast))
        return
      default:
        return
    }
  }
  walk(schema.ast)
  return [...names].sort()
}

/** The value schema of a struct field, with any `optionalKey` / `optional` wrapper removed. */
const unwrapOptionalField = (field: Schema.Top): Schema.Top => optionalField(field)?.inner ?? field

/**
 * Whether a field is a class-like value whose fields the schema walker cannot
 * see. `DynamoModel.ref` annotates with `Schema.annotate`, which drops a
 * `Schema.Class`'s `.fields`, so `substituteSchemaDeep` cannot recurse into it
 * and the target's transformed fields keep their strict decoders. A plain class
 * is introspectable and is left to the walker.
 */
const isOpaqueRefField = (field: Schema.Top): boolean => {
  const inner = unwrapOptionalField(field)
  return getSchemaFields(inner) === undefined && SchemaAST.isDeclaration(inner.ast)
}

/**
 * A sub-aggregate nested in another inherits its parent's discriminator, and
 * its rows carry both (#133). Re-using an inherited attribute name would
 * overwrite the parent's value on the inner rows: the two bindings of the
 * parent would then key and assemble the inner sub-aggregate identically.
 * Refused at `make()` time, naming the edge, rather than surfacing as a
 * key collision or a mis-assembly at runtime.
 */
const validateNestedDiscriminators = (
  aggregateName: string,
  edges: Record<string, AggregateEdge | BoundSubAggregate<any>>,
  inherited: ReadonlyMap<string, string> = new Map(),
  path: ReadonlyArray<string> = [],
): void => {
  for (const [edgeName, edge] of Object.entries(edges)) {
    if (!("_tag" in edge) || edge._tag !== "BoundSubAggregate") continue
    const bound = edge as BoundSubAggregate<any>
    const here = [...path, edgeName]
    const own = Object.keys(bound.discriminator ?? {})
    for (const attr of own) {
      const owner = inherited.get(attr)
      if (owner !== undefined) {
        throw new Error(
          `[EDD-9056] Aggregate "${aggregateName}": the sub-aggregate at "${here.join(".")}" ` +
            `declares discriminator "${attr}", which it already inherits from "${owner}". ` +
            `A nested sub-aggregate's rows carry every enclosing discriminator, so the inner ` +
            `value would overwrite the outer one. Give the nested binding a distinct attribute ` +
            `name (e.g. { squadNo: 1 } inside { clubNo: 1 }).`,
        )
      }
    }
    const next = new Map(inherited)
    for (const attr of own) next.set(attr, here.join("."))
    validateNestedDiscriminators(aggregateName, bound.aggregate.edges, next, here)
  }
}

/**
 * Whether the walker re-points a ref field within the wrapper its model declares: the ref itself, or
 * `Schema.optional` / `Schema.optionalKey` directly around it, which it re-applies. Not a union
 * (`NullOr`, one with other members, `optionalKey` over one), which it would replace whole.
 */
const keepsWrapper = (field: Schema.Top): boolean => {
  const optional = optionalField(field)
  return optional === undefined
    ? !SchemaAST.isUnion(field.ast)
    : optional.union === undefined && !SchemaAST.isUnion(optional.inner.ast)
}

/** What a field holds beneath the `Schema.optional` / `Schema.optionalKey` wrapper it declares. */
const beneathOptional = (field: Schema.Top): Schema.Top => {
  const optional = optionalField(field)
  return optional?.union ?? optional?.inner ?? field
}

/**
 * A ref declared in a union (`Schema.NullOr(DynamoModel.ref(Team))`, `Schema.NullOr(Team.annotate(…))`),
 * beneath an optional wrapper or not, as an entity's read holds it, where that union is walked member
 * by member ({@link unionHoldsRef}): the union, each member that holds the ref taken as
 * {@link heldRefMember} takes it (what a read of the ref's entity returns, where the walker can't see
 * into the member), in a union among the members too, and every other member as declared.
 * `undefined` where that changes no member, or the union isn't walked so. The walker re-applies the
 * optional wrapper.
 */
const heldInUnion = (field: Schema.Top, model: Schema.Top): Schema.Top | undefined => {
  const union = beneathOptional(field)
  if (!SchemaAST.isUnion(union.ast) || !unionHoldsRef(union, model)) return undefined
  const held = (schema: Schema.Top): Schema.Top | undefined => {
    const members = (schema as { readonly members?: ReadonlyArray<Schema.Top> }).members
    if (!SchemaAST.isUnion(schema.ast) || members === undefined) return undefined
    const each = members.map((member) => held(member) ?? heldRefMember(member, model) ?? member)
    return each.every((member, at) => member === members[at])
      ? undefined
      : (Schema.Union(
          each as unknown as ReadonlyArray<Schema.Codec<unknown>>,
        ) as unknown as Schema.Top)
  }
  return held(union)
}

/**
 * Whether the walker, given a ref field as its model declares it, holds the ref as a read of the
 * ref's entity does: a union holding a member taken for the ref ({@link unionHoldsRef}, which
 * {@link heldInUnion} re-points where it must), or a member {@link heldRefMember} takes as declared
 * (the model's class itself, which the walker walks).
 */
const walkerHoldsRef = (field: Schema.Top, model: Schema.Top): boolean => {
  const value = beneathOptional(field)
  return SchemaAST.isUnion(value.ast)
    ? unionHoldsRef(value, model)
    : heldRefMember(value, model) === value
}

/** The structural slice of an edge's target entity that ref resolution reads. */
interface RefTargetEntity {
  readonly model?: Schema.Top
  readonly _data?: {
    readonly resolvedRefs?: ReadonlyArray<{
      readonly fieldName: string
      readonly refEntity?: { readonly model?: Schema.Top }
    }>
  }
}

const unwrapEntityModel = (model: Schema.Top): Schema.Top =>
  DynamoModel.isConfiguredModel(model) ? (model.model as Schema.Top) : model

/**
 * Map each ref FIELD SCHEMA the aggregate's schema walker cannot see into to the
 * model it should be decoded (and encoded) as.
 *
 * `substituteSchemaDeep` recurses into plain classes / structs / arrays on its
 * own. It cannot recurse into a `DynamoModel.ref`-annotated class (the
 * annotation drops `.fields`), so that field's transformed leaves keep their
 * strict decoders: a re-decoded domain `DateTime` is rejected as "Expected
 * string", and a legacy marshalled one is never lifted. Registered here:
 *
 * - **root `one` / `ref` edge fields** — unconditionally, re-pointed at the
 *   edge entity's model (the behaviour since #72);
 * - **sub-aggregate `one` / `ref` edge fields** and **the ref field inside a
 *   `many` element** (`PlayerSheet.player`, found by
 *   `deriveEntityFieldName(entity)` as hydration finds it), at root or in a
 *   sub-aggregate — only when OPAQUE. A plain class there is already walked,
 *   and swapping it for the entity's model could only make its decode stricter
 *   or change its class (#133);
 * - **a `many` edge field whose ELEMENT is an opaque ref**
 *   (`Schema.Array(Player.pipe(DynamoModel.ref))`) — the array field itself,
 *   re-pointed at `Schema.Array(<entity model>)`, since the walker can only
 *   re-point fields, not array elements;
 * - **refs nested inside an edge entity's own model** (`maker` on a `supplier`
 *   edge entity, #116), and in their entities' models in turn.
 *
 * Keyed by schema IDENTITY. The resolver is consulted at every depth of the
 * walk, so the former name-keyed table re-pointed every same-named field
 * anywhere in the model — a `coach` field three levels down was decoded as the
 * root `coach` edge's entity.
 */
const collectRefTargets = (
  rootFields: Record<string, Schema.Top> | undefined,
  rootEdges: Record<string, AggregateEdge | BoundSubAggregate<any>>,
): ReadonlyMap<Schema.Top, Schema.Top> => {
  const targets = new Map<Schema.Top, Schema.Top>()
  // What a ref holds is what a read of its entity returns (`refHeldTarget`, #241), the one decision
  // an entity's `refs` take too.
  //
  // `heldOnly`: registered only where the read holds less than the target (`refHeldTarget` decides
  // another schema), so a declaration 1.40.0 left unregistered decodes as it did everywhere else.
  //
  // `edge`: the position is the aggregate's own edge, whose row keeps the fields its entity offloads
  // and uploads them afresh (#179, design §6.9); a ref nested in an edge entity holds none of them.
  const register = (
    field: Schema.Top | undefined,
    model: Schema.Top | undefined,
    heldOnly: boolean,
    edge = false,
  ) => {
    if (field !== undefined && model !== undefined && !targets.has(field)) {
      const target = unwrapEntityModel(model)
      const held = refHeldTarget(target, edge)
      if (!heldOnly || held !== target) targets.set(field, held)
    }
  }
  // A ref the walker CAN see into keeps its own class, except where that class holds a hidden field a
  // read can't do without: the walker would demand it of a hydrated value that has none (1.40.0
  // refused every such create), so the field is re-pointed at what a read of it holds. Anywhere
  // else `refHeldTarget` returns the class itself and nothing is registered.
  const registerHeld = (field: Schema.Top | undefined, edge = false) => {
    if (field === undefined || targets.has(field)) return
    const inner = unwrapOptionalField(field)
    if (getSchemaFields(inner) === undefined) return
    const held = refHeldTarget(inner, edge)
    if (held !== inner) targets.set(field, held)
  }
  // Edge entities, in the walk's order, whose models' refs `registerHeldRefs` takes after the walk.
  const edgeEntities: Array<RefTargetEntity> = []
  // 1.42.1's registration of an edge entity's refs, made where and as 1.42.1 made it: a pure
  // definition's own (`_data.resolvedRefs`, one level down), each field replaced whole by its target.
  // Left out only where the walker holds the ref as the field declares it (`walkerHoldsRef`).
  const registerNested = (entity: RefTargetEntity | undefined) => {
    if (entity?.model === undefined) return
    const fields = getSchemaFields(unwrapEntityModel(entity.model))
    for (const ref of entity._data?.resolvedRefs ?? []) {
      const field = ownValue(fields, ref.fieldName)
      const target = ref.refEntity?.model
      if (field !== undefined && target !== undefined) {
        if (!walkerHoldsRef(field, unwrapEntityModel(target))) register(field, target, false)
      }
    }
    edgeEntities.push(entity)
  }
  // Then the refs of an edge entity's model, and of their entities' models in turn (`entityRefsOf`),
  // into fields still unregistered: a read of the edge entity holds each as a read of its own entity
  // returns it. One the walker can't see into (a declaration without fields, a `Schema.suspend`) is
  // registered, a class only where its read holds less (`registerHeld`), as for an edge, within the
  // wrapper its model declares (`keepsWrapper`); in a union, the members that hold the ref
  // (`heldInUnion`). Up to 1.42.1 an entity made with this package's `Entity.make` had none
  // registered, so a `DynamoModel.ref` in its model stored a date as a marshalled map. A ref back to
  // a model on the way (A → B → A) isn't followed.
  const registerHeldRefs = (entity: RefTargetEntity) => {
    const nested = (model: Schema.Top, refs: HeldRefs, on: ReadonlySet<Schema.Top>) => {
      const fields = getSchemaFields(model)
      for (const [name, held] of Object.entries(refs)) {
        if (on.has(held.model)) continue
        const field = ownValue(fields, name)
        if (field !== undefined && keepsWrapper(field)) {
          if (isOpaqueRefField(field) || SchemaAST.isSuspend(unwrapOptionalField(field).ast)) {
            register(field, held.model, false)
          } else registerHeld(field)
        } else if (field !== undefined && !targets.has(field)) {
          const union = heldInUnion(field, held.model)
          if (union !== undefined) targets.set(field, union)
        }
        nested(held.model, held.refs, new Set([...on, held.model]))
      }
    }
    const model = unwrapEntityModel(entity.model as Schema.Top)
    nested(model, entityRefsOf(entity), new Set([model]))
  }
  const walk = (
    fields: Record<string, Schema.Top> | undefined,
    edges: Record<string, AggregateEdge | BoundSubAggregate<any>>,
    isRoot: boolean,
    heldOnly: boolean,
  ) => {
    for (const [edgeName, edge] of Object.entries(edges)) {
      if (!("_tag" in edge)) continue
      if (edge._tag === "RefEdge" || edge._tag === "OneEdge") {
        const entity = (edge as { readonly entity?: RefTargetEntity }).entity
        const field = ownValue(fields, edgeName)
        if (field !== undefined && (isRoot || isOpaqueRefField(field))) {
          // A `one` edge is its own row; a ref edge's copy holds no offloaded field (#179).
          register(field, entity?.model, heldOnly, edge._tag === "OneEdge")
        } else if (entity !== undefined) registerHeld(field, edge._tag === "OneEdge")
        registerNested(entity)
      } else if (edge._tag === "ManyEdge") {
        const entity = edge.entity as RefTargetEntity | undefined
        const arrayField = ownValue(fields, edgeName)
        const element = arrayField === undefined ? undefined : extractArrayElement(arrayField)
        if (arrayField !== undefined && element !== undefined && isOpaqueRefField(element)) {
          // The element IS an opaque ref (`Schema.Array(Player.pipe(DynamoModel.ref))`):
          // re-point the whole array field at an array of the entity's model. The
          // walker re-applies the field's optionality around the target.
          const model = entity?.model
          if (model !== undefined && !targets.has(arrayField)) {
            const target = unwrapEntityModel(model)
            const held = refHeldTarget(target, true)
            if (!heldOnly || held !== target) {
              targets.set(
                arrayField,
                Schema.Array(held as Schema.Codec<any>) as unknown as Schema.Top,
              )
            }
          }
        } else if (
          edge.entity !== undefined &&
          arrayField !== undefined &&
          isEntityElement(element, edge.entity)
        ) {
          // The element IS the entity's class, which the walker sees into (`Array<Umpire>`): as
          // `registerHeld`, re-pointed only where its read holds less than the class.
          const held = refHeldTarget(element!, true)
          if (held !== element && !targets.has(arrayField)) {
            targets.set(
              arrayField,
              Schema.Array(held as Schema.Codec<any>) as unknown as Schema.Top,
            )
          }
        } else if (edge.entity !== undefined) {
          // The element WRAPS the ref (`PlayerSheet { player }`), found by name as
          // hydration finds it.
          const refField = ownValue(
            manyElementFields(fields, edgeName),
            deriveEntityFieldName(edge.entity),
          )
          if (refField !== undefined && isOpaqueRefField(refField)) {
            register(refField, entity?.model, heldOnly)
          } else registerHeld(refField)
        }
        registerNested(entity)
      } else if (edge._tag === "BoundSubAggregate") {
        const bound = edge as BoundSubAggregate<any>
        walk(fieldsOf(bound.aggregate.schema), bound.aggregate.edges, false, heldOnly)
        // The enclosing model's own declaration of the sub-aggregate's value, which assembly decodes
        // the value with too, where it isn't the sub-aggregate's schema. 1.40.0 registered none of
        // its refs, so only a ref whose read holds less than its target is.
        const declared = fields?.[edgeName]
        const declaredFields =
          declared === undefined ? undefined : getSchemaFields(unwrapOptionalField(declared))
        if (declaredFields !== undefined) walk(declaredFields, bound.aggregate.edges, false, true)
      }
    }
  }
  walk(rootFields, rootEdges, true, false)
  for (const entity of edgeEntities) registerHeldRefs(entity)
  return targets
}

/**
 * Apply a node's attribute encoders in place — puts each attribute into its
 * stored form before the decomposed item is marshalled (#72, #133: without
 * this, a `DateTime` marshals to a `{ epochMilliseconds, … }` map that the
 * read path cannot decode as the wire form). Returns the fields stored as
 * given (see {@link AttrEncoder}).
 */
const applyNodeAttrEncoders = (
  attrs: Record<string, unknown>,
  encoders: AttrEncoders | undefined,
): ReadonlyArray<string> => {
  const asGiven: Array<string> = []
  if (!encoders) return asGiven
  for (const [field, encode] of Object.entries(encoders)) {
    if (hasOwnName(attrs, field) && attrs[field] != null) {
      setOwn(
        attrs,
        field,
        encode(attrs[field], () => asGiven.push(field)),
      )
    }
  }
  return asGiven
}

// ---------------------------------------------------------------------------
// Top-level aggregate construction
// ---------------------------------------------------------------------------

/**
 * The operational aggregate, typed with any blob store error (#179): `make`'s overload narrows it
 * to its edges' ({@link AggregateBlobErrors}, `never` when no edge entity offloads a field).
 */
type RuntimeAggregate<TSchema extends Schema.Top> = Aggregate<
  TSchema,
  Record<string, unknown>,
  unknown,
  any,
  BlobStoreError,
  any
>

const makeAggregate = <TSchema extends Schema.Top>(
  schema: TSchema,
  config: RuntimeAggregateConfig<TSchema>,
): RuntimeAggregate<TSchema> => {
  const aggregateName = config.root.entityType
  const groupKeys: GroupKeys = {
    pkField: config.pk.field,
    // Every key attribute an aggregate item can carry: `pk` / `sk`, the
    // collection index's PK and SK mirror, and the list index's (root items).
    keys: mergeKeyAttributes({
      partition: [
        "pk",
        config.pk.field,
        ...(config.list === undefined ? [] : [config.list.pk.field]),
      ],
      sort: [
        "sk",
        ...(config.collection.sk === undefined ? [] : [config.collection.sk.field]),
        ...(config.list === undefined ? [] : [config.list.sk.field]),
      ],
    }),
  }
  const contextFields = config.context ?? []

  // Policy: aggregate fields that already carry a date transform schema
  // (e.g. `Schema.DateTimeUtcFromString`) cannot be combined with a
  // `DynamoModel.storedAs(...)` annotation that conflicts with the
  // transform's wire kind — same rule as Entity.
  const schemaFields = (schema as Record<string, unknown>).fields as
    | Record<string, Schema.Top>
    | undefined
  if (schemaFields) {
    // Reject transform + storedAs annotation conflicts (Option (b) policy).
    // Aggregates do not currently support `DynamoModel.configure` overrides,
    // so we pass an empty `configuredAttributes` map — only the schema-level
    // annotation conflict is checked.
    validateNoTransformOverride(schemaFields, {})
  }

  validateNestedDiscriminators(aggregateName, config.edges)
  validateRefEdgeOffload(aggregateName, schemaFields, config.edges)

  // Ref fields whose target the schema walker must be told about (see
  // `collectRefTargets`). Keyed by the field SCHEMA, not its name: the resolver
  // is consulted at every depth, so a name-keyed table re-pointed any
  // same-named field anywhere in the model.
  const refTargets = collectRefTargets(schemaFields, config.edges)
  const resolveRef: RefResolver = (_name, field) => refTargets.get(field)

  // System timestamps (#98). Aggregates compose their DynamoDB items directly
  // rather than routing through Entity write ops, so Entity's timestamp
  // machinery never reached these rows. Resolution goes through the SAME
  // resolver as Entity, which means field names, `DynamoModel` storage
  // annotations and the EDD-9044 guard on an un-annotated `schema` all behave
  // identically here. Passing the root schema's fields also inherits Entity's
  // collision rule: a date-compatible root field of the same name supplies the
  // encoding, and a non-date one means the user owns the attribute outright, on
  // every row. As on an entity, `Schema.optional` wraps the value that's read.
  const resolveStampsOver = (fields: Record<string, Schema.Top> | undefined) =>
    resolveAggregateStamps(config.timestamps, fields, `Aggregate "${aggregateName}"`)
  const timestampFields = resolveStampsOver(schemaFields)
  // A Z-order list bound to what its root row stores (#305 §6.1): `EDD-9088` / `EDD-9089` here,
  // after the list's composite checks below read its derived composites. Built once; every writer,
  // reader and `rekey` reads this one half.
  const listIndexDef = bindListIndex(
    aggregateName,
    config.list,
    schemaFields,
    new Set(Object.keys(config.edges)),
    timestampFields,
  )
  if (listIndexDef !== undefined)
    config = { ...config, list: { ...config.list!, sk: listIndexDef.sk } }
  refuseAggregateKeyOverMovingValue(
    aggregateName,
    config.timestamps,
    schemaFields,
    config.pk.composite,
  )
  // The form a stamp is stored in: on a row declaring its field, the form the row stores any value of
  // that field in ({@link storedDateEncodings}, as `buildAttrEncoders` reads it), else the stamp's
  // own encoding. A row that doesn't declare it holds what the root's would. With `keyText`, the form
  // a key over it reads it in, as `buildKeyAttrEncoders` does.
  const storedIn = (
    fields: Record<string, Schema.Top> | undefined,
    name: string | null,
    declared: boolean,
    encoding: DynamoEncoding | null,
    keyText = false,
  ): DynamoEncoding | null => {
    const field = declared && name !== null ? ownValue(fields, name) : undefined
    return (
      (field === undefined ? undefined : storedDateEncodings(field, keyText).at(-1)) ?? encoding
    )
  }
  const stampFields: StampFields | undefined =
    timestampFields.createdAt !== null || timestampFields.updatedAt !== null
      ? {
          createdAt: timestampFields.createdAt,
          createdEncoding: storedIn(
            schemaFields,
            timestampFields.createdAt,
            timestampFields.createdAtCollision,
            timestampFields.createdAtEncoding,
          ),
          createdKey: storedIn(
            schemaFields,
            timestampFields.createdAt,
            timestampFields.createdAtCollision,
            timestampFields.createdAtEncoding,
            true,
          ),
          updatedAt: timestampFields.updatedAt,
          updatedEncoding: storedIn(
            schemaFields,
            timestampFields.updatedAt,
            timestampFields.updatedAtCollision,
            timestampFields.updatedAtEncoding,
          ),
          updatedKey: storedIn(
            schemaFields,
            timestampFields.updatedAt,
            timestampFields.updatedAtCollision,
            timestampFields.updatedAtEncoding,
            true,
          ),
        }
      : undefined
  // `versioned` and `fence` (#168, `docs/designs/aggregate-concurrency.md` §3.4, §3.5): judged at
  // load (`EDD-9177`, `EDD-9179`). The version is a number on the root row, beside the entity's hidden
  // incarnation token; `versioned` implies the fence.
  refuseAggregateVersioning(aggregateName, config, schemaFields, schema)
  const versionField = aggregateVersionField(config.versioned)
  const fenced = versionField !== undefined || config.fence === true
  /**
   * The root model declares the version field: a read hands it over (0 for a root without one). A
   * root of members (a union, a suspended schema) declares it when a member does.
   */
  const versionDeclared =
    versionField !== undefined &&
    (schemaFields === undefined
      ? storedFieldNames(schema).includes(versionField)
      : ownValue(schemaFields, versionField) !== undefined)
  /** The root's sort key: composed from its entity type alone, under every key-text setting. */
  const rootSortKey = composeKey(config.schema, config.root.entityType, [])

  // What the read path may drop before decoding: each node drops those its rows
  // don't declare ({@link stampsToStrip}). Declared, it belongs to the domain object. A versioned
  // root's version is dropped the same way, and its incarnation token always (#168).
  const systemAttrs: ReadonlySet<string> = new Set([
    ...[timestampFields.createdAt, timestampFields.updatedAt].filter(
      (name): name is string => name !== null,
    ),
    ...(versionField === undefined ? [] : [versionField, INCARNATION_TOKEN]),
  ])

  const requiredIn = (fields: Record<string, Schema.Top> | undefined, name: string | null) =>
    name !== null && ownValue(fields, name) !== undefined && !isFieldOptional(fields![name]!)
  // On `create`, a stamp replaces a value the input holds, as on 1.39.0, except under a date the root
  // declares `Schema.optional`: 1.39.0 left that field the caller's and stored a value passed for it.
  // That is 1.39.0's verdict, the resolver's over the root's fields as declared: `Schema.optional`'s
  // union isn't a date there, while a required date and a `Schema.optionalKey` one are the library's.
  const asDeclared = resolveSystemFields(
    config.timestamps,
    undefined,
    undefined,
    schemaFields,
    {},
    `Aggregate "${aggregateName}"`,
  )
  const createdReplaces = !timestampFields.createdAtCollision || asDeclared.createdAtCollision
  const updatedReplaces = !timestampFields.updatedAtCollision || asDeclared.updatedAtCollision

  /**
   * What the rows of a value with these fields do with each timestamp, as an entity's do: a date the
   * value declares is the library's, under the field's encoding, and `create` stamps it over what the
   * input holds unless the root declares it `Schema.optional` ({@link fillStamps}), where an `update`
   * takes a value the mutation changed; any other field of that name is the caller's and the row
   * isn't stamped. Undeclared, the row is stamped.
   */
  const rowStampsOf = (fields: Record<string, Schema.Top> | undefined): RowStamps | undefined => {
    if (stampFields === undefined) return undefined
    const own = resolveStampsOver(fields)
    return {
      createdAt: stampFields.createdAt === null ? null : own.createdAt,
      createdEncoding: own.createdAtCollision ? own.createdAtEncoding : stampFields.createdEncoding,
      createdStored: own.createdAtCollision
        ? storedIn(fields, own.createdAt, true, own.createdAtEncoding)
        : stampFields.createdEncoding,
      createdKey: own.createdAtCollision
        ? storedIn(fields, own.createdAt, true, own.createdAtEncoding, true)
        : stampFields.createdKey,
      createdDeclared: own.createdAtCollision,
      createdRequired: own.createdAtCollision && requiredIn(fields, own.createdAt),
      createdReplaces,
      updatedAt: stampFields.updatedAt === null ? null : own.updatedAt,
      updatedEncoding: own.updatedAtCollision ? own.updatedAtEncoding : stampFields.updatedEncoding,
      updatedStored: own.updatedAtCollision
        ? storedIn(fields, own.updatedAt, true, own.updatedAtEncoding)
        : stampFields.updatedEncoding,
      updatedKey: own.updatedAtCollision
        ? storedIn(fields, own.updatedAt, true, own.updatedAtEncoding, true)
        : stampFields.updatedKey,
      updatedDeclared: own.updatedAtCollision,
      updatedRequired: own.updatedAtCollision && requiredIn(fields, own.updatedAt),
      updatedReplaces,
    }
  }
  refuseManySortKeysOverMovingValue(aggregateName, config.timestamps, schemaFields, config.edges)
  refuseAggregateKeysOverBothKinds(aggregateName, schemaFields, config, config.edges)
  const withRowStamps = (node: ResolvedNode): ResolvedNode => ({
    ...node,
    rowStamps: rowStampsOf(node.ownFields),
    children: node.children.map(withRowStamps),
  })

  // Build resolved graph by walking edges recursively. Each node's attribute
  // encoders come from the schema its decomposed values actually have — for a
  // `many` edge that is the aggregate model's array ELEMENT (#133).
  const rootNode = withRowStamps(
    resolveNode({
      fieldName: null,
      entityType: config.root.entityType,
      cardinality: "root",
      edges: config.edges,
      parentFields: schemaFields,
      // A root that exposes no `.fields` (a union, a suspended schema): its stored names.
      valueSchema: schema,
      resolveRef,
      escapeKeys: config.schema.escapeKeys === true,
      rowKeys: config,
      readRow: readRowOf("root", config, declaredValueNames.own(schemaFields, config.edges)),
      placed: placedFields(schema),
    }),
  )
  // Rows that hold a stamp in the domain object: what `update` returns has to say what it wrote.
  const declaresStamp = (node: ResolvedNode): boolean =>
    node.rowStamps?.createdDeclared === true ||
    node.rowStamps?.updatedDeclared === true ||
    node.children.some(declaresStamp)
  const returnsStamps = declaresStamp(rootNode)

  // Packed edge attributes, and those read by stored form, by item entity type (#147).
  const packedByType = collectPackedByType(rootNode)
  const offloadByType = collectOffloadByType(rootNode)
  const dispatchByType = collectDispatchByType(rootNode)
  // How each item type's offloaded attributes are uploaded and read (#179).
  const offloadInfoByType = collectOffloadInfoByType(rootNode)
  const readPlans = collectReadPlans(rootNode, aggregateName)

  // Attribute ENCODERS for the root item: decompose works from the
  // schema-decoded domain object, so every root attribute holding a wire
  // transform — a date, a transformed scalar, or a container of either — is
  // put into its stored form. The key encoders are the pre-#133 ones, which the
  // root's list-index composites are still read from (see `buildKeyAttrEncoders`).
  const attrEncoders = buildAttrEncoders(schemaFields, resolveRef)
  const keyAttrEncoders = buildKeyAttrEncoders(schemaFields)
  const rootEncoders: NodeEncoders = { stored: attrEncoders, key: keyAttrEncoders }

  /**
   * What the root row stores for a value of a top-level field (#242): its encoder's form, and for
   * `contains` an element of what it stores (`containedOperand`: a list's element, a set's member,
   * a substring of text). A top-level field is the attribute itself, so its stored form is the
   * schema's. The value itself where the field has no encoder or it doesn't take the value, or
   * what it gives DynamoDB can't store, and at a nested path (the encoders are per attribute). A
   * list filter's operand that is one of Effect's instances or a `Date` is sent in this form
   * (`operandsAsStored`), and so is a primitive the row stores as a primitive of another type (`5`
   * where a `Schema.NumberFromString` stores `"5"`), as an entity's operand is (`keepsAsGiven`):
   * up to 1.42.1 every primitive was sent as given, and compared with that field matched nothing.
   * Text where text is stored could be a substring or a prefix, so it is still sent as given.
   */
  const rootStoredFormAt: StoredFormAt = (segments, value, kind) => {
    const name = String(segments[0])
    const encode = segments.length === 1 ? attrEncoders[name] : undefined
    const field = schemaFields?.[name]
    if (encode === undefined || field === undefined) return value
    const storedOf = (given: unknown): { readonly stored: unknown } | undefined => {
      let asGiven = false
      try {
        const stored = encode(given, () => {
          asGiven = true
        })
        return asGiven || unstorableIn({ stored }) !== undefined ? undefined : { stored }
      } catch {
        return undefined
      }
    }
    const stored =
      kind === "value"
        ? storedOf(value)
        : containedOperand(containedKindOf(field), storedOf, (element) => {
            const list = storedOf([element])?.stored
            return Array.isArray(list) && list.length === 1 ? { stored: list[0] } : undefined
          })(value)
    return stored === undefined || keepsAsGiven(value, stored.stored) ? value : stored.stored
  }

  /**
   * What a write of `value` in the root field `name` stores on the root row: its attribute
   * encoder's form, as `create` stores it, or the value itself where the field has no encoder.
   * Undefined where the encoder doesn't take the value or gives what DynamoDB can't store. A list
   * key's value after a gap is a whole value, so where it can be it's compared with this (`list`),
   * where a filter operand could be a substring or a prefix and keeps text as given
   * (`rootStoredFormAt`).
   */
  const rootStoredValue = (
    name: string,
    value: unknown,
  ): { readonly stored: unknown } | undefined => {
    const encode = ownValue(attrEncoders, name)
    if (encode === undefined) return { stored: value }
    let asGiven = false
    try {
      const stored = encode(value, () => {
        asGiven = true
      })
      return asGiven || unstorableIn({ stored }) !== undefined ? undefined : { stored }
    } catch {
      return undefined
    }
  }

  // Decode schema for read/assemble + input validation. Mirrors the raw `schema`
  // but recursively substitutes EVERY date / Redacted / transformed leaf — root
  // and nested — with a TOLERANT transform. This is the single decode path for
  // get / create / update:
  //   - reads supply the stored wire form (string/number) → lifted to domain;
  //     a legacy marshalled `DateTime` map is rebuilt into a real one (#133);
  //   - update re-decodes the mutated state, which carries domain `DateTime`
  //     values → accepted as-is (a strict `*FromString` decoder would reject
  //     them). It is decode-only, so making transforms tolerant is safe — the
  //     stored wire format is still produced by the attribute encoders;
  //   - an absent attribute reads as the value it stands for: `undefined`, or an
  //     empty set, neither of which DynamoDB can store (`absentReading`).
  // Nested edge / ref classes round-trip with their class instance identity
  // preserved (Option A). Returns the raw `schema` unchanged when it carries no
  // such leaf at all (zero overhead).
  const decodeSchema = substituteSchemaDeep(schema, {
    tolerantTransforms: true,
    decodeOnly: true,
    resolveRef,
    absentReads: true,
  }) as unknown as Schema.Codec<any>
  // What assembly decodes the rows with: `decodeSchema`, with each of Effect's look-alike
  // declarations (a `BigDecimal`, a `Duration`, a date in an `Option`, ...) reading back as a real
  // instance (`readingInstances`). Reads only: the plain state `update` hands a mutation
  // (`readToPlain`) is `decodeSchema`'s.
  //
  // A read that dies on an absent attribute fails as 1.39.0's did, with the issue `decodeSchema`
  // without its absent reads gives (`failingAsBefore`), built only once a read has died.
  let asBefore: Schema.Top | undefined
  const assembly: AssemblyDecode = {
    schema: readingInstances(decodeSchema),
    before: () =>
      (asBefore ??= substituteSchemaDeep(schema, {
        tolerantTransforms: true,
        decodeOnly: true,
        resolveRef,
      })),
  }
  // The same schema for WRITES — `create` input and `update`'s mutated state —
  // with the container `.check()` refinements the substitution rebuilds kept, so
  // a write that breaks one is rejected (#133), and a value is asked as the domain
  // value first, since that's what a caller holds. Assembly keeps `decodeSchema`:
  // a row written while those checks were not enforced must stay readable.
  const writeSchema = substituteSchemaDeep(schema, {
    tolerantTransforms: true,
    decodeOnly: true,
    resolveRef,
    enforceChecks: true,
    domainValues: true,
  }) as unknown as Schema.Codec<any>

  // `update`'s mutated state: the plain state a mutation is handed holds a set as a list and
  // an `Option` as a tagged object (`Schema.toIso`), and it can hand that straight back.
  const mutatedStateSchema = substituteSchemaDeep(schema, {
    tolerantTransforms: true,
    decodeOnly: true,
    resolveRef,
    enforceChecks: true,
    plainStateForms: true,
    domainValues: true,
  }) as unknown as Schema.Codec<any>

  // Validate the collection index against the table's primary key. Best effort: a
  // table registering only aggregates has no primary key to resolve, in which case
  // the check is skipped rather than guessed at. `consistentRead` on a GSI collection
  // index is not refused here: DynamoDB rejects the consistent read, and the
  // assembly read diagnoses it, naming the aggregate and the index (#144).
  const consistentRead = config.consistentRead ?? false
  const tablePrimary = resolvePrimaryKey(config.table.entities)
  /**
   * Whether `update`, an If-Match and `delete`'s second read read strongly consistent whatever
   * `consistentRead` says (#168, D11 reversed): on the base table only. A collection index is read
   * as `consistentRead` says, as on 1.43.0: an index keyed on the table's own partition key may be a
   * GSI (one added to a table after it was created, where an LSI can't be), which DynamoDB refuses a
   * consistent read of, so only the caller's `consistentRead: true` says it is an LSI.
   */
  const readConsistent = config.collection.index === undefined

  if (tablePrimary !== undefined && config.collection.index === undefined) {
    if (config.pk.field !== tablePrimary.pk) {
      throw new Error(
        `[EDD-9041] Aggregate "${aggregateName}": collection PK field "${config.pk.field}" is ` +
          `not the table's primary partition key ("${tablePrimary.pk}"), so assembly cannot ` +
          `query the base table. Either set \`pk.field\` to "${tablePrimary.pk}", or supply ` +
          `\`collection.index\` naming the GSI partitioned by "${config.pk.field}".`,
      )
    }
  }

  // Its key attributes are the table's, registered on it or not: the library adds none of its own
  // under their names (`Table.tableKeyAttributes`, #237).
  addTableKeyAttributes(config.table.Tag, [
    config.pk.field,
    tablePrimary?.pk ?? config.pk.field,
    tablePrimary?.sk ?? "sk",
    ...(config.collection.sk === undefined ? [] : [config.collection.sk.field]),
    ...(config.list ? [config.list.pk.field, config.list.sk.field] : []),
  ])

  refuseAggregateKeyInTableKey(
    aggregateName,
    [config.pk.field, "sk", tablePrimary?.pk, tablePrimary?.sk],
    [
      ...(config.collection.index === undefined || config.collection.sk === undefined
        ? []
        : [["its collection sort key", config.collection.sk.field] as const]),
      ...(config.list === undefined
        ? []
        : [
            ["its list partition key", config.list.pk.field] as const,
            ["its list sort key", config.list.sk.field] as const,
          ]),
    ],
  )

  if ((config.collection.index === undefined) !== (config.collection.sk === undefined)) {
    throw new Error(
      `[EDD-9043] Aggregate "${aggregateName}": \`collection.index\` and \`collection.sk\` must ` +
        `be supplied together. The collection SK exists only to give the index something to ` +
        `sort by — declare both to assemble through an index, or neither to assemble off the ` +
        `base table.`,
    )
  }

  /** Read stored `created` values back, keyed by sk, so a rewrite preserves them. */
  const readExistingCreated = (
    allItems: ReadonlyArray<Record<string, unknown>>,
  ): ReadonlyMap<string, unknown> => {
    const createdField = stampFields?.createdAt
    if (createdField === undefined || createdField === null) return EMPTY_CREATED
    const map = new Map<string, unknown>()
    for (const item of allItems) {
      const sk = item.sk
      const prior = ownValue(item, createdField)
      if (typeof sk === "string" && prior !== undefined) map.set(sk, prior)
    }
    return map
  }

  /** Bind the per-write stamp: config + the Clock-backed instant + carry-forward. */
  const stampFor = (
    now: DateTime.Utc,
    existingCreated: ReadonlyMap<string, unknown>,
    existingUpdated?: ReadonlyMap<string, unknown>,
    updatedBefore?: ReadonlyMap<string, unknown>,
  ): Stamp | undefined =>
    stampFields === undefined ? undefined : { now, existingCreated, existingUpdated, updatedBefore }

  /** Compose keys and marshal rows: a value it can't place is a `ValidationError`, not a defect. */
  const composeOrFail = <A>(operation: string, compose: () => A) =>
    marshalOrFail(aggregateName, `aggregate.${operation}`, compose)

  /** Fails as {@link composeOrFail} does when a built root's Z-order list key has no level (#305). */
  const refuseUnplaceable = (built: ReadonlyArray<BuiltGroup>, operation: string) => {
    const unplaceable = built.find((group) => group.unplaceable !== undefined)?.unplaceable
    return unplaceable === undefined
      ? Effect.void
      : composeOrFail(operation, () => {
          throw unplaceable
        })
  }

  /** The partition key `record` composes. Throws what {@link composeOrFail} turns into its failure. */
  const collectionPkOf = (
    record: Record<string, unknown>,
    /** `create`'s own schema: its partition key is the write's own (`EDD-9162`). */
    under: DynamoSchemaModule.DynamoSchema = config.schema,
  ): string =>
    composeCollectionKey(
      config.schema,
      config.collection.name,
      keyCompositesOrThrow(
        aggregateName,
        AGGREGATE_KEY.partition,
        under,
        config.pk.composite,
        keyRecord(record),
      ),
    )

  // Build optics at construction time (once per aggregate definition)
  const classToPlain = Schema.toIso(schema) as Optic.Iso<
    Schema.Schema.Type<TSchema>,
    TSchema["Iso"]
  >
  const opticRoot = Schema.toIsoFocus(schema) as Optic.Iso<TSchema["Iso"], TSchema["Iso"]>
  // The same conversion through the READ schema. `toIso(schema)` re-checks the
  // model's `.check()` refinements, so a stored row written while a container
  // check was not enforced (#133) would make every `update` throw before the
  // mutation could repair it. Reads accept such a row; so does this.
  const readToPlain = Schema.toIso(decodeSchema as unknown as TSchema) as Optic.Iso<
    Schema.Schema.Type<TSchema>,
    TSchema["Iso"]
  >
  const toPlainState = (value: Schema.Schema.Type<TSchema>): TSchema["Iso"] => {
    try {
      return classToPlain.get(value)
    } catch {
      return readToPlain.get(value)
    }
  }

  // Composite key form — the SAME rule and the SAME function the entity path
  // uses (`internal/CompositeCodec.ts`). Aggregates compose from assembled
  // domain objects, so without this a `DateEpochMs` composite would key on its
  // ISO form here and its epoch form on the entity path, and a numeric
  // composite with a string encoding would not be zero-padded on either.
  //
  // 1.39.0's form (`text139`): a codec `encode` takes on its own output (a
  // number scaled, `x:` prepended) is encoded whatever it's given. The
  // aggregate's keys are its own — `create`, `get`, `list` and `rekey` all
  // compose them here, from domain values, encoded once — so no other path
  // missed what it wrote, and they keep every byte.
  const compositeKeyForm = makeCompositeKeyForm(
    schema,
    (attr, value, reason) => {
      if (reason !== undefined) {
        return refuseInexact(`Composite "${attr}" on aggregate "${aggregateName}"`, value, reason)
      }
      throw new Error(
        `[EDD-9050] Composite "${attr}" on aggregate "${aggregateName}" could not be put into ` +
          `its key form. The attribute's schema carries an encoding transformation, but ` +
          `${JSON.stringify(String(value))} resolves under neither encode nor decode->encode. ` +
          `Supply a value of the attribute's own type.`,
      )
    },
    { text139: true },
  )
  // Only the attributes a key is ever composed from are put into key form. The
  // rest of the record is never read off the result, and normalising it could
  // only fail: a stored value that breaks a field's `.check()` (#133) made
  // every `update` throw EDD-9050 over an attribute no key uses.
  // A Z-order list's date dimension isn't one of them: its level is the instant the root row
  // persists (`composeListZOrderSk`), and the key form can't take every form a row holds (a
  // `Schema.DateTimeUtcFromMillis` field refuses the ISO text the aggregate stores, #305).
  const instantDimensions = listInstantDimensions(config.list)
  const compositeAttrs: ReadonlySet<string> = new Set([
    ...config.pk.composite,
    ...(config.collection.sk?.composite ?? []),
    ...(config.list?.pk.composite ?? []),
    ...(config.list?.sk.composite ?? []).filter((attr) => !instantDimensions.has(attr)),
  ])
  const keyRecord = (record: Record<string, unknown>): Record<string, unknown> => {
    const composites: Record<string, unknown> = {}
    for (const attr of compositeAttrs) {
      const entry = givenEntry(record, attr)
      if (entry !== undefined) setOwn(composites, attr, entry.value)
    }
    return toCompositeKeyRecord(compositeKeyForm, composites)
  }

  /**
   * DynamoDB's rejection of an assembly read (#144) — a consistent read of a
   * GSI collection index — explained for the aggregate and its index.
   */
  const assemblyReadCause = (operation: string, diagnosis: Diagnosis, original: unknown) =>
    withCause(
      `Aggregate "${aggregateName}" ${operation}: ${explainDiagnosis(diagnosis, operation)} ` +
        "Drop `consistentRead` from the aggregate, or key it on the table's primary " +
        "partition key so assembly reads the base table.",
      original,
    )

  /** Compose the PK and query all items; a rejected read fails as `rejected` names it. */
  /**
   * A versioned root the model declares the version of reads 0 without one (#168, §3.5): a root
   * written before `versioned` was turned on. In place, on rows read.
   */
  const withReadVersion = (rows: ReadonlyArray<Record<string, unknown>>): void => {
    if (!versionDeclared) return
    for (const row of rows) {
      if (
        row.__edd_e__ === config.root.entityType &&
        row.sk === rootSortKey &&
        !hasOwnName(row, versionField!)
      ) {
        setOwn(row, versionField!, 0)
      }
    }
  }

  const readPartition = <E>(
    key: Record<string, unknown>,
    rejected: (diagnosis: Diagnosis, original: unknown) => E,
    rekeyRead?: RekeyRead,
  ) =>
    Effect.flatMap(readPartitionRaw(key, rejected, rekeyRead), (read) => {
      withReadVersion(read.allItems)
      // Packed edge attributes, read by their stored form (#147); offloaded ones resolved
      // eagerly, both kinds (#179, design §8.4).
      return Effect.as(loadAggregateItems(read.allItems, readPlans), read)
    })

  // A root row's partition key composites as a read takes them: decoded through their fields, as
  // assembly decodes the root row. `create` composes the key from the value it holds, so a key
  // composed again from a stored row (`list`, `rekey`) is composed from these, never from the
  // stored form: a transformation that isn't its own inverse on the other side (a value stored
  // divided by ten, an `Option` holding one) keys the stored form elsewhere. The list sort key's
  // composites are read the same way where `list` matches a value given after a gap (`gapMatch`).
  const decodeAsRead = (attrs: ReadonlyArray<string>) => {
    const fields: Record<string, Schema.Top> = {}
    for (const attr of attrs) {
      const field = ownValue(schemaFields, attr)
      if (field !== undefined) setOwn(fields, attr, field)
    }
    return Schema.decodeUnknownOption(
      substituteSchemaDeep(Schema.Struct(fields), {
        tolerantTransforms: true,
        decodeOnly: true,
        resolveRef,
        absentReads: true,
      }) as unknown as Schema.Codec<Record<string, unknown>>,
    )
  }
  const decodeRootKey = decodeAsRead(config.pk.composite)
  // A list sort key composite's value as a read takes it, one composite at a time (built when
  // first asked): `list` reads only the composites a key gives after a gap, so a row from an index
  // that doesn't project the others is still matched.
  const listCompositeReads = new Map<string, ReturnType<typeof decodeAsRead>>()
  const readListComposite = (row: Record<string, unknown>, attr: string): unknown => {
    const stored = ownValue(row, attr)
    if (stored == null) return undefined
    let read = listCompositeReads.get(attr)
    if (read === undefined) {
      read = decodeAsRead([attr])
      listCompositeReads.set(attr, read)
    }
    const given: Record<string, unknown> = {}
    setOwn(given, attr, stored)
    const value = read(given)
    return Option.isSome(value) ? ownValue(value.value, attr) : undefined
  }

  /**
   * Does a root row `list` read hold, for each composite named, the key text given? Its text is the
   * one `create` composed into its list sort key: its value as a read takes it, through the key
   * encoder and the key form. Only the composites named are read. A row without a readable value
   * for one (the index doesn't project it, or a read can't take what it holds) has no such text,
   * so it's neither kept nor dropped: the call is refused (`EDD-9168`).
   */
  const listGapMatch =
    (texts: ReadonlyArray<readonly [attr: string, text: string]>) =>
    (row: Record<string, unknown>): boolean => {
      const keyed: Record<string, unknown> = {}
      for (const [attr] of texts) {
        const value = readListComposite(row, attr)
        if (value == null) {
          // The stored value stays out of the error, which reaches logs.
          throw new KeyValueError({
            value: undefined,
            reason: `the list index row holds no readable value for "${attr}"`,
            message:
              `[EDD-9168] Aggregate "${aggregateName}" list: the list index row of a root item ` +
              `holds no readable value for "${attr}", a list sort key composite given after a ` +
              `gap, so it has no key text to match against. Project "${attr}" onto the list ` +
              "index, or give the key without the gap. Nothing was returned.",
          })
        }
        const encode = ownValue(keyAttrEncoders, attr)
        setOwn(keyed, attr, encode !== undefined ? encode(value) : value)
      }
      const composites = keyRecord(keyed)
      return texts.every(
        ([attr, text]) =>
          KeyComposer.keyValueText(
            config.schema,
            ownValue(composites, attr),
            config.schema.casing,
          ) === text,
      )
    }
  /**
   * `row` (a stored root row) with its partition key composites as a read takes them. A row whose
   * composites a read can't take is left as it is: its key composes as the stored form does, and its
   * read fails as assembly's does.
   */
  const rootKeyAsRead = (row: Record<string, unknown>): Record<string, unknown> => {
    const composites: Record<string, unknown> = {}
    for (const attr of config.pk.composite) {
      if (hasOwnName(row, attr)) setOwn(composites, attr, row[attr])
    }
    const read = decodeRootKey(composites)
    return Option.isSome(read) ? { ...row, ...read.value } : row
  }

  // A list key composite that is a date takes its key encoder on every list call's values (#305):
  // a write composes its key text from the date's encoded form (an epoch, under `storedAs`), so a
  // pin, a value after a gap, a prefix or a bound of the date composes that text too, on a plain
  // call and a planned one, in the partition key and the sort key. Up to 1.50.1 a plain call
  // composed the date's ISO text and found no root. The encoder refuses its own output, so a value
  // given in the stored form is kept as it is. No other transformation: a value whose encoding
  // takes its own output is given in its stored form (B22).
  const listDateKeyEncoders: AttrEncoders = {}
  for (const field of [
    ...(config.list?.pk.composite ?? []),
    ...(config.list?.sk.composite ?? []),
  ]) {
    const fieldSchema = ownValue(schemaFields, field)
    const encode = ownValue(keyAttrEncoders, field)
    if (
      fieldSchema !== undefined &&
      encode !== undefined &&
      dateAttrEncoder(fieldSchema, { mixedUnions: true, keyText: true }) !== undefined
    ) {
      setOwn(listDateKeyEncoders, field, encode)
    }
  }
  /** A list call's key in key form: its date values through their key encoders, then {@link keyRecord}. */
  const listKeyRecord = (filter: Record<string, unknown> | undefined): Record<string, unknown> => {
    const given = filter ?? {}
    const keyed = keyRecord(given)
    for (const field of Object.keys(listDateKeyEncoders)) {
      const entry = givenEntry(given, field)
      if (entry === undefined || entry.value == null) continue
      const encoded: Record<string, unknown> = {}
      setOwn(encoded, field, ownValue(listDateKeyEncoders, field)!(entry.value))
      setOwn(keyed, field, ownValue(keyRecord(encoded), field))
    }
    return keyed
  }

  /**
   * The plain list read's key and filter (1.50.1's), from the call's key and options: shared by
   * `list` and `explainList`. Fails as `list` fails before sending anything.
   */
  const plainListCall = (
    filter: Record<string, unknown> | undefined,
    options: ListCallOptions | undefined,
  ) =>
    Effect.gen(function* () {
      const listConfig = config.list!

      // Root-item FilterExpression — the same two forms `BoundQuery.filter()` takes, through
      // the same `Expr` compiler, so there is one filter vocabulary rather than a second dialect
      // here. Compiled below, with the key's values after a gap.
      const userFilter = yield* listFilterExpr(options?.filter, aggregateName, schema)

      // Attribute names that make up a resume key on the list index: the index
      // key plus the table key. A `LastEvaluatedKey` supplies them when there
      // is one; this is the fallback for the case a filtered request over-reads
      // on the LAST page, where the surplus still has to be re-read next time.
      const listKeyFields = Array.from(
        new Set([
          tablePrimary?.pk ?? config.pk.field,
          tablePrimary?.sk ?? "sk",
          listConfig.pk.field,
          listConfig.sk.field,
        ]),
      )

      // Compose PK from filter values matching PK composites. The filter is a
      // DOMAIN record, so it goes through the same key form the write side
      // used — otherwise `list` composes a key `create` never wrote and
      // silently returns nothing (#111).
      const listPkComposites = yield* composeOrFail("list", () =>
        keyCompositesOrThrow(
          aggregateName,
          AGGREGATE_KEY.listPartition,
          config.schema,
          listConfig.pk.composite,
          listKeyRecord(filter),
        ),
      )

      // Build SK prefix from contiguous filter values matching SK composites.
      // `keyValueText`, NOT `String(v)` — the write side encodes
      // numerics, so `String(5)` would look for `5` where `0000000000000005`
      // is stored, and escapes the key's text.
      const skValues: string[] = []
      const listSkFilter = listKeyRecord(filter)
      for (const attr of listConfig.sk.composite) {
        if (ownValue(listSkFilter, attr) !== undefined)
          skValues.push(
            KeyComposer.keyValueText(
              config.schema,
              ownValue(listSkFilter, attr),
              config.schema.casing,
            ),
          )
        else break // Stop at first gap (prefix matching)
      }
      const skComplete = skValues.length === listConfig.sk.composite.length
      // A value for a composite after the first one not given can't be in the key condition,
      // which holds only the leading values. It matches a row as it would there: where the key
      // text composed from it is the text composed from the row's value for that composite
      // (up to 1.42.1 it was dropped, and the list returned aggregates of every value there).
      // Where comparing the stored attribute is that test (a casing that doesn't fold text, or
      // a number, whose key text is a function of it), the value is compared in the root-item
      // filter with what a write of it stores (`rootStoredValue`). Otherwise DynamoDB can't
      // compare it: the root items read are matched on their key text (`gapMatch`), before
      // any is assembled, which reads the same capacity as a filter.
      const afterGap: Array<Expr> = []
      const gapTexts: Array<readonly [attr: string, text: string]> = []
      for (const attr of listConfig.sk.composite.slice(skValues.length)) {
        const keyForm = ownValue(listSkFilter, attr)
        if (keyForm === undefined) continue
        const value = rootStoredValue(attr, givenEntry(filter ?? {}, attr)?.value)
        if (
          value !== undefined &&
          (config.schema.casing === "preserve" || !KeyComposer.matchesTextPrefix(keyForm))
        ) {
          afterGap.push(parseSimpleShorthand({ [attr]: value.stored }))
        } else {
          gapTexts.push([
            attr,
            KeyComposer.keyValueText(config.schema, keyForm, config.schema.casing),
          ])
        }
      }
      const gapMatch = gapTexts.length === 0 ? undefined : listGapMatch(gapTexts)
      const filterBy = options?.filterBy
      const accept =
        gapMatch === undefined || filterBy === undefined
          ? (gapMatch ?? filterBy)
          : (row: Record<string, unknown>) => gapMatch(row) && filterBy(row)
      // A value no condition can compare (`NaN`) is refused as a filter's is, nothing sent.
      const gapProblem = afterGap.length === 0 ? undefined : emptyPartProblem(andExpr(...afterGap))
      if (gapProblem !== undefined) {
        return yield* new ValidationError({
          entityType: aggregateName,
          operation: "list",
          cause: `Aggregate "${aggregateName}" list key: ${gapProblem} Nothing was sent.`,
        })
      }
      const rootFilter = compileListFilter(
        afterGap,
        userFilter,
        rootStoredFormAt,
        storedBelowFields(schemaFields),
      )
      // `prefix: true` matches the last value given as a prefix of its key text, unless it's a
      // number, which has no text prefix and is matched whole (`matchesTextPrefix`, the rule
      // an entity's `.where()` `beginsWith` follows), or it sits after a gap, where every value
      // is matched whole.
      const lastGiven = listConfig.sk.composite[skValues.length - 1]
      const skPrefix =
        options?.prefix === true &&
        afterGap.length === 0 &&
        gapTexts.length === 0 &&
        lastGiven !== undefined &&
        KeyComposer.matchesTextPrefix(ownValue(listSkFilter, lastGiven))

      return {
        listKeyFields,
        listPkComposites,
        skValues,
        skComplete,
        skPrefix,
        rootFilter,
        accept,
        afterGap,
        gapTexts,
      }
    })

  // A Z-order list's range plans, kept across calls (#305), as an entity accessor keeps its own.
  const listZOrderPlans =
    config.list !== undefined &&
    KeyComposer.isZOrderHalf(config.list.sk) &&
    config.list.sk.zorderHalf.layout !== undefined
      ? WithinPlan.makeZOrderPlans(config.list.sk.zorderHalf.layout)
      : undefined

  /** What the planned path reads of the aggregate (#305): its key form, row reads and model. */
  const listPlanContext = (pkValue: string): ListPlan.ListPlanContext => ({
    aggregateName,
    schema: config.schema,
    list: config.list!,
    pkValue,
    keyInput: (field, value) => {
      const given: Record<string, unknown> = {}
      const encode = ownValue(listDateKeyEncoders, field)
      setOwn(given, field, encode !== undefined ? encode(value) : value)
      return ownValue(keyRecord(given), field)
    },
    rowKeyForm: (row, field) => {
      const value = readListComposite(row, field)
      if (value == null) return undefined
      const encode = ownValue(keyAttrEncoders, field)
      const keyed: Record<string, unknown> = {}
      setOwn(keyed, field, encode !== undefined ? encode(value) : value)
      return ownValue(keyRecord(keyed), field)
    },
    values: compositeValues(schema),
    instant: (field, value) => {
      const list = config.list
      if (list === undefined || !KeyComposer.isZOrderHalf(list.sk)) return undefined
      const dimension = list.sk.zorderHalf.layout?.dimensions.find((dim) => dim.field === field)
      if (dimension === undefined || value == null) return undefined
      const instant = storedInstant(dimension.storage, value)
      return instant instanceof Date
        ? Number.isFinite(instant.getTime())
          ? DateTime.makeUnsafe(instant)
          : undefined
        : DateTime.isDateTime(instant)
          ? instant
          : undefined
    },
    filterable: (field, storage) => {
      if (storage._tag === "ZonedIsoString") return false
      if (storage._tag === "Epoch" || storage._tag === "UtcIsoString") {
        // Filterable only where every row stores one form: the key's (#241 moved an optional
        // date's stored form, a group at a time, and kept its key text).
        const fieldSchema = ownValue(schemaFields, field)
        if (fieldSchema === undefined) return true
        const stored = storedDateEncodings(fieldSchema)
        const keyed = storedDateEncodings(fieldSchema, true)
        return (
          stored.length === 1 &&
          keyed.length === 1 &&
          JSON.stringify(stored[0]) === JSON.stringify(keyed[0])
        )
      }
      return ownValue(attrEncoders, field) === undefined
    },
    renameFilter: (expr) =>
      nameListFilter(expr, rootStoredFormAt, storedBelowFields(schemaFields)) ?? expr,
    zorderPlans: listZOrderPlans,
  })

  /**
   * The `Query` a call with `within` runs over the list index (#305 §7): its partition key composed
   * as the plain read composes it, the caller's filter named as the plain read names it, and the
   * plan. Fails with the `ValidationError` the call fails with, nothing sent.
   */
  const plannedListQuery = (
    filter: Record<string, unknown> | undefined,
    options: ListCallOptions | undefined,
    within: Readonly<Record<string, unknown>>,
    zorder: Query.ZOrderOptions | undefined,
  ) =>
    Effect.gen(function* () {
      const listConfig = config.list!
      const tableConfig: TableConfig = yield* config.table.Tag
      const keyFields = Array.from(
        new Set([
          tablePrimary?.pk ?? config.pk.field,
          tablePrimary?.sk ?? "sk",
          listConfig.pk.field,
          listConfig.sk.field,
        ]),
      )
      const cursorRefusal = ListPlan.plannedCursorRefusal(aggregateName, options?.cursor, keyFields)
      if (cursorRefusal !== undefined) return yield* cursorRefusal
      const userFilter = yield* listFilterExpr(options?.filter, aggregateName, schema)
      const listPkComposites = yield* composeOrFail("list", () =>
        keyCompositesOrThrow(
          aggregateName,
          AGGREGATE_KEY.listPartition,
          config.schema,
          listConfig.pk.composite,
          listKeyRecord(filter),
        ),
      )
      const pkValue = composeCollectionKey(config.schema, listConfig.name, listPkComposites)
      return yield* ListPlan.planListQuery(
        listPlanContext(pkValue),
        (field) => givenEntry(filter ?? {}, field)?.value,
        within,
        {
          tableName: tableConfig.name,
          keyFields,
          filter: nameListFilter(userFilter, rootStoredFormAt, storedBelowFields(schemaFields)),
          filterBy: options?.filterBy,
          limit: options?.limit,
          pageSize: options?.pageSize,
          reverse: options?.reverse === true,
          cursor: options?.cursor,
          maxSkips: options?.maxSkips as number | undefined,
          zorder,
          onRequest: options?.onRequest,
        },
      )
    })

  /** Each root row a list read returned, assembled from its partition, in order. */
  const assembleListRoots = (rootItems: ReadonlyArray<Record<string, unknown>>) =>
    Effect.gen(function* () {
      // Extract PK composite values from each root item and assemble
      const aggregates: Array<Schema.Schema.Type<TSchema>> = []
      for (const rootItem of rootItems) {
        const stored: Record<string, unknown> = {}
        for (const composite of config.pk.composite) {
          setOwn(stored, composite, ownValue(rootItem, composite))
        }
        // The key the root's values compose as a read takes them, as `create` composed it.
        const key = rootKeyAsRead(stored)
        const assembled = yield* Effect.gen(function* () {
          const { allItems } = yield* fetchPartition(key, "list")
          if (allItems.length === 0) return undefined

          const result = yield* assembleAggregate(
            assembly,
            rootNode,
            allItems,
            contextFields,
            key,
            aggregateName,
            systemAttrs,
          )
          return result as Schema.Schema.Type<TSchema>
        })
        if (assembled !== undefined) aggregates.push(assembled)
      }

      return aggregates
    })

  /** The collection partition key `record`'s values compose under `under`. */
  const collectionPkUnder = (
    under: DynamoSchemaModule.DynamoSchema,
    record: Record<string, unknown>,
  ): string =>
    composeCollectionKey(
      config.schema,
      config.collection.name,
      KeyComposer.extractKeyComposites(under, {}, config.pk.composite, keyRecord(record)),
    )

  /** {@link readPartition} without loading — `delete` needs only the keys. */
  const readPartitionRaw = <E>(
    key: Record<string, unknown>,
    rejected: (diagnosis: Diagnosis, original: unknown) => E,
    rekeyRead?: RekeyRead,
  ) =>
    Effect.gen(function* () {
      const client = yield* Capacity.client
      const tableConfig: TableConfig = yield* config.table.Tag
      const pkValue =
        rekeyRead?.partition ?? (yield* composeOrFail("key", () => collectionPkOf(key)))
      const read = (partition: string) =>
        queryAllItems(
          client,
          tableConfig.name,
          config.collection.index,
          config.pk.field,
          partition,
          consistentRead || rekeyRead?.consistent === true,
          rejected,
          rekeyRead?.stored,
        )
      const from = rekeyRead?.from
      const allItems =
        from === undefined
          ? yield* read(pkValue)
          : [...(yield* read(from)), ...(yield* read(pkValue))]
      return { client, tableConfig, pkValue, allItems }
    })

  const holdsCustom = holdsCustomDeclaration(schema.ast)
  const holdsUntypedValue = holdsUntyped(schema.ast)

  /**
   * Refuses a write whose rows hold, where no schema types a value, a part DynamoDB doesn't store
   * (`EDD-9161`): a `Date` is written as an empty map and reads back as `{}`. Only an aggregate whose
   * model holds such a position pays for the walk. Run before anything is marshalled: a part behind
   * a getter is marked here, and judged as the marshaller calls the getter.
   */
  const refuseLost = (
    groups: ReadonlyArray<TransactionGroup>,
    operation: string,
  ): Effect.Effect<void, ValidationError> => {
    if (!holdsUntypedValue) return Effect.void
    for (const group of groups) {
      for (const item of group.items) {
        for (const [attr, value] of Object.entries(item.attributes)) {
          const lost = lostIn(value)
          if (lost === undefined) continue
          return Effect.fail(
            new ValidationError({
              entityType: aggregateName,
              operation,
              cause: notReadBack(`Field "${attr}" of "${item.member}"`, lost, attr),
            }),
          )
        }
      }
    }
    return Effect.void
  }

  /**
   * Refuses the rows of a write that wouldn't read back: the rows it's about to write, through the read
   * path a `get` takes. Only two kinds of write pay for it: one of an aggregate holding a custom
   * declaration (`EDD-9126`), and one that stored a value as given, which no encoder of its field
   * takes (`asGiven`, `EDD-9127`). Every other write has nothing to do here.
   */
  const refuseNotReadBack = (
    groups: ReadonlyArray<{ readonly items: ReadonlyArray<Record<string, AttributeValue>> }>,
    key: Record<string, unknown>,
    operation: string,
    asGiven: ReadonlyArray<string>,
  ): Effect.Effect<void, ValidationError> =>
    !holdsCustom && asGiven.length === 0
      ? Effect.void
      : Effect.gen(function* () {
          const rows = groups.flatMap((group) =>
            group.items.map((item) => fromAttributeMap(item) as Record<string, unknown>),
          )
          yield* unpackAggregateItems(rows, dispatchByType, aggregateName)
          yield* assembleAggregate(
            assembly,
            rootNode,
            rows,
            contextFields,
            key,
            aggregateName,
            systemAttrs,
          ).pipe(
            Effect.mapError(
              (error) =>
                new ValidationError({
                  entityType: aggregateName,
                  operation,
                  cause:
                    asGiven.length > 0
                      ? notStoredForm(asGiven, (error as ValidationError).cause ?? error)
                      : notReadBack("The aggregate", (error as ValidationError).cause ?? error),
                }),
            ),
          )
        })

  /**
   * `[EDD-9128]`, by value: each key composite whose numeric kinds can't be read at load
   * (`Schema.Unknown`, `Schema.Any`, a declaration, or a transformation from one), with what composes
   * it and the test of a stored value that reads back otherwise (`readsBackOtherwise`), per node
   * whose key composes it. A composite that's a path into a value (`nested.n`) is followed to the
   * field it names (`fieldAtPath`). A declared one is refused at load. Empty for an aggregate with
   * none, which pays nothing more on a write.
   */
  const otherKindKeys = (() => {
    type Check = {
      readonly path: string
      readonly into: string
      /** The value the refusal names and what it reads back as, `undefined` when it reads back. */
      readonly judge: (item: DecomposedItem) => { held: unknown; readsAs: string } | undefined
    }
    // A composite judged by the value at its path alone.
    const leafJudge =
      (path: string, readsOther: (value: unknown) => string | undefined) =>
      (item: DecomposedItem) => {
        const held = readCompositePath(item.attributes, path)
        const readsAs = held == null ? undefined : readsOther(held)
        return readsAs === undefined ? undefined : { held, readsAs }
      }
    // A dotted composite of `node`'s sort key (`nested.n`), judged through the field holding it:
    // the text `node` composes for it from the element written against the text composed again
    // from the row as a read takes it, its field decoded as assembly decodes it and its key read
    // off the result as `decompose` reads it. A transformation of what holds the value (a struct
    // decoded to another) is a read's too, so the value at the path alone isn't what a key read
    // back is composed from.
    const throughFieldJudge = (
      node: ResolvedNode,
      fields: Record<string, Schema.Top>,
      path: string,
    ) => {
      const top = path.slice(0, path.indexOf("."))
      const decode = Schema.decodeUnknownOption(
        substituteSchemaDeep(Schema.Struct({ [top]: fields[top]! }), {
          tolerantTransforms: true,
          decodeOnly: true,
          resolveRef,
          absentReads: true,
        }) as unknown as Schema.Codec<any>,
      )
      const keyEncoder = node.keyAttrEncoders?.[top]
      // The value at the path of a top-level value decoded, as `decompose` reads a key off it.
      const leafOf = (value: unknown): Option.Option<unknown> =>
        Option.map(decode({ [top]: value }), (decoded) => {
          const held = (decoded as Record<string, unknown>)[top]
          return readCompositePath(
            { [top]: keyEncoder === undefined ? held : keyEncoder(held) },
            path,
          )
        })
      return (item: DecomposedItem) => {
        const stored = item.attributes[top]
        if (stored == null) return undefined
        // Only a `many` element has a sort key `node` composes from it.
        const written = item.skTextFor?.(node, path)
        if (written === undefined) return undefined
        let returned: unknown
        try {
          returned = asRead(stored)
        } catch {
          // A value the marshaller refuses is the write's own marshalling's to report.
          return undefined
        }
        const read = Option.filter(leafOf(returned), (leaf) => leaf != null)
        if (
          Option.isSome(read) &&
          isScalarComposite(read.value) &&
          KeyComposer.keyValueText(config.schema, read.value, config.schema.casing) === written
        ) {
          return undefined
        }
        const was = Option.getOrUndefined(leafOf(stored))
        return {
          held: was ?? readCompositePath(item.attributes, path),
          readsAs: readBackAs(read, was),
        }
      }
    }
    // The text the root's key composes from a composite's value, written and read back alike: the
    // key form takes a value read back as its field reads it.
    const rootKeyText = (path: string) => (value: unknown) => {
      try {
        return KeyComposer.compositeText(config.schema, compositeKeyForm(path, value))
      } catch {
        return undefined
      }
    }
    const checksOf = (
      fields: Record<string, Schema.Top> | undefined,
      into: string,
      composites: ReadonlyArray<string>,
      root = false,
    ): ReadonlyArray<Check> =>
      composites.flatMap((path) => {
        const fieldSchema = fieldAtPath(fields, path)
        const text = rootKeyText(path)
        const readsOther =
          fieldSchema === undefined
            ? undefined
            : readsBackOtherwise(fieldSchema, {
                asRead,
                texts: root ? [{ written: text, read: text }] : [],
              })
        return readsOther === undefined ? [] : [{ path, into, judge: leafJudge(path, readsOther) }]
      })
    // An edge's sort key: a dotted composite is judged through the field holding it when that field's
    // read-back can't be guaranteed at load, and any other composite by its value.
    const edgeChecksOf = (node: ResolvedNode, composites: ReadonlyArray<string>) => {
      const into = `edge "${node.fieldName}"'s sort key`
      const fields = node.ownFields
      return composites.flatMap((path): ReadonlyArray<Check> => {
        const top = ownValue(fields, path.slice(0, path.indexOf(".")))
        const leaf = fieldAtPath(fields, path)
        return fields !== undefined &&
          top !== undefined &&
          path.includes(".") &&
          (readBackUnsure(top) || (leaf !== undefined && readBackUnsure(leaf)))
          ? [{ path, into, judge: throughFieldJudge(node, fields, path) }]
          : checksOf(fields, into, [path])
      })
    }
    // Each node's own checks: a row is judged by every node assembly hands it to (`assemblyWalk`).
    const byNode = new Map<ResolvedNode, ReadonlyArray<Check>>()
    const add = (node: ResolvedNode, checks: ReadonlyArray<Check>) => {
      if (checks.length > 0) byNode.set(node, checks)
    }
    add(rootNode, [
      ...checksOf(schemaFields, "its partition key", config.pk.composite, true),
      ...checksOf(
        schemaFields,
        "its collection sort key",
        config.collection.sk?.composite ?? [],
        true,
      ),
      ...(config.list === undefined
        ? []
        : [
            ...checksOf(schemaFields, "its list partition key", config.list.pk.composite, true),
            ...checksOf(schemaFields, "its list sort key", config.list.sk.composite, true),
          ]),
    ])
    const walk = (node: ResolvedNode): void => {
      if (node.cardinality === "many" && node.skComposite !== undefined) {
        add(node, edgeChecksOf(node, node.skComposite))
      }
      for (const child of node.children) walk(child)
    }
    walk(rootNode)
    return byNode
  })()

  /** Each key attribute the library writes on a row, by what it holds (`EDD-9159` names it). */
  const keyWhat: ReadonlyMap<string, string> = new Map(rowKeysOn("root", config))
  const whatIs = (name: string) =>
    keyWhat.get(name) ?? "a context attribute the aggregate copies onto its rows"

  // A read's decode of one name of a member's value, through the field's schema (`Struct({ name:
  // field })`, as assembly substitutes it), and of a whole value: one each, built on first use.
  const nameReads = new Map<Schema.Top, Map<string, ReturnType<typeof readsAs>>>()
  const nameRead = (name: string, field: Schema.Top) => {
    const byName = nameReads.get(field) ?? new Map<string, ReturnType<typeof readsAs>>()
    nameReads.set(field, byName)
    let read = byName.get(name)
    if (read === undefined) {
      read = readsAs(Schema.Struct({ [name]: field }) as unknown as Schema.Top, resolveRef)
      byName.set(name, read)
    }
    return read
  }
  const wholeReads = new Map<Schema.Top, ReturnType<typeof readsAs>>()
  const wholeRead = (schema: Schema.Top) => {
    let read = wholeReads.get(schema)
    if (read === undefined) {
      read = readsAs(schema, resolveRef)
      wholeReads.set(schema, read)
    }
    return read
  }
  /** `holder`'s own `name`, `undefined` when it holds none. */
  const ownAt = (holder: unknown, name: string): unknown =>
    holder !== null && typeof holder === "object" && Object.hasOwn(holder, name)
      ? (holder as Record<string, unknown>)[name]
      : undefined

  /**
   * What a read of `node`'s row returns at `name` (#241): `value` is the row as a read hands its
   * value over (`rowValueAsRead`), decoded as assembly decodes it: by the field's schema where the
   * member's places the name (`placedFields`), as it is where the member keeps what it's given, and
   * otherwise by the whole value's schema. `undefined` where none of these reads it.
   */
  const readAt = (
    node: ResolvedNode,
    value: Record<string, unknown>,
    name: string,
  ): ReadAt | undefined => {
    const placed = node.placed
    if (placed === "any") return { read: ownAt(value, name) }
    if (placed !== undefined) {
      if (!Object.hasOwn(placed, name)) return undefined
      const read = nameRead(
        name,
        placed[name]!,
      )(Object.hasOwn(value, name) ? { [name]: value[name] } : {})
      return "fails" in read ? read : { read: ownAt(read.ok, name) }
    }
    if (node.valueReadSchema === undefined) return undefined
    const read = wholeRead(node.valueReadSchema)(value)
    return "fails" in read ? read : { read: ownAt(read.ok, name) }
  }

  /**
   * Whether a read of `node`'s value can only be made whole (#241): the root, or a sub-aggregate with
   * edges of its own, whose schema can't place each name of its row (a union, `Schema.suspend`).
   * Assembly reads such a value from its row and its edges' rows together, as a `get` does
   * ({@link nodeReadOf}).
   */
  const readWhole = (node: ResolvedNode): boolean =>
    node.placed === undefined && (node === rootNode || node.children.length > 0)

  /**
   * What a `get` reads of `node`'s value from `rows`, as assembly reads it (#241): the root's value
   * is the whole aggregate's, read as `get` reads it; a sub-aggregate's is its row and its edges'
   * rows put together ({@link assembleNode}) and decoded by the field holding it.
   */
  const nodeReadOf = (
    node: ResolvedNode,
    rows: Array<Record<string, unknown>>,
  ): Effect.Effect<ReadAt> =>
    Effect.map(
      Effect.exit(
        node === rootNode
          ? assembleAggregate(
              assembly,
              rootNode,
              rows,
              contextFields,
              {},
              aggregateName,
              systemAttrs,
            )
          : Effect.flatMap(
              assembleNode(
                node,
                assemblyWalk(rootNode, rows, (each, row) =>
                  takesRow(each, row.__edd_e__, (attr) => row[attr]),
                ),
                {},
                aggregateName,
                systemAttrs,
              ),
              (raw) =>
                Effect.succeed(
                  nameRead(
                    node.fieldName!,
                    node.fieldSchema!,
                  )(raw === undefined ? {} : { [node.fieldName!]: raw }),
                ),
            ),
      ),
      (exit): ReadAt => {
        if (Exit.isFailure(exit)) return { fails: issueText(Cause.squash(exit.cause)) }
        const read = exit.value as unknown
        if (node === rootNode) return { read }
        const named = read as { readonly ok: unknown } | { readonly fails: string }
        return "fails" in named ? named : { read: ownAt(named.ok, node.fieldName!) }
      },
    )

  /**
   * The names `create` judges on `item`'s row: each the library writes there (`written`: its key
   * attributes, and on a row beneath the root each context attribute) where a read of the member
   * reads it ({@link readAt}). One the caller's input gives a value at the top of the row's value
   * (`item.input`, read with `given`, so a function is none) is judged against that value. One it
   * gives none, where the member's schema places the name, is judged only by whether the read
   * succeeds: what the library writes there is the member's value of it, and a row whose read fails
   * reads back as nothing (1.40.0 stored it). A context name the member declares with the root's
   * own schema reads as the root's does, so it's left out. A discriminator is the library's to fill.
   */
  const judgedNames = (
    item: DecomposedItem,
    written: ReadonlyArray<string>,
  ): ReadonlyArray<{ readonly name: string; readonly given: boolean }> => {
    const { node, input } = item
    if (input === null || typeof input !== "object") return []
    type Judged = { readonly name: string; readonly given: boolean }
    const whole = readWhole(node)
    return [...new Set(written)].flatMap((name): ReadonlyArray<Judged> => {
      if (node.discriminator !== undefined && Object.hasOwn(node.discriminator, name)) return []
      const placed = node.placed
      if (given(input, name) !== undefined) {
        if (placed === "any") return [{ name, given: true }]
        if (placed !== undefined) return Object.hasOwn(placed, name) ? [{ name, given: true }] : []
        return (node.valueReadSchema !== undefined || whole) &&
          ownAt(item.value, name) !== undefined
          ? [{ name, given: true }]
          : []
      }
      // A sub-aggregate its schema can't place reads every name it's given none of as a whole.
      if (whole) return node === rootNode ? [] : [{ name, given: false }]
      if (placed === undefined || placed === "any" || !Object.hasOwn(placed, name)) return []
      const rootField = schemaFields?.[name]
      if (
        rootField !== undefined &&
        unwrapOptionalField(placed[name]!) === unwrapOptionalField(rootField)
      ) {
        return []
      }
      return [{ name, given: false }]
    })
  }

  /**
   * `[EDD-9159]`, on `create` only (#241): a value the caller gives where the library writes its
   * own, which a `get` right after wouldn't return. Each row as the write builds it (`built`, in the
   * order of `groups`) is read as a `get` reads it: unmarshalled, its packed attributes unpacked,
   * taken as its member's value (`rowValueAsRead`) and decoded by the member's schema
   * ({@link readAt}). The value read is compared with the value given, decoded (`item.value`), in
   * domain terms ({@link sameValue}): equal, the row is written as on 1.40.0; different, or a read
   * that fails there, and the `create` is refused, nothing sent, the message showing both. A `many`
   * edge with a custom `decompose` or `assemble` is read whole, through it: refused where its read
   * with the library's values differs from its read with the values its rows held. Nothing is read
   * for a `create` giving no such value.
   */
  const refuseGivenOverRows = (
    groups: ReadonlyArray<TransactionGroup>,
    built: ReadonlyArray<BuiltGroup>,
  ): Effect.Effect<void, AggregateDecompositionError | ValidationError> => {
    type At = { readonly g: number; readonly i: number; readonly item: DecomposedItem }
    const judged: Array<
      At & { readonly names: ReadonlyArray<{ readonly name: string; readonly given: boolean }> }
    > = []
    const custom = new Map<ResolvedNode, Array<At & { readonly written: ReadonlyArray<string> }>>()
    groups.forEach((group, g) => {
      group.items.forEach((item, i) => {
        const written = [
          ...built[g]!.written[i]!,
          ...(item.node.cardinality === "root" ? [] : contextFields),
        ]
        if (item.node.decompose !== undefined || item.node.assemble !== undefined) {
          const rows = custom.get(item.node) ?? []
          rows.push({ g, i, item, written })
          custom.set(item.node, rows)
          return
        }
        const names = judgedNames(item, written)
        if (names.length > 0) judged.push({ g, i, item, names })
      })
    })
    const customOwn = [...custom.values()].some((rows) =>
      rows.some(({ item, written }) => written.some((name) => Object.hasOwn(item.own, name))),
    )
    if (judged.length === 0 && !customOwn && (custom.size === 0 || contextFields.length === 0)) {
      return Effect.void
    }
    return Effect.gen(function* () {
      // Every row built, as a read hands it over: unmarshalled, its packed attributes unpacked.
      const rows = built.map((group) =>
        group.items.map((item) => fromAttributeMap(item) as Record<string, unknown>),
      )
      yield* unpackAggregateItems(rows.flat(), dispatchByType, aggregateName)
      const all = rows.flat()
      const wholeReads = new Map<ResolvedNode, ReadAt>()
      for (const { g, i, item, names } of judged) {
        const row = rows[g]![i]!
        const value = rowValueAsRead(item.node, row, systemAttrs)
        let whole: ReadAt | undefined
        if (readWhole(item.node)) {
          whole = wholeReads.get(item.node)
          if (whole === undefined) {
            whole = yield* nodeReadOf(item.node, all)
            wholeReads.set(item.node, whole)
          }
        }
        for (const { name, given: isGiven } of names) {
          const read: ReadAt | undefined =
            whole === undefined
              ? readAt(item.node, value, name)
              : "fails" in whole
                ? whole
                : { read: ownAt(whole.read, name) }
          if (read === undefined) continue
          if (!isGiven) {
            if ("read" in read) continue
            if (whole !== undefined) {
              // Read whole, the failure is the library's value's only if the read without it holds.
              const { [name]: _, ...bare } = row
              const without = yield* nodeReadOf(
                item.node,
                all.map((each) => (each === row ? bare : each)),
              )
              if ("fails" in without) continue
            }
            return yield* new AggregateDecompositionError({
              aggregate: aggregateName,
              member: item.member,
              reason: unreadOverRowReason(item.member, name, whatIs(name), read.fails),
            })
          }
          if ("read" in read && sameValue(ownAt(item.value, name), read.read)) continue
          return yield* new AggregateDecompositionError({
            aggregate: aggregateName,
            member: item.member,
            reason: givenOverRowReason(
              item.member,
              name,
              given(item.input as object, name),
              whatIs(name),
              read,
            ),
          })
        }
      }
      for (const [node, entries] of custom) {
        if (node.fieldName === null || node.fieldSchema === undefined) continue
        const field = node.fieldName
        // The rows as the custom `decompose` returned them: each value the library wrote over one
        // of theirs put back, as a read would hand it over.
        const overwritten: Array<{ item: DecomposedItem; name: string; own: unknown }> = []
        const actual = entries.map(({ g, i }) => rows[g]![i]!)
        const asReturned = entries.map(({ g, i, item, written }) => {
          const row = { ...rows[g]![i]! }
          for (const name of new Set(written)) {
            if (!Object.hasOwn(item.own, name)) continue
            let own: unknown
            try {
              own = asRead(item.own[name])
            } catch {
              continue
            }
            if (sameValue(own, row[name])) continue
            overwritten.push({ item, name, own })
            row[name] = own
          }
          return row
        })
        const readOf = (edgeRows: Array<Record<string, unknown>>) =>
          Effect.map(
            Effect.exit(
              assembleNode(node, new Map([[node, edgeRows]]), {}, aggregateName, systemAttrs),
            ),
            (exit): ReadAt => {
              if (Exit.isFailure(exit)) return { fails: issueText(Cause.squash(exit.cause)) }
              const read = nameRead(
                field,
                node.fieldSchema!,
              )(exit.value === undefined ? {} : { [field]: exit.value })
              return "fails" in read ? read : { read: ownAt(read.ok, field) }
            },
          )
        if (overwritten.length === 0) {
          // Nothing given where the library writes: its rows read back unless a read of them fails
          // over what it writes there (a context copy the elements declare in another form).
          if (contextFields.length === 0) continue
          const read = yield* readOf(actual)
          if ("read" in read) continue
          const { item } = entries[0]!
          return yield* new AggregateDecompositionError({
            aggregate: aggregateName,
            member: item.member,
            reason: customUnreadReason(item.member, contextFields, read.fails),
          })
        }
        const was = yield* readOf(asReturned)
        if ("fails" in was) continue
        const now = yield* readOf(actual)
        if ("read" in now && sameValue(was.read, now.read)) continue
        const { item, name, own } = overwritten[0]!
        return yield* new AggregateDecompositionError({
          aggregate: aggregateName,
          member: item.member,
          reason: customOverRowReason(item.member, name, own, whatIs(name), was.read, now),
        })
      }
    })
  }

  /**
   * Refuses a write storing, for a key composite whose numeric kinds can't be read at load, a value
   * that reads back otherwise: a stored row would compose other key text (`EDD-9128`). `groups` is
   * the whole decomposition of the value stored, rows a diff leaves alone included: a read of the
   * aggregate takes them all. A row is judged by the checks of each node a read hands it to
   * (`assemblyWalk`), its composites read off its stored attributes, a path into a value followed.
   */
  const refuseOtherKindKeys = (
    groups: ReadonlyArray<TransactionGroup>,
    operation: string,
  ): Effect.Effect<void, ValidationError> => {
    if (otherKindKeys.size === 0) return Effect.void
    const reached = assemblyWalk(
      rootNode,
      groups.flatMap((group) => group.items),
      // An attribute as a read has it: a discriminator is matched against what's read back.
      (node, item) =>
        takesRow(node, item.entityType, (attr) => {
          try {
            return asRead(ownValue(item.attributes, attr))
          } catch {
            return undefined
          }
        }),
    )
    for (const [node, taken] of reached) {
      const checks = otherKindKeys.get(node)
      if (checks === undefined) continue
      for (const item of taken) {
        for (const { path, into, judge } of checks) {
          const refused = judge(item)
          if (refused === undefined) continue
          return Effect.fail(
            new ValidationError({
              entityType: aggregateName,
              operation,
              cause: readBackRefusal(
                `Field "${path}" of "${item.member}" is composed into ${into}`,
                refused.held,
                refused.readsAs,
              ),
            }),
          )
        }
      }
    }
    return Effect.void
  }

  /** Shared: compose PK and query all items, a rejected read a `ValidationError`. */
  const fetchPartition = (key: Record<string, unknown>, operation: string, rekeyRead?: RekeyRead) =>
    readPartition(
      key,
      (diagnosis, original) =>
        new ValidationError({
          entityType: aggregateName,
          operation: `${operation}.consistentRead`,
          cause: assemblyReadCause(operation, diagnosis, original),
        }),
      rekeyRead,
    )

  const derivedSchemas = deriveAggregateSchemas(
    schema,
    config.edges,
    config.pk.composite,
    config.timestamps,
    versionField === undefined ? [] : [versionField],
  )

  /** A stored row's position: its partition and sort key. */
  const positionOf = (pk: string, sk: string): string => Rekey.identity(pk, sk)
  type Position = { readonly pk: string; readonly sk: string }

  /**
   * Attributes holding index keys the aggregate composes: the collection SK mirror, the list
   * keys. Never a table key attribute, which `make` refuses (`EDD-9112`).
   */
  const indexFields = [
    ...(config.collection.index !== undefined && config.collection.sk !== undefined
      ? [config.collection.sk.field]
      : []),
    ...(config.list === undefined ? [] : [config.list.pk.field, config.list.sk.field]),
  ]

  /**
   * Index key attributes of `composed` whose value the row stored as `stored` doesn't hold: text
   * compared as text, a Z-order list's binary key by its bytes (#305 §10.2), a value of the other
   * type stale.
   */
  const staleIndexFields = (
    composed: Record<string, AttributeValue>,
    stored: Record<string, unknown>,
  ): ReadonlyArray<string> =>
    indexFields.filter((field) => {
      const value = composed[field] as { S?: string; B?: Uint8Array } | undefined
      if (value?.S !== undefined) return value.S !== ownValue(stored, field)
      if (value?.B !== undefined) {
        const held = ownValue(stored, field)
        return !(held instanceof Uint8Array && compareBytes(value.B, held) === 0)
      }
      return false
    })

  /**
   * Where a row may be under the partition's old text: at the sort key the other setting composes,
   * at the one the other composition of an `entity:` edge's sort key composes (`skElse`, #241), or
   * the current one, where 1.37.0 and 1.38.0 wrote it (its partition key unescaped, its sort key
   * escaped). Under a partition whose text didn't change, the current sort key is where the row
   * belongs.
   */
  const oldPosition = (
    pk: string,
    pkNow: string,
    skOther: string,
    skElse: string | undefined,
    sk: string,
    storedAt: ReadonlyMap<string, Record<string, unknown>>,
    otherKind: (pk: string) => string | undefined,
  ): { readonly pk: string; readonly sk: string } => {
    if (storedAt.has(positionOf(pk, skOther))) return { pk, sk: skOther }
    if (skElse !== undefined && skElse !== sk && storedAt.has(positionOf(pk, skElse))) {
      return { pk, sk: skElse }
    }
    if (storedAt.has(positionOf(pk, sk))) return { pk, sk: pk === pkNow ? skOther : sk }
    // A sort key holding a numeric composite's other kind's text. Looked for only for a row at
    // neither key: one at its current key under the other kind's text too would have been read
    // back as a second element composing that key, which the decomposition refuses.
    return { pk, sk: otherKind(pk) ?? skOther }
  }

  // ---------------------------------------------------------------------------
  // Which rows of its partition are the aggregate's (DESIGN.md §7 "Which rows in its partition
  // are an aggregate's")
  // ---------------------------------------------------------------------------

  /** Every entity type a node of the aggregate's rows carries. */
  const nodeTypes: ReadonlyArray<string> = (() => {
    const types = new Set<string>()
    const walk = (node: ResolvedNode): void => {
      types.add(node.entityType)
      for (const child of node.children) walk(child)
    }
    walk(rootNode)
    return [...types]
  })()

  /** The fixed text every partition key the aggregate composes begins with. */
  const partitionHead = composeCollectionKey(config.schema, config.collection.name, [])

  /**
   * `ownsRows`: every row of the aggregate's types in its partition is its own, so `update` deletes
   * the rows of them it reads beyond the ones its value keys, and `rekey` reports them.
   */
  const ownsRows = config.ownsRows === true
  /** The aggregate's entity types: `delete` deletes only the rows of these, option or not. */
  const ownedTypes: ReadonlySet<string> = new Set(nodeTypes)

  /**
   * Each node a row can be handed to, as `assembleNode` hands rows: its entity type and its static
   * discriminator (an enclosing sub-aggregate's merged in at resolve time). With the transaction
   * group its rows are written in, the discriminator values its sort key holds, and those values as
   * declared (`keyEntries`, which `EDD-9162` judges).
   */
  const nodeSlots: ReadonlyArray<{
    readonly node: ResolvedNode
    readonly group: string
    readonly keyDiscriminators: DiscriminatorValues
    readonly keyEntries: ReadonlyArray<readonly [string, unknown]>
  }> = (() => {
    const slots: Array<{
      readonly node: ResolvedNode
      readonly group: string
      readonly keyDiscriminators: DiscriminatorValues
      readonly keyEntries: ReadonlyArray<readonly [string, unknown]>
    }> = [
      {
        node: rootNode,
        group: "root",
        keyDiscriminators: { current: [], other: () => [] },
        keyEntries: [],
      },
    ]
    const visit = (
      node: ResolvedNode,
      parentGroup: string,
      parent: DiscriminatorValues,
      parentEntries: ReadonlyArray<readonly [string, unknown]>,
    ): void => {
      if (node.cardinality === "one" && node.children.length > 0) {
        const ownName = node.fieldName ?? node.entityType
        const group = parentGroup === "root" ? ownName : `${parentGroup}.${ownName}`
        const own = ownDiscriminatorValues(node, config.schema)
        const values: DiscriminatorValues = {
          current: [...parent.current, ...own.current],
          other: () => [...parent.other(), ...own.other()],
        }
        const keyEntries = [...parentEntries, ...ownDiscriminatorEntries(node)]
        slots.push({ node, group, keyDiscriminators: values, keyEntries })
        for (const child of node.children) visit(child, group, values, keyEntries)
        return
      }
      if (node.cardinality === "one") {
        const own = ownDiscriminatorValues(node, config.schema)
        slots.push({
          node,
          group: parentGroup,
          keyDiscriminators: {
            current: [...parent.current, ...own.current],
            other: () => [...parent.other(), ...own.other()],
          },
          keyEntries: [...parentEntries, ...ownDiscriminatorEntries(node)],
        })
        return
      }
      slots.push({ node, group: parentGroup, keyDiscriminators: parent, keyEntries: parentEntries })
    }
    for (const child of rootNode.children) {
      visit(child, "root", { current: [], other: () => [] }, [])
    }
    return slots
  })()

  /** The static discriminator values each node's sort key composes (`EDD-9162` judges them). */
  const keyEntriesOf = new Map(nodeSlots.map(({ node, keyEntries }) => [node, keyEntries]))

  /**
   * The keys a write composes its own values into (#242, `EDD-9162`), as an entity's write does: where
   * the partition key (`create`'s), `buildDynamoItems` or a row's sort key composes a key from an
   * object composing `[object Object]`, which every such object composes alike, the write is refused
   * there. Aggregates written with different values would share one partition, or one list or
   * collection key, or a row would be keyed by a text no read finds again. A key the write doesn't
   * compose refuses nothing: a list key missing a value. A `many` element's sort key already refuses
   * every object (`manyEdgeSkComposites`).
   *
   * `read`, on an `update`, is the aggregate as read: a root composite equal to the one the root read
   * holds is the key that row is stored under, composed again, as an entity update's own key record
   * is, so an aggregate an earlier release wrote can still be updated. A `get`, `list` or `delete`
   * composes the text as it always did.
   */
  const ownKeys = (read?: {
    readonly rootValue: Record<string, unknown>
    readonly rootKey: Record<string, unknown> | undefined
  }): OwnKeys => {
    // A record whose key form fails has no key to keep.
    const formOf = (record: Record<string, unknown> | undefined) => {
      if (record === undefined) return undefined
      try {
        return keyRecord(record)
      } catch {
        return undefined
      }
    }
    return {
      schema: {
        ...config.schema,
        objectKeys: (site) => {
          if (site.key instanceof DiscriminatorKey) {
            return `Discriminator "${site.attr}" of "${site.key.member}" is composed into its sort key`
          }
          if (read !== undefined && site.attr !== undefined) {
            const asRead = formOf(
              site.key === AGGREGATE_KEY.listPartition || site.key === AGGREGATE_KEY.listSort
                ? read.rootKey
                : read.rootValue,
            )
            if (asRead !== undefined && deepEqual(asRead[site.attr], site.value)) return undefined
          }
          return `Field "${site.attr}" of "${rootNode.entityType}" is composed into ${
            (site.key as AggregateKey).into
          }`
        },
      },
      discriminators: (node) => keyEntriesOf.get(node) ?? [],
    }
  }

  /** The nodes `item` is handed to by its entity type and static discriminator. */
  const slotsOf = (item: Record<string, unknown>) =>
    nodeSlots.filter(
      ({ node }) =>
        item.__edd_e__ === node.entityType &&
        Object.entries(node.discriminator ?? {}).every(
          ([attr, value]) =>
            typeof value === "function" || (Object.hasOwn(item, attr) && item[attr] === value),
        ),
    )

  /**
   * `update`'s cleanup with `ownsRows` (DESIGN.md §7 "Which rows in its partition are an
   * aggregate's"): the rows read of each changed node, keyed where the new value writes nothing and
   * the update's groups delete nothing (`written`, `deleted`). A node changed when the update writes
   * its group (`writtenGroups`) and its items of the old value and of the new one differ by the
   * comparison that decides that ({@link sameItems}: types and attributes in order, not keys). A row
   * is a node's as assembly hands it ({@link slotsOf}); one handed to two nodes is left. Each row
   * once.
   */
  const ownedRowsLeft = (
    allItems: ReadonlyArray<Record<string, unknown>>,
    pkValue: string,
    oldGroups: ReadonlyArray<TransactionGroup>,
    newGroups: ReadonlyArray<TransactionGroup>,
    writtenGroups: ReadonlySet<string>,
    written: ReadonlySet<string>,
    deleted: ReadonlyArray<string>,
  ): ReadonlyArray<OwnedRow> => {
    const inWrittenGroup = new Set<ResolvedNode>()
    const byNode = (groups: ReadonlyArray<TransactionGroup>) => {
      const items = new Map<ResolvedNode, Array<DecomposedItem>>()
      for (const group of groups) {
        for (const item of group.items) {
          if (writtenGroups.has(group.name)) inWrittenGroup.add(item.node)
          const list = items.get(item.node) ?? []
          list.push(item)
          items.set(item.node, list)
        }
      }
      return items
    }
    const before = byNode(oldGroups)
    const after = byNode(newGroups)
    const changed = new Set(
      nodeSlots
        .map(({ node }) => node)
        .filter(
          (node) =>
            inWrittenGroup.has(node) && !sameItems(before.get(node) ?? [], after.get(node) ?? []),
        ),
    )
    if (changed.size === 0) return []
    const taken = new Set(deleted)
    const left: Array<OwnedRow> = []
    for (const item of allItems) {
      const sk = String(item.sk)
      if (item[config.pk.field] !== pkValue || written.has(sk) || taken.has(sk)) continue
      const slots = slotsOf(item)
      if (slots.length !== 1 || !changed.has(slots[0]!.node)) continue
      taken.add(sk)
      left.push({ pk: pkValue, sk, entityType: String(item.__edd_e__) })
    }
    return left
  }

  /**
   * The attributes the aggregate writes on its rows, for another aggregate declaring `ownsRows` to
   * check at bind (DESIGN.md §7 "Which rows in its partition are an aggregate's"), as each row holds
   * them after the last write of each: its partition key, `sk` and the collection index's sort key
   * on every row, its list keys on its root row, its timestamps, written last, and its rows' own
   * attributes (their fields, discriminators and context, or what a custom `decompose` returns):
   * any name holding any text, but the ones the library writes after them.
   */
  const attributeWriters: ReadonlyArray<AttributeWriter> = (() => {
    const table = config.table.Tag
    const labelled = (type: string): RowType => ({
      type,
      label: composeKey(config.schema, type, []),
    })
    const all = nodeTypes.map(labelled)
    const root = labelled(config.root.entityType)
    const mirror =
      config.collection.index !== undefined && config.collection.sk !== undefined
        ? config.collection.sk.field
        : undefined
    const writers: Array<AttributeWriter> = [
      {
        field: config.pk.field,
        head: partitionHead,
        exact: config.pk.composite.length === 0,
        types: all,
        table,
        channel: "its partition key",
      },
      ...all.map((type) => ({
        field: "sk",
        head: type.label,
        types: [type],
        table,
        channel: "its sort key",
      })),
    ]
    if (mirror !== undefined) {
      writers.push({
        field: mirror,
        head: partitionHead,
        types: [root],
        table,
        channel: "its collection index's sort key",
      })
      for (const type of all) {
        writers.push({
          field: mirror,
          head: type.label,
          types: [type],
          table,
          channel: "its collection index's sort key",
        })
      }
    }
    if (config.list !== undefined) {
      const head = composeCollectionKey(config.schema, config.list.name, [])
      for (const field of [config.list.pk.field, config.list.sk.field]) {
        writers.push({ field, head, types: [root], table, channel: "its list index's keys" })
      }
    }
    // Its timestamps, written after everything else: one named as a key replaces it.
    for (const name of systemAttrs) {
      writers.push({ field: name, head: undefined, types: all, table, channel: `its "${name}"` })
    }
    // Its rows' own attributes. Whatever a schema declares, these are any name holding any text, but
    // the ones the library writes after them.
    const library = [config.pk.field, "sk", "__edd_e__", ...(mirror === undefined ? [] : [mirror])]
    writers.push({
      field: undefined,
      except: library,
      head: undefined,
      types: all,
      table,
      channel: "its rows' own attributes",
    })
    return withTypeOverwrites(writers)
  })()

  /** What `DynamoClient.make` checks an aggregate declaring `ownsRows` against. */
  const ownership: Ownership = {
    pkField: config.pk.field,
    pkComposite: config.pk.composite,
    partitionHead,
    schema: config.schema,
    table: config.table.Tag,
    types: nodeTypes.map((type) => ({ type, label: composeKey(config.schema, type, []) })),
    declared: [
      ...Object.entries((config.table.entities ?? {}) as Record<string, unknown>),
      ...Object.entries((config.table.aggregates ?? {}) as Record<string, unknown>),
    ].map(([name, member]) => ({ name, member })),
  }

  /**
   * Whether `stored`, a row read from the partition, is provably not `item`'s: a `many` element's
   * row holding other values for what its sort key is composed from (its declared `sk.composite`,
   * else its refs' identifiers, and its node's discriminators). Values neither side holds, or one
   * the marshaller refuses, prove nothing. Any other row's sort key is its node's alone.
   */
  const otherElement = (item: DecomposedItem, stored: Record<string, unknown>): boolean => {
    const node = item.node
    if (node.cardinality !== "many") return false
    const text = (value: unknown): string | undefined => {
      if (value === undefined || value === null) return undefined
      try {
        return Rekey.canonicalValue(toAttributeValue(value))
      } catch {
        return undefined
      }
    }
    const differs = (ours: unknown, theirs: unknown) => {
      const a = text(ours)
      const b = text(theirs)
      return a !== undefined && b !== undefined && a !== b
    }
    for (const [field, value] of Object.entries(node.discriminator ?? {})) {
      if (typeof value !== "function" && differs(item.attributes[field], stored[field])) return true
    }
    if (node.skComposite === undefined) {
      const ours = extractRefIdentifiers(item.attributes, node.refIdentifierField)
      const theirs = extractRefIdentifiers(stored, node.refIdentifierField)
      return ours.length === theirs.length && ours.some((id, i) => differs(id, theirs[i]))
    }
    return node.skComposite.some((path) =>
      differs(readCompositePath(item.attributes, path), readCompositePath(stored, path)),
    )
  }

  /**
   * `rekey`'s view of where the aggregate's rows are stored (#183, DESIGN.md §7 "`rekey`"): for
   * each decomposed item, its current key and its old one — the partition the row was found in
   * and the sort key text of the other setting — the rows stored at each, and where the item is
   * ({@link placeRows}).
   */
  const locateRows = (
    groups: ReadonlyArray<TransactionGroup>,
    composed: ReadonlyArray<{
      readonly group: string
      readonly items: ReadonlyArray<Record<string, AttributeValue>>
    }>,
    allItems: ReadonlyArray<Record<string, unknown>>,
    pkValue: string,
    from: string | undefined,
  ) => {
    const storedAt = new Map<string, Record<string, unknown>>()
    for (const item of allItems) {
      storedAt.set(positionOf(String(item[config.pk.field]), String(item.sk)), item)
    }
    /** The sort keys stored in a partition, other than `sk` ({@link oldPosition}). */
    const partitions = new Map<string, KindTargets>()
    const sortKeysIn = (pk: string, sk: string): KindTargets => {
      let held = partitions.get(pk)
      if (held === undefined) {
        held = kindTargets(
          allItems
            .filter((item) => String(item[config.pk.field]) === pk)
            .map((item) => String(item.sk)),
        )
        partitions.set(pk, held)
      }
      const inPartition = held
      return {
        has: (text) => text !== sk && inPartition.has(text),
        hasPrefix: inPartition.hasPrefix,
      }
    }
    const rows = groups.flatMap((group, g) =>
      group.items.map((item, i) => {
        const built = composed[g]!.items[i]!
        const sk = (built.sk as { S?: string } | undefined)?.S ?? ""
        return {
          group: group.name,
          item,
          built,
          /** An element of a `many` edge with a custom `decompose`: its row moves as stored. */
          custom: item.node.decompose !== undefined,
          current: { pk: pkValue, sk },
          old: oldPosition(
            from ?? pkValue,
            pkValue,
            otherSortKey(config.schema, item, sk),
            otherCompositionSortKey(config.schema, item),
            sk,
            storedAt,
            (pk) => item.otherKindSortKey?.(sortKeysIn(pk, sk)),
          ),
        }
      }),
    )
    const placements = placeRows(
      rows.map((row) => ({
        current: positionOf(row.current.pk, row.current.sk),
        old: positionOf(row.old.pk, row.old.sk),
      })),
      (position) => storedAt.has(position),
    )
    // Another aggregate sharing the partition can hold a key of the chain (#240): its row reads,
    // by the keys alone, as this one's under both keys, or can't be told apart. There, a key holds
    // the row only if the row stored there holds the values its sort key is composed from
    // ({@link otherElement}); a row stored under neither by that test keeps what the keys said.
    const refined = placements.map((placement, r) => {
      if (placement !== "both" && placement !== "ambiguous") return placement
      const row = rows[r]!
      const holds = (at: Position) => {
        const there = storedAt.get(positionOf(at.pk, at.sk))
        return there !== undefined && !otherElement(row.item, there)
      }
      const atOld = holds(row.old)
      const atCurrent = holds(row.current)
      if (atOld && atCurrent) return "both"
      if (atOld) return "old"
      if (atCurrent) return "current"
      return placement
    })
    return rows.map((row, r) => ({
      ...row,
      placement: refined[r]!,
      atCurrent: storedAt.get(positionOf(row.current.pk, row.current.sk)),
      atOld: storedAt.get(positionOf(row.old.pk, row.old.sk)),
    }))
  }

  /** A context attribute's copy on a row, decoded as a read of the root decodes the root's own. */
  const contextCopyRead = (name: string, row: Record<string, unknown>): ReadAt => {
    const field = schemaFields?.[name]
    const held = Object.hasOwn(row, name) ? row[name] : undefined
    if (field === undefined) return { read: held }
    const read = nameRead(name, field)(held === undefined ? {} : { [name]: held })
    return "fails" in read ? read : { read: ownAt(read.ok, name) }
  }

  /**
   * The context attributes a write stores on a row of `node` as the root's copy (#241): each one
   * `context` names, except an attribute the library manages on that row whatever `context` says,
   * which a write puts there after the copy: a key attribute (`__edd_e__`, the partition key
   * attribute, `sk`, an index key the aggregate composes), a timestamp it stamps, or a discriminator
   * of the node. The root's own row holds the values, not copies. Decided from the definition, once
   * per node: `update`'s repair of a stale copy ({@link staleContextGroups}) and the copies its
   * result holds ({@link withStoredContextCopies}) both read it.
   */
  const contextCopies = new Map<ResolvedNode, ReadonlyArray<string>>()
  const libraryManaged: ReadonlySet<string> = new Set([
    "__edd_e__",
    config.pk.field,
    "sk",
    ...indexFields,
    ...systemAttrs,
  ])
  const contextCopiesOn = (node: ResolvedNode): ReadonlyArray<string> => {
    let names = contextCopies.get(node)
    if (names === undefined) {
      names =
        node === rootNode
          ? []
          : contextFields.filter(
              (name) =>
                !libraryManaged.has(name) &&
                !(
                  node.discriminator !== undefined &&
                  Object.hasOwn(node.discriminator, name) &&
                  typeof node.discriminator[name] !== "function"
                ),
            )
      contextCopies.set(node, names)
    }
    return names
  }

  /**
   * `update`'s result (#241): 1.40.0's, the mutated state as decoded, with one change: where a
   * member value holds a copy of a context attribute ({@link contextCopiesOn}), the copy is what its
   * row holds once the write is done ({@link contextCopiesAsStored}). Nothing else differs: element
   * order, own properties (an explicit `undefined` included), classes and every other value are the
   * mutation's.
   */
  const withStoredContextCopies = (
    decoded: unknown,
    rowAt: (path: ReadonlyArray<string | number>) => RowNow | undefined,
  ): unknown => {
    if (contextFields.length === 0) return decoded
    const stored = contextValuesOf(
      decoded as Record<string, unknown>,
      contextFields,
      rootEncoders,
    ).stored
    return contextCopiesAsStored(rootNode, decoded, stored, rowAt, contextCopiesOn, resolveRef)
  }

  /**
   * The groups holding a row read whose copy of a context attribute ({@link contextCopiesOn}) isn't
   * the root's value (#241), compared in domain terms: as stored by this release or as an earlier
   * one stored it, one value is one value, so rows a release wrote in another form (a date
   * `Schema.optional` held as ISO text) are not stale. A copy stored exactly as the root row stores
   * its own is the root's without decoding. A row is a group's as assembly hands it over
   * ({@link slotsOf}). An aggregate no write left half-written has none.
   */
  const staleContextGroups = (
    allItems: ReadonlyArray<Record<string, unknown>>,
    root: Record<string, unknown>,
  ): ReadonlySet<string> => {
    const stale = new Set<string>()
    if (contextFields.length === 0) return stale
    const rootRow = allItems.find((row) => slotsOf(row).some(({ node }) => node === rootNode))
    for (const row of allItems) {
      for (const { node, group } of slotsOf(row)) {
        if (node === rootNode || stale.has(group)) continue
        const fresh = contextCopiesOn(node).every((name) => {
          if (rootRow !== undefined && sameValue(ownAt(row, name), ownAt(rootRow, name))) {
            return true
          }
          const read = contextCopyRead(name, row)
          return "read" in read && sameValue(read.read, ownAt(root, name))
        })
        if (!fresh) stale.add(group)
      }
    }
    return stale
  }

  /**
   * `[EDD-9160]` (#241): an update about to send or delete a row (#168: judged per row, not per
   * group) whose value was read from a row stored under a sort key other than the one this
   * configuration composes for that value, through
   * the function the write itself keys rows with ({@link sortKeyOf}). Each value's row is the one a
   * read took it from ({@link rowsReadAt}). Such a row was written under the other `escapeKeys`
   * setting (`$`, `#` or another escaped character, a number other than a non-negative integer
   * below 1e16, an `entity:` edge's composite its model encodes), which `rekey` moves. Written, the
   * group's rows go under this setting's text beside them, and every element reads twice (up to
   * 1.40.0 the update wrote them). Refused before anything is written. A row the update moves itself
   * (an `entity:` edge's under 1.40.0's composition, `moved`) is not one, and a value whose row is
   * at the key composed now, whatever the setting, sends what it did.
   */
  const refuseOtherSettingRows = (
    oldGroups: ReadonlyArray<TransactionGroup>,
    written: (group: string, sk: string) => boolean,
    readAt: ReadonlyMap<string, Record<string, unknown>>,
    moved: ReadonlyMap<string, ReadonlyArray<string>>,
  ): Effect.Effect<void, ValidationError> => {
    for (const group of oldGroups) {
      for (const item of group.items) {
        if (item.path === undefined) continue
        const row = readAt.get(JSON.stringify(item.path))
        const stored = row?.sk
        const sk = sortKeyOf(config.schema, item)
        if (typeof stored !== "string" || sk === undefined || stored === sk) continue
        if (!written(group.name, sk)) continue
        if (moved.get(group.name)?.includes(stored) === true) continue
        return Effect.fail(
          new ValidationError({
            entityType: aggregateName,
            operation: "aggregate.update",
            cause: new Error(
              `[EDD-9160] Aggregate "${aggregateName}": a row of "${item.member}" is stored under ` +
                `the sort key ${JSON.stringify(stored)}, and this schema ` +
                `(\`escapeKeys: ${config.schema.escapeKeys === true}\`) keys it ` +
                `${JSON.stringify(sk)}: the row was written under the other \`escapeKeys\` ` +
                "setting. Writing it would store the row a second time, and every read would " +
                "hand it back twice. Run `rekey` on the table (`db.tables.<Table>.rekey()`) to " +
                "move the aggregate's rows to this setting's text first. Nothing was written.",
            ),
          }),
        )
      }
    }
    return Effect.void
  }

  const updateCore = (
    key: Record<string, unknown>,
    mutationFn: (
      context: UpdateContext<TSchema["Iso"], Schema.Schema.Type<TSchema>>,
    ) => Schema.Schema.Type<TSchema> | TSchema["Iso"],
    options?: { readonly expectedVersion?: number | undefined },
  ): Effect.Effect<
    Schema.Schema.Type<TSchema>,
    AggregateUpdateError | BlobStoreError,
    DynamoClient | TableConfig
  > =>
    Effect.gen(function* () {
      const expectedVersion = options?.expectedVersion
      // `[EDD-9178]` (#168): an unversioned aggregate keeps no version to compare. Refused before
      // anything is read.
      if (expectedVersion !== undefined && versionField === undefined) {
        return yield* new ValidationError({
          entityType: aggregateName,
          operation: "aggregate.update",
          cause: new Error(
            `[EDD-9178] Aggregate "${aggregateName}": \`expectedVersion\` on an aggregate that ` +
              "isn't `versioned`, which keeps no version to compare it with. Turn on `versioned` " +
              "in `Aggregate.make`, or drop `expectedVersion`. Nothing was read or written.",
          ),
        })
      }

      // The rows as stored, kept beside the ones read: each row the write sends is guarded on its
      // stored form, never on a row unmarshalled and marshalled again (#168, §3.2). Read strongly
      // consistent where the collection allows (D11 reversed): a guard on an out-of-date read fails
      // on every attempt until the read catches up.
      const stored: Array<Record<string, AttributeValue>> = []
      const { client, tableConfig, pkValue, allItems } = yield* fetchPartition(key, "update", {
        stored,
        consistent: readConsistent,
      })

      if (allItems.length === 0) {
        return yield* new AggregateAssemblyError({
          aggregate: aggregateName,
          reason: "No items found for aggregate key",
          key,
        })
      }
      const rawBySk = new Map<string, Record<string, AttributeValue>>()
      for (const row of stored) {
        const sk = (row.sk as { S?: string } | undefined)?.S
        if (sk !== undefined) rawBySk.set(sk, row)
      }
      const rawRoot = rawBySk.get(rootSortKey)

      // 1. Assemble current state
      const current = yield* assembleAggregate(
        assembly,
        rootNode,
        allItems,
        contextFields,
        key,
        aggregateName,
        systemAttrs,
      )

      // A versioned root's version and incarnation token as read (#168, §3.5): 0 and none on a root
      // written before `versioned` was turned on.
      const versionRead =
        versionField === undefined ? undefined : storedRootVersion(rawRoot, versionField)
      if (expectedVersion !== undefined && versionRead!.version !== expectedVersion) {
        return yield* new OptimisticLockError({
          entityType: aggregateName,
          key,
          expectedVersion,
          actualVersion: versionRead!.version,
        })
      }

      const now = yield* DateTime.now

      // 2. Apply mutation — provide optics context for composable updates
      const state = toPlainState(current as Schema.Schema.Type<TSchema>)
      const updated = mutationFn({
        state,
        cursor: makeCursor(state, opticRoot),
        optic: opticRoot,
        current: current as Schema.Schema.Type<TSchema>,
        ...(versionRead !== undefined && { version: versionRead.version }),
      })
      // An offloaded edge field takes its value, never a stream, handle, source or lazy value
      // (`[EDD-9120]`, #179).
      yield* refuseEdgeInputs(updated, rootNode, aggregateName, "aggregate.update")

      // 3. Validate the mutated state — its tolerant transforms take the domain
      //    values the mutation yields as what they are, for every field (root +
      //    nested edges), so update no longer trips the "Expected string, got
      //    DateTime" decode that a strict `*FromString` schema would raise (#72
      //    update path), and a transformation with one type on both sides isn't
      //    applied again to a value it already made.
      //    A row the mutation added doesn't need the dates the library stamps.
      //    A version the root declares is the library's: the one read, whatever the mutation set.
      const filled = fillStamps(rootNode, updated, now, "required")
      const written =
        versionDeclared &&
        ownValue(filled as Record<string, unknown>, versionField!) !== versionRead!.version
          ? { ...(filled as object), [versionField!]: versionRead!.version }
          : filled
      const decoded = yield* Schema.decodeUnknownEffect(mutatedStateSchema)(written).pipe(
        Effect.mapError(
          (cause) =>
            new ValidationError({
              entityType: aggregateName,
              operation: "aggregate.update",
              cause,
            }),
        ),
      )

      const assembledOld = { ...(current as object) } as Record<string, unknown>
      const assembledNew = { ...(decoded as object) } as Record<string, unknown>

      // 4. Decompose both old and new. Two items composing one sort key are judged below, over the
      //    groups this write sends: rows stored under two keys can compose one now (#241), and a
      //    group the write leaves alone keeps them.
      const oldGroups = yield* decomposeAggregate(
        assembledOld,
        rootNode,
        contextFields,
        rootEncoders,
        aggregateName,
        config.schema,
        undefined,
        "keep",
      )
      const newGroups = yield* decomposeAggregate(
        assembledNew,
        rootNode,
        contextFields,
        rootEncoders,
        aggregateName,
        config.schema,
        { present: true, value: written, update: true },
        "keep",
      )

      // 5. Diff at the ITEM (primary-key) level, not just the group level.
      //    A `many`-edge element — and a cleared `one` edge — lives in its PARENT's
      //    transaction group, so removing it SHRINKS a group rather than dropping a
      //    whole group. A group-level diff would rewrite the group's surviving PUTs
      //    but never DELETE the removed row, leaving an orphan that re-appears on
      //    read (#74). We therefore compute, per changed group, both the items to
      //    PUT (new) and the items to DELETE (in old, absent from the entire new
      //    state), and apply them together in one transaction.
      const oldGroupMap = new Map(oldGroups.map((g) => [g.name, g]))
      const newGroupMap = new Map(newGroups.map((g) => [g.name, g]))

      // Check if context fields changed — if so, ALL groups must be rewritten
      let contextChanged = false
      for (const field of contextFields) {
        if (!deepEqual(assembledOld[field], assembledNew[field])) {
          contextChanged = true
          break
        }
      }
      // A group whose rows read hold a copy of a context attribute other than the root's value is
      // written too (#241): an earlier write failing partway left them behind its root, and a read
      // hands that copy back. A group whose copies are the root's stays unwritten.
      const stale = contextChanged ? new Set<string>() : staleContextGroups(allItems, assembledOld)
      /** Whether the write sends group `name`: the diff below writes exactly these. */
      const groupChanged = (name: string): boolean => {
        const oldGroup = oldGroupMap.get(name)
        const newGroup = newGroupMap.get(name)
        return (
          contextChanged ||
          stale.has(name) ||
          oldGroup === undefined ||
          newGroup === undefined ||
          !deepEqualGroups(oldGroup, newGroup)
        )
      }
      const readRows = new Map<string, Record<string, unknown>>()
      for (const item of allItems) {
        if (typeof item.sk === "string") readRows.set(item.sk, item)
      }
      yield* refuseSharedSortKeys(
        newGroups.flatMap((group) => group.items),
        config.schema,
        aggregateName,
        (item) => groupChanged(item.transactionGroup),
        doubledKeys(
          newGroups.flatMap((group) => group.items),
          config.schema,
          (sk) => readRows.get(sk),
        ),
      )

      // 6. Build the full new + old DynamoDB item sets (with composed keys). The
      //    collection SK and list keys are mirror attributes, never the (pk, sk)
      //    identity used to PUT or DELETE, and the old set is read only for its
      //    (pk, sk) delete keys, so it composes neither and is never stamped.
      //    Rewritten rows are stamped `updated`; their stored `created` is read
      //    back off the fetched partition and re-emitted verbatim, since these are
      //    PUTs and would otherwise clobber it.
      // Built as the new set is, so what can't be stored fails the update rather than dying.
      const oldDynamo = yield* composeOrFail("update", () =>
        buildDynamoItems(oldGroups, config, pkValue, undefined, keyRecord),
      )

      const skOf = (item: Record<string, AttributeValue>): string =>
        (item.sk as { S?: string } | undefined)?.S ?? ""

      const existingCreated = new Map(readExistingCreated(allItems))

      // Under `escapeKeys: true`, the rows read under the sort key text 1.40.0 composed for an
      // element of an `entity:` edge (#241, DESIGN.md §11 "An `entity:` edge's sort key"), by the
      // group that writes the element: its write deletes them in the same transaction, and the
      // element's row keeps what such a row keeps across an update (its `created`, carried as a
      // row at the element's key would be). A text an element composes now is that element's row.
      const previousRows = new Map<string, Array<string>>()
      // A key two rows read compose now, with the one of them the new value holds there (#241):
      // what the update carries of a row (`created`, the `updated` the mutation found) is that one's.
      const survivors = new Map<string, DecomposedItem | undefined>()
      if (config.schema.escapeKeys === true) {
        const read = new Map<string, Record<string, unknown>>()
        for (const item of allItems) {
          if (typeof item.sk === "string") read.set(item.sk, item)
        }
        const composedNow = new Set(oldDynamo.flatMap((group) => group.items.map(skOf)))
        const movedTo = new Map<string, Array<{ item: DecomposedItem; from: string }>>()
        oldGroups.forEach((group, g) => {
          group.items.forEach((item, i) => {
            const from = otherCompositionSortKey(config.schema, item)
            if (from === undefined || composedNow.has(from)) return
            if (read.get(from)?.__edd_e__ !== item.entityType) return
            const to = skOf(oldDynamo[g]!.items[i]!)
            previousRows.set(group.name, [...(previousRows.get(group.name) ?? []), from])
            movedTo.set(to, [...(movedTo.get(to) ?? []), { item, from }])
          })
        })
        for (const [to, moved] of movedTo) {
          // Two rows read whose values compose one key: the one the new value holds, if one is,
          // identified by what identifies a row, its key in the text it's stored under (its entity
          // type, discriminators and element key, through the key form), never by what it holds,
          // which the update may change.
          const kept =
            moved.length === 1
              ? moved
              : moved.filter(({ from }) =>
                  newGroups.some((group) =>
                    group.items.some(
                      (other) =>
                        sortKeyOf(config.schema, other) === to &&
                        otherCompositionSortKey(config.schema, other) === from,
                    ),
                  ),
                )
          if (moved.length > 1) survivors.set(to, kept.length === 1 ? kept[0]!.item : undefined)
          if (existingCreated.has(to) || kept.length !== 1) continue
          const created = existingCreated.get(kept[0]!.from)
          if (created !== undefined) existingCreated.set(to, created)
        }
      }
      // Each row's declared `updated` as the mutation found it: if it changed it, it's the caller's.
      const updatedBefore = new Map<string, unknown>()
      if (stampFields?.updatedAt) {
        for (const group of oldGroups) {
          for (const item of group.items) {
            const sk = composeKey(config.schema, item.entityType, [...item.skComposites])
            if (survivors.has(sk) && survivors.get(sk) !== item) continue
            updatedBefore.set(sk, ownValue(item.attributes, stampFields.updatedAt))
          }
        }
      }

      // Ahead of anything marshalled: a part behind a getter is judged as it's marshalled.
      yield* refuseLost(newGroups, "aggregate.update")
      // Packed AFTER the group diff above compared the decomposed values, so
      // an unchanged packed value is never rewritten (#147).
      const newPacked = yield* packAggregateGroups(newGroups, packedByType, aggregateName, "update")
      const rootRead = oldGroups
        .flatMap((group) => group.items)
        .find((item) => item.node === rootNode)
      const newDynamo = yield* composeOrFail("update", () =>
        buildDynamoItems(
          newPacked,
          config,
          pkValue,
          assembledNew,
          keyRecord,
          stampFor(now, existingCreated, undefined, updatedBefore),
          ownKeys({
            rootValue: assembledOld,
            rootKey:
              rootRead === undefined ? undefined : (rootRead.keyAttributes ?? rootRead.attributes),
          }),
        ),
      )
      yield* refuseOtherKindKeys(newGroups, "aggregate.update")
      yield* refuseNotReadBack(newDynamo, key, "aggregate.update", storedAsGivenIn(newGroups))
      // The row each value of the state was read from (#241).
      const readAt = rowsReadAt(rootNode, allItems, systemAttrs)
      const oldItemsByGroup = new Map(oldDynamo.map((g) => [g.group, g.items]))
      // Every sk that survives anywhere in the new decomposition — an old item is
      // an orphan to DELETE only if its key appears in no new group at all.
      const survivingSks = new Set<string>()
      for (const g of newDynamo) {
        for (const item of g.items) survivingSks.add(skOf(item))
      }

      // 7. The rows the write sends (#168, D2, design §3.3). A changed group sends the rows whose
      //    decomposed value changed, the rows the new value adds and its `Delete`s; an unchanged row
      //    isn't sent and keeps its `updated`. Every row of a group is sent when a context field
      //    changed or the group's copies of one are stale (#241). Rows are matched old to new by the
      //    sort key they compose, not by group: an item can change group without changing key.
      const oldBySk = new Map<string, Array<DecomposedItem>>()
      oldGroups.forEach((group, g) => {
        group.items.forEach((item, i) => {
          const sk = skOf(oldDynamo[g]!.items[i]!)
          oldBySk.set(sk, [...(oldBySk.get(sk) ?? []), item])
        })
      })
      // Rows read under the sort key text 1.40.0 composed, which a changed group moves (#241).
      const movedFrom = new Set([...previousRows.values()].flat())
      /** The row a value was read from: by its place in the value, else at its key. */
      const readFrom = (item: DecomposedItem, sk: string): Record<string, unknown> | undefined =>
        (item.path === undefined ? undefined : readAt.get(JSON.stringify(item.path))) ??
        readRows.get(sk)
      /** Whether a new item is its row as read: one old item composes its key, alike, and was read. */
      const unchanged = (item: DecomposedItem, sk: string): boolean => {
        const olds = oldBySk.get(sk)
        if (olds === undefined || olds.length !== 1) return false
        const old = olds[0]!
        if (old.entityType !== item.entityType || !deepEqual(old.attributes, item.attributes)) {
          return false
        }
        const row = readFrom(old, sk)
        return row !== undefined && !(typeof row.sk === "string" && movedFrom.has(row.sk))
      }
      type SentRow = {
        readonly group: string
        readonly g: number
        readonly i: number
        readonly item: DecomposedItem
        readonly sk: string
      }
      type DeletedRow = { readonly group: string; readonly sk: string; readonly name: string }
      // Every group's name, in order: the root's first, then the new value's, then the old one's.
      const rootGroup = rootRead?.transactionGroup
      const groupNames = [
        ...new Set<string>([
          ...(rootGroup === undefined ? [] : [rootGroup]),
          ...newGroupMap.keys(),
          ...oldGroupMap.keys(),
        ]),
      ]
      const sentRows: Array<SentRow> = []
      const deletedRows: Array<DeletedRow> = []
      const changedGroups = new Set<string>()
      // Each item's member path (D15): a `many` element by its sort key values.
      const elementKeys = new Map<string, string>()
      for (const item of [...oldGroups, ...newGroups].flatMap((group) => group.items)) {
        const last = item.path?.at(-1)
        if (typeof last === "number" && item.elementKey !== undefined) {
          elementKeys.set(JSON.stringify(item.path), item.elementKey)
        }
      }
      const nameOf = (item: DecomposedItem | undefined, sk: string): string =>
        item === undefined ? sk : memberPath(item, elementKeys)
      for (const name of groupNames) {
        if (!groupChanged(name)) continue
        changedGroups.add(name)
        const whole = contextChanged || stale.has(name)
        const g = newGroups.findIndex((group) => group.name === name)
        if (g >= 0) {
          newGroups[g]!.items.forEach((item, i) => {
            const sk = skOf(newDynamo[g]!.items[i]!)
            if (!whole && unchanged(item, sk)) return
            sentRows.push({ group: name, g, i, item, sk })
          })
        }
        // Each row once: two old items can compose one key (rows stored under two keys, #241).
        const deleteSks = new Set(
          (oldItemsByGroup.get(name) ?? [])
            .map((item) => skOf(item))
            .filter((sk) => !survivingSks.has(sk)),
        )
        // A row read under the text 1.40.0 composed goes in the same transaction (#241).
        for (const sk of previousRows.get(name) ?? []) {
          if (!survivingSks.has(sk)) deleteSks.add(sk)
        }
        // Only a row read: a key nothing was read at holds nothing to delete.
        for (const sk of deleteSks) {
          if (rawBySk.has(sk)) {
            deletedRows.push({ group: name, sk, name: nameOf(oldBySk.get(sk)?.[0], sk) })
          }
        }
      }
      const sentSks = new Set(sentRows.map((row) => row.sk))
      // `EDD-9160`, judged on the rows the write sends (§3.3): an unchanged row under the other
      // setting's text in a changed group isn't sent, and stays for `rekey`.
      yield* refuseOtherSettingRows(
        oldGroups,
        (group, sk) => changedGroups.has(group) && (sentSks.has(sk) || !survivingSks.has(sk)),
        readAt,
        previousRows,
      )

      // With `ownsRows`, every row of its types in the partition is the aggregate's (DESIGN.md §7
      // "Which rows in its partition are an aggregate's"): the rows read of each node whose
      // decomposition changed that the new value doesn't write are deleted too (`ownedRowsLeft`),
      // in the update's own transactions, each while it's gone or still as read (D10).
      const touched = new Set([
        ...sentRows.map(({ group }) => group),
        ...deletedRows.map(({ group }) => group),
      ])
      const cleanup = ownsRows
        ? ownedRowsLeft(
            allItems,
            pkValue,
            oldGroups,
            newGroups,
            touched,
            survivingSks,
            deletedRows.map(({ sk }) => sk),
          )
        : []

      const anything = sentRows.length > 0 || deletedRows.length > 0 || cleanup.length > 0
      // A versioned root moves by one on every write that sends anything (§3.5), under its token,
      // or a fresh one on a root written before `versioned` was turned on.
      const token =
        versionRead === undefined || !anything
          ? undefined
          : (versionRead.token ?? (yield* freshIncarnationToken))
      const nextVersion = versionRead === undefined ? undefined : versionRead.version + 1
      const rootSent = sentRows.some((row) => row.sk === rootSortKey && row.item.node === rootNode)
      // A Z-order list key no level holds (#305 §6.2) refuses only an update that sends the root:
      // one that doesn't leaves the stored list key as it is.
      if (rootSent) yield* refuseUnplaceable(newDynamo, "update")
      /** A row as built, a versioned root's carrying its next version and token. */
      const builtOf = (row: SentRow): Record<string, AttributeValue> => {
        const built = newDynamo[row.g]!.items[row.i]!
        if (versionField === undefined || row.sk !== rootSortKey || row.item.node !== rootNode) {
          return built
        }
        return {
          ...built,
          [versionField]: { N: String(nextVersion) },
          [INCARNATION_TOKEN]: { S: token! },
        }
      }

      // Route and upload the offloaded attributes of the rows the write sends, every one afresh
      // (#179, design §6.9), before the first transaction: decided on the decomposed values above,
      // so an unchanged row uploads nothing, and no pointer read from the partition is written
      // back (each sent row's values were read eagerly, and are uploaded again).
      const sentByGroup = new Map<string, Array<SentRow>>()
      for (const row of sentRows) {
        sentByGroup.set(row.group, [...(sentByGroup.get(row.group) ?? []), row])
      }
      const routed = yield* routeBuiltGroups(
        [...sentByGroup].map(([group, rows]) => ({
          group,
          items: rows.map(builtOf),
          written: rows.map((row) => newDynamo[row.g]!.written[row.i]!),
          rows,
        })),
        offloadInfoByType,
        {
          table: tableConfig.name,
          pkAttribute: config.pk.field,
          operation: "Aggregate.update",
          escapeKeys: config.schema.escapeKeys === true,
        },
      )

      // 8. The write's units (§3.1): the root's group first, then each changed group, then each
      //    cleanup `Delete`, every item guarded (§3.2) and asking for the row as stored when its
      //    condition fails.
      const tableName = tableConfig.name
      const pkField = config.pk.field
      const updatedPrefer = stampFields?.updatedAt ? [stampFields.updatedAt] : []
      const preferFor = (entityType: string): ReadonlyArray<string> =>
        versionField !== undefined && entityType === config.root.entityType
          ? [versionField, INCARNATION_TOKEN, ...updatedPrefer]
          : updatedPrefer
      const absentFor = (entityType: string) => writableAttributes.get(entityType) ?? []
      const keyAt = (sk: string) => toAttributeMap({ [pkField]: pkValue, sk })
      const typeOf = (read: Record<string, AttributeValue>) =>
        (read.__edd_e__ as { S?: string } | undefined)?.S ?? aggregateName
      const putOf = (
        row: SentRow,
        item: Record<string, AttributeValue>,
      ): AggregateWrite.PlannedItem => {
        const read = rawBySk.get(row.sk)
        const isRoot = row.sk === rootSortKey && row.item.node === rootNode
        const name = nameOf(row.item, row.sk)
        const expects = isRoot ? versionRead : undefined
        if (read === undefined) {
          return {
            action: {
              Put: AggregateWrite.withAllOld({
                TableName: tableName,
                Item: item,
                ...AggregateWrite.absentGuard(pkField),
              }),
            },
            role: isRoot ? "root" : "new",
            name,
            expects,
          }
        }
        const entityType = typeOf(read)
        const put = (bySize?: ReadonlySet<string>) => ({
          Put: AggregateWrite.withAllOld({
            TableName: tableName,
            Item: item,
            ...AggregateWrite.rowGuard(
              read,
              pkField,
              preferFor(entityType),
              absentFor(entityType),
              bySize,
            ),
          }),
        })
        return { action: put(), role: isRoot ? "root" : "row", name, read, sized: put, expects }
      }
      const deleteOf = (row: DeletedRow): AggregateWrite.PlannedItem => {
        const read = rawBySk.get(row.sk)!
        const entityType = typeOf(read)
        const remove = (bySize?: ReadonlySet<string>) => ({
          Delete: AggregateWrite.withAllOld({
            TableName: tableName,
            Key: keyAt(row.sk),
            ...AggregateWrite.rowGuard(
              read,
              pkField,
              preferFor(entityType),
              absentFor(entityType),
              bySize,
            ),
          }),
        })
        return { action: remove(), role: "row", name: row.name, read, sized: remove }
      }
      const units: Array<AggregateWrite.PlannedUnit> = []
      const routedByGroup = new Map(routed.map((group) => [group.group, group]))
      for (const name of groupNames) {
        const sent = routedByGroup.get(name)
        const items: Array<AggregateWrite.PlannedItem> = [
          ...(sent === undefined ? [] : sent.rows.map((row, k) => putOf(row, sent.items[k]!))),
          ...deletedRows.filter((row) => row.group === name).map(deleteOf),
        ]
        if (items.length === 0) continue
        // The root first in its unit: what a request holding it is fenced by.
        items.sort((a, b) => Number(b.role === "root") - Number(a.role === "root"))
        const previous = (previousRows.get(name) ?? []).filter((sk) => !survivingSks.has(sk))
        units.push({
          group: name,
          items,
          ...(previous.length > 0 && { previous: previous.length }),
        })
      }
      // A versioned root not rewritten moves its version with an `Update` of the root, first (§3.4).
      if (versionField !== undefined && anything && !rootSent) {
        const condition = [
          "attribute_exists(#pk)",
          versionRead!.version === 0 ? "(attribute_not_exists(#ver) OR #ver = :v)" : "#ver = :v",
          versionRead!.token === undefined ? "attribute_not_exists(#inc)" : "#inc = :inc",
        ].join(" AND ")
        const versionUpdate: AggregateWrite.PlannedItem = {
          action: {
            Update: AggregateWrite.withAllOld({
              TableName: tableName,
              Key: keyAt(rootSortKey),
              UpdateExpression: "SET #ver = :v1, #inc = :inc",
              ConditionExpression: condition,
              ExpressionAttributeNames: {
                "#pk": pkField,
                "#ver": versionField,
                "#inc": INCARNATION_TOKEN,
              },
              ExpressionAttributeValues: {
                ":v": { N: String(versionRead!.version) },
                ":v1": { N: String(nextVersion) },
                ":inc": { S: token! },
              },
            }),
          },
          role: "root",
          name: "",
          read: rawRoot,
          expects: versionRead,
        }
        const first = units.findIndex((unit) => unit.group === rootGroup)
        if (first >= 0) {
          const unit = units[first]!
          units.splice(first, 1)
          units.unshift({ ...unit, items: [versionUpdate, ...unit.items] })
        } else {
          units.unshift({ group: rootGroup ?? aggregateName, items: [versionUpdate] })
        }
      }
      for (const row of cleanup) {
        const read = rawBySk.get(row.sk)
        if (read === undefined) continue
        const remove = (bySize?: ReadonlySet<string>) => ({
          Delete: AggregateWrite.withAllOld({
            TableName: tableName,
            Key: keyAt(row.sk),
            ...AggregateWrite.goneOrAsReadGuard(
              read,
              pkField,
              preferFor(row.entityType),
              absentFor(row.entityType),
              row.entityType,
              bySize,
            ),
          }),
        })
        units.push({
          group: row.sk,
          items: [{ action: remove(), role: "cleanup", name: row.sk, read, sized: remove }],
        })
      }

      // The fence (§3.4) on each request without the root: the root's next version and token on a
      // versioned aggregate, its existence with `fence: true`, nothing otherwise.
      const fence: AggregateWrite.PlannedItem | undefined =
        versionField !== undefined && anything
          ? {
              action: {
                ConditionCheck: AggregateWrite.withAllOld({
                  TableName: tableName,
                  Key: keyAt(rootSortKey),
                  ConditionExpression: "#ver = :v1 AND #inc = :inc",
                  ExpressionAttributeNames: { "#ver": versionField, "#inc": INCARNATION_TOKEN },
                  ExpressionAttributeValues: {
                    ":v1": { N: String(nextVersion) },
                    ":inc": { S: token! },
                  },
                }),
              },
              role: "fence",
              name: "",
              expects: { version: nextVersion!, token, reported: versionRead!.version },
            }
          : fenced
            ? {
                action: {
                  ConditionCheck: AggregateWrite.withAllOld({
                    TableName: tableName,
                    Key: keyAt(rootSortKey),
                    ConditionExpression: "attribute_exists(#pk)",
                    ExpressionAttributeNames: { "#pk": pkField },
                  }),
                },
                role: "fence",
                name: "",
              }
            : undefined

      if (anything) {
        yield* AggregateWrite.sendUnits(client, units, {
          tableName,
          aggregateName,
          keys: groupKeys,
          operation: "update",
          fence,
          verdict: AggregateWrite.updateVerdict({
            aggregateName,
            key,
            pkField,
            versioned:
              versionField === undefined
                ? undefined
                : { field: versionField, read: versionRead!.version },
          }),
        })
      }

      if (!returnsStamps && !(versionDeclared && anything)) {
        // 1.40.0's result, the mutated state as decoded, with one change (#241): a member value's
        // copy of a context attribute is what its row now holds: the root's, on a row the write
        // sent; what it held when read, on one it didn't (judged per row, #168).
        const sentPaths = new Set(
          sentRows.flatMap(({ item }) =>
            item.path === undefined ? [] : [JSON.stringify(item.path)],
          ),
        )
        const rowsNow = new Map<string, RowNow>()
        for (const group of newGroups) {
          for (const item of group.items) {
            if (item.path === undefined) continue
            const path = JSON.stringify(item.path)
            let now: RowNow | undefined
            if (sentPaths.has(path)) now = { written: true }
            else {
              // A row the write didn't send holds the value it was read as.
              const row = readAt.get(path)
              if (row !== undefined) now = { row }
            }
            if (now !== undefined) rowsNow.set(path, now)
          }
        }
        return withStoredContextCopies(decoded, (path) =>
          rowsNow.get(JSON.stringify(path)),
        ) as Schema.Schema.Type<TSchema>
      }
      // A stamp or a version the domain object holds: what's returned is what's stored, as `get`
      // would read it, and no read is needed to know that. The partition as read, with these writes
      // applied, as 1.40.0 assembled it.
      const storedNow = new Map(allItems.map((item) => [String(item.sk), item]))
      for (const { sk } of cleanup) storedNow.delete(sk)
      for (const { sk } of deletedRows) storedNow.delete(sk)
      // The rows as built, not as sent: an offloaded value is inline there (#179).
      const writtenRows = sentRows.map(
        (row) => fromAttributeMap(builtOf(row)) as Record<string, unknown>,
      )
      yield* unpackAggregateItems(writtenRows, dispatchByType, aggregateName)
      for (const row of writtenRows) storedNow.set(String(row.sk), row)
      if (versionDeclared && anything && !rootSent) {
        const root = storedNow.get(rootSortKey)
        if (root !== undefined)
          storedNow.set(rootSortKey, { ...root, [versionField!]: nextVersion })
      }
      return (yield* assembleAggregate(
        assembly,
        rootNode,
        [...storedNow.values()],
        contextFields,
        key,
        aggregateName,
        systemAttrs,
      )) as Schema.Schema.Type<TSchema>
    })

  /** How many times `rekey` reads an aggregate again after a write changed it in between. */
  const REKEY_ATTEMPTS = 3

  /**
   * Every attribute a row of each entity type can hold, the table key aside: its node's own fields
   * (an edge field is its own rows'), the context fields and discriminators a row beneath the root
   * carries, the index keys, the timestamps and `__edd_e__`. A row `rekey` moves is guarded on each
   * one it didn't have still being absent, so a write that adds one cancels the move.
   */
  const writableAttributes: ReadonlyMap<string, ReadonlyArray<string>> = (() => {
    const shared = [
      "__edd_e__",
      ...indexFields,
      ...[timestampFields.createdAt, timestampFields.updatedAt].filter(
        (name): name is string => name !== null,
      ),
    ]
    const byType = new Map<string, Set<string>>()
    const walk = (node: ResolvedNode): void => {
      const names = byType.get(node.entityType) ?? new Set(shared)
      const edges = new Set(node.children.map((child) => child.fieldName))
      for (const field of [...Object.keys(node.ownFields ?? {}), ...(node.storedNames ?? [])]) {
        if (!edges.has(field)) names.add(field)
      }
      if (node.cardinality !== "root") {
        for (const field of contextFields) names.add(field)
        for (const [field, value] of Object.entries(node.discriminator ?? {})) {
          if (typeof value !== "function") names.add(field)
        }
      }
      byType.set(node.entityType, names)
      for (const child of node.children) walk(child)
    }
    walk(rootNode)
    // A versioned root's version and incarnation token (#168): a guard checks each is as read.
    if (versionField !== undefined) {
      const root = byType.get(rootNode.entityType)!
      root.add(versionField)
      root.add(INCARNATION_TOKEN)
    }
    return new Map([...byType].map(([entityType, names]) => [entityType, [...names].sort()]))
  })()

  /**
   * The entity types the library stamps an `updatedAt` on, every row of every node holding them. A
   * node declaring a field of that name other than a date holds the caller's value there
   * (`rowStampsOf`), which a write of the library leaves as it was, so it proves nothing of the row.
   */
  const stampsUpdated: ReadonlySet<string> = (() => {
    const stamped = new Set<string>()
    const unstamped = new Set<string>()
    const walk = (node: ResolvedNode): void => {
      const updated = node.rowStamps?.updatedAt ?? null
      ;(updated === null ? unstamped : stamped).add(node.entityType)
      for (const child of node.children) walk(child)
    }
    walk(rootNode)
    return new Set([...stamped].filter((entityType) => !unstamped.has(entityType)))
  })()

  /**
   * `rekey`'s move of the aggregate at `key` (#183, DESIGN.md §7 "`rekey`"): read from the
   * partition its root was found in and its current one, and placed ({@link locateRows}). Each row
   * under its old key moves — a Put of the row `update` would write at its current key, keeping
   * its `created` and `updated`, beside a Delete of the old row — and a row at its current key
   * whose list or collection index key holds other text has those keys rewritten. Nothing else is
   * written, and every write is conditional: the Put only where nothing is, the Delete and the
   * rewrite only while the row is as read, whole, with each attribute its entity type can hold and
   * it didn't still absent (`wholeRowGuard`; a row too wide for that, on its `updatedAt` when the
   * library stamps one on it, `preferredGuard`, or else as `unprovable` decides: under `"report"` an
   * aggregate nothing of which has moved is left as it is, every row, and each such row is reported
   * `unguarded`, dry run or not; one already part-moved is finished under the strongest guard that
   * fits, as 1.39.0 finished it). Rows whose keys chain move in order, the one whose current key is
   * free first, so no write lands on a row still to move, and the root moves last, so a move cut
   * short is found by the next run. A write that loses to a concurrent one reads the aggregate
   * again; a row stored under both keys leaves the aggregate as it is, reported, as does one whose
   * current key holds a row that isn't its own and stays there once what holds it is judged (#240).
   * A dry run writes nothing: it plans each write the run would send (`plan`), and reads its plan.
   */
  const rekeyCore = (
    key: Record<string, unknown>,
    ctx: Rekey.RekeyRowContext,
    /** The old partition the aggregate's root was found in, when it isn't the current one. */
    from: string | undefined,
  ): Effect.Effect<
    Rekey.RekeyTally,
    AggregateWriteError | BlobStoreError,
    DynamoClient | TableConfig
  > =>
    Effect.gen(function* () {
      /** What a row too wide to guard whole, with no `updatedAt` to stand in, gets. */
      const unprovable = Rekey.unprovableRow(ctx)
      let movedRows = 0
      let rewrittenRows = 0
      // Rows moved under a guard that can miss a write ({@link Table.RekeyGuardGaps}).
      let gaps: Rekey.RekeyTally = {}
      // Whether the aggregates holding this one's current keys have been judged first.
      let yielded = false
      // The aggregate left as it is, reported: with what it moved before it found that.
      const leftAsIs = (conflicts: Rekey.RekeyTally["conflicts"] & {}): Rekey.RekeyTally => ({
        ...(movedRows > 0 && { moved: { aggregate: movedRows } }),
        ...(rewrittenRows > 0 && { indexKeysRewritten: rewrittenRows }),
        ...gaps,
        conflicts,
      })
      for (let attempt = 0; attempt < REKEY_ATTEMPTS; attempt++) {
        const read: Array<Record<string, AttributeValue>> = []
        const fetched = yield* fetchPartition(key, "rekey", { stored: read, from })
        const { client, tableConfig, pkValue } = fetched
        // The rows under the old partition are the aggregate's only while its root is there. Once
        // the root has left — moved by a run started at the same time — another aggregate's move
        // can bring its rows there (the old partition is where its values compose a key now): they
        // are that aggregate's, not this one's, and this one is read from its current partition
        // alone (#240).
        const rootAtFrom =
          from !== undefined &&
          read.some(
            (item) =>
              item[config.pk.field]?.S === from &&
              item.sk?.S === rekeyRootSk &&
              item.__edd_e__?.S === config.root.entityType &&
              partitionUnder(config.schema, rootKeyAsRead(fromAttributeMap(item))) ===
                partitionUnder(config.schema, key),
          )
        const at = rootAtFrom ? from : undefined
        const allItems =
          at === from
            ? fetched.allItems
            : fetched.allItems.filter((item) => item[config.pk.field] !== from)
        const stored = at === from ? read : read.filter((item) => item[config.pk.field]?.S !== from)
        const done = (rows: number): Rekey.RekeyTally => {
          const unchanged = Math.max(0, rows - movedRows - rewrittenRows)
          return {
            ...(unchanged > 0 && { unchanged }),
            ...(movedRows > 0 && { moved: { aggregate: movedRows } }),
            ...(rewrittenRows > 0 && { indexKeysRewritten: rewrittenRows }),
            ...gaps,
          }
        }
        // Gone since the scan read it: deleted by a write.
        if (allItems.length === 0) return done(0)

        // A write moving the aggregate between the reads of its two partitions shows its
        // rows under both, and they can't be assembled or placed: with rows in both, read
        // again, and while a row read under the old partition has gone from it, retry.
        const atFrom = allItems.filter((item) => item[config.pk.field] === at)
        if (at !== undefined && atFrom.length > 0 && atFrom.length < allItems.length) {
          const again = yield* fetchPartition(key, "rekey", { from: at })
          const held = new Set(
            again.allItems
              .filter((item) => item[config.pk.field] === at)
              .map((item) => String(item.sk)),
          )
          if (atFrom.some((item) => !held.has(String(item.sk)))) continue
        }

        const current = yield* assembleAggregate(
          assembly,
          rootNode,
          allItems,
          contextFields,
          key,
          aggregateName,
          systemAttrs,
        )
        const assembled = { ...(current as object) } as Record<string, unknown>
        const groups = yield* decomposeAggregate(
          assembled,
          rootNode,
          contextFields,
          rootEncoders,
          aggregateName,
          config.schema,
          undefined,
          "keep",
        )
        // Two rows of one element that differ (#241): reported, naming both, and the aggregate left
        // as it is. Any other key two items compose fails it as before.
        const decomposed = groups.flatMap((group) => group.items)
        const rowAtSk = new Map<string, Record<string, unknown>>()
        for (const item of allItems) {
          if (item[config.pk.field] === pkValue) rowAtSk.set(String(item.sk), item)
        }
        const doubled = doubledKeys(decomposed, config.schema, (sk) => rowAtSk.get(sk))
        if (doubled.size > 0) {
          // A write moving the group during the read shows its rows under both texts too: only
          // while the row under 1.40.0's is still there.
          const held = yield* Effect.forEach([...doubled.values()], (sk) =>
            client
              .getItem({
                TableName: tableConfig.name,
                Key: toAttributeMap({ [config.pk.field]: pkValue, sk }),
                ConsistentRead: true,
              })
              .pipe(Effect.map(({ Item }) => Item !== undefined)),
          )
          if (held.some((still) => !still)) continue
          return leftAsIs(
            [...doubled].map(([to, from]) => ({
              member: aggregateName,
              kind: "aggregate" as const,
              reason: "bothKeys" as const,
              key: { [config.pk.field]: pkValue, sk: from },
              target: { [config.pk.field]: pkValue, sk: to },
              message:
                "Two rows of one element, one under the key text 1.40.0 composed and one under " +
                "this release's, hold different values, as a 1.40.0 writer leaves a group this " +
                "release keyed, so which is the element can't be told: the aggregate is left as it " +
                "is. Update it stating the elements the group should hold, one for each key.",
            })),
          )
        }
        yield* refuseSharedSortKeys(decomposed, config.schema, aggregateName)
        const rows = locateRows(
          groups,
          buildDynamoItems(groups, config, pkValue, undefined, keyRecord),
          allItems,
          pkValue,
          at,
        )
        // A row under 1.40.0's text that is a copy of the element's row under this release's
        // (#241): deleted, as the move of a row whose key is already held by itself.
        const copies = new Set(
          rows.flatMap((row, r) =>
            row.placement === "both" &&
            row.atOld !== undefined &&
            row.atCurrent !== undefined &&
            copiesOfOneElement(row.item.node, row.atOld, row.atCurrent, systemAttrs)
              ? [r]
              : [],
          ),
        )
        const bothKeys = rows.filter(
          (row, r) => (row.placement === "both" && !copies.has(r)) || row.placement === "ambiguous",
        )
        if (bothKeys.length > 0) {
          // In one partition, a move during the read shows a row at both keys too: it's
          // only under both while it's still under its old key.
          const held = yield* Effect.forEach(bothKeys, (row) =>
            client
              .getItem({
                TableName: tableConfig.name,
                Key: toAttributeMap({ [config.pk.field]: row.old.pk, sk: row.old.sk }),
                ConsistentRead: true,
              })
              .pipe(Effect.map(({ Item }) => Item !== undefined)),
          )
          if (held.some((still) => !still)) continue
          return leftAsIs(
            bothKeys.map((row) => ({
              member: aggregateName,
              kind: "aggregate" as const,
              reason: "bothKeys" as const,
              key: { [config.pk.field]: row.old.pk, sk: row.old.sk },
              target: { [config.pk.field]: row.current.pk, sk: row.current.sk },
              message:
                row.placement === "both"
                  ? "The row is also stored under its current key: the aggregate is left as it is."
                  : "Its rows' keys overlap across key text, and which row is stored under which " +
                    "key can't be told from the keys held: the aggregate is left as it is.",
            })),
          )
        }

        // A row whose current key holds another's row (another aggregate's, sharing the partition,
        // #240) moves once that row has: what holds it is judged first, as the scan would judge it
        // (`yieldTo`), and the aggregate read again. A row still there, or one held by what waits
        // on this aggregate in turn, leaves the aggregate as it is, reported.
        const sources = new Set(
          rows.flatMap((row) =>
            row.placement === "old" ? [positionOf(row.old.pk, row.old.sk)] : [],
          ),
        )
        const blocked = rows.filter(
          (row) =>
            row.placement === "old" &&
            row.atCurrent !== undefined &&
            !sources.has(positionOf(row.current.pk, row.current.sk)),
        )
        if (blocked.length > 0) {
          let waited = false
          let loop = false
          if (!yielded) {
            yielded = true
            const raw = new Map(
              stored.map((item) => [
                positionOf(item[config.pk.field]?.S ?? "", item.sk?.S ?? ""),
                item,
              ]),
            )
            for (const row of blocked) {
              const there = raw.get(positionOf(row.current.pk, row.current.sk))
              if (there === undefined) continue
              const judged = yield* ctx.yieldTo(there, stored)
              if (judged === "loop") loop = true
              if (judged === "settled") waited = true
            }
          }
          if (waited && !loop) continue
          return leftAsIs(
            blocked.map((row) => ({
              member: aggregateName,
              kind: "aggregate" as const,
              reason: loop ? ("contended" as const) : ("taken" as const),
              key: { [config.pk.field]: row.old.pk, sk: row.old.sk },
              target: { [config.pk.field]: row.current.pk, sk: row.current.sk },
              message: loop
                ? Rekey.LOOP_MESSAGE
                : "Another row is stored where this one belongs: the aggregate is left as it is.",
            })),
          )
        }

        // With `ownsRows`, every row of its types it reads is the aggregate's (DESIGN.md §7 "Which
        // rows in its partition are an aggregate's"), and it moves exactly what it moves without the
        // option: the rows its value decomposes to. Where any other row of its types would go can't
        // be told from what's stored, so it isn't moved. One whose own partition key changes would
        // be left behind in the old partition: the aggregate is left as it is, reported `failed`.
        // Otherwise the row stays where the aggregate reads it, counted `unrecognizedKey`. Without
        // `ownsRows`, nothing here applies.
        const placed = new Set<string>()
        for (const row of rows) {
          if (row.placement === "old") placed.add(positionOf(row.old.pk, row.old.sk))
          if (row.placement === "current") placed.add(positionOf(row.current.pk, row.current.sk))
        }
        const unplaced: Array<Position> = []
        for (const item of ownsRows ? allItems : []) {
          if (!ownedTypes.has(String(item.__edd_e__))) continue
          const at = { pk: String(item[config.pk.field]), sk: String(item.sk) }
          if (!placed.has(positionOf(at.pk, at.sk))) unplaced.push(at)
        }
        const stranded = unplaced.filter((at) => at.pk !== pkValue)
        if (stranded.length > 0) {
          return leftAsIs(
            stranded.map((at) => ({
              member: aggregateName,
              kind: "aggregate" as const,
              reason: "failed" as const,
              key: { [config.pk.field]: at.pk, sk: at.sk },
              target: undefined,
              message:
                "The aggregate owns its rows (`ownsRows`), and this one isn't a row its value " +
                "decomposes to, so where it goes can't be told. Moving the rest would leave it in " +
                "the old partition: the aggregate is left as it is.",
            })),
          )
        }
        const left: Rekey.RekeyTally =
          unplaced.length > 0 ? { skipped: { unrecognizedKey: unplaced.length } } : {}
        // Roots holding a list key their values no longer compose (#305 §10.2): left, counted.
        let listKeysLeft = 0
        const tally = (rows: number): Rekey.RekeyTally => ({
          ...done(rows),
          ...left,
          ...(listKeysLeft > 0 && { listKeysLeft }),
        })
        // A row at its current key that this run put there (another aggregate holding it moved it)
        // was counted where it moved: not again here as unchanged.
        const counted = rows.filter(
          (row) =>
            row.placement !== "current" ||
            !ctx.placed(toAttributeMap({ [config.pk.field]: row.current.pk, sk: row.current.sk })),
        ).length

        // Each row's write keeps the `created` and `updated` of the row it moves.
        const createdField = stampFields?.createdAt ?? null
        const updatedField = stampFields?.updatedAt ?? null
        const keptCreated = new Map<string, unknown>()
        const keptUpdated = new Map<string, unknown>()
        for (const row of rows) {
          const was = row.placement === "old" ? row.atOld : row.atCurrent
          if (was === undefined) continue
          if (createdField !== null && ownValue(was, createdField) !== undefined) {
            keptCreated.set(row.current.sk, ownValue(was, createdField))
          }
          if (updatedField !== null && ownValue(was, updatedField) !== undefined) {
            keptUpdated.set(row.current.sk, ownValue(was, updatedField))
          }
        }
        const packedGroups = yield* packAggregateGroups(
          groups,
          packedByType,
          aggregateName,
          "update",
        )
        const rekeyedAt = yield* DateTime.now
        // A root rewritten in place keeps the attributes it holds (#305 §6.2, B27).
        const rootInPlace = rows.find(
          (row) => row.placement === "current" && row.current.sk === rootSortKey,
        )?.atCurrent
        // A list key over a stamp that root doesn't hold is composed from the stamp this run made
        // up, which an in-place rewrite doesn't store: the root stays out of the list, as the sparse
        // rule leaves it, until a write stores the stamp and its key together. A list key it holds
        // (1.50.1's rekey wrote one) is left and counted.
        const listOverMadeUpStamp =
          config.list !== undefined &&
          rootInPlace !== undefined &&
          [createdField, updatedField].some(
            (stamp) =>
              stamp !== null &&
              [...config.list!.pk.composite, ...config.list!.sk.composite].includes(stamp) &&
              ownValue(rootInPlace, stamp) === undefined,
          )
        const builtGroups = yield* composeOrFail("rekey", () =>
          buildDynamoItems(
            packedGroups,
            config,
            pkValue,
            assembled,
            keyRecord,
            stampFor(rekeyedAt, keptCreated, keptUpdated),
            undefined,
            rootInPlace,
          ),
        )
        const built = builtGroups.flatMap((group) => group.items)
        const storedAt = new Map(
          stored.map((item) => [
            positionOf(item[config.pk.field]?.S ?? "", item.sk?.S ?? ""),
            item,
          ]),
        )
        // A root whose values a Z-order list can't place (#305 §10.2, a literal no longer listed):
        // the aggregate is left as it is, its other rows included, and the run goes on.
        const unplaceable = builtGroups.find(
          (group) => group.unplaceable !== undefined,
        )?.unplaceable
        if (unplaceable !== undefined && config.list !== undefined) {
          return {
            ...left,
            ...leftAsIs([
              {
                member: aggregateName,
                kind: "aggregate" as const,
                reason: "uncomposable" as const,
                key: { [config.pk.field]: pkValue, sk: rootSortKey },
                target: undefined,
                message:
                  `Its root's values compose no key of list "${config.list.name}": ` +
                  `${unplaceable.message} The aggregate is left as it is. List the value in the ` +
                  "declaration, or change the root's value, and run rekey again.",
              },
            ]),
          }
        }
        // A list key the root holds that its values no longer compose is left, and counted.
        const rootStored = storedAt.get(positionOf(pkValue, rootSortKey))
        const rootBuilt = built.find(
          (item) => item.sk?.S === rootSortKey && item.__edd_e__?.S === config.root.entityType,
        )
        if (
          config.list !== undefined &&
          rootStored !== undefined &&
          rootBuilt !== undefined &&
          [config.list.pk.field, config.list.sk.field].some(
            (field) =>
              rootStored[field] !== undefined &&
              (rootBuilt[field] === undefined || listOverMadeUpStamp),
          )
        ) {
          listKeysLeft = 1
        }
        // Rekey's backstop (#179, design §11.10): a row holding a blob pointer never moves, nor is
        // it deleted as a copy of a row at its current key. Its objects are named from its key
        // text, so moved it would name objects no write of its new key made. Offloading requires
        // `escapeKeys: true`, under which such a row is only ever written at its final key text:
        // judged on the row as read, dry run or not, before anything is written. Any well-formed
        // pointer, at any depth, whatever the edge entities now declare.
        for (const [r, row] of rows.entries()) {
          if (row.placement !== "old" && !copies.has(r)) continue
          const read = storedAt.get(positionOf(row.old.pk, row.old.sk))
          const attribute = BlobLedger.pointerAttributeOf(read)
          if (attribute !== undefined) {
            return yield* Rekey.refusePointerRow(
              `Aggregate "${aggregateName}"`,
              { [config.pk.field]: row.old.pk, sk: row.old.sk },
              attribute,
            )
          }
        }
        // An aggregate is left as it is, reported, only while nothing of it has moved. One already
        // part-moved, in this run or a run cut short, is finished under the strongest guard that
        // fits, as 1.39.0 finished it: left across two keys, a read under either misses rows.
        const partMoved =
          movedRows > 0 ||
          rows.some(
            (row) =>
              row.placement === "current" &&
              positionOf(row.old.pk, row.old.sk) !== positionOf(row.current.pk, row.current.sk),
          )
        const unprovableHere: UnprovableRow = partMoved ? "strongest" : unprovable
        // The row as read, whole, with every attribute its entity type can hold and it didn't
        // still absent: 1.39.0's guard with those appended. A row too wide for that is guarded on
        // its `updatedAt` when the library stamps one on it, held or absent (`preferredGuard`),
        // with what else fits; otherwise `unprovableHere` decides, and `undefined` is a row
        // reported.
        // What a move under each guard can miss ({@link Table.RekeyGuardGaps}), by position.
        const gapAt = new Map<string, "stamp" | "strongest">()
        const guardOf = (at: { readonly pk: string; readonly sk: string }, r: number) => {
          const read = storedAt.get(positionOf(at.pk, at.sk)) ?? {}
          const entityType = built[r]!.__edd_e__?.S ?? ""
          const absent = writableAttributes.get(entityType) ?? []
          const prefer = updatedField === null ? [] : [updatedField]
          const whole = wholeRowGuard(read, config.pk.field, prefer, [], absent)
          if (whole !== undefined) return whole
          if (updatedField !== null && stampsUpdated.has(entityType)) {
            gapAt.set(positionOf(at.pk, at.sk), "stamp")
            return preferredGuard(read, config.pk.field, prefer, absent)
          }
          switch (unprovableHere) {
            case "report":
              return undefined
            case "strongest":
              gapAt.set(positionOf(at.pk, at.sk), "strongest")
              return asReadGuard(read, config.pk.field, prefer)
          }
        }
        const keyOf = (at: { readonly pk: string; readonly sk: string }) =>
          toAttributeMap({ [config.pk.field]: at.pk, sk: at.sk })
        // A custom `decompose`'s row is written as stored, its keys and its collection sort key
        // copy replaced: decomposing the value read back needn't give the attributes it holds (one
        // renaming a transformed field would store it decoded once more on every run).
        const mirror =
          config.collection.index !== undefined && config.collection.sk !== undefined
            ? config.collection.sk.field
            : undefined
        const itemOf = (r: number): Record<string, AttributeValue> => {
          const row = rows[r]!
          const at = row.placement === "old" ? row.old : row.current
          if (!row.custom) {
            const item = built[r]!
            if (
              versionField === undefined ||
              item.sk?.S !== rootSortKey ||
              item.__edd_e__?.S !== config.root.entityType
            ) {
              return item
            }
            // A versioned root moves with its version and incarnation token as read (#168): built
            // from the model, it holds the version only where the model declares it, and the
            // token never, so a moved root would read as version 0 and a new incarnation.
            const read = storedAt.get(positionOf(at.pk, at.sk)) ?? {}
            const held = [versionField, INCARNATION_TOKEN]
            const moved: Record<string, AttributeValue> = Object.fromEntries(
              Object.entries(item).filter(([name]) => !held.includes(name)),
            )
            for (const name of held) {
              const value = read[name]
              if (value !== undefined) moved[name] = value
            }
            return moved
          }
          return {
            ...storedAt.get(positionOf(at.pk, at.sk)),
            [config.pk.field]: { S: row.current.pk },
            sk: { S: row.current.sk },
            ...(mirror !== undefined && { [mirror]: { S: row.current.sk } }),
          }
        }

        type Move = {
          readonly from: { readonly pk: string; readonly sk: string }
          readonly to: { readonly pk: string; readonly sk: string }
          readonly items: ReadonlyArray<TransactWriteItem>
          readonly gap?: "stamp" | "strongest" | undefined
        }
        const moves: Array<Move> = []
        // In-place index key rewrites, each with the gap its guard leaves (#305 §10.2, B26).
        const rewrites: Array<{
          readonly at: { readonly pk: string; readonly sk: string }
          readonly gap: "stamp" | "strongest" | undefined
          readonly items: ReadonlyArray<TransactWriteItem>
        }> = []
        const unguarded: Array<Pick<Move, "from" | "to">> = []
        for (const [r, row] of rows.entries()) {
          if (copies.has(r)) {
            const guard = guardOf(row.old, r)
            if (guard === undefined) {
              unguarded.push({ from: row.old, to: row.current })
              continue
            }
            moves.push({
              from: row.old,
              to: row.current,
              items: [{ Delete: { TableName: tableConfig.name, Key: keyOf(row.old), ...guard } }],
            })
            continue
          }
          if (row.placement === "old") {
            const guard = guardOf(row.old, r)
            if (guard === undefined) {
              unguarded.push({ from: row.old, to: row.current })
              continue
            }
            moves.push({
              from: row.old,
              to: row.current,
              gap: gapAt.get(positionOf(row.old.pk, row.old.sk)),
              items: [
                {
                  Put: {
                    TableName: tableConfig.name,
                    Item: itemOf(r),
                    ConditionExpression: "attribute_not_exists(#pk)",
                    ExpressionAttributeNames: { "#pk": config.pk.field },
                  },
                },
                {
                  Delete: {
                    TableName: tableConfig.name,
                    Key: keyOf(row.old),
                    ...guard,
                  },
                },
              ],
            })
            continue
          }
          if (row.placement !== "current" || row.atCurrent === undefined) continue
          const item = itemOf(r)
          // The root's list key over a stamp it doesn't hold isn't written (above).
          const rootOverMadeUpStamp =
            listOverMadeUpStamp &&
            item.sk?.S === rootSortKey &&
            item.__edd_e__?.S === config.root.entityType
          const stale = staleIndexFields(item, row.atCurrent).filter(
            (field) =>
              !rootOverMadeUpStamp ||
              (field !== config.list!.pk.field && field !== config.list!.sk.field),
          )
          if (stale.length === 0) continue
          const guard = guardOf(row.current, r)
          const rewriteGap = gapAt.get(positionOf(row.current.pk, row.current.sk))
          if (guard === undefined) {
            unguarded.push({ from: row.current, to: row.current })
            continue
          }
          const names: Record<string, string> = { ...guard.ExpressionAttributeNames }
          const values: Record<string, AttributeValue> = { ...guard.ExpressionAttributeValues }
          const sets = stale.map((field, i) => {
            names[`#x${i}`] = field
            values[`:x${i}`] = item[field]!
            return `#x${i} = :x${i}`
          })
          rewrites.push({
            at: row.current,
            gap: rewriteGap,
            items: [
              {
                Update: {
                  TableName: tableConfig.name,
                  Key: keyOf(row.current),
                  UpdateExpression: `SET ${sets.join(", ")}`,
                  ConditionExpression: guard.ConditionExpression,
                  ExpressionAttributeNames: names,
                  ExpressionAttributeValues: values,
                },
              },
            ],
          })
        }
        // Nothing of it has moved (`unprovableHere`): an unguarded row leaves the aggregate as is.
        if (unguarded.length > 0) {
          return {
            ...left,
            ...leftAsIs(
              unguarded.map((row) => ({
                member: aggregateName,
                kind: "aggregate" as const,
                reason: "unguarded" as const,
                key: { [config.pk.field]: row.from.pk, sk: row.from.sk },
                target: { [config.pk.field]: row.to.pk, sk: row.to.sk },
                message: `${Rekey.UNGUARDED_MESSAGE} Its aggregate's other rows are left with it.`,
              })),
            ),
          }
        }
        if (moves.length === 0 && rewrites.length === 0) return tally(counted)

        // In waves: a row moves once no row still to move is stored at its
        // current key, and the root once nothing else is left: while it's under the old partition
        // the next run finds the aggregate there. Each move's Put and Delete share a transaction;
        // a transaction takes the units in order while it is within DynamoDB's limits on one
        // (`packRequests`: 100 actions, 4 MB of item size, 16 MB of body), and at least one.
        const shape = transactWriteShape(yield* Capacity.requestFields)
        const units: Array<
          | {
              readonly kind: "move"
              readonly items: ReadonlyArray<TransactWriteItem>
              readonly gap?: "stamp" | "strongest" | undefined
              readonly from: Move["from"]
              readonly to: Move["to"]
            }
          | {
              readonly kind: "rewrite"
              readonly items: ReadonlyArray<TransactWriteItem>
              readonly gap: "stamp" | "strongest" | undefined
              readonly at: { readonly pk: string; readonly sk: string }
            }
        > = rewrites.map((rewrite) => ({ kind: "rewrite" as const, ...rewrite }))
        let pending = moves
        let lost = false
        while (!lost && (pending.length > 0 || units.length > 0)) {
          const sources = new Set(pending.map((move) => positionOf(move.from.pk, move.from.sk)))
          const wave = pending.filter(
            (move) =>
              !sources.has(positionOf(move.to.pk, move.to.sk)) &&
              (pending.length === 1 || move.from.sk !== rekeyRootSk),
          )
          // Moves whose keys cycle: `placeRows` leaves such rows ambiguous, so
          // none reach here — reported below if one ever does.
          if (wave.length === 0 && units.length === 0) break
          pending = pending.filter((move) => !wave.includes(move))
          units.push(
            ...wave.map((move) => ({
              kind: "move" as const,
              items: move.items,
              gap: move.gap,
              from: move.from,
              to: move.to,
            })),
          )
          const chunks = packRequests(
            units.splice(0),
            (unit) => transactWriteUnit(unit.items),
            shape,
          )
          for (const chunk of chunks) {
            const items = chunk.flatMap((unit) => unit.items)
            // A dry run plans the write, as the run would send it (`plan`), and reads its plan.
            const written = ctx.dryRun
              ? ctx.plan(items)
              : yield* client.transactWriteItems({ TransactItems: items }).pipe(
                  Effect.as(true),
                  Effect.catch((error: DynamoClientError) =>
                    isAwsTransactionCancelled(error.cause)
                      ? Effect.succeed(false)
                      : Effect.fail(error),
                  ),
                )
            if (!written) {
              lost = true
              break
            }
            for (const unit of chunk) {
              if (unit.kind === "move") {
                movedRows++
                gaps = Rekey.mergeTallies(
                  gaps,
                  Rekey.guardGap(ctx, unit.gap, {
                    member: aggregateName,
                    kind: "aggregate",
                    key: { [config.pk.field]: unit.from.pk, sk: unit.from.sk },
                    target: { [config.pk.field]: unit.to.pk, sk: unit.to.sk },
                  }),
                )
              } else {
                rewrittenRows++
                // A rewrite under a guard that can miss a write counts its gap, as a move does.
                const at = { [config.pk.field]: unit.at.pk, sk: unit.at.sk }
                gaps = Rekey.mergeTallies(
                  gaps,
                  Rekey.guardGap(ctx, unit.gap, {
                    member: aggregateName,
                    kind: "aggregate",
                    key: at,
                    target: at,
                  }),
                )
              }
            }
          }
        }
        // A write landed in between: read the aggregate again.
        if (lost) continue
        if (pending.length === 0) return tally(counted)
        return {
          ...tally(counted - pending.length),
          conflicts: pending.map((move) => ({
            member: aggregateName,
            kind: "aggregate" as const,
            reason: "failed" as const,
            key: { [config.pk.field]: move.from.pk, sk: move.from.sk },
            target: { [config.pk.field]: move.to.pk, sk: move.to.sk },
            message: "Its keys cycle with another row's: neither can move first.",
          })),
        }
      }
      return {
        ...(movedRows > 0 && { moved: { aggregate: movedRows } }),
        ...(rewrittenRows > 0 && { indexKeysRewritten: rewrittenRows }),
        ...gaps,
        conflicts: [
          {
            member: aggregateName,
            kind: "aggregate" as const,
            reason: "contended" as const,
            key,
            target: undefined,
            message: "Concurrent writes changed the aggregate on every attempt to move it.",
          },
        ],
      }
    })

  // rekey (#171, #183): the aggregate's part in `db.tables.<Table>.rekey()`. Its rows move together
  // ({@link rekeyCore}): the scan's root row runs the move, once per partition per run. A row below
  // the root moves with it; with no root in its partition there's no aggregate to move it with, and
  // it's reported ({@link rekeyFinish}).
  const rekeyTypes = (() => {
    const types = new Set<string>()
    const walk = (node: ResolvedNode): void => {
      types.add(node.entityType)
      for (const child of node.children) walk(child)
    }
    walk(rootNode)
    return [...types]
  })()
  const rekeyPrefix = composeCollectionKey(config.schema, config.collection.name, [])
  const rekeyRootSk = composeKey(config.schema, config.root.entityType, [])
  const rekeyUnit = (pk: string) => Rekey.identity("aggregate", aggregateName, pk)

  const rootItemAt = (tableName: string, pk: string) =>
    Effect.flatMap(Capacity.client, (client) =>
      client.getItem({
        TableName: tableName,
        Key: toAttributeMap({ [config.pk.field]: pk, sk: rekeyRootSk }),
        ConsistentRead: true,
      }),
    )

  /** The partition key a row's values compose under `under`; none if they compose no key. */
  const partitionUnder = (under: DynamoSchemaModule.DynamoSchema, row: Record<string, unknown>) => {
    try {
      return collectionPkUnder(under, row)
    } catch {
      return undefined
    }
  }

  /**
   * Is `pk` a partition key a root row's values have composed: under each setting's text, and with
   * a numeric composite as either kind (`CompositeCodec.kindReadingOf`), the other kind read from
   * the digits the row stored. The current text comes first, and a root under it composes nothing
   * more.
   */
  const holdsPartition = (
    row: Record<string, AttributeValue>,
    key: Record<string, unknown>,
    pk: string,
  ): boolean => {
    const record = keyRecord(key)
    // Its zones under the names they were given, as 1.38.0 to 1.40.0 keyed them on Effect 4.1.3: a
    // rekey-only reading (`givenZoneReading`).
    const readings = keyReadings(record, [
      givenZoneReading(record, fromAttributeMap(row) as Record<string, unknown>),
    ])
    return [
      config.schema,
      KeyText136.schema136(config.schema),
      KeyText136.schema137(config.schema),
      KeyText136.schemaEscaped(config.schema),
    ].some((under) =>
      readings.some(
        (reading) =>
          kindReadingOf(
            reading,
            config.pk.composite,
            (field) => ownValue(row, field)?.N,
            ({ record }) =>
              composeCollectionKey(
                config.schema,
                config.collection.name,
                KeyComposer.extractKeyComposites(under, {}, config.pk.composite, record),
              ),
            pk,
          ) !== undefined,
      ),
    )
  }

  /**
   * The root of another aggregate at `pk`, stored there under text its values no longer compose:
   * it moves first, or this move's rows would land in its partition.
   */
  const staleRootAt = (tableName: string, pk: string) =>
    Effect.map(rootItemAt(tableName, pk), ({ Item }) =>
      Item === undefined ||
      partitionUnder(config.schema, rootKeyAsRead(fromAttributeMap(Item))) === pk
        ? undefined
        : Item,
    )

  /**
   * What a run has learned, within its journal's capacity ({@link Rekey.RekeyRowContext.keep}): the
   * partitions holding a root or about to, each as its {@link digest}, so each edge row in one costs
   * no read of its own; and the keys of the rows found in a partition with no root. A partition the
   * run has no room for costs its edge rows a read each.
   */
  const rekeyRuns = new WeakMap<
    Rekey.RekeyRowContext,
    {
      readonly rooted: Set<string>
      readonly rootless: Array<Record<string, AttributeValue>>
    }
  >()
  const rekeyRunOf = (ctx: Rekey.RekeyRowContext) => {
    const known = rekeyRuns.get(ctx) ?? { rooted: new Set<string>(), rootless: [] }
    rekeyRuns.set(ctx, known)
    return known
  }

  /** `pk` holds a root, or is about to. */
  const markRooted = (ctx: Rekey.RekeyRowContext, pk: string) => {
    const { rooted } = rekeyRunOf(ctx)
    const key = digest(pk)
    if (!rooted.has(key) && ctx.keep()) rooted.add(key)
  }

  const rekeyRowBelowRoot = (
    row: Record<string, AttributeValue>,
    pk: string,
    ctx: Rekey.RekeyRowContext,
  ) =>
    Effect.gen(function* () {
      // The move of an aggregate rooted in its partition, or moving there, may take it after this
      // visit: whichever aggregate that is, it's kept as counted.
      ctx.awaitsMove(row)
      const { rooted, rootless } = rekeyRunOf(ctx)
      if (rooted.has(digest(pk))) return {}
      const { Item } = yield* rootItemAt(ctx.tableName, pk)
      if (Item !== undefined) {
        markRooted(ctx, pk)
        return {}
      }
      if (ctx.keep()) {
        rootless.push({ [config.pk.field]: row[config.pk.field]!, sk: row.sk! })
      }
      return {}
    })

  /**
   * A row with no root in its partition, once everything is scanned: a root may have moved it on,
   * or be on its way to it (a run cut short moves the root last), in any order the scan met them,
   * and a dry run decides the same. Its values don't say whose it is unless the aggregate's context
   * holds them, so with no root at all there's no aggregate to move it with, and it's reported.
   *
   * A run that hasn't read the whole table can't say there's no root: a root at its old key, on a
   * page this run didn't read, names this partition only when the scan reaches it. So it reports
   * the row as unjudged, and a run over the whole table judges it.
   */
  const rekeyFinish = (
    ctx: Rekey.RekeyRowContext,
  ): Effect.Effect<Rekey.RekeyTally, DynamoClientError, DynamoClient | TableConfig> =>
    Effect.gen(function* () {
      const { rooted, rootless } = rekeyRunOf(ctx)
      const client = yield* Capacity.client
      let left = 0
      for (const row of rootless) {
        if (rooted.has(digest(row[config.pk.field]!.S!))) continue
        const { Item } = yield* client.getItem({
          TableName: ctx.tableName,
          Key: { [config.pk.field]: row[config.pk.field]!, sk: row.sk! },
          ConsistentRead: true,
        })
        if (Item !== undefined) left++
      }
      if (left === 0) return {}
      return { skipped: ctx.sawWholeTable() ? { unrecognizedKey: left } : { rootNotSeen: left } }
    })

  /**
   * The unit a root row is judged as (its stored partition's: `rekeyUnit`) and its judgment, the
   * aggregate's move; or, for a root nothing can place, its tally.
   */
  const rootWork = (
    row: Record<string, AttributeValue>,
    ctx: Rekey.RekeyRowContext,
  ):
    | {
        readonly unit: string
        readonly work: Effect.Effect<
          Rekey.RekeyTally,
          DynamoClientError,
          DynamoClient | TableConfig
        >
      }
    | { readonly tally: Rekey.RekeyTally } => {
    const pk = row[config.pk.field]!.S!
    const key = rootKeyAsRead(fromAttributeMap(row) as Record<string, unknown>)
    const current = partitionUnder(config.schema, key)
    // Under none of the keys its values have had: nothing here can place it.
    if (current === undefined || !holdsPartition(row, key, pk)) {
      return { tally: { skipped: { unrecognizedKey: 1 } } }
    }
    markRooted(ctx, pk)
    markRooted(ctx, current)
    return { unit: rekeyUnit(pk), work: rekeyRoot(key, pk, current, ctx) }
  }

  /** Judge the root `row` as the scan does: its unit's verdict, or `undefined` for a root left. */
  const judgeRoot = (row: Record<string, AttributeValue>, ctx: Rekey.RekeyRowContext) => {
    const judged = rootWork(row, ctx)
    return "unit" in judged
      ? ctx.judge(aggregateName, judged.unit, judged.work)
      : Effect.succeed(undefined)
  }

  const rekeyRoot = (
    key: Record<string, unknown>,
    pk: string,
    current: string,
    ctx: Rekey.RekeyRowContext,
  ): Effect.Effect<Rekey.RekeyTally, DynamoClientError, DynamoClient | TableConfig> =>
    Effect.gen(function* () {
      const from = pk === current ? undefined : pk
      // The chain: another aggregate may still be stored where this one goes (`foo%20bar`'s old
      // row where `foo bar`'s current one belongs). It's judged first, as its own unit; it leaves
      // no row in this one's way, and nothing is overwritten or merged whichever the scan reached
      // first. One still there, or one waiting on this aggregate in turn, leaves this one as it is.
      if (from !== undefined) {
        const stale = yield* staleRootAt(ctx.tableName, current)
        if (stale !== undefined) {
          const judged = yield* judgeRoot(stale, ctx)
          if (judged === "loop" || (yield* staleRootAt(ctx.tableName, current)) !== undefined) {
            return {
              conflicts: [
                {
                  member: aggregateName,
                  kind: "aggregate" as const,
                  reason: judged === "loop" ? ("contended" as const) : ("taken" as const),
                  key: { [config.pk.field]: pk, sk: rekeyRootSk },
                  target: { [config.pk.field]: current, sk: rekeyRootSk },
                  message:
                    judged === "loop"
                      ? Rekey.LOOP_MESSAGE
                      : "Another aggregate's root is stored where this one's belongs.",
                },
              ],
            }
          }
        }
      }
      return yield* rekeyCore(key, ctx, from).pipe(
        Effect.catch(
          (
            error: AggregateWriteError | BlobStoreError,
          ): Effect.Effect<Rekey.RekeyTally, DynamoClientError> => {
            if (Rekey.isDynamoClientError(error)) return Effect.fail(error)
            const assembly = error._tag === "AggregateAssemblyError" ? error.reason : undefined
            // Gone since the scan read it: deleted by a write.
            if (assembly === "Missing root item") return Effect.succeed({})
            // A root under both partition keys (its sort key is fixed, so one
            // partition holds one): neither copy is judged.
            const both = assembly === "Multiple root items found"
            // What went wrong, as the error says it: a tagged error's own message is empty.
            const detail =
              error._tag === "AggregateAssemblyError" ||
              error._tag === "AggregateDecompositionError"
                ? error.reason
                : error._tag === "ValidationError"
                  ? String(error.cause ?? error.message)
                  : error.message
            return Effect.succeed({
              conflicts: [
                {
                  member: aggregateName,
                  kind: "aggregate" as const,
                  reason: both ? ("bothKeys" as const) : ("failed" as const),
                  key: { [config.pk.field]: pk, sk: rekeyRootSk },
                  target: { [config.pk.field]: current, sk: rekeyRootSk },
                  message: both
                    ? "The aggregate's root is also stored under its current key."
                    : `${error._tag}: ${detail}`,
                },
              ],
            })
          },
        ),
      )
    })

  const rekeyRow = (
    row: Record<string, AttributeValue>,
    ctx: Rekey.RekeyRowContext,
  ): Effect.Effect<Rekey.RekeyTally | undefined, DynamoClientError, DynamoClient | TableConfig> =>
    Effect.gen(function* () {
      const pk = row[config.pk.field]?.S
      if (pk === undefined || (pk !== rekeyPrefix && !pk.startsWith(`${rekeyPrefix}#`))) {
        return undefined
      }
      if (row.sk?.S !== rekeyRootSk || row.__edd_e__?.S !== config.root.entityType) {
        return yield* rekeyRowBelowRoot(row, pk, ctx)
      }
      // Judged as its partition's unit, counted when it settles (`judge`).
      const judged = rootWork(row, ctx)
      if (!("unit" in judged)) return judged.tally
      yield* ctx.judge(aggregateName, judged.unit, judged.work)
      return {}
    })

  /**
   * A row read with `rows` (as stored, the partitions its reader read), that the reader found
   * where one of its own belongs: if it's a row of an aggregate of this kind rooted in its
   * partition — one its value, assembled from those rows, decomposes to at that key — that
   * aggregate is judged, as the scan would judge its root (`yieldTo`). Nothing is read: the rows
   * are the reader's.
   */
  const rekeyHolder = (
    row: Record<string, AttributeValue>,
    rows: ReadonlyArray<Record<string, AttributeValue>>,
    ctx: Rekey.RekeyRowContext,
  ): Effect.Effect<Rekey.Judged | undefined, DynamoClientError, DynamoClient | TableConfig> =>
    Effect.gen(function* () {
      const pk = row[config.pk.field]?.S
      const sk = row.sk?.S
      if (pk === undefined || sk === undefined) return undefined
      if (!ownedTypes.has(row.__edd_e__?.S ?? "")) return undefined
      const root = rows.find(
        (item) =>
          item[config.pk.field]?.S === pk &&
          item.sk?.S === rekeyRootSk &&
          item.__edd_e__?.S === config.root.entityType,
      )
      if (root === undefined) return undefined
      const key = rootKeyAsRead(fromAttributeMap(root) as Record<string, unknown>)
      const current = partitionUnder(config.schema, key)
      if (current === undefined) return undefined
      const owns = yield* Effect.gen(function* () {
        const items = rows
          .filter((item) => item[config.pk.field]?.S === pk)
          .map((item) => fromAttributeMap(item) as Record<string, unknown>)
        withReadVersion(items)
        yield* loadAggregateItems(items, readPlans)
        const assembled = yield* assembleAggregate(
          assembly,
          rootNode,
          items,
          contextFields,
          key,
          aggregateName,
          systemAttrs,
        )
        const groups = yield* decomposeAggregate(
          { ...(assembled as object) } as Record<string, unknown>,
          rootNode,
          contextFields,
          rootEncoders,
          aggregateName,
          config.schema,
        )
        const composed = yield* composeOrFail("rekey", () =>
          buildDynamoItems(groups, config, current, undefined, keyRecord),
        )
        const placed = locateRows(groups, composed, items, current, pk === current ? undefined : pk)
        const stored = fromAttributeMap(row) as Record<string, unknown>
        return placed.some(
          (at) =>
            (positionOf(at.old.pk, at.old.sk) === positionOf(pk, sk) ||
              positionOf(at.current.pk, at.current.sk) === positionOf(pk, sk)) &&
            !otherElement(at.item, stored),
        )
      }).pipe(Effect.orElseSucceed(() => false))
      if (!owns) return undefined
      return yield* judgeRoot(root, ctx)
    })

  const rekeyHandler: Rekey.RekeyMember = {
    name: aggregateName,
    types: rekeyTypes,
    key: { pk: config.pk.field, sk: "sk" },
    row: rekeyRow,
    holder: rekeyHolder,
    finish: rekeyFinish,
  }

  /**
   * What `BlobGc` reads of the aggregate (#179, design §11): its edge items
   * live in one base-table partition, keyed `pk.field` / `sk` (the collection
   * index, when there is one, is a local index of that partition). The
   * partition is the current key's: a row under a 1.36 key never holds a
   * pointer (design §11.10).
   */
  const gcSupport: GcSupport.AggregateGcSupport = {
    kind: "aggregate",
    name: aggregateName,
    tableTag: () => config.table.Tag,
    pkField: config.pk.field,
    skField: "sk",
    edges: offloadInfoByType,
    ownsPartition: (pk) =>
      config.pk.composite.length === 0 ? pk === partitionHead : pk.startsWith(`${partitionHead}#`),
    partitionOfKey: (key, operation) =>
      Effect.try({
        try: () => {
          if (typeof key !== "object" || key === null) {
            throw new Error(`An aggregate key must be an object, got ${typeof key}`)
          }
          return composeCollectionKey(
            config.schema,
            config.collection.name,
            KeyComposer.extractComposites(
              config.pk.composite,
              keyRecord(key as Record<string, unknown>),
            ),
          )
        },
        catch: (cause) => new ValidationError({ entityType: aggregateName, operation, cause }),
      }),
  }

  const aggregate = Rekey.carry(
    rekeyHandler,
    withOperations<RuntimeAggregate<TSchema>>(aggregateName, {
      [TypeId]: TypeId,
      _tag: "Aggregate",
      _tableTag: config.table.Tag,
      _packedByType: packedByType,
      _ownsRows: ownsRows,
      _attributeWriters: attributeWriters,
      _ownership: ownership,
      _offloadByType: offloadByType,
      _name: aggregateName,
      _keySchema: config.schema,
      schema,
      pkField: config.pk.field,
      collection: {
        index: config.collection.index,
        sk: config.collection.sk === undefined ? undefined : { field: config.collection.sk.field },
      },
      consistentRead,
      listIndex: config.list
        ? {
            index: config.list.index,
            pk: { field: config.list.pk.field },
            sk: {
              field: config.list.sk.field,
              ...(listIndexDef === undefined ? {} : { type: "B" as const }),
            },
          }
        : undefined,
      inputSchema: derivedSchemas.inputSchema as unknown as Schema.Codec<unknown>,
      createSchema: derivedSchemas.inputSchema as unknown as Schema.Codec<unknown>,
      updateSchema: derivedSchemas.updateSchema as any,

      get: (key) =>
        Effect.gen(function* () {
          const { allItems } = yield* fetchPartition(key, "get")

          if (allItems.length === 0) {
            return yield* new AggregateAssemblyError({
              aggregate: aggregateName,
              reason: "No items found for aggregate key",
              key,
            })
          }

          const result = yield* assembleAggregate(
            assembly,
            rootNode,
            allItems,
            contextFields,
            key,
            aggregateName,
            systemAttrs,
          )
          return result as Schema.Schema.Type<TSchema>
        }),

      create: (input) =>
        Effect.gen(function* () {
          const client = yield* Capacity.client
          const tableConfig: TableConfig = yield* config.table.Tag

          // 1. Hydrate refs from edges
          const hydrated = yield* hydrateAggregateRefs(
            // What `create`'s type takes (`CreateArgument`) is judged here, at run time.
            input as Record<string, unknown>,
            config.edges,
            schemaFields,
            rootNode,
            aggregateName,
          )
          // An offloaded edge field takes its value, never a stream, handle, source or lazy value
          // (`[EDD-9120]`, #179).
          yield* refuseEdgeInputs(hydrated, rootNode, aggregateName, "aggregate.create")

          // 2. Validate via schema decode (decodeSchema substitutes nested edge
          //    self-date/Redacted leaves — Option A — and is identical to `schema`
          //    when no edge needs it). A date the library stamps is stamped now,
          //    over what the input holds for it unless the root declares it
          //    optional, so what's composed and returned is what's stored.
          const now = yield* DateTime.now
          const stamped = fillStamps(rootNode, hydrated, now, "declared")
          // A versioned root starts at 1 (#168, §3.5): a version the root declares is the
          // library's, whatever the input holds.
          const written = versionDeclared ? { ...(stamped as object), [versionField!]: 1 } : stamped
          const decoded = yield* Schema.decodeUnknownEffect(writeSchema)(written).pipe(
            Effect.mapError(
              (cause) =>
                new ValidationError({
                  entityType: aggregateName,
                  operation: "aggregate.create",
                  cause,
                }),
            ),
          )

          const assembled = { ...(decoded as object) } as Record<string, unknown>

          // 3. Compose PK
          const own = ownKeys()
          const pkValue = yield* composeOrFail("create", () =>
            collectionPkOf(assembled, own.schema),
          )

          // 4. Decompose into items grouped by sub-aggregate transaction boundaries
          const groups = yield* decomposeAggregate(
            assembled,
            rootNode,
            contextFields,
            rootEncoders,
            aggregateName,
            config.schema,
            { present: true, value: written, update: false },
            undefined,
            // The caller's own input, as given, which `EDD-9159` judges (`givenOverRow`).
            input,
          )

          // 5. Build DynamoDB items with composed keys (create only ever PUTs).
          //    Every row is new, so `created` has nothing to carry forward.
          // Ahead of anything marshalled: a part behind a getter is judged as it's marshalled.
          yield* refuseLost(groups, "aggregate.create")
          const packedGroups = yield* packAggregateGroups(
            groups,
            packedByType,
            aggregateName,
            "create",
          )
          const dynamoGroups = yield* composeOrFail("create", () =>
            buildDynamoItems(
              packedGroups,
              config,
              pkValue,
              assembled,
              keyRecord,
              stampFor(now, EMPTY_CREATED),
              own,
            ),
          )
          // A Z-order list key no level holds (#305 §6.2): `create` sends the root, so it refuses.
          yield* refuseUnplaceable(dynamoGroups, "create")
          yield* refuseOtherKindKeys(groups, "aggregate.create")
          yield* refuseGivenOverRows(packedGroups, dynamoGroups)
          yield* refuseNotReadBack(
            dynamoGroups,
            assembled,
            "aggregate.create",
            storedAsGivenIn(groups),
          )
          // 5b. Route and upload the edge entities' offloaded attributes on the built items — their
          //     keys composed, their values judged — before the first transaction (#179, §6.9).
          const sentGroups = yield* routeBuiltGroups(dynamoGroups, offloadInfoByType, {
            table: tableConfig.name,
            pkAttribute: config.pk.field,
            operation: "Aggregate.create",
            escapeKeys: config.schema.escapeKeys === true,
          })

          // 6. Write: every group in one transaction when they fit (#168, §3.7), else whole groups
          //    in as few as fit, the root's first. The root item is guarded by
          //    `attribute_not_exists` (#134): an existing aggregate cancels it before any edge or
          //    sub-aggregate row is written. Rows below the root need no guard of their own: past one
          //    transaction they are only ever written after the root's has committed. A versioned
          //    root holds version 1 and a fresh incarnation token.
          const token = versionField === undefined ? undefined : yield* freshIncarnationToken
          const isRoot = (item: Record<string, AttributeValue>) => item.sk?.S === rootSortKey
          const rootKey = { [config.pk.field]: pkValue, sk: rootSortKey }
          const units: Array<AggregateWrite.PlannedUnit> = [...sentGroups]
            .sort((a, b) => Number(b.items.some(isRoot)) - Number(a.items.some(isRoot)))
            .map((group) => ({
              group: group.group,
              items: [...group.items]
                .sort((a, b) => Number(isRoot(b)) - Number(isRoot(a)))
                .map(
                  (item): AggregateWrite.PlannedItem =>
                    isRoot(item)
                      ? {
                          action: {
                            Put: {
                              TableName: tableConfig.name,
                              Item:
                                versionField === undefined
                                  ? item
                                  : {
                                      ...item,
                                      [versionField]: { N: "1" },
                                      [INCARNATION_TOKEN]: { S: token! },
                                    },
                              ...AggregateWrite.absentGuard(config.pk.field),
                            },
                          },
                          role: "root",
                          name: "",
                        }
                      : {
                          action: { Put: { TableName: tableConfig.name, Item: item } },
                          role: "new",
                          name: item.sk?.S ?? "",
                        },
                ),
            }))
          yield* AggregateWrite.sendUnits(client, units, {
            tableName: tableConfig.name,
            aggregateName,
            keys: groupKeys,
            operation: "create",
            verdict: (reasons, items) =>
              reasons.some(
                (reason, i) =>
                  reason?.Code === "ConditionalCheckFailed" && items[i]?.role === "root",
              )
                ? new ConditionalCheckFailed({ entityType: config.root.entityType, key: rootKey })
                : undefined,
          })

          return decoded as Schema.Schema.Type<TSchema>
        }),

      update: (key, mutationFn, options) => updateCore(key, mutationFn, options),

      delete: (key) =>
        Effect.gen(function* () {
          // `delete` declares no `ValidationError`: a rejected read keeps DynamoDB's own tag, its
          // message explained; nor a key with no value, reported as a key that finds nothing.
          // The caller's key is read once (#239): a second read of the partition is given its key.
          const read = (consistent: boolean, partition?: string) =>
            readPartitionRaw(
              key,
              (diagnosis, original) =>
                new DynamoValidationError({
                  operation: "Query",
                  cause: assemblyReadCause("delete", diagnosis, original),
                }),
              consistent || partition !== undefined ? { consistent, partition } : undefined,
            ).pipe(
              Effect.catchTag("ValidationError", (error) =>
                Effect.fail(
                  new AggregateAssemblyError({
                    aggregate: aggregateName,
                    reason: String((error.cause as { message?: unknown })?.message ?? error.cause),
                    key,
                  }),
                ),
              ),
            )
          // Only the aggregate's own rows (DESIGN.md §7 "delete"): a row of another entity type in
          // its partition is an entity's or another aggregate's, and stays. Nothing is keyed by
          // value, so every row of the aggregate's types is deleted, whoever wrote it.
          const ownOf = (items: ReadonlyArray<Record<string, unknown>>) =>
            items.filter(
              (item) => typeof item.__edd_e__ === "string" && ownedTypes.has(item.__edd_e__),
            )
          const isRootRow = (item: Record<string, unknown>) =>
            item.__edd_e__ === config.root.entityType && item.sk === rootSortKey
          const notFound = new AggregateAssemblyError({
            aggregate: aggregateName,
            reason: "No items found for aggregate key",
            key,
          })

          if (fenced) {
            // With the fence (#168, §3.8): the root first, so no update commits after it (each
            // checks the root), then one read, consistent where the collection allows, and the rest.
            const client = yield* Capacity.client
            const tableConfig: TableConfig = yield* config.table.Tag
            const pkValue = yield* composeOrFail("key", () => collectionPkOf(key)).pipe(
              Effect.catchTag("ValidationError", (error) =>
                Effect.fail(
                  new AggregateAssemblyError({
                    aggregate: aggregateName,
                    reason: String((error.cause as { message?: unknown })?.message ?? error.cause),
                    key,
                  }),
                ),
              ),
            )
            const removed = yield* client.deleteItem({
              TableName: tableConfig.name,
              Key: toAttributeMap({ [config.pk.field]: pkValue, sk: rootSortKey }),
              ReturnValues: "ALL_OLD",
            })
            const { allItems } = yield* read(readConsistent, pkValue)
            const ownItems = ownOf(allItems)
            if (removed.Attributes === undefined && ownItems.length === 0) {
              return yield* notFound
            }
            // A root found after the root was deleted is a `create` that reused the key in between:
            // its aggregate is left as it is, as the sweep without the fence leaves it (§3.8).
            if (ownItems.length > 0 && !ownItems.some(isRootRow)) {
              yield* deleteAllItems(client, tableConfig.name, ownItems, config.pk.field)
            }
            return
          }

          const { client, tableConfig, allItems, pkValue } = yield* read(false)
          const ownItems = ownOf(allItems)
          if (ownItems.length === 0) return yield* notFound
          yield* deleteAllItems(client, tableConfig.name, ownItems, config.pk.field)
          // Without the fence (§2.6, §3.8): one more read, consistent where the collection allows,
          // finds the rows a write added after the first, and deletes them, unless it finds a root:
          // a `create` reused the key, and its aggregate is left as it is.
          const swept = ownOf((yield* read(readConsistent, pkValue)).allItems)
          if (swept.length > 0 && !swept.some(isRootRow)) {
            yield* deleteAllItems(client, tableConfig.name, swept, config.pk.field)
          }
        }),

      list: (filter, options) =>
        Effect.gen(function* () {
          const client = yield* Capacity.client
          const tableConfig: TableConfig = yield* config.table.Tag

          if (!config.list) {
            return yield* new ValidationError({
              entityType: aggregateName,
              operation: "list",
              cause:
                "Aggregate.list() requires a `list` collection config. " +
                "Define `list: { index, name, pk, sk }` in your aggregate config.",
            })
          }

          const listConfig = config.list
          const limit = options?.limit
          const pageSize = options?.pageSize

          // `within` (#305): a call with a defined bound runs a plan over the list index through
          // `Query`'s loop; any other call reads as it always did, below.
          const route = ListPlan.listRoute(
            aggregateName,
            listConfig,
            options as ListCallOptions,
            (field) => givenEntry(filter ?? {}, field)?.value !== undefined,
          )
          if (route._tag === "refused") return yield* route.error
          if (route._tag === "planned") {
            const query = yield* plannedListQuery(
              filter,
              options as ListCallOptions,
              route.within,
              route.zorder,
            )
            const page =
              limit !== undefined
                ? yield* ListPlan.asListErrors(aggregateName, Query.execute(query))
                : {
                    items: yield* ListPlan.asListErrors(aggregateName, Query.collect(query)),
                    cursor: Option.none<string>(),
                  }
            return { data: yield* assembleListRoots(page.items), cursor: page.cursor }
          }

          const {
            listKeyFields,
            listPkComposites,
            skValues,
            skComplete,
            skPrefix,
            rootFilter,
            accept,
          } = yield* plainListCall(filter, options as ListCallOptions)
          // Each request the plain read sends is reported to `onRequest` (#305), numbered across
          // shards in the order they're sent. The requests are unchanged.
          let requests = 0
          const observe =
            options?.onRequest === undefined
              ? undefined
              : { observers: [options.onRequest], next: () => ++requests }

          let rootItems: Array<Record<string, unknown>>
          let nextKey: Record<string, AttributeValue> | undefined

          if (listConfig.cardinality) {
            // A sharded list is a fan-out over N independent partitions, and a
            // DynamoDB cursor addresses a position in ONE of them. Resuming would
            // need a per-shard cursor set plus a defined global merge order, which
            // this fan-out does not have (results are concatenated shard by shard).
            // Rejecting is the honest answer — the previous behaviour accepted the
            // cursor and restarted from the beginning, silently.
            if (options?.cursor !== undefined) {
              return yield* new ValidationError({
                entityType: aggregateName,
                operation: "list",
                cause:
                  `[EDD-9051] Aggregate "${aggregateName}" has a sharded list ` +
                  `(list.cardinality = ${listConfig.cardinality}), and a sharded fan-out has no ` +
                  "resumable cursor: a DynamoDB cursor names a position in one partition, while " +
                  "this query spans all of them with no defined order across shards. `list` on a " +
                  "sharded aggregate always returns `cursor: None`; use `limit` to bound the " +
                  "result, or drop `list.cardinality` if the partition needs paging more than it " +
                  "needs spreading.",
              })
            }

            // Fan out across shards and merge. `limit` bounds each shard too — no
            // single shard can contribute more than the whole page.
            const shardQueries = Array.from({ length: listConfig.cardinality }, (_, shard) =>
              queryListPartition(
                client,
                tableConfig,
                listConfig,
                config.schema,
                {
                  pkValue: composeCollectionKey(config.schema, listConfig.name, [
                    ...listPkComposites,
                    String(shard),
                  ]),
                  skValues,
                  skComplete,
                  skPrefix,
                  limit,
                  pageSize,
                  filter: rootFilter,
                  accept,
                  reverse: options?.reverse === true,
                  keyFields: listKeyFields,
                  observe,
                },
                aggregateName,
              ),
            )
            const shardResults = yield* Effect.all(shardQueries)
            const merged = shardResults.flatMap((r) => r.items)
            // Truncate the merged fan-out to `limit`. Previously the option was
            // accepted and discarded, so a large aggregate set returned everything.
            rootItems = limit === undefined ? merged : merged.slice(0, limit)
            nextKey = undefined
          } else {
            // `!== undefined`, as above: an empty string is a cursor no list
            // returned, not a way of saying "from the start".
            const startKey =
              options?.cursor === undefined ? undefined : decodeKeyCursor(options.cursor)
            if (options?.cursor !== undefined && startKey === undefined) {
              return yield* new ValidationError({
                entityType: aggregateName,
                operation: "list",
                cause:
                  `[EDD-9094] Aggregate "${aggregateName}": the cursor is not one a list returned. ` +
                  "A cursor is opaque: pass back the text of a previous `list` result's `cursor`, " +
                  "unchanged, to the same list. Nothing was sent.",
              })
            }
            const result = yield* queryListPartition(
              client,
              tableConfig,
              listConfig,
              config.schema,
              {
                pkValue: composeCollectionKey(config.schema, listConfig.name, listPkComposites),
                skValues,
                skComplete,
                skPrefix,
                limit,
                pageSize,
                startKey,
                filter: rootFilter,
                accept,
                reverse: options?.reverse === true,
                keyFields: listKeyFields,
                observe,
              },
              aggregateName,
            )
            rootItems = result.items
            nextKey = result.lastKey
          }

          const aggregates = yield* assembleListRoots(rootItems)
          const cursor = nextKey ? Option.some(encodeKeyCursor(nextKey)) : Option.none()

          return { data: aggregates, cursor }
        }),
      explainList: (filter, options) =>
        Effect.gen(function* () {
          if (!config.list) {
            return yield* new ValidationError({
              entityType: aggregateName,
              operation: "list",
              cause:
                "Aggregate.list() requires a `list` collection config. " +
                "Define `list: { index, name, pk, sk }` in your aggregate config.",
            })
          }
          const listConfig = config.list
          // `cursor` and `onRequest` are ignored: the plan is described from its start.
          const described = Object.fromEntries(
            Object.entries(options ?? {}).filter(
              ([name]) => name !== "cursor" && name !== "onRequest",
            ),
          ) as ListCallOptions
          const route = ListPlan.listRoute(
            aggregateName,
            listConfig,
            described,
            (field) => givenEntry(filter ?? {}, field)?.value !== undefined,
          )
          if (route._tag === "refused") return yield* route.error
          if (route._tag === "planned") {
            return yield* Query.explain(
              yield* plannedListQuery(filter, described, route.within, route.zorder),
            )
          }
          const plain = yield* plainListCall(filter, described)
          const gapFilter = compileListFilter(
            plain.afterGap,
            undefined,
            rootStoredFormAt,
            storedBelowFields(schemaFields),
          )
          return ListPlan.plainExplain({
            list: listConfig,
            condition: plainSortKeyCondition(config.schema, listConfig, plain),
            gapFilter: gapFilter?.expression,
            gapChecks: plain.gapTexts.map(([attr]) => attr),
            limit: options?.limit,
            pageSize: options?.pageSize,
            drops: plain.rootFilter !== undefined || plain.accept !== undefined,
          })
        }),
    }),
  )
  // Hidden, not part of the aggregate's type.
  Object.defineProperty(aggregate, GcSupport.GcSupportId, { value: gcSupport, enumerable: false })
  return aggregate
}

/**
 * Each aggregate operation as a named operation for consumed-capacity
 * reports (#174); the entity ops and batches it composes nest under it.
 */
const withOperations = <A extends Aggregate<any, any, any, any, any, any>>(
  aggregateName: string,
  ops: A,
): A => {
  const target = { target: aggregateName }
  return {
    ...ops,
    get: (key: any) => Capacity.operation("Aggregate.get", target, ops.get(key)),
    // The writes are ledger roots (#179): the edge entities' uploads settle
    // by the one transaction that carries them.
    create: (input: any) =>
      Capacity.operation("Aggregate.create", target, BlobLedger.root(ops.create(input))),
    update: (key: any, mutationFn: any, options?: any) =>
      Capacity.operation(
        "Aggregate.update",
        target,
        BlobLedger.root(ops.update(key, mutationFn, options)),
      ),
    delete: (key: any) =>
      Capacity.operation("Aggregate.delete", target, BlobLedger.root(ops.delete(key))),
    list: (filter: any, options: any) =>
      Capacity.operation("Aggregate.list", target, ops.list(filter, options)),
  }
}

// ---------------------------------------------------------------------------
// Aggregate binding — resolve services, return BoundAggregate with R = never
// ---------------------------------------------------------------------------

/**
 * Bind an Aggregate to resolved `DynamoClient` and `TableConfig` services.
 * Returns a {@link BoundAggregate} where all operations have `R = never`.
 *
 * @internal Used by `DynamoClient.make()` to bind aggregates.
 */
export const bind = <
  TSchema extends Schema.Top,
  TKey extends Record<string, unknown>,
  TInput,
  TCreate,
  TBlobErrors = never,
  TVersioned extends boolean = boolean,
  TList = undefined,
>(
  aggregate: Aggregate<TSchema, TKey, TInput, TCreate, TBlobErrors, TVersioned, TList>,
): Effect.Effect<
  BoundAggregate<TSchema, TKey, TInput, TCreate, TBlobErrors, TVersioned, TList>,
  never,
  DynamoClient | TableConfig
> =>
  Effect.gen(function* () {
    // Detached: no current operation or parent span is pinned for later calls (#174).
    const ctx = Capacity.detachContext(yield* Effect.context<DynamoClient | TableConfig>())
    // Configuration checks where the aggregate is first resolvable (#147,
    // #179): its edges' packed codecs must be registered (`[EDD-9078]`) and
    // their offloaded fields need a blob store (`[EDD-9115]`) in the context
    // it is bound with — `DynamoClient.make` binds under the one it bundled.
    const owner = `aggregate "${aggregate._name ?? "?"}"`
    const requirements = OffloadWrite.aggregateStoreRequirements(owner, aggregate)
    // Offloading requires escaped key text (`[EDD-9146]`), before the store.
    const keysError = OffloadWrite.unescapedKeysError("Aggregate.bind", requirements)
    if (keysError !== undefined) throw keysError
    const codecError = unregisteredCodecError(
      "Aggregate.bind",
      [...(aggregate._packedByType ?? new Map())].flatMap(([edgeType, packed]) =>
        codecRequirements(`${owner} (edge "${edgeType}")`, Object.entries(packed)),
      ),
      Context.getOrUndefined(ctx, Compression),
    )
    if (codecError !== undefined) throw codecError
    const storeError = OffloadWrite.missingStoreError(
      "Aggregate.bind",
      requirements,
      Context.getOrUndefined(ctx, BlobStore),
    )
    if (storeError !== undefined) throw storeError
    const provide = <A, E>(
      effect: Effect.Effect<A, E, DynamoClient | TableConfig>,
    ): Effect.Effect<A, E, never> => Effect.provide(effect, ctx)

    return {
      schema: aggregate.schema,
      get: (key: TKey) => provide(aggregate.get(key)),
      create: (input: TCreate) => provide(aggregate.create(input)),
      update: (
        key: TKey,
        mutationFn: (
          context: UpdateContext<TSchema["Iso"], Schema.Schema.Type<TSchema>>,
        ) => Schema.Schema.Type<TSchema> | TSchema["Iso"],
        options?: AggregateUpdateOptions<TVersioned>,
      ) => provide(aggregate.update(key, mutationFn, options)),
      delete: (key: TKey) => provide(aggregate.delete(key)),
      list: (
        filter?: Record<string, unknown>,
        options?: ListOptions<Schema.Schema.Type<TSchema>, TList>,
      ) => provide(aggregate.list(filter, options)),
      explainList: (
        filter?: Record<string, unknown>,
        options?: ListOptions<Schema.Schema.Type<TSchema>, TList>,
      ) => provide(aggregate.explainList(filter, options)),
      inputSchema: aggregate.inputSchema,
      createSchema: aggregate.createSchema,
      updateSchema: aggregate.updateSchema,
      provide,
    } as BoundAggregate<TSchema, TKey, TInput, TCreate, TBlobErrors, TVersioned, TList>
  })

// ---------------------------------------------------------------------------
// Internal: Deep equality helpers for diff-based update
// ---------------------------------------------------------------------------

const deepEqual = (a: unknown, b: unknown): boolean => {
  if (a === b) return true
  if (a == null || b == null) return false
  if (typeof a !== typeof b) return false
  if (typeof a !== "object") return false

  // Bytes compare by content (#179): a binary edge field of megabytes was
  // compared through `Object.keys`, one string key per byte.
  if (a instanceof Uint8Array || b instanceof Uint8Array) {
    if (!(a instanceof Uint8Array && b instanceof Uint8Array)) return false
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
    return true
  }

  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false
    return a.every((item, i) => deepEqual(item, b[i]))
  }
  if (Array.isArray(a) || Array.isArray(b)) return false
  // A set has no own keys: compared below, any two would be equal, and a change to one
  // would never be written. Members are strings, numbers or binary values, by identity.
  if (a instanceof Set || b instanceof Set) {
    return (
      a instanceof Set &&
      b instanceof Set &&
      a.size === b.size &&
      [...a].every((member) => b.has(member))
    )
  }

  // A zone compares as it's stored: each property a write stores of it, by this same equality, with
  // a named zone's name as `zoneEntriesWritten` writes it. Effect 4.1.3 keeps the name a zone was made
  // from, so `Etc/UTC` and `UTC` are two zones stored as one map, where 4.1.2 made them one zone:
  // compared by their properties, an update that sets the zone already stored wrote it again.
  if (isZoneInstance(a) || isZoneInstance(b)) {
    if (!isZoneInstance(a) || !isZoneInstance(b)) return false
    const aStored = zoneStored(a)
    const bStored = zoneStored(b)
    return (
      aStored.length === bStored.length &&
      aStored.every(([key, value]) => {
        const other = bStored.find(([at]) => at === key)
        return other !== undefined && deepEqual(value, other[1])
      })
    )
  }

  // A jar compares as it's stored: its cookies keyed by name, as Effect 4.1 held them
  // (`jarValuesWritten`). Effect 4.2 holds them as a list in the order each was last set, so a jar
  // read back (in the order DynamoDB hands its map back) and the same jar given would differ by order
  // alone, and an update that sets the jar already stored would write it again.
  if (isJarInstance(a) || isJarInstance(b)) {
    if (!isJarInstance(a) || !isJarInstance(b)) return false
    return deepEqual(jarStored(a), jarStored(b))
  }

  const aObj = a as Record<string, unknown>
  const bObj = b as Record<string, unknown>
  // A decimal's cached normalized form holds itself, and isn't stored: compared, it never ended.
  const aKeys = Object.keys(aObj).filter((k) => !isCachedNormal(aObj, k))
  const bKeys = Object.keys(bObj).filter((k) => !isCachedNormal(bObj, k))
  if (aKeys.length !== bKeys.length) return false
  return aKeys.every((k) => deepEqual(aObj[k], bObj[k]))
}

/** What a write stores of a zone: its enumerable properties, its name as `zoneEntriesWritten` gives it. */
const zoneStored = (zone: object): ReadonlyArray<readonly [string, unknown]> => {
  const entries: Array<readonly [string, unknown]> = []
  for (const key in zone) {
    const value = (zone as Record<string, unknown>)[key]
    if (value !== undefined && typeof value !== "function") entries.push([key, value])
  }
  return zoneEntriesWritten(
    entries,
    true,
    (value) => value,
    (name) => name,
  )
}

/** What a write stores of a jar: its enumerable properties, its cookies as `jarValuesWritten` gives them. */
const jarStored = (jar: object): Record<string, unknown> => {
  const entries: Array<readonly [string, unknown]> = []
  for (const key in jar) {
    const value = (jar as Record<string, unknown>)[key]
    if (value !== undefined && typeof value !== "function") entries.push([key, value])
  }
  const stored: Record<string, unknown> = Object.create(null)
  for (const [key, value] of jarValuesWritten(entries, true)) stored[key] = value
  return stored
}

const deepEqualGroups = (a: TransactionGroup, b: TransactionGroup): boolean =>
  sameItems(a.items, b.items)

/** Whether two decompositions are one: the same items, in order, of the same types and attributes. */
const sameItems = (a: ReadonlyArray<DecomposedItem>, b: ReadonlyArray<DecomposedItem>): boolean => {
  if (a.length !== b.length) return false
  return a.every((item, i) => {
    const other = b[i]!
    if (item.entityType !== other.entityType) return false
    return deepEqual(item.attributes, other.attributes)
  })
}

// ---------------------------------------------------------------------------
// Internal: Resolve the graph
// ---------------------------------------------------------------------------

/**
 * Arguments to {@link resolveNode}. An options object rather than positionals:
 * the node shape has enough optional facets that a call site's trailing
 * `undefined, undefined, x` told the reader nothing about which facet was being
 * set.
 */
interface ResolveNodeArgs {
  readonly fieldName: string | null
  readonly entityType: string
  readonly cardinality: "root" | "one" | "many"
  readonly edges: Record<string, AggregateEdge | BoundSubAggregate<any>>
  /** Fields of the model `edges` belong to — the root schema, or a sub-aggregate's. */
  readonly parentFields?: Record<string, Schema.Top> | undefined
  /** Fields of the value this node's rows hold, where that isn't `parentFields`. */
  readonly ownFields?: Record<string, Schema.Top> | undefined
  /** The schema of the value this node's rows hold, read for names where it has no `.fields`. */
  readonly valueSchema?: Schema.Top | undefined
  /** The aggregate's ref resolver, shared with its `decodeSchema`. */
  readonly resolveRef?: RefResolver | undefined
  readonly discriminator?: Record<string, unknown> | undefined
  readonly assemble?: ((items: ReadonlyArray<unknown>) => unknown) | undefined
  readonly decompose?: ((value: unknown) => ReadonlyArray<unknown>) | undefined
  readonly decomposeInput?: ((written: Written) => Option.Option<unknown>) | undefined
  readonly ownDiscriminator?: Record<string, unknown> | undefined
  readonly attrEncoders?: AttrEncoders | undefined
  readonly elementEncoder?: AttrEncoder | undefined
  /** What a read knows of this node's rows (`readRowOf`). */
  readonly readRow: ReadRow
  /** Where its value holds what it's given (`placedFields`). */
  readonly placed?: Placed | undefined
  readonly fieldSchema?: Schema.Top | undefined
  /** What a read decodes one row's value with (`ResolvedNode.valueReadSchema`). */
  readonly valueReadSchema?: Schema.Top | undefined
  readonly inputField?: string | undefined
  /** The aggregate's config, for the key attributes its rows are written with (`rowKeysOn`). */
  readonly rowKeys: RowKeyConfig
  readonly keyAttrEncoders?: AttrEncoders | undefined
  readonly otherCompositionEncoders?: AttrEncoders | undefined
  readonly movedKeyText?: true | undefined
  readonly skComposite?: ReadonlyArray<string> | undefined
  readonly refIdentifierField?: string | undefined
  readonly packed?:
    | Readonly<Record<string, DynamoModel.PackedConfig | DynamoModel.ExternalPackedConfig>>
    | undefined
  readonly dispatch?: ReadonlyArray<string> | undefined
  /** The schema's `escapeKeys`: an `entity:` edge's sort key composition follows it. */
  readonly escapeKeys?: boolean | undefined
  readonly offloaded?: ReadonlyArray<string> | undefined
  readonly offload?: NodeOffload | undefined
  readonly bytes?: ReadonlyArray<string> | undefined
}

/**
 * The edge entity's packed fields that are top-level attributes of the node's
 * items (`itemFields`), refusing one that is a discriminator or a declared
 * sort-key composite (`[EDD-9072]`): those are compared and composed as scalar
 * stored values.
 */
const edgePackedFields = (
  edgeName: string,
  entity: { readonly model: Schema.Top; readonly entityType: string } | undefined,
  itemFields: Record<string, Schema.Top> | undefined,
  discriminator: Record<string, unknown> | undefined,
  skComposite: ReadonlyArray<string> | undefined,
):
  | Readonly<Record<string, DynamoModel.PackedConfig | DynamoModel.ExternalPackedConfig>>
  | undefined => {
  if (entity === undefined) return undefined
  const configured = DynamoModel.getPackedFields(entity.model)
  const packed: Record<string, DynamoModel.PackedConfig | DynamoModel.ExternalPackedConfig> = {}
  for (const [field, storedAs] of Object.entries(configured)) {
    if (itemFields !== undefined && !Object.hasOwn(itemFields, field)) continue
    if (discriminator !== undefined && Object.hasOwn(discriminator, field)) {
      throw new Error(
        `[EDD-9072] Aggregate edge "${edgeName}": discriminator "${field}" is a packed field of ` +
          `entity "${entity.entityType}". A discriminator is matched as a scalar stored value.`,
      )
    }
    if ((skComposite ?? []).some((path) => path.split(".")[0] === field)) {
      throw new Error(
        `[EDD-9072] Aggregate edge "${edgeName}": sort-key composite "${field}" is a packed field ` +
          `of entity "${entity.entityType}". Key composites must be scalar model values.`,
      )
    }
    setOwn(packed, field, storedAs)
  }
  return Object.keys(packed).length > 0 ? packed : undefined
}

/**
 * Validate the edge entity's `External` (binary) fields that are top-level
 * attributes of the node's items (`itemFields`), as {@link edgePackedFields}
 * does for packed ones (#179): such a field's item schema must be binary
 * (`[EDD-9111]` — a `many` element may redeclare it), and it cannot be a
 * discriminator or a declared sort-key composite (`[EDD-9142]`).
 */
const validateEdgeExternalFields = (
  edgeName: string,
  entity: { readonly model: Schema.Top; readonly entityType: string } | undefined,
  itemFields: Record<string, Schema.Top> | undefined,
  discriminator: Record<string, unknown> | undefined,
  skComposite: ReadonlyArray<string> | undefined,
): void => {
  if (entity === undefined) return
  for (const field of Object.keys(DynamoModel.getExternalFields(entity.model))) {
    if (itemFields !== undefined && !Object.hasOwn(itemFields, field)) continue
    const itemSchema = itemFields?.[field]
    const notBinary = itemSchema === undefined ? undefined : binaryShapeRefusal(itemSchema)
    if (notBinary !== undefined) {
      throw new Error(
        `[EDD-9111] Aggregate edge "${edgeName}": "${field}" is an External field of entity ` +
          `"${entity.entityType}", but the edge's item schema declares it as non-binary: ` +
          `${notBinary}. Declare it as the entity does (Schema.Uint8Array).`,
      )
    }
    if (discriminator !== undefined && Object.hasOwn(discriminator, field)) {
      throw new Error(
        `[EDD-9142] Aggregate edge "${edgeName}": discriminator "${field}" is an External field ` +
          `of entity "${entity.entityType}". A discriminator is matched as a scalar stored value.`,
      )
    }
    if ((skComposite ?? []).some((path) => path.split(".")[0] === field)) {
      throw new Error(
        `[EDD-9142] Aggregate edge "${edgeName}": sort-key composite "${field}" is an External ` +
          `field of entity "${entity.entityType}". Key composites must be scalar model values.`,
      )
    }
  }
}

/**
 * Refuse a denormalised copy of an entity, at any depth, whose schema includes
 * a field that entity offloads (`[EDD-9143]`, #179). Two edges copy an entity
 * into a map inside another item, where no offload routing reaches:
 *
 * - a ref edge (`Aggregate.ref`) — its field, kept inline in its parent's item;
 * - a `many` edge whose element WRAPS the ref (`PlayerSheet { player }`) — the
 *   element field named after the entity (`deriveEntityFieldName`), which
 *   hydration fills from `${name}Id` (as `deriveElementInputSchema` derives
 *   it, by name, whether or not the field is `DynamoModel.ref`-annotated) and
 *   the edge item stores as a nested map. An element that IS the entity is
 *   stored as the edge item's own attributes, which `validateEdgeExternalFields`
 *   checks and the edge entity's offload settings route.
 */
const validateRefEdgeOffload = (
  aggregateName: string,
  fields: Record<string, Schema.Top> | undefined,
  edges: Record<string, AggregateEdge | BoundSubAggregate<any>>,
): void => {
  const owner = `Aggregate "${aggregateName}"`
  for (const [edgeName, edge] of Object.entries(edges)) {
    if (!("_tag" in edge)) continue
    if (edge._tag === "RefEdge") {
      const fieldSchema = fields?.[edgeName]
      if (fieldSchema === undefined) continue
      const refused = refOffloadRefusal(
        owner,
        edgeName,
        fieldSchema,
        edge.entity as { readonly entityType: string; readonly model: Schema.Top },
      )
      if (refused !== undefined) throw new Error(refused)
    } else if (edge._tag === "ManyEdge") {
      const entity: RefEntity | undefined = edge.entity
      const arrayField = fields?.[edgeName]
      const element = arrayField === undefined ? undefined : extractArrayElement(arrayField)
      if (entity === undefined || element === undefined) continue
      if (isSchemaMatchingEntity(element, entity)) continue
      const entityFieldName = deriveEntityFieldName(entity)
      const elementFields = getSchemaFields(element)
      const refField =
        elementFields !== undefined && Object.hasOwn(elementFields, entityFieldName)
          ? elementFields[entityFieldName]
          : undefined
      if (refField === undefined) continue
      const refused = refOffloadRefusal(
        owner,
        `${edgeName}.${entityFieldName}`,
        refField,
        entity as { readonly entityType: string; readonly model: Schema.Top },
      )
      if (refused !== undefined) throw new Error(refused)
    } else if (edge._tag === "BoundSubAggregate") {
      const bound = edge as BoundSubAggregate<any>
      validateRefEdgeOffload(aggregateName, fieldsOf(bound.aggregate.schema), bound.aggregate.edges)
    }
  }
}

/**
 * The attributes of an edge entity's items a reader dispatches on by stored
 * form: its packed ones, plus every non-sparse field of the item whose encoded
 * side is object- or array-shaped (a native value of it is never `S` or `B`) —
 * the edge counterpart of an entity's `dispatchAttributes`.
 */
const edgeDispatchFields = (
  entity: { readonly model: Schema.Top } | undefined,
  itemFields: Record<string, Schema.Top> | undefined,
  packed:
    | Readonly<Record<string, DynamoModel.PackedConfig | DynamoModel.ExternalPackedConfig>>
    | undefined,
): ReadonlyArray<string> | undefined => {
  if (entity === undefined) return undefined
  const sparse = DynamoModel.getSparseFields(entity.model)
  const dispatch = new Set<string>(Object.keys(packed ?? {}))
  for (const [field, schema] of Object.entries(itemFields ?? {})) {
    if (Object.hasOwn(sparse, field)) continue
    if (isDispatchEligible(schema)) dispatch.add(field)
  }
  return dispatch.size > 0 ? [...dispatch] : undefined
}

/** The edge entity's offloaded fields among the node's item attributes (#179). */
const edgeOffloadedFields = (
  packed:
    | Readonly<Record<string, DynamoModel.PackedConfig | DynamoModel.ExternalPackedConfig>>
    | undefined,
  entity: { readonly model: Schema.Top } | undefined,
  itemFields: Record<string, Schema.Top> | undefined,
): ReadonlyArray<string> | undefined => {
  if (entity === undefined) return undefined
  const offloaded = [
    ...Object.entries(packed ?? {})
      .filter(([, storedAs]) => storedAs.external !== undefined)
      .map(([field]) => field),
    ...Object.keys(DynamoModel.getExternalFields(entity.model)).filter(
      (field) => itemFields === undefined || Object.hasOwn(itemFields, field),
    ),
  ]
  return offloaded.length > 0 ? offloaded : undefined
}

/**
 * How the node's items offload (#179): the edge entity's overflow fields among its packed ones, its
 * binary fields among the item attributes, and its `offload` settings — `undefined` when it
 * offloads none of them.
 */
const edgeOffload = (
  packed:
    | Readonly<Record<string, DynamoModel.PackedConfig | DynamoModel.ExternalPackedConfig>>
    | undefined,
  entity: EdgeEntity | undefined,
  itemFields: Record<string, Schema.Top> | undefined,
): NodeOffload | undefined => {
  if (entity === undefined) return undefined
  const overflow: Record<string, DynamoModel.ExternalPackedConfig> = {}
  for (const [field, storedAs] of Object.entries(packed ?? {})) {
    if (storedAs.external !== undefined) {
      setOwn(overflow, field, storedAs as DynamoModel.ExternalPackedConfig)
    }
  }
  const binary: Record<string, DynamoModel.ExternalConfig> = {}
  for (const [field, storedAs] of Object.entries(DynamoModel.getExternalFields(entity.model))) {
    if (itemFields === undefined || Object.hasOwn(itemFields, field)) {
      setOwn(binary, field, storedAs)
    }
  }
  if (Object.keys(overflow).length === 0 && Object.keys(binary).length === 0) return undefined
  return {
    overflow,
    binary,
    itemBudget: entity.offload?.itemBudget,
    prefix: entity.offload?.prefix,
  }
}

/**
 * The node's item attributes whose encoded side is bytes (design §4.7): every non-sparse field of
 * the item a bytes pointer may be stored on.
 */
const edgeBytesFields = (
  entity: EdgeEntity | undefined,
  itemFields: Record<string, Schema.Top> | undefined,
): ReadonlyArray<string> | undefined => {
  if (entity === undefined) return undefined
  const sparse = DynamoModel.getSparseFields(entity.model)
  const bytes = Object.entries(itemFields ?? {})
    .filter(
      ([field, schema]) =>
        !Object.hasOwn(sparse, field) && binaryShapeRefusal(schema) === undefined,
    )
    .map(([field]) => field)
  return bytes.length > 0 ? bytes : undefined
}

/** The parts of an edge entity a node's storage is derived from. */
type EdgeEntity = {
  readonly model: Schema.Top
  readonly offload?:
    | { readonly itemBudget: number | undefined; readonly prefix: string | undefined }
    | undefined
}

/** A node's packed, stored-form-dispatch and offloaded attributes, as `resolveNode` args. */
const edgeStorage = (
  packed:
    | Readonly<Record<string, DynamoModel.PackedConfig | DynamoModel.ExternalPackedConfig>>
    | undefined,
  entity: EdgeEntity | undefined,
  itemFields: Record<string, Schema.Top> | undefined,
): Pick<ResolveNodeArgs, "packed" | "dispatch" | "offloaded" | "offload" | "bytes"> => ({
  packed,
  dispatch: edgeDispatchFields(entity, itemFields, packed),
  offloaded: edgeOffloadedFields(packed, entity, itemFields),
  offload: edgeOffload(packed, entity, itemFields),
  bytes: edgeBytesFields(entity, itemFields),
})

const resolveNode = (args: ResolveNodeArgs): ResolvedNode => {
  const {
    assemble,
    cardinality,
    attrEncoders,
    decompose,
    discriminator,
    edges,
    entityType,
    fieldName,
    keyAttrEncoders,
    ownDiscriminator,
    parentFields,
    refIdentifierField,
    resolveRef,
    skComposite,
  } = args
  const children: Array<ResolvedNode> = []

  for (const [field, edge] of Object.entries(edges)) {
    if ("_tag" in edge) {
      if (edge._tag === "OneEdge") {
        // Merge parent discriminator with edge's own discriminator
        const mergedDisc = edge.discriminator
          ? { ...(discriminator ?? {}), ...edge.discriminator }
          : discriminator
        // The item is the edge value flattened: encode it field by field with
        // the edge entity's model (#72), or — for an edge without an entity —
        // with the model field's own class.
        const parentField = ownValue(parentFields, field)
        const valueFields =
          fieldsOf(edge.entity?.model) ??
          (parentField === undefined
            ? undefined
            : getSchemaFields(unwrapOptionalField(parentField)))
        validateEdgeExternalFields(
          field,
          edge.entity as { readonly model: Schema.Top; readonly entityType: string } | undefined,
          valueFields,
          edge.discriminator,
          undefined,
        )
        children.push(
          resolveNode({
            fieldName: field,
            entityType: edge.entityType,
            cardinality: "one",
            edges: {},
            discriminator: mergedDisc,
            ownDiscriminator: edge.discriminator,
            ownFields: valueFields,
            valueSchema:
              modelOf(edge.entity?.model) ??
              (parentField === undefined ? undefined : unwrapOptionalField(parentField)),
            attrEncoders: buildAttrEncoders(valueFields, resolveRef),
            rowKeys: args.rowKeys,
            readRow: readRowOf("edge", args.rowKeys, declaredValueNames.one(parentFields, field)),
            placed: placedFields(parentField),
            fieldSchema: parentField,
            valueReadSchema:
              parentField === undefined ? undefined : unwrapOptionalField(parentField),
            ...edgeStorage(
              edgePackedFields(
                field,
                edge.entity as
                  | { readonly model: Schema.Top; readonly entityType: string }
                  | undefined,
                valueFields,
                edge.discriminator,
                undefined,
              ),
              edge.entity as EdgeEntity | undefined,
              valueFields,
            ),
          }),
        )
      } else if (edge._tag === "ManyEdge") {
        // The item is one decomposed ELEMENT. Its encoders must come from the
        // element's schema — `PlayerSheet { player, isCaptain }` — not from the
        // edge entity's model (`Player { id, name, dateOfBirth }`), whose field
        // names never match a wrapper element's, so a hydrated ref inside the
        // element was never encoded (#133). An element that exposes no fields
        // (a custom `decompose`, an opaque ref element) falls back to the
        // entity's model, which is what such an element IS.
        const entityFields = fieldsOf(edge.entity?.model)
        const elementFields = manyElementFields(parentFields, field) ?? entityFields
        const parentField = ownValue(parentFields, field)
        const arrayElement =
          parentField === undefined ? undefined : extractArrayElement(parentField)
        const keyedValue =
          parentField === undefined || arrayElement !== undefined
            ? undefined
            : extractKeyedValue(parentField)
        // Sort-key composites kept reading the pre-#133 encoding (the entity model's top-level
        // transforms) through 1.40.0, so no stored key is re-spelled. Under `escapeKeys: true` a
        // declared sort key is composed from the element's own values, as a plain edge's is (#241):
        // the entity's encoders ran over the element's field of the same name, whatever that
        // field is. Which composites that moves is decided by `entityEdgeEncodedComposites`.
        // `rekey` moves the rows; `update` moves a group's when it writes it.
        const entityKeyEncoders = buildKeyAttrEncoders(entityFields)
        const recomposed =
          entityEdgeEncodedComposites(edge.entity?.model, edge.sk?.composite).length > 0
        const escaped = args.escapeKeys === true
        validateEdgeExternalFields(
          field,
          edge.entity as { readonly model: Schema.Top; readonly entityType: string } | undefined,
          elementFields,
          discriminator,
          edge.sk?.composite,
        )
        children.push(
          resolveNode({
            fieldName: field,
            entityType: edge.entityType,
            cardinality: "many",
            edges: {},
            discriminator,
            assemble: edge.assemble,
            decompose: edge.decompose,
            decomposeInput:
              edge.decompose === undefined
                ? undefined
                : storedFormFirst(field, ownValue(parentFields, field), resolveRef),
            ownFields: elementFields,
            valueSchema: manyElementSchema(parentFields, field) ?? modelOf(edge.entity?.model),
            attrEncoders: buildAttrEncoders(
              elementFields,
              resolveRef,
              keyedValue !== undefined && edge.entity === undefined,
            ),
            elementEncoder: wholeElementEncoder(field, arrayElement, edge.decompose, resolveRef),
            rowKeys: args.rowKeys,
            readRow: readRowOf(
              "edge",
              args.rowKeys,
              declaredValueNames.many(parentFields, field, edge),
            ),
            placed:
              edge.decompose !== undefined || edge.assemble !== undefined
                ? undefined
                : placedFields(manyElementSchema(parentFields, field)),
            fieldSchema: parentField,
            valueReadSchema: manyElementSchema(parentFields, field),
            inputField: edge.inputField,
            keyAttrEncoders: recomposed && escaped ? {} : entityKeyEncoders,
            ...(recomposed && {
              otherCompositionEncoders: escaped ? entityKeyEncoders : {},
            }),
            ...(recomposed && escaped && { movedKeyText: true as const }),
            // Declared sort-key composites, authoritative when present (#103).
            skComposite: edge.sk?.composite,
            refIdentifierField: edge.entity
              ? DynamoModel.getIdentifierField(edge.entity.model)?.name
              : undefined,
            ...edgeStorage(
              edgePackedFields(
                field,
                edge.entity as
                  | { readonly model: Schema.Top; readonly entityType: string }
                  | undefined,
                elementFields,
                discriminator,
                edge.sk?.composite,
              ),
              edge.entity as EdgeEntity | undefined,
              elementFields,
            ),
          }),
        )
      } else if (edge._tag === "BoundSubAggregate") {
        const bound = edge as BoundSubAggregate<any>
        const subFields = fieldsOf(bound.aggregate.schema)
        // A sub-aggregate nested in another inherits its parent's discriminator,
        // exactly as a `one` edge does: its rows carry the parent's attributes
        // (`clubNo`) as well as their own (`squadNo`), so assembly — which
        // matches on the merged set — can tell the two bindings of the parent
        // apart. At the top level there is no parent discriminator and this is
        // `bound.discriminator`, as before.
        const inherited =
          discriminator === undefined
            ? bound.discriminator
            : { ...discriminator, ...bound.discriminator }
        const subChildren = resolveNode({
          fieldName: field,
          entityType: bound.aggregate.root.entityType,
          cardinality: "one",
          edges: bound.aggregate.edges,
          parentFields: subFields,
          valueSchema: bound.aggregate.schema,
          resolveRef,
          discriminator: inherited,
          ownDiscriminator: bound.discriminator,
          // The sub-aggregate root item carries the sub-schema's own (non-edge)
          // fields; its child edges get their own encoders via recursion.
          attrEncoders: buildAttrEncoders(subFields, resolveRef),
          readRow: readRowOf(
            subAggregateRowKind(bound.aggregate.edges),
            args.rowKeys,
            declaredValueNames.own(subFields, bound.aggregate.edges),
          ),
          placed: placedFields(bound.aggregate.schema),
          // What a read decodes its value with: the field holding it in its parent, else its own
          // schema (#241, `EDD-9159` reads a value its schema can't place exactly as a whole).
          fieldSchema: parentFields?.[field] ?? bound.aggregate.schema,
          valueReadSchema:
            parentFields?.[field] === undefined
              ? bound.aggregate.schema
              : unwrapOptionalField(parentFields[field]),
          rowKeys: args.rowKeys,
          escapeKeys: args.escapeKeys,
        })
        children.push(subChildren)
      }
    }
  }

  const ownFields = args.ownFields ?? parentFields
  const storedNames =
    ownFields === undefined && args.valueSchema !== undefined
      ? storedFieldNames(args.valueSchema)
      : undefined
  return {
    fieldName,
    entityType,
    cardinality,
    ownFields,
    ...(storedNames !== undefined && { storedNames }),
    // Absent optionals stay absent under `exactOptionalPropertyTypes`.
    ...(discriminator !== undefined && { discriminator }),
    ...(ownDiscriminator !== undefined && { ownDiscriminator }),
    readRow: args.readRow,
    ...(args.placed !== undefined && { placed: args.placed }),
    ...(args.fieldSchema !== undefined && { fieldSchema: args.fieldSchema }),
    ...(args.valueReadSchema !== undefined && { valueReadSchema: args.valueReadSchema }),
    ...(args.inputField !== undefined &&
      args.inputField !== fieldName && { inputField: args.inputField }),
    children,
    ...(assemble !== undefined && { assemble }),
    ...(decompose !== undefined && { decompose }),
    ...(args.decomposeInput !== undefined && { decomposeInput: args.decomposeInput }),
    ...(skComposite !== undefined && { skComposite }),
    ...(refIdentifierField !== undefined && { refIdentifierField }),
    ...(args.packed !== undefined && { packed: args.packed }),
    ...(args.dispatch !== undefined && { dispatch: args.dispatch }),
    ...(args.offloaded !== undefined && { offloaded: args.offloaded }),
    ...(args.offload !== undefined && { offload: args.offload }),
    ...(args.bytes !== undefined && { bytes: args.bytes }),
    attrEncoders,
    ...(args.elementEncoder !== undefined && { elementEncoder: args.elementEncoder }),
    ...(keyAttrEncoders !== undefined && { keyAttrEncoders }),
    ...(args.otherCompositionEncoders !== undefined && {
      otherCompositionEncoders: args.otherCompositionEncoders,
    }),
    ...(args.movedKeyText === true && { movedKeyText: true as const }),
  }
}

// ---------------------------------------------------------------------------
// Internal: packed edge attributes (#147)
// ---------------------------------------------------------------------------

/** Every node's packed attributes, by the entity type of its items. */
const collectPackedByType = (
  root: ResolvedNode,
): ReadonlyMap<
  string,
  Readonly<Record<string, DynamoModel.PackedConfig | DynamoModel.ExternalPackedConfig>>
> => {
  const out = new Map<
    string,
    Record<string, DynamoModel.PackedConfig | DynamoModel.ExternalPackedConfig>
  >()
  const walk = (node: ResolvedNode): void => {
    if (node.packed !== undefined) {
      out.set(node.entityType, { ...(out.get(node.entityType) ?? {}), ...node.packed })
    }
    for (const child of node.children) walk(child)
  }
  walk(root)
  return out
}

/** Every node's offloaded fields (#179), by the entity type of its items. */
const collectOffloadByType = (root: ResolvedNode): ReadonlyMap<string, ReadonlyArray<string>> => {
  const out = new Map<string, Set<string>>()
  const walk = (node: ResolvedNode): void => {
    if (node.offloaded !== undefined) {
      const fields = out.get(node.entityType) ?? new Set<string>()
      for (const field of node.offloaded) fields.add(field)
      out.set(node.entityType, fields)
    }
    for (const child of node.children) walk(child)
  }
  walk(root)
  return new Map([...out].map(([type, fields]) => [type, [...fields]]))
}

/** Every node's stored-form-dispatch attributes, by the entity type of its items. */
const collectDispatchByType = (root: ResolvedNode): ReadonlyMap<string, ReadonlyArray<string>> => {
  const out = new Map<string, Set<string>>()
  const walk = (node: ResolvedNode): void => {
    if (node.dispatch !== undefined) {
      const attrs = out.get(node.entityType) ?? new Set<string>()
      for (const attr of node.dispatch) attrs.add(attr)
      out.set(node.entityType, attrs)
    }
    for (const child of node.children) walk(child)
  }
  walk(root)
  return new Map([...out].map(([type, attrs]) => [type, [...attrs]]))
}

/** The decomposed groups with each item's packed attributes in their stored form. */
const packAggregateGroups = (
  groups: ReadonlyArray<TransactionGroup>,
  packedByType: ReadonlyMap<
    string,
    Readonly<Record<string, DynamoModel.PackedConfig | DynamoModel.ExternalPackedConfig>>
  >,
  aggregateName: string,
  operation: string,
): Effect.Effect<ReadonlyArray<TransactionGroup>, ValidationError> =>
  packedByType.size === 0
    ? Effect.succeed(groups)
    : withRegistry((registry) => {
        const packedGroups: Array<TransactionGroup> = []
        for (const group of groups) {
          const items: Array<DecomposedItem> = []
          for (const item of group.items) {
            const packed = packedByType.get(item.entityType)
            if (packed === undefined) {
              items.push(item)
              continue
            }
            const attributes = { ...item.attributes }
            const failure = packItemSync(attributes, packed, registry, {
              entityType: `${aggregateName}.${item.member}`,
              operation: `aggregate.${operation}.packed`,
            })
            if (failure !== undefined) return failure
            items.push({ ...item, attributes })
          }
          packedGroups.push({ ...group, items })
        }
        return packedGroups
      })

/**
 * Read, in place, each item's dispatch attributes by their stored form — by
 * what is stored, whatever the edge entity configures now. A row with no
 * string or binary value on any of them costs one `typeof` per attribute.
 * One Effect for the whole partition; the work inside is synchronous.
 */
const unpackAggregateItems = (
  items: ReadonlyArray<Record<string, unknown>>,
  dispatchByType: ReadonlyMap<string, ReadonlyArray<string>>,
  aggregateName: string,
): Effect.Effect<void, ValidationError> =>
  dispatchByType.size === 0
    ? Effect.void
    : withRegistry((registry) => {
        for (const item of items) {
          const dispatch = dispatchByType.get(item.__edd_e__ as string)
          if (dispatch === undefined || !hasStoredForm(item, dispatch)) continue
          const failure = unpackItemSync(item, dispatch, registry, {
            entityType: `${aggregateName}.${String(item.__edd_e__)}`,
            operation: "aggregate.decode",
          })
          if (failure !== undefined) return failure
        }
        return undefined
      })

// ---------------------------------------------------------------------------
// Internal: offloaded edge attributes (#179)
// ---------------------------------------------------------------------------

/**
 * How each edge entity type's items offload, keyed by the entity type the items carry
 * (`__edd_e__`): routed and uploaded on the built items (`OffloadWrite.route`, design §6.9). Edge
 * rows never copy pointers — aggregate writes create no snapshots, tombstones or events.
 */
const collectOffloadInfoByType = (
  root: ResolvedNode,
): ReadonlyMap<string, OffloadWrite.OffloadInfo> => {
  const out = new Map<string, OffloadWrite.OffloadInfo>()
  const walk = (node: ResolvedNode): void => {
    const offload = node.offload
    if (offload !== undefined) {
      const known = out.get(node.entityType)
      const overflow = { ...(known?.overflow ?? {}), ...offload.overflow }
      const binary = { ...(known?.binary ?? {}), ...offload.binary }
      const budgets = [known?.itemBudget, offload.itemBudget].filter(
        (budget): budget is number => budget !== undefined,
      )
      out.set(node.entityType, {
        entityType: node.entityType,
        overflow,
        binary,
        // Aggregates store domain names: every attribute is its field.
        fieldOf: Object.fromEntries(
          [...Object.keys(overflow), ...Object.keys(binary)].map((field) => [field, field]),
        ),
        // Two nodes of one item type (rare): the tighter budget holds for both.
        itemBudget: budgets.length === 0 ? undefined : Math.min(...budgets),
        prefix: known?.prefix ?? offload.prefix,
        copiesPointers: false,
      })
    }
    for (const child of node.children) walk(child)
  }
  walk(root)
  return out
}

/** A read plan's lazy-value decoder; aggregates read eagerly, so it is never called. */
const decodeWire = (_field: string, wire: unknown): Effect.Effect<unknown, ValidationError> =>
  Effect.succeed(wire)

/**
 * How each edge entity type's stored rows are read (design §8.4): its stored-form-dispatch
 * attributes, its bytes attributes (a `~edbp:` text is a bytes pointer, §4.7) and its offloaded
 * ones. Types with nothing to read by stored form have no plan: their rows are final as stored.
 */
const collectReadPlans = (
  root: ResolvedNode,
  aggregateName: string,
): ReadonlyMap<string, OffloadRead.ReadPlan> => {
  const dispatch = new Map<string, Set<string>>()
  const bytes = new Map<string, Set<string>>()
  const offloaded = new Map<string, Record<string, "overflow" | "binary">>()
  const contentTypes = new Map<string, Record<string, string>>()
  const add = (into: Map<string, Set<string>>, type: string, attrs: ReadonlyArray<string>) => {
    const set = into.get(type) ?? new Set<string>()
    for (const attr of attrs) set.add(attr)
    into.set(type, set)
  }
  const walk = (node: ResolvedNode): void => {
    if (node.dispatch !== undefined) add(dispatch, node.entityType, node.dispatch)
    if (node.bytes !== undefined) add(bytes, node.entityType, node.bytes)
    if (node.offload !== undefined) {
      const kinds = offloaded.get(node.entityType) ?? {}
      const types = contentTypes.get(node.entityType) ?? {}
      for (const field of Object.keys(node.offload.overflow)) setOwn(kinds, field, "overflow")
      for (const [field, storedAs] of Object.entries(node.offload.binary)) {
        setOwn(kinds, field, "binary")
        setOwn(types, field, storedAs.contentType)
      }
      offloaded.set(node.entityType, kinds)
      contentTypes.set(node.entityType, types)
    }
    for (const child of node.children) walk(child)
  }
  walk(root)
  const plans = new Map<string, OffloadRead.ReadPlan>()
  for (const type of new Set([...dispatch.keys(), ...bytes.keys()])) {
    plans.set(type, {
      entityType: `${aggregateName}.${type}`,
      dispatch: [...(dispatch.get(type) ?? [])],
      binary: [...(bytes.get(type) ?? [])],
      offloaded: offloaded.get(type) ?? {},
      // Aggregates store domain names: every attribute is its field.
      fieldOf: {},
      contentTypeOf: contentTypes.get(type) ?? {},
      decodeField: decodeWire,
    })
  }
  return plans
}

/**
 * Read, in place, each item of a partition by its type's plan (design §8.4): packed and
 * dispatch-eligible attributes by their stored form — whatever the edge entity configures now —
 * and every offloaded value resolved eagerly, both kinds, so assembly decodes values, never
 * handles. A pointer on an attribute the edge entity no longer offloads resolves through the
 * ambient store (§4.7). A row with no string or binary value on any attribute of its plan costs
 * one `typeof` per attribute.
 */
const loadAggregateItems = (
  items: ReadonlyArray<Record<string, unknown>>,
  plans: ReadonlyMap<string, OffloadRead.ReadPlan>,
): Effect.Effect<void, ValidationError | BlobStoreError> => {
  if (plans.size === 0 || items.length === 0) return Effect.void
  const rowsByType = new Map<string, Array<Record<string, unknown>>>()
  for (const item of items) {
    const type = ownValue(item, "__edd_e__")
    if (typeof type !== "string" || !plans.has(type)) continue
    const rows = rowsByType.get(type) ?? []
    rows.push(item)
    rowsByType.set(type, rows)
  }
  return Effect.forEach(
    rowsByType,
    ([type, rows]) =>
      OffloadRead.loadRows(plans.get(type)!, rows, {
        operation: "aggregate.decode",
        modes: OffloadRead.EAGER_MODES,
      }),
    { discard: true },
  )
}

/** The table and key attributes a group write's uploads name their objects from. */
interface RouteKeys {
  readonly table: string
  readonly pkAttribute: string
  readonly operation: string
  /** The aggregate's schema sets `escapeKeys: true`, which offloading requires (design §11.10). */
  readonly escapeKeys: boolean
}

/**
 * Route and upload the offloaded attributes of built edge items (design §6.9): after
 * `buildDynamoItems` composed each item's keys, which the object key (§4.5) and the whole-item
 * budget need, and after the write's read-back checks, which judge the values as given. Every item
 * of the groups the write sends is uploaded afresh — no pointer read from the partition is written
 * back (group `Put`s carry no condition, §6.4) — and all of them before the first transaction, so
 * an upload failure writes nothing. Each group's uploads settle by the transaction that carries
 * them (the ledger, §6.2). Returns the groups with each uploaded attribute holding its pointer; an
 * item with nothing uploaded is the item built.
 */
const routeBuiltGroups = <G extends BuiltGroup>(
  groups: ReadonlyArray<G>,
  infos: ReadonlyMap<string, OffloadWrite.OffloadInfo>,
  keys: RouteKeys,
): Effect.Effect<ReadonlyArray<G>, BlobStoreError | ValidationError> => {
  if (infos.size === 0) return Effect.succeed(groups)
  type Target = {
    readonly g: number
    readonly i: number
    readonly info: OffloadWrite.OffloadInfo
    readonly item: Record<string, unknown>
    uploaded: ReadonlySet<string>
  }
  const targets: Array<Target> = []
  groups.forEach((group, g) => {
    group.items.forEach((built, i) => {
      const info = infos.get(built.__edd_e__?.S ?? "")
      if (info === undefined) return
      // The values as they will be stored: the router measures and uploads them in place.
      const item = fromAttributeMap(built) as Record<string, unknown>
      targets.push({ g, i, info, item, uploaded: new Set() })
    })
  })
  if (targets.length === 0) return Effect.succeed(groups)
  return Effect.map(
    OffloadWrite.forEachSettled(targets, (target) =>
      Effect.map(
        OffloadWrite.route(
          target.info,
          target.item,
          OffloadWrite.rowOf(target.item, {
            table: keys.table,
            pkAttribute: keys.pkAttribute,
            skAttribute: "sk",
            operation: keys.operation,
            escapeKeys: keys.escapeKeys,
          }),
        ),
        (routed) => {
          target.uploaded = routed.uploaded
        },
      ),
    ),
    () => {
      const routed = groups.map((group) => ({ ...group, items: [...group.items] }))
      for (const { g, i, item, uploaded } of targets) {
        if (uploaded.size === 0) continue
        const built = { ...routed[g]!.items[i]! }
        for (const attribute of uploaded) {
          setOwn(built, attribute, toAttributeValue(ownValue(item, attribute)))
        }
        routed[g]!.items[i] = built
      }
      return routed as ReadonlyArray<G>
    },
  )
}

/** Why `value` cannot be an offloaded edge field's aggregate input, or `undefined`. */
const edgeInputRefusal = (kind: "overflow" | "binary", value: unknown): string | undefined => {
  const what = Stream.isStream(value)
    ? "a Stream"
    : isBlobHandle(value)
      ? "a BlobHandle"
      : isBlobSource(value)
        ? "an Offload.source(...)"
        : isOffloadedValue(value)
          ? "an OffloadedValue (a lazy read)"
          : undefined
  if (what === undefined) return undefined
  return kind === "binary"
    ? `takes a Uint8Array, got ${what}: an aggregate's binary edge fields take their bytes ` +
        "(design §6.9)"
    : `takes its domain value, got ${what}`
}

/**
 * Refuse an offloaded edge field holding a stream, handle, source or lazy value in an aggregate's
 * write input (`[EDD-9120]`, design §6.9): the aggregate's input is its own schema, which takes a
 * binary edge field's bytes only. Walks the input along the resolved graph — `one` edges, `many`
 * edge elements and sub-aggregates — before the schema decode, whose refusal would not say why.
 */
const refuseEdgeInputs = (
  input: unknown,
  root: ResolvedNode,
  aggregateName: string,
  operation: string,
): Effect.Effect<void, ValidationError> => {
  // Only the subtrees holding an offloading node are read: an aggregate whose edges offload
  // nothing reads none of the caller's object here, which reads it as 1.40.0 did (#239).
  const offloads = new Map<ResolvedNode, boolean>()
  const holdsOffload = (node: ResolvedNode): boolean => {
    const known = offloads.get(node)
    if (known !== undefined) return known
    const holds = node.offload !== undefined || node.children.some(holdsOffload)
    offloads.set(node, holds)
    return holds
  }
  if (!holdsOffload(root)) return Effect.void
  const visit = (value: unknown, node: ResolvedNode, path: string): string | undefined => {
    if (value === null || typeof value !== "object") return undefined
    const offload = node.offload
    if (offload !== undefined) {
      for (const [kind, fields] of [
        ["overflow", offload.overflow],
        ["binary", offload.binary],
      ] as const) {
        for (const field of Object.keys(fields)) {
          const why = edgeInputRefusal(kind, givenValue(value, field))
          if (why !== undefined) {
            return (
              `${kind} field "${field}" of edge "${path}" (entity type ` +
              `"${node.entityType}") ${why}`
            )
          }
        }
      }
    }
    for (const child of node.children) {
      if (child.fieldName === null || !holdsOffload(child)) continue
      const childPath = path === "" ? child.fieldName : `${path}.${child.fieldName}`
      const childValue = givenValue(value, child.fieldName)
      if (child.cardinality === "many" && Array.isArray(childValue)) {
        for (const [index, element] of childValue.entries()) {
          const refused = visit(element, child, `${childPath}[${index}]`)
          if (refused !== undefined) return refused
        }
      } else {
        const refused = visit(childValue, child, childPath)
        if (refused !== undefined) return refused
      }
    }
    return undefined
  }
  const refused = visit(input, root, "")
  return refused === undefined
    ? Effect.void
    : Effect.fail(
        new ValidationError({
          entityType: aggregateName,
          operation,
          cause: new Error(`[EDD-9120] Aggregate "${aggregateName}": ${refused}`),
        }),
      )
}

// ---------------------------------------------------------------------------
// Internal: Query all items in the aggregate partition
// ---------------------------------------------------------------------------

const queryAllItems = <E>(
  client: DynamoClientService,
  tableName: string,
  indexName: string | undefined,
  pkField: string,
  pkValue: string,
  consistentRead: boolean,
  /** A consistent read of a GSI, which DynamoDB rejects, as the caller names it (#144). */
  consistentReadRejected: (diagnosis: Diagnosis, original: unknown) => E,
  /** Where to keep each item as stored, too: `rekey` guards its writes on them (#171). */
  stored?: Array<Record<string, AttributeValue>>,
): Effect.Effect<Array<Record<string, unknown>>, DynamoClientError | E> =>
  Effect.gen(function* () {
    const allItems: Array<Record<string, unknown>> = []
    let exclusiveStartKey: Record<string, AttributeValue> | undefined

    // Paginate through all results. Assembly needs every item in the partition and
    // discriminates them by `__edd_e__`, so there is no sort-key condition and no
    // ordering requirement — which is why `IndexName` is optional here.
    do {
      const input = {
        TableName: tableName,
        IndexName: indexName,
        KeyConditionExpression: "#pk = :pk",
        ExpressionAttributeNames: { "#pk": pkField },
        ExpressionAttributeValues: { ":pk": toAttributeValue(pkValue) },
        ExclusiveStartKey: exclusiveStartKey,
        ConsistentRead: consistentRead || undefined,
      }
      const result = yield* client.query(input).pipe(
        diagnoseFailure({
          sent: () => ({ _tag: "Read", scan: false, input }),
          only: ["ConsistentReadOnGsi"],
          rewrite: consistentReadRejected,
        }),
      )

      if (result.Items) {
        for (const item of result.Items) {
          allItems.push(fromAttributeMap(item as Record<string, AttributeValue>))
          stored?.push(item as Record<string, AttributeValue>)
        }
      }

      exclusiveStartKey = result.LastEvaluatedKey as Record<string, AttributeValue> | undefined
    } while (exclusiveStartKey !== undefined)

    return allItems
  })

// ---------------------------------------------------------------------------
// Internal: Assembly algorithm
// ---------------------------------------------------------------------------

/**
 * What assembly decodes an aggregate with (`schema`), and the schema whose issue a decode that dies
 * fails with, as 1.39.0's did (`before`, `failingAsBefore`).
 */
type AssemblyDecode = {
  readonly schema: Schema.Top
  readonly before: () => Schema.Top
}

const assembleAggregate = (
  assembly: AssemblyDecode,
  rootNode: ResolvedNode,
  allItems: Array<Record<string, unknown>>,
  _contextFields: ReadonlyArray<string>,
  key: Record<string, unknown>,
  aggregateName: string,
  /** Library-managed attribute names (system timestamps) to drop before decode. */
  systemAttrs: ReadonlySet<string> = EMPTY_ATTRS,
): Effect.Effect<unknown, AggregateAssemblyError | ValidationError> =>
  Effect.gen(function* () {
    const reached = assemblyWalk(rootNode, allItems, (node, item) =>
      takesRow(node, item.__edd_e__, (attr) => ownValue(item, attr)),
    )
    // Find the root item
    const rootItems = reached.get(rootNode) ?? []

    if (rootItems.length === 0) {
      return yield* new AggregateAssemblyError({
        aggregate: aggregateName,
        reason: "Missing root item",
        key,
      })
    }

    if (rootItems.length > 1) {
      return yield* new AggregateAssemblyError({
        aggregate: aggregateName,
        reason: "Multiple root items found",
        key,
      })
    }

    const rootItem = rootItems[0]!

    // Assemble edge values from the item collection
    const edgeValues: Record<string, unknown> = {}

    for (const child of rootNode.children) {
      const assembled = yield* assembleNode(child, reached, key, aggregateName, systemAttrs)
      if (child.fieldName !== null && assembled !== undefined) {
        setOwn(edgeValues, child.fieldName, assembled)
      }
    }

    // Combine root item fields (minus DynamoDB metadata + context) with assembled edges
    const rootFields = rowValueAsRead(rootNode, rootItem, systemAttrs)

    // Merge raw (wire-form) root fields with assembled edge items.
    const assembled = { ...rootFields, ...edgeValues }

    // Decode through `decodeSchema` — a tolerant clone of the aggregate schema
    // that lifts every date / Redacted leaf (root + nested edges) from the stored
    // wire form to its domain value in a single pass (#72 + Option A).
    const toValidationError = (cause: unknown) =>
      new ValidationError({ entityType: aggregateName, operation: "aggregate.assemble", cause })
    const decoded = yield* Schema.decodeUnknownEffect(assembly.schema as Schema.Codec<any>)(
      assembled,
    ).pipe(
      Effect.mapError(toValidationError),
      failingAsBefore(() => issueDecoding(assembly.before(), assembled), toValidationError),
    )

    return decoded
  })

/**
 * Whether assembly hands a row to `node`: the row's entity type is the node's, and so is each of
 * the node's static discriminator values (a computed one, a function, isn't matched). A node's
 * discriminator already holds every enclosing one (`resolveNode`). `valueOf` reads an attribute of
 * the row as a read has it.
 */
const takesRow = (
  node: ResolvedNode,
  entityType: unknown,
  valueOf: (attr: string) => unknown,
): boolean => {
  if (entityType !== node.entityType) return false
  for (const [attr, value] of Object.entries(node.discriminator ?? {})) {
    if (typeof value === "function") continue
    if (valueOf(attr) !== value) return false
  }
  return true
}

/**
 * Assembly's walk over an aggregate's rows: each node a read reaches, with the rows it takes
 * (`takesRow`). A node with edges (the root, a sub-aggregate) leads to them only through its one
 * row: one that takes none is absent, and one that takes more can't be assembled, so a read hands
 * nothing to the nodes under it. Assembly reads each node's rows off this walk, and the write
 * check (`EDD-9128`) judges a row only by the nodes it reaches, so the two never disagree on which
 * node a row is.
 */
const assemblyWalk = <Row>(
  rootNode: ResolvedNode,
  rows: ReadonlyArray<Row>,
  takes: (node: ResolvedNode, row: Row) => boolean,
): ReadonlyMap<ResolvedNode, ReadonlyArray<Row>> => {
  const reached = new Map<ResolvedNode, ReadonlyArray<Row>>()
  const visit = (node: ResolvedNode): void => {
    const taken = rows.filter((row) => takes(node, row))
    reached.set(node, taken)
    if (node.children.length > 0 && taken.length !== 1) return
    for (const child of node.children) visit(child)
  }
  visit(rootNode)
  return reached
}

const assembleNode = (
  node: ResolvedNode,
  reached: ReadonlyMap<ResolvedNode, ReadonlyArray<Record<string, unknown>>>,
  key: Record<string, unknown>,
  aggregateName: string,
  systemAttrs: ReadonlySet<string> = EMPTY_ATTRS,
): Effect.Effect<unknown, AggregateAssemblyError | ValidationError> =>
  Effect.gen(function* () {
    const matchingItems = reached.get(node) ?? []

    if (node.cardinality === "one") {
      // One-to-one: sub-aggregate root or simple one edge
      if (node.children.length > 0) {
        // Sub-aggregate — assemble recursively
        // If no matching items found, return undefined (supports optional sub-aggregates)
        if (matchingItems.length === 0) return undefined
        if (matchingItems.length > 1) {
          return yield* new AggregateAssemblyError({
            aggregate: aggregateName,
            reason: `Multiple sub-aggregate root items for "${node.fieldName}" (entityType: ${node.entityType})`,
            key,
          })
        }

        const subRootItem = matchingItems[0]!
        const edgeValues: Record<string, unknown> = {}

        // Its one row leads to its edges (`assemblyWalk`). Each child's discriminator already holds
        // this node's (`resolveNode`).
        for (const child of node.children) {
          const assembled = yield* assembleNode(child, reached, key, aggregateName, systemAttrs)
          if (child.fieldName !== null && assembled !== undefined) {
            setOwn(edgeValues, child.fieldName, assembled)
          }
        }

        // Build sub-aggregate result: sub-root fields + assembled edges
        return { ...rowValueAsRead(node, subRootItem, systemAttrs), ...edgeValues }
      }

      // Simple one-to-one edge — if no matching items, return undefined
      // (the Schema decode will catch truly required missing fields)
      if (matchingItems.length === 0) return undefined

      // Return the item (stripped of DynamoDB metadata)
      return rowValueAsRead(node, matchingItems[0]!, systemAttrs)
    }

    // Many edge: collect all matching items. A custom `assemble` is handed each row with its
    // discriminator attributes, as the aggregates guide says.
    if (node.assemble) {
      return node.assemble(matchingItems.map((item) => rowValueAsRead(node, item, systemAttrs)))
    }

    return elementRows(node, matchingItems, systemAttrs).map((item) =>
      rowValueAsRead(node, item, systemAttrs),
    )
  })

/**
 * The rows a `many` edge's elements are read from, in order (#241): each row assembly hands the
 * edge, but two rows of one element, copies of each other ({@link copiesOfOneElement}), are the
 * element once.
 */
const elementRows = <Row extends Record<string, unknown>>(
  node: ResolvedNode,
  matchingItems: ReadonlyArray<Row>,
  systemAttrs: ReadonlySet<string>,
): ReadonlyArray<Row> =>
  node.movedKeyText === true
    ? matchingItems.filter(
        (item, i) =>
          !matchingItems
            .slice(0, i)
            .some((earlier) => copiesOfOneElement(node, earlier, item, systemAttrs)),
      )
    : matchingItems

/**
 * The row a read takes each value of an aggregate from, by the value's path in it (#241, the path
 * decomposition gives each item, as JSON): the root's row, a `one` edge's, a sub-aggregate's, and
 * each element's of a `many` edge without a custom `decompose` or `assemble`. Read off assembly's
 * own walk and choices ({@link assemblyWalk}, {@link elementRows}): a value's row is the one it was
 * read from.
 */
const rowsReadAt = (
  rootNode: ResolvedNode,
  allItems: ReadonlyArray<Record<string, unknown>>,
  systemAttrs: ReadonlySet<string>,
): ReadonlyMap<string, Record<string, unknown>> => {
  const reached = assemblyWalk(rootNode, allItems, (node, item) =>
    takesRow(node, item.__edd_e__, (attr) => item[attr]),
  )
  const at = new Map<string, Record<string, unknown>>()
  const rootItems = reached.get(rootNode) ?? []
  if (rootItems.length !== 1) return at
  at.set(JSON.stringify([]), rootItems[0]!)
  const visit = (node: ResolvedNode, path: ReadonlyArray<string | number>): void => {
    const rows = reached.get(node) ?? []
    if (node.cardinality === "one") {
      if (node.children.length > 0 && rows.length !== 1) return
      if (rows.length > 0) at.set(JSON.stringify(path), rows[0]!)
      for (const child of node.children) {
        if (child.fieldName !== null) visit(child, [...path, child.fieldName])
      }
      return
    }
    if (node.assemble !== undefined || node.decompose !== undefined) return
    elementRows(node, rows, systemAttrs).forEach((row, i) => {
      at.set(JSON.stringify([...path, i]), row)
    })
  }
  for (const child of rootNode.children) {
    if (child.fieldName !== null) visit(child, [child.fieldName])
  }
  return at
}

// ---------------------------------------------------------------------------
// Internal: Strip DynamoDB metadata from items
// ---------------------------------------------------------------------------

const EMPTY_ATTRS: ReadonlySet<string> = new Set()

/** The timestamps a node's rows hold beside its value: those its value doesn't declare. */
const stampsToStrip = (
  node: ResolvedNode,
  systemAttrs: ReadonlySet<string>,
): ReadonlySet<string> => {
  const own = node.ownFields
  const stored = node.storedNames
  if (own === undefined && stored === undefined) return systemAttrs
  // A value of members (a union, a suspended schema) declares a name when a member does.
  const kept = [...systemAttrs].filter((name) =>
    own === undefined ? !stored!.includes(name) : !Object.hasOwn(own, name),
  )
  return kept.length === systemAttrs.size ? systemAttrs : new Set(kept)
}

/**
 * A row of `node` as a read hands its value over (#241): without what `readTakesOff` takes off it
 * and the stamps its value doesn't declare (`stampsToStrip`), and, on a row with edges of its own
 * (the root's, a sub-aggregate's), without the edges' names, whose values are their own rows', and a
 * sub-aggregate's discriminator. Assembly reads every row through it, and so does `create`'s
 * judgement of a value given (`EDD-9159`): the one place a row becomes a value.
 */
const rowValueAsRead = (
  node: ResolvedNode,
  row: Record<string, unknown>,
  systemAttrs: ReadonlySet<string> = EMPTY_ATTRS,
): Record<string, unknown> => {
  const stamps = stampsToStrip(node, systemAttrs)
  const withEdges = node.children.length > 0
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(row)) {
    if (readTakesOff(node.readRow, key) || stamps.has(key)) continue
    if (withEdges) {
      if (node.children.some((child) => child.fieldName === key)) continue
      if (node.discriminator !== undefined && Object.hasOwn(node.discriminator, key)) continue
    }
    setOwn(result, key, value)
  }
  return result
}

/**
 * Whether two rows of an `entity:` edge whose key text this release moved ({@link
 * ResolvedNode.movedKeyText}) are copies of one element (#241): a read gives the same value of both,
 * so they differ only in key text and in the timestamps the library stamps beside the value. A
 * 1.40.0 writer leaves such a copy under its text beside each row this release wrote (DESIGN.md §11
 * "Writers of two releases"). The one decision: a read hands the element back once (`assembleNode`),
 * and `rekey` deletes the copy under 1.40.0's text; two rows of one key that differ are refused by a
 * write and reported by `rekey`, naming both ({@link doubledKeys}).
 */
const copiesOfOneElement = (
  node: ResolvedNode,
  a: Record<string, unknown>,
  b: Record<string, unknown>,
  systemAttrs: ReadonlySet<string>,
): boolean => {
  if (node.movedKeyText !== true) return false
  return deepEqual(rowValueAsRead(node, a, systemAttrs), rowValueAsRead(node, b, systemAttrs))
}

/**
 * The keys two items compose that hold two rows of one element, read under both key texts (#241):
 * each item's 1.40.0 text (`otherCompositionSortKey`) is one text, and the read holds a row of its
 * type there and at the key, as a 1.40.0 writer leaves a group this release moved. Their values
 * differ ({@link copiesOfOneElement} hands a copy back once), so which is the element can't be told
 * from what's stored. Maps each such key to the row under 1.40.0's text. A key two items compose
 * otherwise is a collision (`refuseSharedSortKeys`).
 */
const doubledKeys = (
  items: ReadonlyArray<DecomposedItem>,
  schema: DynamoSchemaModule.DynamoSchema,
  rowAt: (sk: string) => Record<string, unknown> | undefined,
): ReadonlyMap<string, string> => {
  const byKey = new Map<string, Array<DecomposedItem>>()
  for (const item of items) {
    if (item.node.movedKeyText !== true) continue
    const sk = composeKey(schema, item.entityType, [...item.skComposites])
    byKey.set(sk, [...(byKey.get(sk) ?? []), item])
  }
  const doubled = new Map<string, string>()
  for (const [sk, sharing] of byKey) {
    if (sharing.length < 2) continue
    const froms = new Set(sharing.map((item) => otherCompositionSortKey(schema, item)))
    const [from] = froms
    if (froms.size !== 1 || from === undefined || from === sk) continue
    const type = sharing[0]!.entityType
    if (rowAt(sk)?.__edd_e__ !== type || rowAt(from)?.__edd_e__ !== type) continue
    doubled.set(sk, from)
  }
  return doubled
}

// ---------------------------------------------------------------------------
// Internal: Ref hydration (aggregate-level, edge-driven)
// ---------------------------------------------------------------------------

/** An edge's entity as hydration fetches it: an operational entity, a pure definition promoted. */
type RuntimeRefEntity = RefEntity & {
  readonly get: (key: any) => any
  readonly _unstorableKey: (
    record: Record<string, unknown>,
  ) => Effect.Effect<UnstorableValue | undefined, ValidationError>
}

/** A ref request collected from walking edges */
interface RefRequest {
  readonly entity: RefEntity
  /** The id as given. */
  readonly given: unknown
  /** The id as a value of the entity's key composite (`refIdValue`); `None` when it names no item. */
  readonly id: Option.Option<unknown>
  readonly path: ReadonlyArray<string>
  readonly fieldName: string
  readonly idFieldName: string
  /** Where the id was given, to name it in an error: `lineId`, `lines[0].lineId`. */
  readonly at: string
  /**
   * The fields the hydrated copy keeps among those the target may offload (#179, design §8.4):
   * an edge item of its own — a `one` edge's flattened entity, a `many` element given as the
   * entity's id — keeps the offloaded fields among its node's item attributes
   * (`ResolvedNode.offloaded`), which the edge entity routes and uploads again under the edge
   * item's key; a ref copy inside another item (`Aggregate.ref`, a wrapped `many` element) keeps
   * none (`[EDD-9143]`).
   */
  readonly keeps: ReadonlyArray<string>
}

/** `node`'s child for edge `edgeName`. */
const childNode = (node: ResolvedNode | undefined, edgeName: string): ResolvedNode | undefined =>
  node?.children.find((child) => child.fieldName === edgeName)

/** What an item copy for edge `edgeName` of `node` keeps (see {@link RefRequest.keeps}). */
const keptByChild = (node: ResolvedNode | undefined, edgeName: string): ReadonlyArray<string> =>
  childNode(node, edgeName)?.offloaded ?? []

/** A lazily read value's own value (an eager one is returned as it is). */
const readLazyValue = (value: unknown): Effect.Effect<unknown, BlobStoreError | ValidationError> =>
  isOffloadedValue(value) || isBlobHandle(value) ? value.read() : Effect.succeed(value)

/** An object as given, to name it in an error, whatever its `toString` (a JSON body's may be text). */
const describeObject = (value: object): string => {
  try {
    const json = JSON.stringify(value)
    if (json !== undefined) return json
  } catch {
    // A cycle, or a `toJSON` that throws: named by its kind below.
  }
  return Object.prototype.toString.call(value)
}

/** An id as given, to name it in an error. */
const describeId = (id: unknown): string =>
  typeof id === "string"
    ? JSON.stringify(id)
    : typeof id === "bigint"
      ? `${id}n`
      : id instanceof Date
        ? `a Date (${Number.isNaN(id.getTime()) ? "invalid" : id.toISOString()})`
        : typeof id === "object" && id !== null
          ? `an object (${describeObject(id)})`
          : typeof id === "function"
            ? "a function"
            : String(id)

/** An id as `RefNotFound` names it. */
const refIdText = (id: unknown): string =>
  typeof id === "string" ? id : id instanceof Date ? id.toISOString() : String(id)

/**
 * Walk the input recursively following graph edges, collect ref IDs,
 * fetch referenced entities, and replace IDs with hydrated domain data.
 *
 * Every id is judged before anything is fetched: an id of an entity no one id names
 * (`EDD-9129`), then an id that is no value of the entity's key composite, or one `put` refuses as
 * DynamoDB can't store it (`EDD-9131`), then one with no key text (`EDD-9096`). Each is then fetched by the key `Entity.put` wrote for it,
 * composed as `Batch.get` composes an entity's own `get` (`composePrimaryKeyOrFail`), once per key.
 */
const hydrateAggregateRefs = (
  input: Record<string, unknown>,
  edges: Record<string, AggregateEdge | BoundSubAggregate<any>>,
  fields: Record<string, Schema.Top> | undefined,
  /** The resolved graph of `edges`, which says what each copy keeps ({@link RefRequest.keeps}). */
  root: ResolvedNode,
  aggregateName: string,
): Effect.Effect<
  Record<string, unknown>,
  RefNotFound | DynamoClientError | ValidationError | BlobStoreError,
  DynamoClient | TableConfig
> =>
  Effect.gen(function* () {
    // Collect all ref IDs from the entire input hierarchy
    const refRequests: RefRequest[] = []
    collectRefIdsFromEdges(refRequests, input, edges, fields, root, [], "")

    // A `many` edge's value given under its `inputField` is decoded under its field's name, ids
    // or not (#241): up to 1.40.0 it was renamed only where an id was fetched.
    if (refRequests.length === 0) return renameInputFields(input, edges)

    // Group by entity type for efficient fetching
    const byEntityType = new Map<string, { entity: RefEntity; reqs: RefRequest[] }>()
    for (const req of refRequests) {
      const key = req.entity.entityType
      const existing = byEntityType.get(key)
      if (existing) {
        existing.reqs.push(req)
      } else {
        byEntityType.set(key, { entity: req.entity, reqs: [req] })
      }
    }

    // An entity no one id names (its key has two composites, or none): nothing to fetch it by.
    // 1.39.0 fetched under its identifier (or `id`), which no key composes from alone, and died.
    for (const [entityType, { entity, reqs }] of byEntityType) {
      if (refKeyComposite(entity) !== undefined) continue
      const composites = refKeyComposites(entity)
      const named = [...new Set(reqs.map((req) => req.fieldName))]
      return yield* new ValidationError({
        entityType: aggregateName,
        operation: "aggregate.create",
        cause: new Error(
          `[EDD-9129] Aggregate "${aggregateName}": ${named.map((name) => `"${name}"`).join(", ")} ` +
            `${named.length === 1 ? "is" : "are"} given an id of entity "${entityType}", whose ` +
            `primary key is composed from ${
              composites.length === 0
                ? "no attribute"
                : composites.map((name) => `"${name}"`).join(", ")
            }, so no one id names one item to fetch. Give "${named[0]}" whole, or key that entity ` +
            `by one attribute to fetch it by id. Nothing was fetched or written.`,
        ),
      })
    }

    // `RefEntity` is the pure structural bound (no `get` — issue #66): aggregate
    // edges can be authored from AWS-free `@effect-dynamodb/schema` definitions,
    // which carry no runtime `.get`/operations. Ref hydration is a runtime
    // operation, so promote a pure edge target to a full operational Entity (a
    // thin op-attach over its retained `_data`); runtime-authored targets already
    // carry `.get` and pass through untouched. Mirrors `DynamoClient.make()`'s
    // entity binding. Promoted once per distinct edge entity type per hydrate (issue #71).
    const runtimeEntities = new Map<string, RuntimeRefEntity>()
    for (const [entityType, { entity }] of byEntityType) {
      runtimeEntities.set(
        entityType,
        (typeof (entity as { readonly get?: unknown }).get === "function"
          ? entity
          : entityFromDefinition(entity as unknown as EntityDefinition)) as RuntimeRefEntity,
      )
    }

    // An id that is no value of the key composite names no item: up to 1.39.0 a string was
    // fetched under a key no `put` writes (`lineid_5` for a number), and anything else was dropped.
    // Nor does one `put` refuses: one that doesn't encode as the attribute is stored (an infinite
    // number through a digits-only string codec), or one DynamoDB can't store (an infinite number,
    // at any depth of a struct, an `Option` or a `Result`), whose key text can name an item of
    // another value (`{ a: Infinity }` and `{ a: 5 }` compose one key), fetched in its place.
    // An id given more than once is judged once: one composing the key text of an id already
    // judged, and equal to it as a value of the key composite (`Schema.toEquivalence`), so three
    // ISO strings of one instant, each decoded to a `Date` of its own, are judged once. The key
    // text alone isn't enough: `{ a: Infinity }` composes the key of `{ a: 5 }`, and is refused.
    // An id whose key isn't composed here is judged, and fails composing below.
    const judged = new Map<string, Array<unknown>>()
    const composed = new Map<RefRequest, string>()
    for (const req of refRequests) {
      const composite = refKeyComposite(req.entity)!
      if (Option.isNone(req.id)) {
        return yield* new ValidationError({
          entityType: aggregateName,
          operation: "aggregate.create",
          cause: new Error(
            `[EDD-9131] Aggregate "${aggregateName}": "${req.at}" is given ${describeId(req.given)}, ` +
              `which is no value of "${composite}", the attribute entity ` +
              `"${req.entity.entityType}" is keyed by, so it names no item to fetch. Give an id of ` +
              `that attribute's type. Nothing was fetched or written.`,
          ),
        })
      }
      const runtimeEntity = runtimeEntities.get(req.entity.entityType)!
      const key = yield* Effect.exit(
        composePrimaryKeyOrFail(
          runtimeEntity as unknown as Parameters<typeof composePrimaryKeyOrFail>[0],
          { [composite]: req.id.value },
          "aggregate.create",
        ),
      )
      if (Exit.isSuccess(key)) {
        const keyText = `${req.entity.entityType}:${JSON.stringify(Object.values(key.value))}`
        composed.set(req, keyText)
        const same = judged.get(keyText) ?? []
        judged.set(keyText, same)
        const equivalent = idEquivalence(req.entity)
        const value = req.id.value
        if (same.some((other) => equivalent(other, value))) continue
        same.push(value)
      }
      const unstorable = yield* runtimeEntity._unstorableKey({ [composite]: req.id.value }).pipe(
        Effect.mapError(
          (refused) =>
            new ValidationError({
              entityType: aggregateName,
              operation: "aggregate.create",
              cause: new Error(
                `[EDD-9131] Aggregate "${aggregateName}": "${req.at}" is given ` +
                  `${describeId(req.given)}, which no item of entity "${req.entity.entityType}" ` +
                  `can be keyed by: \`put\` refuses it, as it doesn't encode as "${composite}" ` +
                  `is stored. Give an id that does. Nothing was fetched or written.`,
                { cause: refused },
              ),
            }),
        ),
      )
      if (unstorable !== undefined) {
        return yield* new ValidationError({
          entityType: aggregateName,
          operation: "aggregate.create",
          cause: new Error(
            `[EDD-9131] Aggregate "${aggregateName}": "${req.at}" is given ${describeId(req.given)}, ` +
              `which no item of entity "${req.entity.entityType}" can be keyed by: \`put\` ` +
              `refuses it, as DynamoDB can't store it (${unstorable.describe()}). Give an id ` +
              `DynamoDB can store. Nothing was fetched or written.`,
          ),
        })
      }
    }

    // Each id's key, composed before anything is fetched: one with no key text (`NaN`,
    // `EDD-9096`) fails here. An id fetched twice, or two ids composing one key (`"L"` and `"l"`
    // under lowercase casing), is fetched once: `BatchGetItem` refuses a repeated key.
    const fetches: Array<{
      readonly entityType: string
      readonly runtimeEntity: RuntimeRefEntity
      readonly ops: Array<{ readonly lookupKey: string; readonly req: RefRequest }>
    }> = []
    const lookupKeys = new Map<RefRequest, string>()
    for (const [entityType, { entity, reqs }] of byEntityType) {
      const runtimeEntity = runtimeEntities.get(entityType)!
      const composite = refKeyComposite(entity)!
      const ops: Array<{ readonly lookupKey: string; readonly req: RefRequest }> = []
      const seen = new Set<string>()
      for (const req of reqs) {
        // Composed while judging the id, unless that failed: then composing fails here.
        let lookupKey = composed.get(req)
        if (lookupKey === undefined) {
          const key = yield* composePrimaryKeyOrFail(
            runtimeEntity as unknown as Parameters<typeof composePrimaryKeyOrFail>[0],
            { [composite]: Option.getOrThrow(req.id) },
            "aggregate.create",
          )
          lookupKey = `${entityType}:${JSON.stringify(Object.values(key))}`
        }
        lookupKeys.set(req, lookupKey)
        if (!seen.has(lookupKey)) {
          seen.add(lookupKey)
          ops.push({ lookupKey, req })
        }
      }
      fetches.push({ entityType, runtimeEntity, ops })
    }

    // Batch-fetch all refs — one Batch.get call per entity type
    const hydratedLookup = new Map<string, Record<string, unknown>>()
    // What each copy drops: the target's offloaded fields it doesn't keep (#179).
    const droppedOf = new Map<RefRequest, ReadonlyArray<string>>()
    const readConcurrency = Option.match(yield* Effect.serviceOption(BlobStore), {
      onNone: () => 1,
      onSome: (store) => store.readConcurrency,
    })
    for (const { entityType, runtimeEntity, ops } of fetches) {
      const composite = refKeyComposite(runtimeEntity)!
      // A target that offloads fields (#179, design §8.4) is read for what its copies keep: an
      // edge item keeps the offloaded fields its node's items hold (and uploads them again under
      // its own key), a ref copy keeps none, and nothing else is fetched. A kind kept whole is
      // read eagerly; one kept in part, or not at all, lazily, and the fields kept are then read
      // from their lazy values. Never a pointer: a copy holds values, which the edge entity routes.
      const offloaded =
        (runtimeEntity as { readonly _offloadedFields?: ReadonlyArray<string> | undefined })
          ._offloadedFields ?? []
      const binary = new Set(Object.keys(DynamoModel.getExternalFields(runtimeEntity.model)))
      const reqsOfType = refRequests.filter(
        (req) => req.entity.entityType === entityType && lookupKeys.has(req),
      )
      const kept = offloaded.filter((field) => reqsOfType.some((req) => req.keeps.includes(field)))
      for (const req of reqsOfType) {
        const dropped = offloaded.filter((field) => !req.keeps.includes(field))
        if (dropped.length > 0) droppedOf.set(req, dropped)
      }
      const keepsWhole = (isBinary: boolean) =>
        offloaded.every((field) => binary.has(field) !== isBinary || kept.includes(field))
      const modes = {
        overflow: keepsWhole(false) ? "eager" : "lazy",
        binary: keepsWhole(true) ? "eager" : "lazy",
      } as const
      const readAfter = kept.filter(
        (field) => modes[binary.has(field) ? "binary" : "overflow"] === "lazy",
      )
      // Build EntityGet intermediates for batch fetching: `Batch.get` composes each key as the
      // entity's own `get` does, the key `Entity.put` wrote.
      const getOps = ops.map(({ req }) => {
        const get = runtimeEntity.get({ [composite]: Option.getOrThrow(req.id) }) as EntityGet<
          any,
          any,
          any,
          any
        >
        return offloaded.length === 0 ? get : (offloadedCombinator(get, modes) as typeof get)
      })

      const results = yield* Batch.get(getOps)
      // The kept fields of a kind read lazily, at the store's read concurrency.
      if (readAfter.length > 0) {
        yield* Effect.forEach(
          results.flatMap((result) =>
            result == null
              ? []
              : readAfter.map((field) => [result as Record<string, unknown>, field] as const),
          ),
          ([record, field]) =>
            Effect.map(readLazyValue(ownValue(record, field)), (value) => {
              setOwn(record, field, value)
            }),
          { concurrency: readConcurrency, discard: true },
        )
      }

      // Map results back to lookup, failing on missing refs.
      for (let i = 0; i < ops.length; i++) {
        const { lookupKey, req } = ops[i]!
        const result = results[i]
        if (result == null) {
          return yield* new RefNotFound({
            entity: aggregateName,
            field: req.fieldName,
            refEntity: entityType,
            refId: refIdText(req.given),
          })
        }
        // `Batch.get` returns the decoded record: domain values, as a caller holds, and
        // `writeSchema` takes them as that. Encoded here, a field with one type on both
        // sides of a transformation would be taken for a domain value and encoded twice.
        hydratedLookup.set(lookupKey, result as Record<string, unknown>)
      }
    }

    // Walk the input again and replace IDs with hydrated data: each copy without the target's
    // offloaded fields it doesn't keep (#179).
    const result = replaceRefIds(input, refRequests, (req) => {
      const lookupKey = lookupKeys.get(req)
      const data = lookupKey === undefined ? undefined : hydratedLookup.get(lookupKey)
      const dropped = droppedOf.get(req)
      if (data === undefined || dropped === undefined) return data
      const copy: Record<string, unknown> = {}
      for (const [field, value] of Object.entries(data)) {
        if (!dropped.includes(field)) setOwn(copy, field, value)
      }
      return copy
    })
    return renameInputFields(result, edges)
  })

/**
 * The name `create`'s input `data` holds a `many` edge's value under (#241): its `inputField`, where
 * `data` holds that name, else the field's. The one lookup of an edge's value in what a caller gave:
 * the ids hydration fetches, the rename before decoding ({@link renameInputFields}) and the value
 * `EDD-9159` judges ({@link inputFor}).
 */
const inputNameIn = (data: object, field: string, inputField: string | undefined): string =>
  inputField !== undefined && inputField !== field && inputField in data ? inputField : field

/**
 * `data` with each `many` edge's value under its field's name ({@link inputNameIn}), through
 * sub-aggregates, so the domain schema decodes it: a copy where one is renamed, `data` itself where
 * none is. The caller's own objects are never changed.
 */
const renameInputFields = (
  data: Record<string, unknown>,
  edges: Record<string, AggregateEdge | BoundSubAggregate<any>>,
): Record<string, unknown> => {
  let renamed: Record<string, unknown> | undefined
  for (const [edgeName, edge] of Object.entries(edges)) {
    if (!("_tag" in edge)) continue

    if (edge._tag === "ManyEdge") {
      const name = inputNameIn(data, edgeName, edge.inputField)
      if (name === edgeName) continue
      renamed ??= { ...data }
      setOwn(renamed, edgeName, givenValue(data, name))
      delete renamed[name]
    } else if (edge._tag === "BoundSubAggregate") {
      const sub = givenValue(data, edgeName)
      if (sub != null && typeof sub === "object") {
        const subRenamed = renameInputFields(
          sub as Record<string, unknown>,
          (edge as BoundSubAggregate<any>).aggregate.edges,
        )
        if (subRenamed !== sub) {
          renamed ??= { ...data }
          setOwn(renamed, edgeName, subRenamed)
        }
      }
    }
  }
  return renamed ?? data
}

/** An id given for an edge's entity: the id as given, and as a value of its key composite. */
const refId = (entity: RefEntity, given: unknown) => ({ given, id: refIdValue(entity, given) })

const idEquivalences = new WeakMap<object, (a: unknown, b: unknown) => boolean>()

/**
 * Whether two ids of `entity` are one value of its key composite (`refIdField`), by the field's
 * own equivalence (`Schema.toEquivalence`: two `Date`s of one instant are one); `Equal.equals`
 * where the field can't be read or derives none.
 */
const idEquivalence = (entity: RefEntity): ((a: unknown, b: unknown) => boolean) => {
  const field = refIdField(entity)
  if (field === undefined) return Equal.equals
  const cached = idEquivalences.get(field)
  if (cached !== undefined) return cached
  let equivalent: (a: unknown, b: unknown) => boolean
  try {
    equivalent = Schema.toEquivalence(field as Schema.Schema<unknown>)
  } catch {
    equivalent = Equal.equals
  }
  idEquivalences.set(field, equivalent)
  return equivalent
}

/**
 * Recursively walk input following graph edges to collect ref ID references.
 * Edge-driven: entity lookup comes from the edge directly, not from a refs bag.
 *
 * An id is anything given where the input takes one (`null` and `undefined` give none), judged
 * by `hydrateAggregateRefs` before anything is fetched. Up to 1.39.0 only a string was taken,
 * so a number or bigint id was dropped, and an optional edge was created without it.
 */
const collectRefIdsFromEdges = (
  result: RefRequest[],
  input: Record<string, unknown>,
  edges: Record<string, AggregateEdge | BoundSubAggregate<any>>,
  /** The fields of the schema `input` is a value of: a `many` element's schema is read off it. */
  fields: Record<string, Schema.Top> | undefined,
  /**
   * The resolved node of `edges` (the root, or a sub-aggregate's), whose children say what each
   * item copy keeps ({@link RefRequest.keeps}).
   */
  node: ResolvedNode | undefined,
  path: ReadonlyArray<string>,
  /** Where `input` is, to name an id in an error: `""` at the root, `"sub."` under `sub`. */
  at: string,
): void => {
  for (const [edgeName, edge] of Object.entries(edges)) {
    if (!("_tag" in edge)) continue

    if (edge._tag === "RefEdge" || (edge._tag === "OneEdge" && edge.entity)) {
      // RefEdge, and OneEdge with an entity → ${field}Id in input, where it holds an id `create`
      // fetches (`holdsRefId`): a string as on 1.39.0, an id of another type only where the model's
      // field is the entity's own model, its id isn't declared, and the entity isn't given whole.
      const entity = edge.entity!
      const idFieldName = `${edgeName}Id`
      const idValue = given(input, idFieldName)
      if (holdsRefId(fields, edgeName, entity, input)) {
        result.push({
          entity,
          ...refId(entity, idValue),
          path: [...path],
          fieldName: edgeName,
          idFieldName,
          at: `${at}${idFieldName}`,
          // A `one` edge's entity is an edge item of its own; a ref edge's a copy inside the row.
          keeps: edge._tag === "OneEdge" ? keptByChild(node, edgeName) : [],
        })
      }
    } else if (edge._tag === "BoundSubAggregate") {
      const bound = edge as BoundSubAggregate<any>
      const subInput = given(input, edgeName)
      if (subInput != null && typeof subInput === "object") {
        collectRefIdsFromEdges(
          result,
          subInput as Record<string, unknown>,
          bound.aggregate.edges,
          fieldsOf(bound.aggregate.schema),
          childNode(node, edgeName),
          [...path, edgeName],
          `${at}${edgeName}.`,
        )
      }
    } else if (edge._tag === "ManyEdge" && edge.entity) {
      // ManyEdge with entity → walk array elements for ref IDs
      const entity = edge.entity
      const inputKey = inputNameIn(input, edgeName, edge.inputField)
      const arr = given(input, inputKey)
      if (Array.isArray(arr)) {
        const entityFieldName = deriveEntityFieldName(entity)
        const element = manyElementSchema(fields, edgeName)
        const entityElement = isEntityElement(element, entity)
        for (let i = 0; i < arr.length; i++) {
          const elem = arr[i]
          if (elem == null) continue
          const asId = refId(entity, elem)
          if (
            entityElement
              ? Option.isSome(asId.id) || typeof elem !== "object"
              : typeof elem === "string"
          ) {
            // Element IS the ref ID. Where the element is the entity (`Array<Umpire>`), an id of
            // the entity's key composite, or a scalar given for one, which names no item. Any
            // other element, a string, as on 1.39.0.
            result.push({
              entity,
              ...asId,
              path: [...path, inputKey, String(i)],
              fieldName: edgeName,
              idFieldName: String(i),
              at: `${at}${inputKey}[${i}]`,
              keeps: keptByChild(node, edgeName),
            })
          } else if (
            typeof elem === "object" &&
            elementHoldsRef(element, entity, elem as Record<string, unknown>)
          ) {
            // Element wraps the entity, given as `${field}Id`, where it holds an id `create`
            // fetches (`elementHoldsRef`, the rule a `one` edge's id follows): a string as on
            // 1.39.0, an id of another type only where the element's field of the entity's name is
            // the entity's own model, its id isn't declared, and the entity isn't given whole.
            const elemObj = elem as Record<string, unknown>
            const idFieldName = `${entityFieldName}Id`
            const idValue = given(elemObj, idFieldName)
            if (idValue != null) {
              result.push({
                entity,
                ...refId(entity, idValue),
                path: [...path, inputKey, String(i)],
                fieldName: entityFieldName,
                idFieldName,
                at: `${at}${inputKey}[${i}].${idFieldName}`,
                // The entity is a copy inside the element's row.
                keeps: [],
              })
            }
          }
        }
      }
    }
  }
}

/**
 * Deep-copy a create input so ref replacement can mutate it — like
 * `structuredClone`, which this replaces, except that DOMAIN VALUES survive.
 *
 * `structuredClone` copies only own enumerable properties, so it reduced every
 * Effect data type to a bare object: a `DateTime` became `{ epochMilliseconds }`
 * with no prototype or tag, a `Redacted` became `{}`, an `Option` lost its
 * variant. No schema accepts those, so any aggregate with a ref edge rejected
 * such a value in its create input (#133).
 *
 * - Values implementing `Equal` — `DateTime`, `Redacted`, `Option`, `Duration`,
 *   `Chunk`, `HashMap`, a `BlobHandle`, … — are immutable, so they are kept by
 *   reference.
 * - A `Stream`, an `Offload.source(...)` and an `OffloadedValue` are kept by
 *   reference too (#179): a copy is a bare object without their type ids, so
 *   the `[EDD-9120]` refusal of them on an edge field would not see them, and
 *   the schema decode or the packer would refuse the husk without saying why.
 * - Built-ins `structuredClone` knows (`Date`, `Map`, `Set`, `RegExp`, binary
 *   data) still go through it.
 * - Plain objects, arrays and other class instances (a `Schema.Class` value
 *   among them) are walked and copied to plain objects, as `structuredClone`
 *   copied them — so ref replacement never mutates the caller's objects.
 * - Cycles are preserved, as `structuredClone` preserved them.
 */
const cloneInput = (value: unknown, seen: WeakMap<object, unknown> = new WeakMap()): unknown => {
  if (value === null || typeof value !== "object") return value
  if (Equal.isEqual(value)) return value
  if (Stream.isStream(value) || isBlobSource(value) || isOffloadedValue(value)) return value
  const prior = seen.get(value)
  if (prior !== undefined) return prior
  if (Array.isArray(value)) {
    const copy: Array<unknown> = []
    seen.set(value, copy)
    for (const entry of value) copy.push(cloneInput(entry, seen))
    return copy
  }
  if (
    value instanceof Date ||
    value instanceof Map ||
    value instanceof Set ||
    value instanceof RegExp ||
    ArrayBuffer.isView(value) ||
    value instanceof ArrayBuffer
  ) {
    const copy = structuredClone(value)
    seen.set(value, copy)
    return copy
  }
  const copy: Record<string, unknown> = {}
  seen.set(value, copy)
  for (const [key, entry] of Object.entries(value)) setOwn(copy, key, cloneInput(entry, seen))
  return copy
}

/**
 * Replace ref ID fields in the input with hydrated domain data.
 */
const replaceRefIds = (
  input: Record<string, unknown>,
  refRequests: ReadonlyArray<RefRequest>,
  lookup: (req: RefRequest) => Record<string, unknown> | undefined,
): Record<string, unknown> => {
  // Deep clone the input for mutation
  const result = cloneInput(input) as Record<string, unknown>

  for (const req of refRequests) {
    const data = lookup(req)
    if (!data) continue

    // For ManyEdge elements that are direct IDs (element IS the ref), the target is the array
    // itself: the path ends at the element, which may be an object (a `Date` id).
    const isElementId = /^\d+$/.test(req.idFieldName)
    const segments = isElementId ? req.path.slice(0, -1) : req.path

    // Navigate to the target location in the result
    let target: Record<string, unknown> = result
    for (const segment of segments) {
      const next = ownValue(target, segment)
      if (next == null || typeof next !== "object") break
      target = next as Record<string, unknown>
    }

    // Replace the element at the index
    if (Array.isArray(target) && isElementId) {
      target[Number(req.idFieldName)] = data
    } else {
      // Replace: remove ${field}Id, add ${field}: data
      delete target[req.idFieldName]
      setOwn(target, req.fieldName, data)
    }
  }

  return result
}

// ---------------------------------------------------------------------------
// Internal: Decomposition (write path)
// ---------------------------------------------------------------------------

/** A single DynamoDB item produced by decomposition */
interface DecomposedItem {
  readonly entityType: string
  readonly attributes: Record<string, unknown>
  /**
   * What the row's value holds at its top level, in its stored form, before the library writes its
   * own attributes on the row (context, discriminators, keys, timestamps): what `create` judges
   * against the row it builds (`givenOverRow`, #241).
   */
  readonly own: Record<string, unknown>
  /**
   * `create` only: the caller's own value at this row's place, as given, before refs were hydrated
   * or decoding filled anything in (`givenOverRow`, #241). Undefined where it gives none.
   */
  readonly input?: unknown
  /**
   * The value at this row's place, decoded: the domain value `create`'s judgement compares with what
   * a read returns (`givenOverRow`, #241). Undefined for a row of a custom `decompose`.
   */
  readonly value?: unknown
  /**
   * Where the row's value is in the value decomposed: the fields, and a `many` element's index,
   * leading to it (`[]` for the root). Undefined for an element of a `many` edge with a custom
   * `decompose`, whose rows aren't values at a place. `update` returns each member value's copy of
   * a context attribute as the row there holds it once the write is done (#241).
   */
  readonly path?: ReadonlyArray<string | number> | undefined
  /**
   * Root item only: its attributes under the pre-#133 key encoders, which its
   * list-index composites are read from (see `buildKeyAttrEncoders`).
   */
  readonly keyAttributes?: Record<string, unknown>
  readonly transactionGroup: string
  readonly skComposites: ReadonlyArray<string>
  /**
   * The sort key composites in the other setting's text, for `rekey` to find a row stored under
   * them. Asked for only there: a value that setting refuses (`NaN`) stops nothing else.
   */
  readonly skCompositesOther: () => ReadonlyArray<string>
  /**
   * An element of an `entity:` edge whose sort key the setting composes from its own values
   * (`ResolvedNode.otherCompositionEncoders`, #241): the sort key composites of the other
   * composition — under `escapeKeys: true` the text 1.40.0 composed in this setting, under `false`
   * the text `escapeKeys: true` composes. `undefined` when the element gives none.
   */
  readonly skCompositesOtherComposition?: (() => ReadonlyArray<string> | undefined) | undefined
  /**
   * A `many` element's sort key with some numeric values as the other kind, in either setting's
   * text, that is one of `targets`: a field that stored both composed each value's own kind's text
   * (`EDD-9128`), and `rekey` looks for a row there too. Found value by value
   * (`CompositeCodec.kindReadingOf`), never by composing each combination; `undefined` when none
   * is. A value a setting refuses (`NaN`) gives none there.
   */
  readonly otherKindSortKey?: ((targets: KindTargets) => string | undefined) | undefined
  /**
   * A `many` element only: the text `node`'s sort key composes for the composite `path` from the
   * element, as `node`'s decomposition composes it (`EDD-9128` judges each node a read hands the
   * row to); `undefined` when `node` composes none from it.
   */
  readonly skTextFor?: ((node: ResolvedNode, path: string) => string | undefined) | undefined
  /**
   * A `many` element only: its sort key values, as given, joined by `#`: what names the element in a
   * conflict (`team1.lines[b]`, #168).
   */
  readonly elementKey?: string | undefined
  /** Edge field name (entity type for the root) — used to name the culprit in errors. */
  readonly member: string
  /** What the row does with each timestamp. */
  readonly rowStamps: RowStamps | undefined
  /** The fields stored as given, which no encoder of theirs takes (see {@link AttrEncoder}). */
  readonly storedAsGiven: ReadonlyArray<string>
  /** The node that decomposed it. */
  readonly node: ResolvedNode
}

/** A group of items to write in a single transaction */
interface TransactionGroup {
  readonly name: string
  readonly items: ReadonlyArray<DecomposedItem>
}

/** Each field a decomposition stored as given, once, as `"field" of "member"` (`EDD-9127`). */
const storedAsGivenIn = (groups: ReadonlyArray<TransactionGroup>): ReadonlyArray<string> => [
  ...new Set(
    groups.flatMap((group) =>
      group.items.flatMap((item) =>
        item.storedAsGiven.map((field) => `"${field}" of "${item.member}"`),
      ),
    ),
  ),
]

/**
 * A node's two encoder sets: `stored` puts every attribute into its stored
 * form; `key` is what composed keys are read from (see `buildKeyAttrEncoders`).
 */
interface NodeEncoders {
  readonly stored: AttrEncoders
  readonly key: AttrEncoders
}

/** Context values, as stored on member items and as their keys read them. */
interface ContextValues {
  readonly stored: Record<string, unknown>
  readonly key: Record<string, unknown>
}

/**
 * `create`'s input for the edge `child` of the caller's value `input`, as given (#241): under the
 * name the input holds it ({@link inputNameIn}: a `many` edge's `inputField`), read with `given`. A
 * `one` edge given an id (`${field}Id`) gives no value at its place: what's stored there is the
 * entity's.
 */
const inputFor = (input: unknown, child: ResolvedNode): unknown =>
  input !== null && typeof input === "object"
    ? given(input, inputNameIn(input, child.fieldName!, child.inputField))
    : undefined

/**
 * The context values a write copies onto every row beneath the root, from the root's value: in
 * their stored form (`stored`, what those rows hold) and as their keys read them (`key`). A domain
 * date is encoded before marshalling, which would store it as `{ M: {} }`.
 */
const contextValuesOf = (
  assembled: Record<string, unknown>,
  contextFields: ReadonlyArray<string>,
  encoders: NodeEncoders,
): ContextValues => {
  const contextValues: ContextValues = { stored: {}, key: {} }
  for (const field of contextFields) {
    const value = givenValue(assembled, field)
    const stored = ownValue(encoders.stored, field)
    const key = ownValue(encoders.key, field)
    setOwn(contextValues.stored, field, stored && value != null ? stored(value) : value)
    setOwn(contextValues.key, field, key && value != null ? key(value) : value)
  }
  return contextValues
}

/**
 * `value` with `changes` over its own properties, built as a read builds it (#241): a plain object
 * copied, a `Schema.Class` instance made by its class's constructor (as decoding makes one), so its
 * initializers and private fields are its own. `undefined` for any other object, or where the
 * constructor refuses the fields or the instance it makes holds other properties than `value`: the
 * caller keeps `value` as it was. Never a copy of an instance by its prototype, which a private
 * field or a constructor's invariant can't survive.
 */
const rebuiltWith = (
  value: object,
  changes: Readonly<Record<string, unknown>>,
): object | undefined => {
  const proto: object | null = Object.getPrototypeOf(value)
  if (proto === null || proto === Object.prototype) {
    return Object.assign(Object.create(proto), value, changes)
  }
  const made = (proto as { readonly constructor?: unknown }).constructor
  if (
    typeof made !== "function" ||
    made.prototype !== proto ||
    !Schema.isSchema(made) ||
    !("fields" in made)
  ) {
    return undefined
  }
  const fields: Record<string, unknown> = {}
  for (const name of Object.keys((made as unknown as { readonly fields: object }).fields)) {
    if (Object.hasOwn(changes, name)) fields[name] = changes[name]
    else if (Object.hasOwn(value, name)) fields[name] = (value as Record<string, unknown>)[name]
  }
  let rebuilt: object
  try {
    rebuilt = new (made as unknown as new (fields: object) => object)(fields)
  } catch {
    return undefined
  }
  const own = Reflect.ownKeys(value)
  return Reflect.ownKeys(rebuilt).length === own.length &&
    own.every((key) => Object.hasOwn(rebuilt, key))
    ? rebuilt
    : undefined
}

/**
 * What the row of a member value holds once `update`'s write is done: the write sent it, holding
 * the root's context values over the value's own (`written`), or it's the row read (`row`).
 */
type RowNow = { readonly written: true } | { readonly row: Readonly<Record<string, unknown>> }

/**
 * `update`'s result with each copy of a context attribute a member value holds set to what its row
 * now holds (#241). A write copies the root's context value (`stored`, {@link contextValuesOf})
 * onto every row beneath the root, over what the member value held there: up to 1.40.0 `update`
 * returned the copy the mutated state held. A row the write didn't send keeps what it held when
 * read (`rowAt`). Only a name the value holds as its own, and only one the write stores as a copy
 * on that row (`copiesOn`), is set, to the row's value as a read decodes it: through the member's
 * schema where it places the name, as it is where the member keeps what it's given. Where that read
 * holds nothing or can't be made (a discriminator, a place the schema can't place exactly, a `many`
 * edge with a custom `decompose` or `assemble`, a value whose row can't be told), the value keeps
 * what the state held. Nothing is added or taken away, and a value no copy changes is the one the
 * mutation returned; a changed one is built as a read builds it ({@link rebuiltWith}), and where it
 * can't be, the value is the mutation's, as on 1.40.0.
 */
const contextCopiesAsStored = (
  root: ResolvedNode,
  decoded: unknown,
  stored: Readonly<Record<string, unknown>>,
  rowAt: (path: ReadonlyArray<string | number>) => RowNow | undefined,
  copiesOn: (node: ResolvedNode) => ReadonlyArray<string>,
  resolveRef: RefResolver | undefined,
): unknown => {
  // A declared field's decode, as assembly reads it.
  const reads = new Map<Schema.Top, Map<string, (value: unknown) => Option.Option<unknown>>>()
  const readField = (name: string, field: Schema.Top) => {
    const byName = reads.get(field) ?? new Map()
    reads.set(field, byName)
    let read = byName.get(name)
    if (read === undefined) {
      read = Schema.decodeUnknownOption(
        readingInstances(
          substituteSchemaDeep(Schema.Struct({ [name]: field }), {
            tolerantTransforms: true,
            decodeOnly: true,
            resolveRef,
            absentReads: true,
          }) as unknown as Schema.Codec<any>,
        ),
      )
      byName.set(name, read)
    }
    return read
  }
  // What a read hands back of the context attribute `name` on the row `now` of `node`: `None` where
  // it can't be told or holds nothing.
  const readCopy = (node: ResolvedNode, now: RowNow, name: string): Option.Option<unknown> => {
    const placed = node.placed
    let row: unknown
    try {
      if (readTakesOff(node.readRow, name)) return Option.none()
      if ("row" in now) row = Object.hasOwn(now.row, name) ? now.row[name] : undefined
      else row = stored[name] === undefined ? undefined : asRead(stored[name])
    } catch {
      return Option.none()
    }
    if (row === undefined) return Option.none()
    if (placed === "any") return Option.some(row)
    if (placed === undefined || !Object.hasOwn(placed, name)) return Option.none()
    return Option.flatMap(readField(name, placed[name]!)({ [name]: row }), (read) =>
      Object.hasOwn(read as object, name) && (read as Record<string, unknown>)[name] !== undefined
        ? Option.some((read as Record<string, unknown>)[name])
        : Option.none(),
    )
  }
  const member = (
    node: ResolvedNode,
    value: unknown,
    path: ReadonlyArray<string | number>,
  ): unknown => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return value
    const names = copiesOn(node).filter((name) => Object.hasOwn(value, name))
    if (names.length === 0) return value
    const now = rowAt(path)
    if (now === undefined) return value
    const changes: Record<string, unknown> = {}
    let changed = false
    for (const name of names) {
      const read = readCopy(node, now, name)
      if (Option.isNone(read)) continue
      if (sameValue(read.value, (value as Record<string, unknown>)[name])) continue
      changes[name] = read.value
      changed = true
    }
    return changed ? (rebuiltWith(value, changes) ?? value) : value
  }
  const walk = (
    node: ResolvedNode,
    value: unknown,
    path: ReadonlyArray<string | number>,
  ): unknown => {
    if (value === null || typeof value !== "object") return value
    const changes: Record<string, unknown> = {}
    let changed = false
    for (const child of node.children) {
      const name = child.fieldName!
      if (!Object.hasOwn(value, name)) continue
      const was = (value as Record<string, unknown>)[name]
      const at = [...path, name]
      let now: unknown
      if (child.cardinality === "many") {
        if (child.decompose !== undefined || child.assemble !== undefined || !Array.isArray(was)) {
          continue
        }
        const elements = was.map((element, index) => member(child, element, [...at, index]))
        now = elements.every((element, i) => element === was[i]) ? was : elements
      } else {
        const held = member(child, was, at)
        now = child.children.length > 0 ? walk(child, held, at) : held
      }
      if (now === was) continue
      changes[name] = now
      changed = true
    }
    return changed ? (rebuiltWith(value, changes) ?? value) : value
  }
  return walk(root, decoded, [])
}

/**
 * Decompose an assembled domain object into DynamoDB items grouped by
 * sub-aggregate transaction boundaries.
 */
const decomposeAggregate = (
  assembled: Record<string, unknown>,
  rootNode: ResolvedNode,
  contextFields: ReadonlyArray<string>,
  encoders: NodeEncoders,
  aggregateName: string,
  schema: DynamoSchemaModule.DynamoSchema,
  /**
   * A write's own value (`create`'s input, the state `update`'s mutation returned), before it was
   * decoded: a custom `decompose` is handed it read as on 1.39.0. Undefined for what was read.
   */
  written?: Written | undefined,
  /**
   * `"keep"`: two items composing one sort key aren't refused here. `update` judges that itself
   * ({@link refuseSharedSortKeys}) over the groups it writes, since rows stored under two keys can
   * compose one now (#241).
   */
  sharedKeys?: "keep" | undefined,
  /** `create`'s input as the caller gave it, for each row's {@link DecomposedItem.input}. */
  input?: unknown,
): Effect.Effect<ReadonlyArray<TransactionGroup>, AggregateDecompositionError> =>
  Effect.gen(function* () {
    const items: DecomposedItem[] = []
    const encodeWith = (
      set: AttrEncoders,
      field: string,
      value: unknown,
      asGiven?: () => void,
    ): unknown => {
      const encode = ownValue(set, field)
      return encode && value != null ? encode(value, asGiven) : value
    }

    const contextValues = contextValuesOf(assembled, contextFields, encoders)

    // Root item: fields not claimed by edges
    const edgeFieldNames = new Set(rootNode.children.map((c) => c.fieldName).filter(Boolean))
    const rootAttrs: Record<string, unknown> = {}
    const rootKeyAttrs: Record<string, unknown> = {}
    // A context field is a root field, so this names it too.
    const rootAsGiven: Array<string> = []
    for (const [key, value] of Object.entries(assembled)) {
      if (edgeFieldNames.has(key)) continue
      setOwn(
        rootAttrs,
        key,
        encodeWith(encoders.stored, key, value, () => rootAsGiven.push(key)),
      )
      setOwn(rootKeyAttrs, key, encodeWith(encoders.key, key, value))
    }
    items.push({
      entityType: rootNode.entityType,
      attributes: rootAttrs,
      own: rootAttrs,
      ...(input !== undefined && { input }),
      value: assembled,
      path: [],
      keyAttributes: rootKeyAttrs,
      transactionGroup: "root",
      skComposites: [],
      skCompositesOther: () => [],
      member: rootNode.entityType,
      rowStamps: rootNode.rowStamps,
      storedAsGiven: rootAsGiven,
      node: rootNode,
    })

    // Decompose each edge
    for (const child of rootNode.children) {
      const fieldValue = givenValue(assembled, child.fieldName!)
      yield* decomposeNode(
        items,
        child,
        fieldValue,
        contextValues,
        "root",
        { current: [], other: () => [] },
        aggregateName,
        schema,
        writtenField(written, child.fieldName!),
        inputFor(input, child),
        [child.fieldName!],
      )
    }

    if (sharedKeys !== "keep") yield* refuseSharedSortKeys(items, schema, aggregateName)

    // Group by transaction
    const groups = new Map<string, DecomposedItem[]>()
    for (const item of items) {
      const list = groups.get(item.transactionGroup) ?? []
      list.push(item)
      groups.set(item.transactionGroup, list)
    }

    return [...groups.entries()].map(([name, groupItems]) => ({ name, items: groupItems }))
  })

/**
 * Two items composing the same sort key are two writes to one row. DynamoDB rejects the whole
 * TransactWriteItems with a ValidationException ("Transaction request cannot include multiple
 * operations on one item") that names no edge, and carries no CancellationReasons — so
 * `writeTransactionGroups` cannot decode it and the collision reaches the caller as an opaque
 * client error. Caught where the edge that produced it is still known (#103).
 *
 * `written`: the items a write sends; a pair neither of which it sends is left (`update` over rows
 * stored under two keys that compose one now, #241).
 */
const refuseSharedSortKeys = (
  items: ReadonlyArray<DecomposedItem>,
  schema: DynamoSchemaModule.DynamoSchema,
  aggregateName: string,
  written?: (item: DecomposedItem) => boolean,
  /** Keys holding two rows of one element ({@link doubledKeys}), each to its row under 1.40.0's text. */
  doubled?: ReadonlyMap<string, string>,
): Effect.Effect<void, AggregateDecompositionError> => {
  const seen = new Map<string, Array<DecomposedItem>>()
  for (const item of items) {
    const sk = composeKey(schema, item.entityType, [...item.skComposites])
    const prior = (seen.get(sk) ?? []).find(
      (other) => written === undefined || written(other) || written(item),
    )
    const other = doubled?.get(sk)
    if (prior !== undefined && other !== undefined) {
      return Effect.fail(
        new AggregateDecompositionError({
          aggregate: aggregateName,
          member: item.member,
          reason:
            `"${item.member}" holds two values of the element keyed "${sk}": the row stored there ` +
            `and the row under "${other}", the key text 1.40.0 composed, hold different values, ` +
            "as a 1.40.0 writer leaves a group this release keyed, so one would overwrite the " +
            `other. Update the aggregate stating the elements "${item.member}" should hold, one ` +
            "for each key: that write stores them under this release's key text and deletes the " +
            "rows under 1.40.0's.",
        }),
      )
    }
    if (prior !== undefined) {
      const hint =
        prior.member === item.member
          ? ` Give the "${item.member}" edge a declared sort key naming attributes that differ` +
            ` between its elements: ${item.member}: Aggregate.many({ …, sk: { composite: [...] } }).`
          : ""
      return Effect.fail(
        new AggregateDecompositionError({
          aggregate: aggregateName,
          member: item.member,
          reason:
            `"${prior.member}" and "${item.member}" both compose the sort key "${sk}", ` +
            `so one would overwrite the other.${hint}`,
        }),
      )
    }
    seen.set(sk, [...(seen.get(sk) ?? []), item])
  }
  return Effect.void
}

/**
 * Merge context values into decomposed item attributes.
 * Context values always override entity-specific fields — the aggregate root
 * defines the authoritative values for context fields like "name" and "gender".
 */
const mergeContextValues = (
  attrs: Record<string, unknown>,
  contextValues: Record<string, unknown>,
): void => {
  for (const [key, value] of Object.entries(contextValues)) {
    setOwn(attrs, key, value)
  }
}

/**
 * An entity type a row carries, and the fixed text its sort keys begin with, cased as they are.
 * `any`: the row can carry any type, because its member stores another attribute under
 * `__edd_e__` (`via` names it).
 */
interface RowType {
  readonly type: string
  readonly label: string
  readonly any?: { readonly via: string } | undefined
}

/**
 * A channel through which a member of a table writes an attribute (DESIGN.md §7 "Which rows in its
 * partition are an aggregate's"), as the row holds it after the last write of each: the attribute
 * (`field`; undefined, any attribute but `except`), the fixed text its value begins with (`head`,
 * `$<schema>#v<version>#<label>` cased as the key is; undefined, any text), whether the value is
 * exactly that text (`exact`: true, exactly it; false, it continued after `#`; undefined, either),
 * the rows it's written on (`types`), the table it writes (`table`, a table's tag), and what it is,
 * for a refusal to name (`channel`).
 */
export interface AttributeWriter {
  readonly field: string | undefined
  readonly except?: ReadonlyArray<string>
  readonly head: string | undefined
  readonly exact?: boolean | undefined
  readonly types: ReadonlyArray<RowType>
  readonly table: unknown
  readonly channel: string
}

/** What an aggregate declaring `ownsRows` is checked against at bind. */
export interface Ownership {
  readonly pkField: string
  readonly pkComposite: ReadonlyArray<string>
  readonly partitionHead: string
  readonly schema: DynamoSchemaModule.DynamoSchema
  readonly table: unknown
  readonly types: ReadonlyArray<RowType>
  /** The members the aggregate's table declares. */
  readonly declared: ReadonlyArray<{ readonly name: string; readonly member: unknown }>
}

/**
 * Whether two keys beginning with these fixed texts can be one text: the texts are equal, or one
 * continues the other after a `#`. A composite value is taken to be any text (with `escapeKeys`
 * off one may hold `#`), so this never misses a key that can be the other's.
 */
const headsOverlap = (a: string, b: string): boolean =>
  a === b || a.startsWith(`${b}#`) || b.startsWith(`${a}#`)

/**
 * Whether a writer's text can be the aggregate's partition key: any text can, and composed text
 * can when it and the key can be one text ({@link headsOverlap}). The aggregate's partition key is
 * its head continued after `#` when it has composites, and exactly its head when it has none (a
 * singleton): text that continues its own head can be that only when its head and a `#` begin it.
 */
const canBePartitionKey = (writer: AttributeWriter, ownership: Ownership): boolean => {
  const head = writer.head
  if (head === undefined) return true
  const partition = ownership.partitionHead
  if (ownership.pkComposite.length === 0) {
    const equal = head === partition
    const continued = partition.startsWith(`${head}#`)
    return writer.exact === true ? equal : writer.exact === false ? continued : equal || continued
  }
  return writer.exact === true ? head.startsWith(`${partition}#`) : headsOverlap(head, partition)
}

/**
 * Whether a row of `theirs` can be taken for a row of `ours`: it can carry any type, it's the same
 * type, or keys of the two can be one text, each cased as its member's keys are. A bind-time
 * comparison only: ownership and assembly match `__edd_e__` exactly.
 */
const typesCollide = (theirs: RowType, ours: RowType): boolean =>
  theirs.any !== undefined || theirs.type === ours.type || headsOverlap(theirs.label, ours.label)

/**
 * A member's writers, every row type of them made any when one stores an attribute under
 * `__edd_e__` other than the library's marker, or any attribute: its rows can carry any type. An
 * aggregate's timestamp so named does, since it's written last. An entity can't (`EDD-9140`).
 */
const withTypeOverwrites = (
  writers: ReadonlyArray<AttributeWriter>,
): ReadonlyArray<AttributeWriter> => {
  const marker = writers.find(
    (writer) =>
      writer.field === "__edd_e__" ||
      (writer.field === undefined && writer.except?.includes("__edd_e__") !== true),
  )
  if (marker === undefined) return writers
  const any = { via: `${marker.channel}, stored under "__edd_e__"` }
  return writers.map((writer) => ({
    ...writer,
    types: writer.types.map((type) => ({ ...type, any })),
  }))
}

/**
 * The attributes an entity writes (DESIGN.md §7 "Which rows in its partition are an aggregate's"),
 * as each row holds them after the last write of each:
 * - its primary key on every row it writes under it: live rows, version snapshots, soft-delete
 *   tombstones, time-series events, projection tombstones and outbox items;
 * - each secondary index's partition key on its live rows, and each vector index's partition;
 * - its unique sentinels, under their own key, with back-pointers to the owning row's key;
 * - any sort key, its timestamps, `deletedAt`, and the attributes a projection writes on its
 *   tombstones and outbox items, as any text;
 * - its model attributes, on its rows and kept on its projection tombstones: any name holding any
 *   text, but `__edd_e__` and its table key attributes, which it writes after them (`EDD-9109` and
 *   `EDD-9140` refuse a model attribute stored under them).
 * None of its rows is an aggregate node's: it composes each composite with its field's name
 * (`id_p`), which an aggregate never does, and its primary key has at least one. An entity whose
 * keys can't be read is taken to write any attribute.
 */
const entityWriters = (entity: unknown): ReadonlyArray<AttributeWriter> => {
  const e = entity as {
    readonly entityType: string
    readonly indexes: Record<string, KeyComposer.IndexDefinition>
    readonly unique?: Record<string, unknown> | undefined
    readonly softDelete?: unknown
    readonly systemFields?: {
      readonly createdAt: string | null
      readonly updatedAt: string | null
    }
    readonly _vectorIndexes?: Record<
      string,
      {
        readonly partitionField: string
        readonly compose: unknown
        readonly casing?: DynamoSchemaModule.Casing
      }
    >
    readonly _projectionTombstones?: unknown
    /** Every projection's outbox on this read model, one per projection defined on it. */
    readonly _projectionOutboxes?: ReadonlyArray<{
      /** Undefined: on the row table, under the row's own key attributes. */
      readonly table: { readonly Tag: unknown } | undefined
      readonly pk: string
      readonly sk: string
      readonly index?: { readonly pk: string; readonly sk: string } | undefined
    }>
    readonly _schema: DynamoSchemaModule.DynamoSchema
    readonly _tableTag: unknown
  }
  const type = e.entityType
  const table = e._tableTag
  try {
    const schema = e._schema
    const typed = (name: string, casing?: DynamoSchemaModule.Casing): RowType => ({
      type: name,
      label: composeKey(schema, name, [], { casing }),
    })
    const labelOf = (index: KeyComposer.IndexDefinition): string => {
      const collection = index.collection
      return collection === undefined
        ? type
        : Array.isArray(collection)
          ? collection[0]!
          : (collection as string)
    }
    // A partition key with composites, or a shard, continues its head after `#`. A
    // layout of count 1 (#287) is the head itself, and a table supplied at run time may
    // be one: either, on an empty half.
    const exactOf = (index: KeyComposer.IndexDefinition): false | undefined =>
      index.pk.composite.length > 0 ||
      (index.shards !== undefined &&
        KeyComposer.shardLayoutsOf(index.shards) !== "provided" &&
        (KeyComposer.shardLayoutsOf(index.shards) as KeyComposer.ShardTable).default.count > 1)
        ? false
        : undefined
    const primary = e.indexes.primary!
    const tableKeys = [
      primary.pk.field,
      ...(primary.sk?.field === undefined ? [] : [primary.sk.field]),
    ]
    const stamps = [e.systemFields?.createdAt, e.systemFields?.updatedAt].filter(
      (name): name is string => typeof name === "string",
    )
    const writers: Array<AttributeWriter> = []
    const anyText = (
      fields: ReadonlyArray<string>,
      types: ReadonlyArray<RowType>,
      on: unknown,
      channel: (field: string) => string,
    ): void => {
      for (const field of fields) {
        writers.push({ field, head: undefined, types, table: on, channel: channel(field) })
      }
    }
    const projectionTypes: Array<RowType> = []
    for (const [name, index] of Object.entries(e.indexes)) {
      const head = composeKey(schema, labelOf(index), [], { casing: index.casing })
      const exact = exactOf(index)
      const own = typed(type, index.casing)
      if (name !== "primary") {
        // A half on a table key attribute holds the primary key's text (an inverted index): two
        // halves of one entity share an attribute only with the same fields (`EDD-9106`).
        if (!tableKeys.includes(index.pk.field)) {
          writers.push({
            field: index.pk.field,
            head,
            exact,
            types: [own],
            table,
            channel: `its index "${name}"`,
          })
        }
        if (index.sk?.field !== undefined && !tableKeys.includes(index.sk.field)) {
          writers.push({
            field: index.sk.field,
            head: undefined,
            types: [own],
            table,
            channel: `its index "${name}"'s sort key`,
          })
        }
        continue
      }
      // Its live rows, version snapshots, soft-delete tombstones, time-series events and projection
      // rows. None is an aggregate node's row: an entity composes each composite with its field's
      // name (`id_p`), which an aggregate never does, and its primary key has at least one.
      const tombstone =
        e._projectionTombstones !== undefined ? typed(`${type}#tombstone`, index.casing) : undefined
      const outboxConfigs = e._projectionOutboxes ?? []
      const outboxHere = outboxConfigs.some((outbox) => outbox.table === undefined)
        ? typed(`${type}#outbox`, index.casing)
        : undefined
      if (tombstone !== undefined) projectionTypes.push(tombstone)
      const rows = [
        own,
        ...(tombstone === undefined ? [] : [tombstone]),
        ...(outboxHere === undefined ? [] : [outboxHere]),
      ]
      writers.push({
        field: index.pk.field,
        head,
        exact,
        types: rows,
        table,
        channel: "its primary key",
      })
      if (index.sk?.field !== undefined) {
        writers.push({
          field: index.sk.field,
          head: undefined,
          types: rows,
          table,
          channel: "its sort key",
        })
      }
      if (e.softDelete !== undefined && e.softDelete !== false) {
        anyText(["deletedAt"], [own], table, () => "its soft-delete tombstones' `deletedAt`")
      }
      if (tombstone !== undefined) {
        anyText(
          ["__edd_removed__", KEY_TEXT],
          [tombstone],
          table,
          (field) => `its projection tombstones' "${field}"`,
        )
      }
      // The row token (#237), on the rows and tombstones of a read model several projections write,
      // where its name is free (`rowTokenInUse`). The table's TTL attribute isn't known here: a
      // read model whose TTL attribute alone is named `__edd_rt__` is counted as writing it, which
      // only adds a writer of an attribute no key is made of.
      if (rowTokened(e) && rowTokenInUse(e, undefined)) {
        anyText(
          [ROW_TOKEN],
          tombstone === undefined ? [own] : [own, tombstone],
          table,
          (field) => `its projection rows' "${field}"`,
        )
      }
      for (const constraint of Object.keys(e.unique ?? {})) {
        const sentinel = composeUniqueKey(schema, type, constraint, [], {
          casing: index.casing,
        }).sk
        const rowType = { type: `${type}._unique.${constraint}`, label: sentinel }
        const channel = `its unique constraint "${constraint}"`
        writers.push({
          field: index.pk.field,
          head: sentinel,
          exact: false,
          types: [rowType],
          table,
          channel,
        })
        if (index.sk?.field !== undefined) {
          writers.push({
            field: index.sk.field,
            head: sentinel,
            exact: true,
            types: [rowType],
            table,
            channel,
          })
        }
        // Written after the sentinel's key: one named as a key attribute replaces it.
        writers.push({
          field: "_entity_pk",
          head,
          exact,
          types: [rowType],
          table,
          channel: `${channel}'s back-pointer "_entity_pk"`,
        })
        anyText(["_entity_sk"], [rowType], table, () => `${channel}'s back-pointer "_entity_sk"`)
      }
      // Each projection's outbox items: under the row's partition key, on the row table or another.
      const outboxes = outboxConfigs.map((outbox) =>
        outbox.table === undefined
          ? { on: table, pk: index.pk.field, sk: index.sk?.field, index: outbox.index }
          : { on: outbox.table.Tag, pk: outbox.pk, sk: outbox.sk, index: outbox.index },
      )
      for (const outbox of outboxes) {
        const outboxType = typed(`${type}#outbox`, index.casing)
        const channel = "its projection outbox"
        for (const field of [outbox.pk, OUTBOX_ROW_PK]) {
          writers.push({ field, head, exact, types: [outboxType], table: outbox.on, channel })
        }
        anyText(
          [
            ...(outbox.sk === undefined ? [] : [outbox.sk]),
            OUTBOX_ROW_SK,
            // The mark, where its items carry one: where its name is a key's, that is listed.
            ...(outboxMarkInUse(e) ? [OUTBOX_READ_MODEL] : []),
            "effect",
            "source",
            "streamId",
            "eventType",
            KEY_TEXT,
            OUTBOX_CLAIM,
            OUTBOX_CLAIMED_UNTIL,
            ...(outbox.index === undefined ? [] : [outbox.index.pk, outbox.index.sk]),
          ],
          [outboxType],
          outbox.on,
          (field) => `${channel}'s "${field}"`,
        )
      }
    }
    for (const [name, vector] of Object.entries(e._vectorIndexes ?? {})) {
      writers.push({
        field: vector.partitionField,
        head:
          vector.compose === undefined
            ? composeKey(schema, type, [], { casing: vector.casing })
            : undefined,
        types: [typed(type)],
        table,
        channel: `its vector index "${name}"`,
      })
    }
    anyText([...stamps, INCARNATION_TOKEN], [typed(type)], table, (field) => `its "${field}"`)
    // Its model attributes: on its rows, and kept on its projection tombstones. Whatever its model
    // declares, these are any name holding any text, but the ones it writes after them.
    writers.push({
      field: undefined,
      except: ["__edd_e__", ...tableKeys],
      head: undefined,
      types: [typed(type), ...projectionTypes],
      table,
      channel: "its model attributes",
    })
    return withTypeOverwrites(writers)
  } catch {
    return [
      {
        field: undefined,
        head: undefined,
        types: [{ type, label: type, any: { via: "its keys can't be read" } }],
        table,
        channel: "its keys, which can't be read",
      },
    ]
  }
}

/**
 * The first member that can write a row of one of the aggregate's types into its partition, if
 * any (DESIGN.md §7 "Which rows in its partition are an aggregate's"): `DynamoClient.make` refuses
 * an aggregate declaring `ownsRows` for it (`EDD-9130`). A member can when one of its attribute
 * writers ({@link entityWriters}, an aggregate's own) writes the aggregate's `pk.field` on the same
 * physical table (`sameTable`), with text that can be the aggregate's partition key
 * ({@link canBePartitionKey}), on a row whose type collides with one of the aggregate's
 * ({@link typesCollide}). The aggregate itself isn't one.
 */
export const ownershipConflict = (
  aggregate: unknown,
  members: ReadonlyArray<{ readonly name: string; readonly member: unknown }>,
  sameTable: (table: unknown) => boolean,
): { readonly member: string; readonly type: string; readonly channel: string } | undefined => {
  const ownership = (aggregate as { readonly _ownership?: Ownership })._ownership
  if (ownership === undefined) return undefined
  const seen = new Set<unknown>([aggregate])
  for (const { name, member } of [...ownership.declared, ...members]) {
    if (member === null || typeof member !== "object" || seen.has(member)) continue
    seen.add(member)
    const writers =
      (member as { readonly _attributeWriters?: ReadonlyArray<AttributeWriter> })
        ._attributeWriters ??
      ((member as { readonly _tag?: unknown })._tag === "Entity" ? entityWriters(member) : [])
    for (const writer of writers) {
      if (!sameTable(writer.table)) continue
      if (
        writer.field === undefined
          ? writer.except?.includes(ownership.pkField) === true
          : writer.field !== ownership.pkField
      ) {
        continue
      }
      if (!canBePartitionKey(writer, ownership)) continue
      for (const theirs of writer.types) {
        const ours = ownership.types.find((type) => typesCollide(theirs, type))
        if (ours === undefined) continue
        return theirs.any === undefined
          ? { member: name, type: theirs.type, channel: writer.channel }
          : { member: name, type: ours.type, channel: `${writer.channel}; ${theirs.any.via}` }
      }
    }
  }
  return undefined
}

/** Discriminator `name#value` pairs for a sort key: its text, and the other setting's. */
interface DiscriminatorValues {
  readonly current: ReadonlyArray<string>
  readonly other: () => ReadonlyArray<string>
}

/** A sort key value in the text of the setting `schema` isn't using. */
const otherKeyText = (schema: DynamoSchemaModule.DynamoSchema, value: unknown): string =>
  KeyComposer.keyValueText(
    schema.escapeKeys === true ? KeyText136.schema136(schema) : KeyText136.schemaEscaped(schema),
    value,
    schema.casing,
  )

/** A decomposed row's sort key under the other setting; `sk`, if a value has no text there. */
const otherSortKey = (
  schema: DynamoSchemaModule.DynamoSchema,
  item: DecomposedItem,
  sk: string,
): string => {
  try {
    return composeKey(schema, item.entityType, [...item.skCompositesOther()])
  } catch {
    return sk
  }
}

/** A node's own static discriminator values, those its sort key composes: a function is computed. */
const ownDiscriminatorEntries = (node: ResolvedNode): ReadonlyArray<readonly [string, unknown]> =>
  node.ownDiscriminator === undefined
    ? []
    : Object.entries(node.ownDiscriminator).filter(([, v]) => typeof v !== "function")

/** A decomposed row's sort key; `undefined` for one its values can't compose. */
const sortKeyOf = (
  schema: DynamoSchemaModule.DynamoSchema,
  item: DecomposedItem,
): string | undefined => {
  try {
    return composeKey(schema, item.entityType, [...item.skComposites])
  } catch {
    return undefined
  }
}

/**
 * A decomposed row's sort key under the other composition of an `entity:` edge's sort key
 * ({@link DecomposedItem.skCompositesOtherComposition}); `undefined` when it has none.
 */
const otherCompositionSortKey = (
  schema: DynamoSchemaModule.DynamoSchema,
  item: DecomposedItem,
): string | undefined => {
  try {
    const composites = item.skCompositesOtherComposition?.()
    return composites === undefined
      ? undefined
      : composeKey(schema, item.entityType, [...composites])
  } catch {
    return undefined
  }
}

/**
 * The values a node's row is decomposed from: what `value` gives for each field the node declares,
 * however it gives it (its own property, a getter, its prototype), and its other own properties. A
 * spread copies the own ones alone. Not an object: what a spread of it gives.
 */
const rowValues = (node: ResolvedNode, value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object"
    ? declaredCopy(value, Object.keys(node.ownFields ?? {}))
    : { ...(value as object) }

/** A node's own static discriminator values as {@link DiscriminatorValues}. */
const ownDiscriminatorValues = (
  node: ResolvedNode,
  schema: DynamoSchemaModule.DynamoSchema,
): DiscriminatorValues => {
  const entries = ownDiscriminatorEntries(node)
  return {
    current: entries.flatMap(([k, v]) => [k, KeyComposer.keyValueText(schema, v, schema.casing)]),
    other: () => entries.flatMap(([k, v]) => [k, otherKeyText(schema, v)]),
  }
}

/**
 * Recursively decompose a node's value into DynamoDB items. Sort key values
 * are escaped with the schema's `casing` (`KeyComposer.keyText`); the
 * discriminator names between them are field names, kept as they are.
 */
const decomposeNode = (
  items: DecomposedItem[],
  node: ResolvedNode,
  value: unknown,
  contextValues: ContextValues,
  parentGroup: string,
  /** The parent's discriminator values, in today's text and in 1.36's (#171). */
  parentDiscriminators: DiscriminatorValues,
  aggregateName: string,
  schema: DynamoSchemaModule.DynamoSchema,
  /** The caller's own value here, on a write (see {@link Written}). */
  written: Written | undefined,
  /** `create`'s input here, as the caller gave it ({@link DecomposedItem.input}). */
  input: unknown,
  /** Where `value` is in the value decomposed ({@link DecomposedItem.path}). */
  path: ReadonlyArray<string | number>,
): Effect.Effect<void, AggregateDecompositionError> =>
  Effect.gen(function* () {
    // Optional edges may have null/undefined values — skip decomposition
    if (value == null) return

    if (node.cardinality === "one" && node.children.length > 0) {
      // Sub-aggregate — becomes its own transaction group
      const subValue = value as Record<string, unknown>
      // A nested sub-aggregate is its own transaction group, named by its path
      // (`club2.squad`) so the two bindings of its parent stay distinct groups.
      const ownName = node.fieldName ?? node.entityType
      const txGroup = parentGroup === "root" ? ownName : `${parentGroup}.${ownName}`

      // Discriminator values for SK composition: the parent sub-aggregate's
      // (name#value pairs, empty at the top level) then this node's own, so a
      // nested sub-aggregate's rows are keyed apart per binding of its parent.
      const own = ownDiscriminatorValues(node, schema)
      const discValues: DiscriminatorValues = {
        current: [...parentDiscriminators.current, ...own.current],
        other: () => [...parentDiscriminators.other(), ...own.other()],
      }

      // Sub-aggregate root item: fields not claimed by child edges
      const childEdgeNames = new Set(node.children.map((c) => c.fieldName).filter(Boolean))
      const subRootAttrs: Record<string, unknown> = {}
      for (const [key, val] of Object.entries(rowValues(node, subValue))) {
        if (childEdgeNames.has(key)) continue
        setOwn(subRootAttrs, key, val)
      }

      // Serialize this node's own date fields to their wire primitive (#72).
      const storedAsGiven = applyNodeAttrEncoders(subRootAttrs, node.attrEncoders)
      const subRootOwn = { ...subRootAttrs }

      // Inject context and discriminator
      mergeContextValues(subRootAttrs, contextValues.stored)
      if (node.discriminator) {
        for (const [k, v] of Object.entries(node.discriminator)) {
          if (typeof v !== "function") setOwn(subRootAttrs, k, v)
        }
      }

      items.push({
        entityType: node.entityType,
        attributes: subRootAttrs,
        own: subRootOwn,
        ...(input !== undefined && { input }),
        value: subValue,
        path,
        transactionGroup: txGroup,
        skComposites: discValues.current,
        skCompositesOther: discValues.other,
        member: node.fieldName ?? node.entityType,
        rowStamps: node.rowStamps,
        storedAsGiven,
        node,
      })

      // Decompose children within this sub-aggregate
      for (const child of node.children) {
        const childValue = givenValue(subValue, child.fieldName!)
        yield* decomposeNode(
          items,
          child,
          childValue,
          contextValues,
          txGroup,
          discValues,
          aggregateName,
          schema,
          writtenField(written, child.fieldName!),
          inputFor(input, child),
          [...path, child.fieldName!],
        )
      }
    } else if (node.cardinality === "one") {
      // Simple one-to-one edge (no children)
      const attrs = rowValues(node, value)
      // Serialize this edge entity's own date fields to their wire primitive (#72).
      const storedAsGiven = applyNodeAttrEncoders(attrs, node.attrEncoders)
      const own = { ...attrs }
      mergeContextValues(attrs, contextValues.stored)
      if (node.discriminator) {
        for (const [k, v] of Object.entries(node.discriminator)) {
          if (typeof v !== "function") setOwn(attrs, k, v)
        }
      }

      // Own discriminator values as name#value pairs for SK composition
      const ownDiscriminators = ownDiscriminatorValues(node, schema)

      items.push({
        entityType: node.entityType,
        attributes: attrs,
        own,
        ...(input !== undefined && { input }),
        value,
        path,
        transactionGroup: parentGroup,
        skComposites: [...parentDiscriminators.current, ...ownDiscriminators.current],
        skCompositesOther: () => [...parentDiscriminators.other(), ...ownDiscriminators.other()],
        member: node.fieldName ?? node.entityType,
        rowStamps: node.rowStamps,
        storedAsGiven,
        node,
      })
    } else {
      // Many edge
      const handed =
        written === undefined || node.decomposeInput === undefined
          ? value
          : Option.getOrElse(node.decomposeInput(written), () => value)
      const arrayItems = node.decompose
        ? node.decompose(handed)
        : Array.isArray(value)
          ? (value as ReadonlyArray<unknown>)
          : []

      const withContext = (attrs: Record<string, unknown>, context: Record<string, unknown>) => {
        mergeContextValues(attrs, context)
        if (node.discriminator) {
          for (const [k, v] of Object.entries(node.discriminator)) {
            if (typeof v !== "function") setOwn(attrs, k, v)
          }
        }
        return attrs
      }

      // An element's own value as given: the caller's element at its place, where no custom
      // `decompose` maps the value to rows.
      const givenElements = node.decompose === undefined && Array.isArray(input) ? input : []
      for (const [index, elem] of arrayItems.entries()) {
        const elementInput: unknown = givenElements[index]
        // The element's attributes in their STORED form — every nested date,
        // transformed scalar and hydrated ref encoded (#72, #133), and an element
        // whose schema shows no fields encoded as a whole (#241).
        const { attrs, storedAsGiven } = storedElement(elem, node)
        const own = { ...attrs }
        withContext(attrs, contextValues.stored)

        // The sort key is read from the element as the pre-#133 encoders left
        // it, NOT from `attrs`: encoding a ref's nested `NumberFromString` turns
        // a padded `0000000000000005` key segment into `5`, so composing from
        // the stored form would re-spell (and orphan) existing rows.
        const keyAttrs = rowValues(node, elem)
        applyNodeAttrEncoders(keyAttrs, node.keyAttrEncoders)
        withContext(keyAttrs, contextValues.key)

        const values = yield* manyEdgeSkComposites(node, keyAttrs, aggregateName)

        // The values the other composition reads (#241): what 1.40.0 composed under either
        // setting, or, under `false`, what `escapeKeys: true` composes. Read only by `update` and
        // `rekey`, and a value it can't place gives none.
        const otherEncoders = node.otherCompositionEncoders
        const otherValues = (): ReadonlyArray<unknown> | undefined => {
          if (otherEncoders === undefined) return undefined
          const from = { ...(elem as Record<string, unknown>) }
          applyNodeAttrEncoders(from, otherEncoders)
          withContext(from, contextValues.key)
          return declaredSkComposites(node, from)
        }
        const escaped = schema.escapeKeys === true

        items.push({
          entityType: node.entityType,
          attributes: attrs,
          own,
          ...(elementInput !== undefined && { input: elementInput }),
          ...(node.decompose === undefined && { value: elem, path: [...path, index] }),
          elementKey: values.map((value) => String(value)).join("#"),
          transactionGroup: parentGroup,
          skComposites: [
            ...parentDiscriminators.current,
            ...values.map((value) => KeyComposer.keyValueText(schema, value, schema.casing)),
          ],
          // Under `escapeKeys: true` an `entity:` edge's rows in the other setting's text were
          // composed by 1.40.0's composition: every release composed it under `false`.
          skCompositesOther: () => [
            ...parentDiscriminators.other(),
            ...((escaped ? otherValues() : undefined) ?? values).map((value) =>
              otherKeyText(schema, value),
            ),
          ],
          ...(otherEncoders !== undefined && {
            skCompositesOtherComposition: () => {
              const other = otherValues()
              if (other === undefined) return undefined
              return escaped
                ? [
                    ...parentDiscriminators.current,
                    ...other.map((value) => KeyComposer.keyValueText(schema, value, schema.casing)),
                  ]
                : [
                    ...parentDiscriminators.other(),
                    ...other.map((value) => otherKeyText(schema, value)),
                  ]
            },
          }),
          otherKindSortKey: (targets) => {
            const slots = values.map((_, i) => String(i))
            const settings: ReadonlyArray<
              readonly [() => ReadonlyArray<string>, (value: unknown) => string]
            > = [
              [
                () => parentDiscriminators.current,
                (value) => KeyComposer.keyValueText(schema, value, schema.casing),
              ],
              [() => parentDiscriminators.other(), (value) => otherKeyText(schema, value)],
            ]
            for (const [parents, text] of settings) {
              const sortKey = (record: Record<string, unknown>) =>
                composeKey(schema, node.entityType, [
                  ...parents(),
                  ...slots.map((slot) => text(ownValue(record, slot))),
                ])
              const reading = kindReadingOf(
                { ...values },
                slots,
                () => undefined,
                ({ record }) => sortKey(record),
                targets,
              )
              if (reading !== undefined && reading.asOther.size > 0) return sortKey(reading.record)
            }
            return undefined
          },
          skTextFor: (taker, path) => {
            try {
              let from = keyAttrs
              if (taker !== node) {
                from = rowValues(node, elem)
                applyNodeAttrEncoders(from, taker.keyAttrEncoders)
                mergeContextValues(from, contextValues.key)
              }
              const value = readCompositePath(from, path)
              return value == null || !isScalarComposite(value)
                ? undefined
                : KeyComposer.keyValueText(schema, value, schema.casing)
            } catch {
              // What `taker` can't compose a key from isn't a key it writes.
              return undefined
            }
          },
          member: node.fieldName ?? node.entityType,
          rowStamps: node.rowStamps,
          storedAsGiven,
          node,
        })
      }
    }
  })

/**
 * Read one declared sk composite off a decomposed element.
 *
 * Dotted paths are supported because ref hydration REPLACES the id field with the
 * hydrated object — an input element `{ contactId, role }` decomposes to
 * `{ contact: { contactId, … }, role }`, so the referenced entity's identifier is
 * only reachable as `"contact.contactId"`.
 */
const readCompositePath = (attrs: Record<string, unknown>, path: string): unknown => {
  if (!path.includes(".")) return givenValue(attrs, path)
  let current: unknown = attrs
  for (const segment of path.split(".")) {
    if (current == null || typeof current !== "object") return undefined
    current = givenValue(current, segment)
  }
  return current
}

/**
 * Whether a resolved composite value can be a sort-key segment.
 *
 * `KeyComposer.serializeValue` falls through to `String(value)`, so an object
 * reaches the key as `[object Object]` or, for a Schema.Class instance, its
 * whole JSON body. Either is silently wrong and unqueryable — and naming the
 * ref object (`"umpire"`) instead of a scalar path (`"umpire.id"`) is the easy
 * mistake to make, precisely because the dotted path is the unfamiliar part.
 */
const isScalarComposite = (value: unknown): boolean => {
  switch (typeof value) {
    case "string":
    case "number":
    case "bigint":
    case "boolean":
      return true
    case "object":
      return value instanceof Date || DateTime.isDateTime(value as DateTime.DateTime)
    default:
      return false
  }
}

/**
 * Sort-key composites for one element of a `many` edge.
 *
 * A declared `sk.composite` is AUTHORITATIVE — it replaces the ref-identifier
 * heuristic rather than extending it, so both the uniqueness and the ordering of
 * an edge's elements are the user's to state (#103). Without one, uniqueness is
 * bounded by the referenced entity's identifier and the same entity cannot appear
 * twice in one aggregate.
 *
 * Resolution never throws: a declared attribute that is missing or null is a
 * modelling error, reported as an {@link AggregateDecompositionError} naming the
 * edge and the attributes, not a defect escaping the decompose walk.
 */
const manyEdgeSkComposites = (
  node: ResolvedNode,
  attrs: Record<string, unknown>,
  aggregateName: string,
): Effect.Effect<ReadonlyArray<unknown>, AggregateDecompositionError> =>
  Effect.gen(function* () {
    const declared = node.skComposite
    if (declared === undefined) return extractRefIdentifiers(attrs, node.refIdentifierField)

    const values = declared.map((path) => readCompositePath(attrs, path))
    const missing = declared.filter((_, i) => values[i] == null)
    if (missing.length > 0) {
      return yield* new AggregateDecompositionError({
        aggregate: aggregateName,
        member: node.fieldName ?? node.entityType,
        reason:
          `sk.composite names ${missing.map((m) => `"${m}"`).join(", ")}, ` +
          `${missing.length === 1 ? "which is" : "which are"} missing from the element. ` +
          `A referenced entity's identifier is reachable by dotted path after hydration ` +
          `(e.g. "contact.contactId", not "contactId").`,
      })
    }
    const nonScalar = declared.filter((_, i) => !isScalarComposite(values[i]))
    if (nonScalar.length > 0) {
      return yield* new AggregateDecompositionError({
        aggregate: aggregateName,
        member: node.fieldName ?? node.entityType,
        reason:
          `sk.composite names ${nonScalar.map((m) => `"${m}"`).join(", ")}, ` +
          `${nonScalar.length === 1 ? "which resolves" : "which resolve"} to a non-scalar value. ` +
          `A sort key segment must be a string, number, bigint, boolean or date — name the ` +
          `attribute itself by dotted path (e.g. "umpire.id", not "umpire").`,
      })
    }

    // A number its field stores as a string holds its `NaN` in key form, as the root's key does.
    return values.map((value, i) =>
      storedNaNKeyForm(fieldAtPath(node.ownFields, declared[i]!), value),
    )
  })

/**
 * A declared sort key's composite values off `attrs`, as {@link manyEdgeSkComposites} reads them;
 * `undefined` for one it would refuse (missing, null or not a scalar).
 */
const declaredSkComposites = (
  node: ResolvedNode,
  attrs: Record<string, unknown>,
): ReadonlyArray<unknown> | undefined => {
  const declared = node.skComposite
  if (declared === undefined) return undefined
  const values = declared.map((path) => readCompositePath(attrs, path))
  if (values.some((value) => value == null || !isScalarComposite(value))) return undefined
  return values.map((value, i) =>
    storedNaNKeyForm(fieldAtPath(node.ownFields, declared[i]!), value),
  )
}

/**
 * Extract ref identifier values from an item's attributes for use as SK composites.
 * Walks fields looking for embedded objects that have an identifier-annotated field.
 *
 * A heuristic, and order-dependent: it takes each nested object's `id` (else its
 * first `*Id` key) in property order. Declaring `sk.composite` on the edge opts
 * out of it entirely — see {@link manyEdgeSkComposites}.
 */
const extractRefIdentifiers = (
  attrs: Record<string, unknown>,
  refIdentifierField?: string | undefined,
): ReadonlyArray<string> => {
  const ids: string[] = []
  // Case 1: Element wraps entity — look for nested objects with id-like fields
  for (const [, value] of Object.entries(attrs)) {
    if (value != null && typeof value === "object" && !Array.isArray(value)) {
      const obj = value as Record<string, unknown>
      if (typeof obj.id === "string") {
        ids.push(obj.id)
      } else {
        for (const [k, v] of Object.entries(obj)) {
          if (k.endsWith("Id") && typeof v === "string") {
            ids.push(v)
            break
          }
        }
      }
    }
  }
  // Case 2: Element IS entity — the entity's own fields are flat, so there is no
  // nested object for case 1 to find. Prefer the edge entity's declared
  // `DynamoModel.identifier` field; fall back to a literal `id` for edges with no
  // entity. Without this an `Array(Player)` edge composes NO composites and every
  // element collapses onto one row (#103).
  if (ids.length === 0) {
    const declared =
      refIdentifierField !== undefined ? ownValue(attrs, refIdentifierField) : undefined
    if (typeof declared === "string") ids.push(declared)
    else if (typeof attrs.id === "string") ids.push(attrs.id)
  }
  return ids
}

// ---------------------------------------------------------------------------
// Internal: Hash-based shard selection for list collection cardinality
// ---------------------------------------------------------------------------

const hashToShard = (value: string, cardinality: number): number => {
  let hash = 5381
  for (let i = 0; i < value.length; i++) {
    hash = ((hash << 5) + hash + value.charCodeAt(i)) | 0
  }
  return Math.abs(hash) % cardinality
}

// ---------------------------------------------------------------------------
// Internal: Compose DynamoDB items from decomposed data
// ---------------------------------------------------------------------------

/** Resolved timestamp attribute names, and the form the root's rows store each stamp in. */
interface StampFields {
  readonly createdAt: string | null
  readonly createdEncoding: DynamoEncoding | null
  /** The form key text reads the root's `created` in (see `storedDateEncodings`). */
  readonly createdKey: DynamoEncoding | null
  readonly updatedAt: string | null
  readonly updatedEncoding: DynamoEncoding | null
  readonly updatedKey: DynamoEncoding | null
}

/**
 * What a node's rows do with each timestamp: see `rowStampsOf`. A null name isn't stamped. The
 * encoding is the form `create`'s input takes the stamp in, which the field's schema decodes; the
 * stored form is what's written, and the key form what a key over it reads.
 */
interface RowStamps {
  readonly createdAt: string | null
  readonly createdEncoding: DynamoEncoding | null
  readonly createdStored: DynamoEncoding | null
  readonly createdKey: DynamoEncoding | null
  readonly createdDeclared: boolean
  readonly createdRequired: boolean
  readonly createdReplaces: boolean
  readonly updatedAt: string | null
  readonly updatedEncoding: DynamoEncoding | null
  readonly updatedStored: DynamoEncoding | null
  readonly updatedKey: DynamoEncoding | null
  readonly updatedDeclared: boolean
  readonly updatedRequired: boolean
  readonly updatedReplaces: boolean
}

/**
 * A `many` value's rows, each through `fill`, put back in the shape the value has. A custom
 * `decompose` says what the rows are, and only its `assemble` can put them back: with no `assemble`,
 * a value that isn't an array has no way back, so its rows can't be filled. This runs before the
 * input is decoded, so a value they can't take apart or put back is left for the schema to report.
 */
const fillRows = (
  child: ResolvedNode,
  value: unknown,
  fill: (row: unknown) => unknown,
): unknown => {
  const filledOf = (rows: ReadonlyArray<unknown>) => {
    const filled = rows.map(fill)
    return filled.some((row, i) => row !== rows[i]) ? filled : undefined
  }
  if (child.decompose !== undefined && child.assemble !== undefined) {
    try {
      const filled = value === undefined ? undefined : filledOf(child.decompose(value))
      return filled === undefined ? value : child.assemble(filled)
    } catch {
      return value
    }
  }
  return Array.isArray(value) ? (filledOf(value) ?? value) : value
}

/**
 * `value` with the dates its rows declare, walking the graph. `"declared"` (`create`) stamps every one
 * the input lacks, and one it holds unless the root declares that date `Schema.optional` (`replaces`):
 * up to 1.39.0 the input had to hold a date the root required, which the stamp then replaced, so a
 * value there is a placeholder; 1.39.0 stamped one the root declares `Schema.optionalKey` over a value
 * passed, and one it declares `Schema.optional` was the caller's to store. `"required"`
 * (`update`) fills only one the mutated state lacks and a schema requires; one it doesn't require a
 * rewrite stamps anyway: a mutation that changes nothing still has nothing to write. A value with
 * nothing to add comes back as it is.
 */
const fillStamps = (
  node: ResolvedNode,
  value: unknown,
  now: DateTime.Utc,
  which: "declared" | "required",
): unknown => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value
  const given = value as Record<string, unknown>
  const added: Record<string, unknown> = {}
  const row = node.rowStamps
  const fill = (
    name: string | null,
    declared: boolean,
    required: boolean,
    replaces: boolean,
    encoding: DynamoEncoding | null,
  ) => {
    if (
      name === null ||
      (givenValue(given, name) !== undefined && (which === "required" || !replaces))
    ) {
      return
    }
    if (which === "declared" ? declared : required) {
      added[name] = generateTimestampPrimitive(now, encoding)
    }
  }
  if (row !== undefined) {
    fill(
      row.createdAt,
      row.createdDeclared,
      row.createdRequired,
      row.createdReplaces,
      row.createdEncoding,
    )
    fill(
      row.updatedAt,
      row.updatedDeclared,
      row.updatedRequired,
      row.updatedReplaces,
      row.updatedEncoding,
    )
  }
  for (const child of node.children) {
    const current = givenValue(given, child.fieldName!)
    const next =
      child.cardinality === "many"
        ? fillRows(child, current, (row) => fillStamps(child, row, now, which))
        : fillStamps(child, current, now, which)
    if (next !== current) setOwn(added, child.fieldName!, next)
  }
  // Copied as 1.40.0 copied it: a spread, and what's added.
  return Object.keys(added).length === 0 ? value : { ...given, ...added }
}

/**
 * A key's composites, in key text. One with no value has no key text, so this throws: `[EDD-9123]`,
 * a `KeyValueError` that `composeKeysOrFail` makes a `ValidationError` before anything is written.
 * Only for a key the aggregate can't do without: a list's keys are sparse (`buildDynamoItems`).
 */
const keyCompositesOrThrow = (
  aggregateName: string,
  key: AggregateKey,
  schema: DynamoSchemaModule.DynamoSchema,
  composite: ReadonlyArray<string>,
  record: Record<string, unknown>,
): ReadonlyArray<string> => {
  const absent = composite.filter((attr) => givenValue(record, attr) == null)
  if (absent.length > 0) {
    const names = absent.map((attr) => `"${attr}"`).join(", ")
    throw new KeyValueError({
      value: undefined,
      reason: `no value for ${names}`,
      message:
        `[EDD-9123] Aggregate "${aggregateName}": ${key.into} is composed from ${names}, which has ` +
        `no value here. An aggregate can't be read without this key, so nothing was sent. Supply ` +
        `it, or compose the key from a field that always has one.`,
    })
  }
  return KeyComposer.extractKeyComposites(schema, key, composite, record)
}

/**
 * A key an aggregate composes from its root's values, by what the refusals call it. Its composites
 * take the schema's casing.
 */
interface AggregateKey {
  readonly into: string
  readonly casing?: undefined
}

/**
 * The keys an aggregate composes from its root's values, each the definition its composites are
 * composed for (`DynamoSchema.ObjectKeySite.key`), so a write's own schema names it (#242).
 */
const AGGREGATE_KEY: {
  readonly [K in "partition" | "collectionSort" | "listPartition" | "listSort"]: AggregateKey
} = {
  partition: { into: "its partition key" },
  collectionSort: { into: "its collection sort key" },
  listPartition: { into: "its list partition key" },
  listSort: { into: "its list sort key" },
}

/** The sort key a row's static discriminator is composed into: the row's, by its member. */
class DiscriminatorKey {
  constructor(readonly member: string) {}
}

/**
 * What a write composes its own keys under (#242, `EDD-9162`): its own schema, and each row's
 * static discriminators, which its sort key composes.
 */
interface OwnKeys {
  readonly schema: DynamoSchemaModule.DynamoSchema
  readonly discriminators: (node: ResolvedNode) => ReadonlyArray<readonly [string, unknown]>
}

/** A single write's stamp: when, and what `created` to preserve. */
interface Stamp {
  readonly now: DateTime.Utc
  readonly existingCreated: ReadonlyMap<string, unknown>
  /**
   * Stored `updated` values to keep, by sk: `rekey` moves rows without
   * changing them (#171). Absent — every other write — stamps `now`.
   */
  readonly existingUpdated?: ReadonlyMap<string, unknown> | undefined
  /** Each row's declared `updated` before an `update`'s mutation, by sk. */
  readonly updatedBefore?: ReadonlyMap<string, unknown> | undefined
}

const EMPTY_CREATED: ReadonlyMap<string, unknown> = new Map()

const hasKeyValue = (value: unknown): boolean => value !== undefined && value !== null

/**
 * A stamp in the date form `to`: as it is when it's in that form already, else the instant it holds
 * in the form `from`, written in `to`'s. A row written before #241 holds a date under
 * `Schema.optional` as ISO text where its field declares another encoding; that is the only pair of
 * forms that differ, and with `to` and `from` the same this is the value as it is. Anything neither
 * form takes is as it is.
 */
const inStampForm = (
  value: unknown,
  to: DynamoEncoding | null,
  from: DynamoEncoding | null,
): unknown => {
  if (
    value === undefined ||
    to === null ||
    from === null ||
    (to.storage === from.storage && to.domain === from.domain)
  ) {
    return value
  }
  const forms = stampForms(to, from)
  if (Option.isSome(forms.inTo(value))) return value
  return Option.match(forms.fromInstant(value), {
    onNone: () => value,
    onSome: (instant) => Option.getOrElse(forms.toWire(instant), () => value),
  })
}

const stampFormCache = new Map<
  string,
  {
    readonly inTo: (value: unknown) => Option.Option<unknown>
    readonly fromInstant: (value: unknown) => Option.Option<unknown>
    readonly toWire: (value: unknown) => Option.Option<unknown>
  }
>()

/** The decoders and encoder `inStampForm` uses for a pair of forms, built once per pair. */
const stampForms = (to: DynamoEncoding, from: DynamoEncoding) => {
  const id = `${to.storage}:${to.domain}<${from.storage}:${from.domain}`
  const cached = stampFormCache.get(id)
  if (cached !== undefined) return cached
  const strict = (encoding: DynamoEncoding) =>
    buildDateTransform(encoding, { strictWireKind: true }) as Schema.Codec<any>
  const forms = {
    inTo: Schema.decodeUnknownOption(strict(to)),
    fromInstant: Schema.decodeUnknownOption(strict(from)),
    toWire: Schema.encodeUnknownOption(buildDateTransform(to) as Schema.Codec<any>),
  }
  stampFormCache.set(id, forms)
  return forms
}

/**
 * Convert decomposed items into DynamoDB attribute maps with composed keys.
 *
 * `stamp` is applied HERE rather than in `decomposeAggregate` on purpose: update
 * diffs the decomposed groups (`deepEqualGroups`) to decide which sub-aggregate
 * transactions to rewrite, so a timestamp mixed into decomposition would differ
 * on every comparison and silently collapse the diff into a full-partition
 * rewrite on every update (#98).
 */
const buildDynamoItems = (
  groups: ReadonlyArray<TransactionGroup>,
  config: RuntimeAggregateConfig<any>,
  pkValue: string,
  /**
   * The root's value, the collection sort key's composites read from. Undefined: the caller wants
   * each row's identity (`pk`, `sk`) only, and neither that key nor the list keys are composed.
   */
  rootValue: Record<string, unknown> | undefined,
  /**
   * The aggregate's composite key-form normaliser. Required, not optional: the
   * list-GSI keys composed below have to be spelled exactly as `Aggregate.list`
   * spells them when it reads, and the only way to guarantee that is for both
   * to go through the same function (#111).
   */
  keyRecord: (record: Record<string, unknown>) => Record<string, unknown>,
  stamp?: Stamp | undefined,
  /**
   * A write's own keys (`create`, `update`): each key composed here from an object composing
   * `[object Object]` refuses the write where it's composed (`EDD-9162`), and so does a row's
   * static discriminator. Absent, the keys are composed as they always were.
   */
  own?: OwnKeys | undefined,
  /**
   * `rekey`'s root row as read, when it is rewritten in place: what it persists is what it holds,
   * so a Z-order list's date dimension takes its level from that, not from the value re-encoded.
   */
  rootRead?: Record<string, unknown> | undefined,
): ReadonlyArray<BuiltGroup> =>
  groups.map((group) => {
    // The key attributes the library writes on each row (#241, `EDD-9159` judges a value given there).
    const written: Array<ReadonlyArray<string>> = []
    // A Z-order list key the root's values can't place (#305): left off the row, and refused by a
    // write that sends the root.
    let unplaceable: ZOrderValueError | undefined
    const items = group.items.map((item) => {
      const attrs: Record<string, unknown> = { ...item.attributes }
      const schema = own?.schema ?? config.schema
      if (own !== undefined) {
        for (const [attr, value] of own.discriminators(item.node)) {
          KeyComposer.siteCompositeText(
            schema,
            value,
            attr,
            new DiscriminatorKey(item.member),
            "sk",
          )
        }
      }
      const library = ["__edd_e__", config.pk.field, "sk"]
      written.push(library)

      // Add entity type discriminator
      attrs.__edd_e__ = item.entityType

      // PK: shared collection key
      attrs[config.pk.field] = pkValue

      // SK: entity-type specific
      attrs.sk = composeKey(config.schema, item.entityType, [...item.skComposites])

      // System timestamps. Written last, so a generated value wins over the same-named field
      // propagated onto edge items via `context`; known first, so a key over one holds what the row
      // holds. A date the row declares holds what the row does: on `create` the stamp `fillStamps`
      // put there, on `update` a value the mutation changed, and `created` stays what's stored
      // whatever the mutation did to it. One kept from the stored row is written in the row's form
      // (a row written before #241 holds a date under `Schema.optional` as ISO text), and a key over
      // one reads it in the key's form, so a key never moves with a stored form (`keyed`).
      const stamped: Record<string, unknown> = {}
      const keyed: Record<string, unknown> = {}
      const row = item.rowStamps
      if (stamp && row !== undefined) {
        const { existingCreated, now } = stamp
        const sk = attrs.sk as string
        if (row.createdAt !== null) {
          const held = row.createdDeclared ? ownValue(item.attributes, row.createdAt) : undefined
          const kept = existingCreated.get(sk)
          stamped[row.createdAt] =
            kept !== undefined
              ? inStampForm(kept, row.createdStored, row.createdKey)
              : (held ?? generateTimestampPrimitive(now, row.createdStored))
          keyed[row.createdAt] = inStampForm(
            stamped[row.createdAt],
            row.createdKey,
            row.createdStored,
          )
        }
        if (row.updatedAt !== null) {
          const held = row.updatedDeclared ? ownValue(item.attributes, row.updatedAt) : undefined
          const before = stamp.updatedBefore
          const supplied =
            held !== undefined && !(before?.has(sk) && deepEqual(before.get(sk), held))
          const kept = stamp.existingUpdated?.get(sk)
          stamped[row.updatedAt] =
            kept !== undefined
              ? inStampForm(kept, row.updatedStored, row.updatedKey)
              : supplied
                ? held
                : generateTimestampPrimitive(now, row.updatedStored)
          keyed[row.updatedAt] = inStampForm(
            stamped[row.updatedAt],
            row.updatedKey,
            row.updatedStored,
          )
        }
      }

      // Collection SK mirror — only written when an index is actually provisioned.
      // Root items get the collection key; every other item's value is a verbatim copy
      // of its own `sk`. With no index there is nothing to sort, so the attribute is
      // omitted entirely rather than duplicating `sk` on every item.
      const isRootItem =
        item.entityType === config.root.entityType && item.skComposites.length === 0
      const collectionSk = config.collection.sk
      if (
        rootValue !== undefined &&
        config.collection.index !== undefined &&
        collectionSk !== undefined
      ) {
        library.push(collectionSk.field)
        attrs[collectionSk.field] = isRootItem
          ? composeCollectionKey(
              config.schema,
              config.collection.name,
              keyCompositesOrThrow(
                config.root.entityType,
                AGGREGATE_KEY.collectionSort,
                schema,
                collectionSk.composite,
                keyRecord({ ...rootValue, ...keyed }),
              ),
            )
          : composeKey(config.schema, item.entityType, [...item.skComposites])
      }

      // List collection GSI keys (root items only). Sparse, as an entity index is: a row with no
      // value for a composite isn't in the list, whole index or nothing, and a later write that
      // gives it one puts it there. Every aggregate write is a whole-row Put, so leaving both
      // attributes off is also what takes it out.
      if (rootValue !== undefined && isRootItem && config.list) {
        const listKeyValues = keyRecord({
          ...(item.keyAttributes ?? item.attributes),
          ...keyed,
        })
        const listComposites = [...config.list.pk.composite, ...config.list.sk.composite]
        // A date dimension is held as the row persists it, never put into key form.
        const instants = listInstantDimensions(config.list)
        const listKeyValue = (attr: string): unknown =>
          instants.has(attr) && !hasOwnName(listKeyValues, attr)
            ? (ownValue(stamped, attr) ?? ownValue(item.attributes, attr))
            : ownValue(listKeyValues, attr)
        if (listComposites.every((attr) => hasKeyValue(listKeyValue(attr)))) {
          const listPkComposites = KeyComposer.extractKeyComposites(
            schema,
            AGGREGATE_KEY.listPartition,
            config.list.pk.composite,
            listKeyValues,
          )
          if (config.list.cardinality) {
            const shard = hashToShard(pkValue, config.list.cardinality)
            attrs[config.list.pk.field] = composeCollectionKey(config.schema, config.list.name, [
              ...listPkComposites,
              String(shard),
            ])
          } else {
            attrs[config.list.pk.field] = composeCollectionKey(
              config.schema,
              config.list.name,
              listPkComposites,
            )
          }
          if (isZOrderList(config.list)) {
            // A Z-order list (#305 §6.2): the binary key, composed from the key form a string list
            // composes from, except a date dimension, whose level is the instant the row persists:
            // on a root `rekey` rewrites in place, the attribute as read, a stamp included (one
            // kept in another form, as `inStampForm` writes it, can drop its milliseconds); on a
            // write of the root, the stamp it stores, else the attribute. A value no level holds
            // is recorded, not thrown: only a write that sends the root refuses it (`EDD-9092`).
            try {
              attrs[config.list.sk.field] = composeListZOrderSk(
                schema,
                config.list,
                listKeyValues,
                (field) =>
                  rootRead !== undefined
                    ? (ownValue(rootRead, field) ?? ownValue(stamped, field))
                    : (ownValue(stamped, field) ?? ownValue(item.attributes, field)),
              )
            } catch (error) {
              if (!(error instanceof ZOrderValueError)) throw error
              unplaceable = error
              delete attrs[config.list.pk.field]
              return toAttributeMap({ ...attrs, ...stamped })
            }
          } else {
            const listSkComposites = KeyComposer.extractKeyComposites(
              schema,
              AGGREGATE_KEY.listSort,
              config.list.sk.composite,
              listKeyValues,
            )
            attrs[config.list.sk.field] = composeCollectionKey(
              config.schema,
              config.list.name,
              listSkComposites,
            )
          }
          library.push(config.list.pk.field, config.list.sk.field)
        }
      }

      return toAttributeMap({ ...attrs, ...stamped })
    })
    return {
      group: group.name,
      items,
      written,
      ...(unplaceable === undefined ? {} : { unplaceable }),
    }
  })

/** A group's rows as a write builds them, with the key attributes the library writes on each. */
interface BuiltGroup {
  readonly group: string
  readonly items: ReadonlyArray<Record<string, AttributeValue>>
  readonly written: ReadonlyArray<ReadonlyArray<string>>
  /** A Z-order list key the root's values can't place (`EDD-9092`, #305): the root has none. */
  readonly unplaceable?: ZOrderValueError
}

/** Is a Z-order dimension a date, placed by the instant its root row persists (#305 §6.2)? */
const isInstantStorage = (storage: DimensionStorage): boolean =>
  storage._tag === "Epoch" || storage._tag === "UtcIsoString" || storage._tag === "ZonedIsoString"

/** A Z-order list's date dimensions: their level is the instant the root row persists (§6.2). */
const listInstantDimensions = (list: NormalizedListConfig | undefined): ReadonlySet<string> =>
  isZOrderList(list)
    ? new Set(
        list.sk.zorderHalf
          .layout!.dimensions.filter((dim) => isInstantStorage(dim.storage))
          .map((dim) => dim.field),
      )
    : new Set()

/** A date dimension's stored value as an instant: either form a root row can hold (#305 §6.2). */
const storedInstant = (storage: DimensionStorage, stored: unknown): unknown => {
  if (DateTime.isDateTime(stored) || stored instanceof Date) return stored
  const n = typeof stored === "bigint" ? Number(stored) : stored
  const ms =
    typeof n === "number"
      ? storage._tag === "Epoch" && storage.unit === "epochSeconds"
        ? n * 1000
        : n
      : typeof n === "string"
        ? storage._tag === "ZonedIsoString"
          ? Option.match(DateTime.makeZonedFromString(n), {
              onNone: () => Number.NaN,
              onSome: (zoned) => DateTime.toEpochMillis(zoned),
            })
          : Date.parse(n)
        : Number.NaN
  return Number.isFinite(ms) ? DateTime.makeUnsafe(ms) : stored
}

/**
 * A Z-order list's binary sort key (#305 §6.2): prefix composites and every dimension but a date
 * from `keyValues` (the key form a string list composes from), a date dimension from the instant
 * `stored(field)` holds (the attribute the root row persists), so a write, a read's exact check and
 * `rekey` place a root at one level. Throws `ZOrderValueError` (`EDD-9092`) for a value no level
 * holds.
 */
const composeListZOrderSk = (
  schema: DynamoSchemaModule.DynamoSchema,
  list: NormalizedListConfig & { readonly sk: KeyComposer.ZOrderSkPart },
  keyValues: Record<string, unknown>,
  stored: (field: string) => unknown,
): Uint8Array => {
  const layout = list.sk.zorderHalf.layout!
  // The key form (`keyValues` is `keyRecord`'s), a date dimension's instant beside it.
  const listKeyForm: Record<string, unknown> = {}
  for (const part of list.sk.zorderHalf.prefix)
    setOwn(listKeyForm, part.field, ownValue(keyValues, part.field))
  for (const dim of layout.dimensions) {
    setOwn(
      listKeyForm,
      dim.field,
      isInstantStorage(dim.storage)
        ? storedInstant(dim.storage, stored(dim.field) ?? ownValue(keyValues, dim.field))
        : ownValue(keyValues, dim.field),
    )
  }
  return KeyComposer.composeZOrderSk(
    schema,
    listIndexDefinition(list),
    listKeyForm,
    AGGREGATE_KEY.listSort,
  )
}

/** A list config as the index definition the composers read (#305): the schema's casing. */
const listIndexDefinition = (list: NormalizedListConfig): KeyComposer.IndexDefinition => ({
  index: list.index,
  type: "isolated",
  pk: { field: list.pk.field, composite: [...list.pk.composite] },
  sk: list.sk,
})

// ---------------------------------------------------------------------------
// Internal: Write transaction groups to DynamoDB
// ---------------------------------------------------------------------------

/** The aggregate's item keys, to name an item in a diagnosed rejection (#144). */
interface GroupKeys {
  readonly pkField: string
  /** Key attributes the items carry: the table's, the collection index's and the list index's. */
  readonly keys: KeyAttributes
}

/** A row `update`'s cleanup deletes with `ownsRows`: its key, and the type it was read with. */
interface OwnedRow {
  readonly pk: string
  readonly sk: string
  readonly entityType: string
}

// ---------------------------------------------------------------------------
// Internal: Rows under other key text (#171, #183)
// ---------------------------------------------------------------------------

/**
 * Where an aggregate's row is stored (#171): under its current key, its 1.36
 * key, both, neither (`missing`), or — in a chain of aliasing keys — not
 * decidable from which keys are held (`ambiguous`).
 */
type RowPlacement = "current" | "old" | "both" | "ambiguous" | "missing"

/**
 * Place an aggregate's rows from the keys that hold a row (#171). Each row has
 * a `current` and an `old` position. Off doesn't escape sort key text,
 * so in one partition a row's unescaped key can be another row's escaped key —
 * `a%20b`'s unescaped sort key is `a b`'s escaped one — and the rows' keys chain:
 * `a b` → `a%20b` → `a%2520b`. A chain of n rows has n + 1 keys. With exactly
 * one of them free, the rows before it are under their old keys and those
 * after it under their current keys. With every key held, a lone row is
 * stored under `both` keys, and a longer chain is `ambiguous`; with more than
 * one free, a row with neither key held is `missing` and the rest are
 * `ambiguous`. Escaping only lengthens a value's text, so keys never cycle.
 */
const placeRows = (
  slots: ReadonlyArray<{ readonly current: string; readonly old: string }>,
  held: (position: string) => boolean,
): ReadonlyArray<RowPlacement> => {
  const placements: Array<RowPlacement> = slots.map((slot) =>
    slot.current !== slot.old ? "ambiguous" : held(slot.current) ? "current" : "missing",
  )
  const byOld = new Map<string, number>()
  const currents = new Set<string>()
  for (const [i, slot] of slots.entries()) {
    if (slot.current === slot.old) continue
    byOld.set(slot.old, i)
    currents.add(slot.current)
  }
  for (const [head, slot] of slots.entries()) {
    // A chain starts at a row whose old key is no other row's current key.
    if (slot.current === slot.old || currents.has(slot.old)) continue
    const chain: Array<number> = []
    for (
      let i: number | undefined = head;
      i !== undefined && !chain.includes(i);
      i = byOld.get(slots[i]!.current)
    ) {
      chain.push(i)
    }
    const keys = [slot.old, ...chain.map((i) => slots[i]!.current)]
    const free = keys.flatMap((key, k) => (held(key) ? [] : [k]))
    chain.forEach((i, k) => {
      placements[i] =
        free.length === 1
          ? k < free[0]!
            ? "old"
            : "current"
          : free.length === 0
            ? chain.length === 1
              ? "both"
              : "ambiguous"
            : !held(slots[i]!.old) && !held(slots[i]!.current)
              ? "missing"
              : "ambiguous"
    })
  }
  return placements
}

// ---------------------------------------------------------------------------
// Internal: Delete an aggregate's rows from its partition
// ---------------------------------------------------------------------------

const deleteAllItems = (
  client: DynamoClientService,
  tableName: string,
  allItems: ReadonlyArray<Record<string, unknown>>,
  pkField: string,
): Effect.Effect<void, DynamoClientError> =>
  Effect.gen(function* () {
    // Extract primary keys from items
    const deleteRequests = allItems.map((item) => ({
      DeleteRequest: {
        Key: toAttributeMap({
          [pkField]: item[pkField],
          sk: item.sk,
        }),
      },
    }))

    // Chunk into batches of 25 (DynamoDB batchWriteItem limit). Items DynamoDB
    // leaves unprocessed (throttling) are retried with exponential backoff, as
    // `Batch.write` retries them; a bounded number of retries, then a clear
    // failure — never a silent partial delete (#134). By count alone: 25 stored keys (at most
    // 2048 + 1024 bytes each, so at most about 0.5 MB as JSON) can't reach the 16 MB request limit.
    for (let i = 0; i < deleteRequests.length; i += 25) {
      let pending: ReadonlyArray<unknown> = deleteRequests.slice(i, i + 25)
      let retries = 0
      while (pending.length > 0) {
        // Not diagnosed (#144): these are deletes of keys that were stored, so
        // they cannot meet a size or sort-key limit, and `delete`'s error
        // channel has no `ValidationError` to carry one.
        const response = yield* client.batchWriteItem({
          RequestItems: { [tableName]: pending as Array<never> },
        })
        pending = (response.UnprocessedItems?.[tableName] ?? []) as ReadonlyArray<unknown>
        if (pending.length === 0) break
        retries++
        if (retries > DELETE_MAX_RETRIES) {
          return yield* new DynamoError({
            operation: "BatchWriteItem",
            cause: new Error(
              `Aggregate delete: ${pending.length} unprocessed item(s) remain after ` +
                `${DELETE_MAX_RETRIES} retries; the partition is partly deleted.`,
            ),
          })
        }
        yield* Effect.sleep(`${DELETE_BASE_DELAY_MS * 2 ** (retries - 1)} millis`)
      }
    }
  })

/** `Batch.write`'s bound and backoff, for `deleteAllItems`' unprocessed items. */
const DELETE_MAX_RETRIES = 5
const DELETE_BASE_DELAY_MS = 100

// ---------------------------------------------------------------------------
// Internal: list filter compilation
// ---------------------------------------------------------------------------

/**
 * @internal A {@link ListFilter} as an expression, `undefined` for one that asserts nothing.
 *
 * Both forms route through the same `Expr` compiler `BoundQuery.filter()` uses,
 * so `{ status: "shipped" }` and `(t, { eq }) => eq(t.status, "shipped")` mean
 * the same thing here as they do on an entity query, under the same empty-part
 * rules (#134): a filter that asserts nothing (`{}`, `and()`) is no filter, an
 * empty part directly under `and` is left out, and one anywhere else — or an
 * `or()` with no parts — is refused with a `ValidationError` before anything
 * is sent. An `isIn` with no values is sent, and DynamoDB's rejection of its
 * `IN ()` diagnosed (#144).
 */
const listFilterExpr = <Model>(
  filter: ListFilter<Model> | undefined,
  aggregateName: string,
  /** The aggregate's model: a callback's `.entry()` resolves on its sparse maps (`pathBuilderOf`). */
  model: unknown,
): Effect.Effect<Expr | undefined, ValidationError> => {
  if (filter === undefined) return Effect.succeed(undefined)
  const expr =
    typeof filter === "function"
      ? filter(pathBuilderOf<Model>([model]), createConditionOps<Model>())
      : parseSimpleShorthand(filter)
  const problem = emptyPartProblem(expr)
  if (problem !== undefined) {
    return Effect.fail(
      new ValidationError({
        entityType: aggregateName,
        operation: "list.filter",
        cause: `list filter: ${problem} Nothing was sent.`,
      }),
    )
  }
  return Effect.succeed(isEmptyExpr(expr) ? undefined : expr)
}

/**
 * @internal The root-item `FilterExpression` of a list: the key's conditions on the values after a
 * gap (their operands already in the root row's stored form), then the list's own `filter`, ANDed,
 * or none. The filter's operands are sent in the form the root row holds them (#242), and each of
 * its paths named as an entity query's filter names it (#238): below a field, a struct that renames
 * its keys as it's stored is named by its stored names (`below`).
 */
const compileListFilter = (
  keyParts: ReadonlyArray<Expr>,
  filter: Expr | undefined,
  storedAt: StoredFormAt,
  below: StoredBelow,
): CompileResult | undefined => {
  const named = nameListFilter(filter, storedAt, below)
  const parts = named === undefined ? keyParts : [...keyParts, named]
  if (parts.length === 0) return undefined
  return compileExpr(parts.length === 1 ? parts[0]! : andExpr(...parts))
}

/**
 * @internal A list's own `filter` with its paths named and its operands in the form the root row
 * holds them (#238, #242): what {@link compileListFilter} compiles, and what a planned call (#305)
 * hands its query.
 */
const nameListFilter = (
  filter: Expr | undefined,
  storedAt: StoredFormAt,
  below: StoredBelow,
): Expr | undefined =>
  filter === undefined
    ? undefined
    : (entityNaming(undefined, storedAt, undefined, below).renameExpr?.(filter) ?? filter)

/**
 * @internal The sort key condition the plain list read sends, as a condition (#305: `explainList`
 * and `onRequest` describe it): a complete key with `=`, a partial one with `begins_with` on the
 * prefix and the delimiter, `prefix: true` a bare `begins_with`; none without a sort key value.
 */
const plainSortKeyCondition = (
  schema: DynamoSchemaModule.DynamoSchema,
  listConfig: NormalizedListConfig,
  options: Pick<ListPartitionOptions, "skValues" | "skComplete" | "skPrefix">,
): Query.SortKeyCondition | undefined => {
  if (options.skValues.length === 0) return undefined
  const skText = composeCollectionKey(schema, listConfig.name, options.skValues)
  if (options.skPrefix) return { beginsWith: skText }
  if (options.skComplete) return { eq: skText }
  return { beginsWith: `${skText}${KEY_DELIMITER}` }
}

// ---------------------------------------------------------------------------
// Internal: Query a single list collection GSI partition (paginated)
// ---------------------------------------------------------------------------

interface ListPartitionResult {
  readonly items: Array<Record<string, unknown>>
  /**
   * Where the next page resumes, or `undefined` when the key range genuinely
   * ended. NOT always the response's `LastEvaluatedKey`: once a filtered request
   * over-reads and the surplus is dropped, this is rebuilt from the last item
   * actually returned, so the caller resumes after what it saw.
   */
  readonly lastKey: Record<string, AttributeValue> | undefined
}

/** How `rekey` reads an aggregate: from where its root was found, keeping each row as stored. */
interface RekeyRead {
  /** Each item as stored ({@link queryAllItems}). */
  readonly stored?: Array<Record<string, AttributeValue>> | undefined
  /** Read strongly consistent, whatever `consistentRead` says (#168): `update`, `delete`'s sweep. */
  readonly consistent?: boolean | undefined
  /** The partition the root was found in, when it isn't the current one. */
  readonly from?: string | undefined
  /**
   * The partition key, composed already (#168): `delete` reads its partition twice, and reads the
   * caller's key once, as it did before.
   */
  readonly partition?: string | undefined
}

interface ListPartitionOptions {
  /** Composed GSI partition key value. */
  readonly pkValue: string
  /** Serialized leading SK composites of the filter (may be empty). */
  readonly skValues: ReadonlyArray<string>
  /** Whether `skValues` holds every list SK composite: the key is complete. */
  readonly skComplete: boolean
  /** Match the last of `skValues` as a prefix of its value (`ListOptions.prefix`). */
  readonly skPrefix: boolean
  /** At most this many items — accumulated across requests, filter or not. */
  readonly limit?: number | undefined
  /** DynamoDB `Limit` per request (rows examined). */
  readonly pageSize?: number | undefined
  readonly startKey?: Record<string, AttributeValue> | undefined
  readonly filter?: CompileResult | undefined
  /** Client-side predicate on the raw root item — see `ListOptions.filterBy`. */
  readonly accept?: ((rootItem: Record<string, unknown>) => boolean) | undefined
  readonly reverse?: boolean | undefined
  /** Attribute names forming a resume key, when there is no LastEvaluatedKey. */
  readonly keyFields: ReadonlyArray<string>
  /**
   * `ListOptions.onRequest` (#305): its observers, told of each request after its rows are
   * examined, and the call's request counter (shared by a sharded list's partitions).
   */
  readonly observe?:
    | {
        readonly observers: ReadonlyArray<(event: Query.QueryRequestEvent) => Effect.Effect<void>>
        readonly next: () => number
      }
    | undefined
}

/**
 * @internal DynamoDB `Limit` for the next request — the same rule `Query.ts`
 * applies, and for the same reason: `Limit` bounds rows EXAMINED, and a
 * `FilterExpression` runs after, so under a filter `limit` cannot be expressed
 * as `Limit` at all. `pageSize` (or, unset, a natural 1 MB page) is the budget
 * then, and the loop keeps asking until the page fills.
 */
const listRequestLimit = (
  options: ListPartitionOptions,
  remaining: number | undefined,
): number | undefined => {
  if (remaining === undefined) return options.pageSize
  // A client-side predicate rejects rows even later than a FilterExpression
  // does, so it disqualifies the budget for exactly the same reason.
  if (options.filter !== undefined || options.accept !== undefined) return options.pageSize
  return options.pageSize === undefined ? remaining : Math.min(options.pageSize, remaining)
}

/**
 * @internal Rebuild a resume key from an item the query returned. Every item
 * carries its table key and index key as ordinary attributes, so any item can
 * address itself. Returns `undefined` if a name is missing.
 */
const listKeyFromItem = (
  item: Record<string, AttributeValue>,
  names: ReadonlyArray<string>,
): Record<string, AttributeValue> | undefined => {
  if (names.length === 0) return undefined
  const key: Record<string, AttributeValue> = {}
  for (const name of names) {
    const value = ownValue(item, name)
    if (value === undefined) return undefined
    setOwn(key, name, value)
  }
  return key
}

const queryListPartition = (
  client: DynamoClientService,
  tableConfig: TableConfig,
  listConfig: NormalizedListConfig,
  schema: DynamoSchemaModule.DynamoSchema,
  options: ListPartitionOptions,
  aggregateName: string,
): Effect.Effect<ListPartitionResult, DynamoClientError | ValidationError> =>
  Effect.gen(function* () {
    const { filter, limit, pkValue, skValues } = options

    const exprNames: Record<string, string> = { "#pk": listConfig.pk.field }
    const exprValues: Record<string, AttributeValue> = { ":pk": toAttributeValue(pkValue) }
    let keyCondition = "#pk = :pk"

    // The rule `KeyComposer.composeSortKeyCondition` applies to entity
    // accessors: a complete key is matched with `=`, a partial one with
    // `begins_with` on the prefix and the delimiter. A bare `begins_with` on
    // the composed values matches longer siblings — `alice` also matching
    // `alicex`, and `rate: 3` matching 3.5, whose key text extends 3's. That
    // bare `begins_with` is what `prefix: true` asks for (`skPrefix`).
    if (skValues.length > 0) {
      const skText = composeCollectionKey(schema, listConfig.name, skValues)
      exprNames["#sk"] = listConfig.sk.field
      if (options.skPrefix) {
        exprValues[":skPrefix"] = toAttributeValue(skText)
        keyCondition += " AND begins_with(#sk, :skPrefix)"
      } else if (options.skComplete) {
        exprValues[":sk"] = toAttributeValue(skText)
        keyCondition += " AND #sk = :sk"
      } else {
        exprValues[":skPrefix"] = toAttributeValue(`${skText}${KEY_DELIMITER}`)
        keyCondition += " AND begins_with(#sk, :skPrefix)"
      }
    }

    if (filter !== undefined) {
      Object.assign(exprNames, filter.names)
      Object.assign(exprValues, filter.values)
    }

    if (limit !== undefined && limit <= 0) return { items: [], lastKey: undefined }

    const items: Array<Record<string, unknown>> = []
    let startKey = options.startKey
    let lastKey: Record<string, AttributeValue> | undefined

    for (;;) {
      const remaining = limit === undefined ? undefined : limit - items.length
      const requestLimit = listRequestLimit(options, remaining)
      const input = {
        TableName: tableConfig.name,
        IndexName: listConfig.index,
        KeyConditionExpression: keyCondition,
        ExpressionAttributeNames: exprNames,
        ExpressionAttributeValues: exprValues,
        ExclusiveStartKey: startKey,
        ...(filter !== undefined ? { FilterExpression: filter.expression } : {}),
        ...(requestLimit !== undefined ? { Limit: requestLimit } : {}),
        ...(options.reverse === true ? { ScanIndexForward: false } : {}),
      }
      const result = yield* client.query(input).pipe(
        // DynamoDB's rejection of the filter's `IN ()` (an `isIn` with no
        // values), not pre-checked, is named (#144).
        diagnoseFailure({
          sent: () => ({ _tag: "Read", scan: false, input }),
          only: ["EmptyIn"],
          rewrite: (diagnosis, original) =>
            new ValidationError({
              entityType: aggregateName,
              operation: "list.filter",
              cause: withCause(
                explainDiagnosis(diagnosis, `Aggregate "${aggregateName}" list`),
                original,
              ),
            }),
        }),
      )

      const returned = (result.Items ?? []) as Array<Record<string, AttributeValue>>
      const lastEvaluatedKey = result.LastEvaluatedKey as Record<string, AttributeValue> | undefined
      // Without a client-side predicate every returned row is kept, so the take
      // window is known up front. With one, acceptance is only known after the
      // row is unmarshalled, so every returned row is examined and the loop
      // stops once the budget fills (#122).
      const accept = options.accept
      const take =
        remaining === undefined || accept !== undefined
          ? returned.length
          : Math.min(remaining, returned.length)

      /** Index of the last row examined when the limit was reached, else -1. */
      let stoppedAt = -1
      const before = items.length
      for (let i = 0; i < take; i++) {
        const item = fromAttributeMap(returned[i]!)
        if (accept !== undefined && !accept(item)) continue
        items.push(item)
        if (limit !== undefined && items.length >= limit) {
          stoppedAt = i
          break
        }
      }
      if (options.observe !== undefined) {
        const [lower, upper] = displayKeyCondition(
          plainSortKeyCondition(schema, listConfig, options),
        )
        yield* Query.observeRequest(options.observe.observers, {
          kind: "read",
          request: options.observe.next(),
          lower,
          upper,
          limit: requestLimit,
          scannedCount: result.ScannedCount ?? returned.length,
          count: result.Count ?? returned.length,
          accepted: items.length - before,
          discarded: false,
        })
      }

      // Over-read — a filtered request returns whatever survives the filter, not
      // `Limit` rows. The surplus is dropped, so `LastEvaluatedKey` (the last row
      // EXAMINED) would skip past items the caller never saw. Resume from the
      // last item actually handed back instead. `stoppedAt` is the last row
      // ACCEPTED, which is what keeps this correct under a predicate too.
      if (stoppedAt >= 0 && stoppedAt < returned.length - 1) {
        lastKey =
          listKeyFromItem(
            returned[stoppedAt]!,
            lastEvaluatedKey != null ? Object.keys(lastEvaluatedKey) : options.keyFields,
          ) ?? lastEvaluatedKey
        break
      }

      const exhausted = lastEvaluatedKey == null
      const limitReached = limit !== undefined && items.length >= limit

      if (exhausted || limitReached) {
        lastKey = lastEvaluatedKey
        break
      }

      startKey = lastEvaluatedKey
    }

    return { items, lastKey }
  })

// ---------------------------------------------------------------------------
// Internal: versioned roots and member paths (#168)
// ---------------------------------------------------------------------------

/**
 * A versioned root's version and incarnation token as stored (`docs/designs/aggregate-concurrency.md`
 * §3.5): 0 and none on a root written before `versioned` was turned on.
 */
const storedRootVersion = (
  root: Record<string, AttributeValue> | undefined,
  field: string,
): { readonly version: number; readonly token: string | undefined } => {
  const version = (root?.[field] as { N?: string } | undefined)?.N
  return {
    version: version === undefined ? 0 : Number(version),
    token: (root?.[INCARNATION_TOKEN] as { S?: string } | undefined)?.S,
  }
}

/**
 * A row's member path in the aggregate (D15): its fields from the root, a `many` element by its
 * sort key values (`team1.lines[b]`); `""` for the root. An element of a custom `decompose` has no
 * place in the value: its edge and key.
 */
const memberPath = (item: DecomposedItem, elementKeys: ReadonlyMap<string, string>): string => {
  const path = item.path
  if (path === undefined) return `${item.member}[${item.elementKey ?? ""}]`
  let name = ""
  path.forEach((segment, j) => {
    if (typeof segment === "number") {
      const key = elementKeys.get(JSON.stringify(path.slice(0, j + 1)))
      name += `[${key ?? segment}]`
    } else {
      name += name === "" ? segment : `.${segment}`
    }
  })
  return name
}
