---
paths:
  - "packages/effect-dynamodb/src/**"
  - "packages/schema/src/**"
---

# Architecture: module map, dependencies, data flow, design decisions

Each bullet records a contract or a past regression; when behaviour here changes, update this file. The package split note is in the root CLAUDE.md.

## Module Structure

packages/effect-dynamodb/src/
├── DynamoModel.ts      # Schema annotations (Hidden, identifier, ref) and configure() for field overrides (immutable, field rename, storedAs)
├── DynamoSchema.ts     # Application namespace (name + version) for key prefixing
├── Table.ts            # Table definition: { schema, entities } — registers entities on a physical table
├── Entity.ts           # Entity definition (model + primaryKey + indexes) + typed operations
├── Collections.ts      # Collection auto-discovery from entity indexes + explicit Collections.make() for advanced use
├── KeyComposer.ts      # Composite key composition from index definitions (string halves + Z-order `B` halves via composeSkValue)
├── ZOrder.ts           # (schema pkg) Z-order dimension constructors: int, float, dateTime, literals, string; PrefixPart
├── Query.ts            # Query descriptor with combinators (limit, pageSize, reverse, filter, startFrom, consistentRead, onRequest) + adaptive request sizing, the planned-read loop and explain
├── Collection.ts       # Multi-entity query execution with per-entity Schema decode
├── Expression.ts       # Expression types (ConditionInput / UpdateInput / ExpressionResult) + legacy shorthand builders
├── Transaction.ts      # TransactGetItems + TransactWriteItems (atomic multi-item ops)
├── Batch.ts            # BatchGet + BatchWrite with auto-chunking (by count and request size) and retry
├── Projection.ts       # ProjectionExpression builder for selecting specific attributes
├── Aggregate.ts        # Graph-based composite domain model (decompose/assemble/diff)
├── EventStore.ts       # Event sourcing with ordered event streams per aggregate; change-feed projections (single- and multi-source, tombstones, outbox) re-exported from internal/EventProjection, MultiProjection, ProjectionEngine
├── change-feed/        # `effect-dynamodb/change-feed` subpath: polled DynamoDB Streams feed (DynamoStreamsClient, CheckpointStore, lease) into EventStore.processBatch
├── VectorSearchEmulation.ts # Scan + brute-force stand-in for SearchVectors (DDB Local has none)
├── DynamoClient.ts     # Context.Service wrapping AWS SDK + DynamoClient.make({ entities, aggregates?, tables? }) typed gateway
├── ConsumedCapacity.ts # Opt-in consumed-capacity reporting (#174): layer / layerEffect / disabled, observer reports, withOperation(Stream), span Attributes, detachContext
├── CursorSealing.ts    # Opt-in page encryption (#309), layer / layerConfig / disabled and status
├── Marshaller.ts       # Thin wrapper around @aws-sdk/util-dynamodb; a value with no DynamoDB form throws the tagged UnstorableValue (EDD-9124), an attribute or a map entry named `__proto__` too (EDD-9165), which a read leaves out
├── StorageEncoding.ts  # Packed storage helpers: encode / decode (AttributeValue) / decodeUnmarshalled one value (pointers resolved through the ambient BlobStore), pointer, valueBytes (stored size), each with a *Sync twin; limits
├── BlobStore.ts        # BlobStore service (#179): layer, memory / layerMemory (test store with fault injection + inspect), crc64nvme; the BlobStoreService contract
├── Offload.ts          # Offloaded-storage API: read modes and types, OffloadedValue / BlobHandle, Offload.source, layerObserver (unsettled uploads), compareStored
├── BlobGc.ts           # Opt-in blob GC: BlobGc.make → reap (stream records), sweep / sweepPartition (two-pass marks), sweepStore
├── blob/s3.ts          # Subpath `effect-dynamodb/blob/s3` — the S3 BlobStore (make / layer / layerConfig) over blob/S3BlobStore.ts (the ONLY @aws-sdk/client-s3 import)
├── compression/zlib.ts # Subpath `effect-dynamodb/compression/zlib` — node:zlib gzip / brotli / zstd Compressors (the ONLY node:zlib import)
├── Errors.ts           # Tagged errors (DynamoError, ItemNotFound, ConditionalCheckFailed, ItemAlreadyExists, ValidationError, TransactionCancelled, UniqueConstraintViolation)
├── internal/           # Decomposed internals
│   ├── Expr.ts         # Expr ADT — 16 expression node types, ConditionOps, compileExpr, parseShorthand
│   ├── PathBuilder.ts  # PathBuilder — recursive Proxy for type-safe attribute path access
│   ├── BoundQuery.ts   # BoundQuery fluent builder — wraps Query<A> with pre-resolved services; .within() / .zorder() / .explain() / .onRequest()
│   ├── RangePlanner.ts # Pure planner for .within(): key / skip-scan / filter plans, Z-order naive / jump / precise; probe + read steps, plan LRU
│   ├── Utf8Order.ts    # UTF-8 key order (compareUtf8, compareBytes), runtime-neutral: shared by the planner, write diagnosis, condition evaluation, the memory blob store and BlobGc
│   ├── Rekey.ts        # rekey driver (#171): parallel Scan, each row to its member's RekeyHandler, resume tokens, the report
│   ├── KeyText136.ts   # (schema pkg) The key texts rows can be under (1.36 and off, 1.37.0 and 1.38.0, on), the inverted form and the valueless marks, for rekey only (#171, #183)
│   ├── Cursor.ts       # Opaque cursors: legacy btoa(LastEvaluatedKey) and v2 ("v2." + base64url JSON: fingerprint, mode, position)
│   ├── CursorWire.ts   # Base64 and key representations shared with the planner and rekey
│   ├── CursorSeal.ts   # Context.Reference, key checks, s1 seal/open via globalThis.crypto, optional Web compression streams and internal bypass
│   ├── ZOrderCurve.ts  # (schema pkg) Z-order algebra: quantize, MSB-aligned interleave, address bytes, boxes, BIGMIN/LITMAX, capped range plan, prefix segments
│   ├── Shards.ts       # (schema pkg) Write sharding (#183): FNV-1a-32 shard function with its case fold, the `!<count>.<shard>` marker, ShardSourceError
│   ├── ShardMerge.ts   # Pure k-way merge of a sharded index's partitions (#183): buffers, boundaries, selection; Query.ts sends the requests
│   ├── BoundCrud.ts    # Bound CRUD builders (BoundPut/Update/Delete/Append) + BoundGet (an Effect), all carrying BoundOpTypeId for the one unwrap protocol
│   ├── BoundVectorQuery.ts # BoundVectorQuery — SearchVectors builder (.collect() is the only terminal)
│   ├── RoundTrip.ts    # A custom declaration's value through the real marshaller and read schema at write (EDD-9126)
│   ├── Capacity.ts     # Consumed-capacity choke point: `Capacity.client` (instrumented DynamoClient view), operation scopes, summing, reports
│   ├── ClientOptions.ts # What the DynamoClient and DynamoStreamsClient layers share (#190): requestHandler + maxAttempts options, their Config form, the SDK client's life inside a layer (and their credentials, which blob/s3's layerConfig reads too, #179)
│   ├── EntityOps.ts    # Entity operation intermediates + UpdateState (record + path-based)
│   ├── EntityCombinators.ts # Terminal functions, update combinators (record + path-based)
│   ├── EntityTypes.ts  # Type-level computations for Entity derived types
│   ├── EntitySchemas.ts # Schema derivation (7 derived schemas)
│   ├── CompositeCodec.ts # (schema pkg) THE composite key-form rule — every path uses it; see DESIGN §7
│   ├── InsertStatement.ts # The PartiQL INSERT text and parameters `Entity.insert` sends
│   ├── TransactableOps.ts # Shared Batch/Transaction helpers (table name resolution, key composition, put-item building)
│   ├── Packed.ts       # Packed storage over items: pack/unpack attributes, stream-image normalisation (base64 B), EDD-9076 expression guards
│   ├── OffloadWrite.ts / OffloadRead.ts / OffloadInput.ts # Offloaded fields: write routing (thresholds, item budget) + uploads; read modes + two-phase decode; binary write inputs
│   ├── BlobLedger.ts   # Upload ledger: settles each upload by DynamoDB's answer (rollback only on provable non-commit), observer reports
│   ├── BlobResolver.ts # Batched pointer resolution within the store's readConcurrency, size + checksum verification
│   ├── OffloadValues.ts / OffloadTypes.ts / OffloadChange.ts # Lazy values (OffloadedValue, BlobHandle); offload type-level state; change classification + NEW_AND_OLD_IMAGES record check
│   ├── BlobKeys.ts / BlobMetadata.ts / StoredPointer.ts # Hashed object keys, object metadata, the pointer a stored value holds
│   ├── BlobStoreContract.ts / BlobCalls.ts / MemoryBlobStore.ts / Multipart.ts # Store contract + validation, store calls (spans, error mapping), the in-memory store, the multipart driver
│   ├── StreamPurge.ts  # Seal fence, guarded ascending deletes and object cleanup for one EventStore stream id
│   ├── GcSupport.ts    # What BlobGc and purge share: member row kinds, holder scans, confirm-read bracket
│   ├── TransactWriteOps.ts # Shared builder + ConditionCheckOp for Transaction.transactWrite, workflow transitions (Transaction.transactWriteAppends) and EventStore.append additionalItems
│   └── ...             # AggregateCursor, AggregateEdges, etc.
└── index.ts            # Public API barrel export
```

## Module Dependencies

```
Aggregate → Entity, Batch (ref hydration), Table, KeyComposer, Marshaller, Errors, DynamoClient via Capacity.client (partition query, guarded transactWriteItems packed by AggregateWrite, deleteItem + batchWriteItem for delete)
Entity → DynamoClient, DynamoSchema, Table, KeyComposer, Marshaller, Expr, Errors
Collections → Entity (type-level for member validation), KeyComposer
Collection → DynamoClient, Entity, Table, Marshaller, Errors
Transaction → DynamoClient, Entity, TransactableOps, Marshaller, Expression, Errors
Batch → DynamoClient, Entity, TransactableOps, Marshaller, Errors
EventStore → DynamoClient, DynamoSchema, Table, KeyComposer, Marshaller, Query, TransactWriteOps, Errors
GeoIndex → Entity, Query (in effect-dynamodb-geo package)
DynamoClient → effect (Context, Layer), @aws-sdk/client-dynamodb, Entity, Collections, Aggregate (for make() binding + collection auto-discovery)
Table → DynamoSchema, Entity (type-level for member registration)
BoundQuery → Query, PathBuilder, Expr, KeyComposer (thin typed wrapper over Query<A>; `.where()` operands stay unserialised until `composeSkCondition` encodes + composes them)
Expression → Marshaller (types only — shorthand compilation routes through Expr)
TransactableOps → Entity, KeyComposer, Marshaller, Errors (shared Batch/Transaction helpers)
DynamoModel → effect (Schema)
DynamoSchema → (standalone)
KeyComposer → (standalone)
Marshaller → @aws-sdk/util-dynamodb, effect (Data)
StorageEncoding → Marshaller, internal/Packed, Compression + PackedCodec (schema pkg), BlobStore (pointer resolution via Effect.serviceOption)
BlobStore / Offload → internal blob modules, BlobPointer + Crc64Nvme (schema pkg); read by every operation via Effect.serviceOption (no new R)
BlobGc → Entity, Aggregate, EventStore, BlobStore, internal/GcSupport, internal/Capacity
blob/s3 → @aws-sdk/client-s3 (optional peer), BlobStore contract
compression/zlib → node:zlib, Compression (schema pkg, types only)
Projection → (standalone)
Errors → effect (Data)
ConsumedCapacity → internal/Capacity → DynamoClient (service key + types)
CursorSealing → internal/CursorSeal → internal/CursorWire, effect, ValidationError, globalThis.crypto, globalThis.CompressionStream / DecompressionStream
Query / Aggregate → internal/Cursor (legacy and v2), internal/CursorSeal (page boundary)
DynamoClient / EventStore → internal/CursorSeal (bind requirement / discarded head cursors)
Entity, Query, Batch, Transaction, Aggregate, EventStore, ProjectionEngine, BoundVectorQuery, CheckpointStore → internal/Capacity (`Capacity.client` — never the raw DynamoClient)
```

## Data Flow

```
User code → yield* DynamoClient.make({ entities: { Users, Tasks }, aggregates: { OrderAggregate }, tables: { MainTable } })
  → resolves DynamoClient service + TableConfig for each unique table
  → binds the listed entities (CRUD + query accessors from index definitions)
  → binds the listed aggregates (CRUD + list operations)
  → auto-discovers collections from entity index `collection` properties
  → builds table operations for each registered table
  → returns typed client: { entities: { Users, Tasks }, aggregates: { OrderAggregate }, collections: { assignments }, tables: { MainTable } }

