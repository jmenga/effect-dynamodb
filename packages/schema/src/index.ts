/**
 * @effect-dynamodb/schema — Pure schema/relationship-derivation layer.
 *
 * This package contains the AWS-free core of effect-dynamodb: the domain-model
 * annotation system (`DynamoModel`), the application namespace (`DynamoSchema`),
 * composite key composition (`KeyComposer`), tagged errors, and the pure
 * `Entity` / `Aggregate` definition builders with their derived `inputSchema` /
 * `updateSchema` / `createSchema` codecs.
 *
 * It has ZERO dependency on the AWS SDK — neither at runtime nor in its emitted
 * `.d.ts` surface — so consumers can import an entity/aggregate's derived schemas
 * (e.g. for HttpApi payloads or validation) without pulling the AWS SDK into
 * their dependency graph or type surface.
 *
 * The full `effect-dynamodb` package depends on and re-exports everything here,
 * adding the AWS runtime (DynamoClient, CRUD operations, Batch/Transaction/
 * Collection, Marshaller).
 */

export type { AggregateDefinition, BoundAggregate } from "./Aggregate.js"
export * as Aggregate from "./Aggregate.js"
export type { CompressionCodec, CompressionRegistry, Compressor } from "./Compression.js"
export { Compression } from "./Compression.js"
export * as DynamoModel from "./DynamoModel.js"
export type { Casing, DynamoSchema as DynamoSchemaType } from "./DynamoSchema.js"
export * as DynamoSchema from "./DynamoSchema.js"
export type { EmbedderService } from "./Embedder.js"
export { Embedder } from "./Embedder.js"
export type {
  AnyRefValue,
  EntityDefinition,
  EntityDefinition as EntityType,
} from "./Entity.js"
export * as Entity from "./Entity.js"
export type {
  BlobStoreAction,
  BlobStoreErrorFields,
  BlobStoreReason,
} from "./Errors.js"
export {
  AdditionalItemConditionFailed,
  AggregateAssemblyError,
  AggregateDecompositionError,
  AggregateTransactionOverflow,
  AppendTooLarge,
  BlobStoreError,
  CascadePartialFailure,
  CompositeKeyHoleError,
  CompositeNullableError,
  CompressorNotRegistered,
  ConcurrentModification,
  ConditionalCheckFailed,
  DeleteAppliedButUnreadable,
  DuplicateCommand,
  DynamoError,
  DynamoValidationError,
  EmbeddingError,
  ForeignVersionsFound,
  InternalServerError,
  ItemAlreadyExists,
  ItemDeleted,
  ItemNotDeleted,
  ItemNotFound,
  makeCompositeKeyHoleError,
  makeCompositeNullableError,
  OptimisticLockError,
  ProjectionSourceConflict,
  RefNotFound,
  ResourceNotFoundError,
  StaleAppend,
  StreamRecordIdentifierMissing,
  StreamSealed,
  ThrottlingError,
  TRANSACT_WRITE_ITEMS_LIMIT,
  TransactionCancelled,
  TransactionOverflow,
  UncoveredForeignVersions,
  UniqueConstraintViolation,
  UpdateAppliedButUnreadable,
  ValidationError,
  VectorIndexBackfilling,
  VersionConflict,
} from "./Errors.js"
export type {
  AppendInputType,
  AppendSuccess,
  DefaultOffloadModes,
  EntityInputType,
  EntityKeyType,
  EntityRecordType,
  EntityRefInputType,
  EntityRefUpdateType,
  EntityUpdateType,
  IndexPkComposites,
  IndexPkInput,
  IndexSkComposites,
  ModelType,
  OffloadMode,
  PrimaryKeyComposites,
  ReadBlobErrors,
  RefErrors,
  ResolvedOffloadModes,
  SystemFieldsType,
  VectorErrors,
  WriteBlobErrors,
} from "./internal/EntityTypes.js"
export type {
  GsiConfig,
  IndexDefinition,
  KeyPart,
  KeyValue,
  ZOrderKeyPart,
  ZOrderSkPart,
} from "./KeyComposer.js"
export * as KeyComposer from "./KeyComposer.js"
export type { ProjectionResult } from "./Projection.js"
export * as Projection from "./Projection.js"
export * as ShardLayouts from "./ShardLayouts.js"
export type {
  DistanceFunction,
  Similarity,
  VectorFilterInput,
  VectorFilterOperand,
  VectorIndexConfig,
  VectorIndexDefinition,
  VectorSourceConfig,
} from "./VectorIndex.js"
export * as VectorIndex from "./VectorIndex.js"
export type * as ZOrder from "./ZOrder.js"
export type {
  AnyDimension,
  DateTimeDimension,
  DateTimeUnit,
  Dimension,
  DimensionFor,
  DimensionKind,
  ListedLiteralsDimension,
  LiteralsDimension,
  LiteralValue,
  NumericDimension,
  PrefixPart,
  StringDimension,
} from "./ZOrder.js"