db.entities.Users.put(inputData)
  → Schema.decode(Entity.Input) — validate input
  → compose keys (KeyComposer) for primary key + all entity indexes
  → add __edd_e__ + timestamps + version
  → marshall to DynamoDB format (Marshaller)
  → DynamoClient.putItem (or transactWriteItems for unique constraints)
  → Schema.decode(Entity.Record) — decode full item for return

db.entities.Tasks.byProject({ project: "alpha" }).filter(...).limit(10).collect()
  → BoundQuery builder composes Query<A> with combinators (immutable, each returns new BoundQuery)
  → terminal (.collect()) triggers execution:
    → compose PK/SK from composite attributes (KeyComposer)
    → build KeyConditionExpression + __edd_e__ FilterExpression
    → Stream.paginate (automatic DynamoDB pagination)
    → unmarshall → Schema.decode(Entity.Record) per item

db.collections.assignments({ employee: "dfinlay" }).collect()
  → one Query on the shared index, on the first member's table
  → groups results by member name: { Employees: [...], Tasks: [...] }
```

## Key Design Decisions

| Decision | Rationale |
|----------|-----------|
| Seal caller-facing page positions only (#309) | Keep cryptography in the runtime package, private to `internal/CursorSeal`, with no Node import. `EventStore.currentVersion` and `headAbove` discard page cursors under `withoutSealing`. Workflow `bindStorage` pins `CursorSealing.disabled` for stable text across delivery, sweep, queue order and cleanup. Leave operator tokens (`rekey`, `sweepStore`) alone. |
| Native build (not wrapping ElectroDB) | Full control over Effect integration, no impedance mismatch |
| Raw AWS SDK (not @effect-aws) | Avoid extra dependency; thin wrapper is simple enough |
| Effect Schema as sole schema system | Native Effect integration, bidirectional transforms, branded types |
| Schema.Class/Struct for models | Pure domain schemas — no DynamoDB concepts in models. Entity derives DynamoDB types |
| DynamoClient.make({ entities, aggregates?, tables? }) as typed gateway | Entity-centric client with namespaced access: `db.entities.*`, `db.aggregates.*`, `db.collections.*`, `db.tables.*`. The table-shortcut overload was removed — entity-centric is the only form. |
| Entities define primary key + GSI indexes | `Entity.make({ primaryKey, indexes })` — entity is self-contained. Collections auto-discovered from `collection` property on indexes |
| Collections auto-discovered from entity indexes | No explicit `Collections.make()` needed. Entities sharing the same `collection` name on the same physical GSI are grouped automatically |
| BoundQuery fluent builder | `.filter().limit().collect()` — reads naturally, type-safe through method chaining, no `asEffect()` needed |
| Aggregates own their write path | Read: partition query + assembly. Write: decompose the domain object, compose the rows in `buildDynamoItems`, and send them, guarded, in one `transactWriteItems` when they fit (whole sub-aggregate groups packed into several past it, #168) — they do NOT route writes through Entity ops, which is why entity-level config (e.g. `timestamps`) has to be re-declared on the aggregate |
| ElectroDB-style composite indexes | `{ index: { name, pk, sk }, composite: [...], sk: [...] }` — GsiConfig with shared PK composites + entity SK composites |
| `__edd_e__` entity type attribute | Ugly name convention avoids collisions with user model fields |
| Vector indexes declared on the entity | `Entity.make({ vectorIndexes })` — the embedding + composed HASH partition are library-managed attributes (`__edd_v_*`, `__edd_vp_*`), so domain models stay pure and entity/tenant scoping is automatic. See `DESIGN.md §14` |
| @aws-sdk/util-dynamodb for marshalling | Proven, maintained; Effect Schema handles validation layer above |
