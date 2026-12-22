# CLAUDE.md — Effect DynamoDB ORM

> **Version:** This project targets **Effect v4** (`effect@^4.2.0`, published from the main [Effect-TS/effect](https://github.com/Effect-TS/effect) repo). The former `effect/unstable/*` modules now live at top-level paths (`effect/http`, `effect/http-api`, …); modules still tagged `@stability unstable` may change in minor releases. Toolchain: TypeScript 6, pnpm 12 (pinned via `packageManager`), vitest 5. The v3 codebase is preserved at git tag `effect-dynamodb-v3`.

## Project Overview

Effect TS ORM for DynamoDB providing Schema-driven entity modeling, single-table design as a first-class pattern, composite key composition from entity attributes, type-safe index-aware queries with Stream-based pagination, and DynamoClient as an Effect Service with Layer-based dependency injection.

**Status:** All modules implemented.
**Design:** `DESIGN.md` — API specification (source of truth for implementation)

## Architecture

### Client Gateway Pattern

`DynamoClient.make({ entities, aggregates?, tables? })` is the **typed execution gateway** — the central pattern of this library. **There is only one form** — the table-shortcut overload was removed; the entity-centric form is canonical.

1. `Entity.make({ model, primaryKey, indexes })` — entity defines domain model + primary key + GSI indexes (with optional `collection` property)
2. `Table.make({ schema, entities: { Users, Tasks } })` — registers entities on a physical table
3. `yield* DynamoClient.make({ entities: { Users, Tasks }, aggregates: { OrderAggregate }, tables: { MainTable } })` — binds the listed entities/aggregates, auto-discovers collections from entity indexes, and returns a typed client with `R = never`
4. Access via `db.entities.*` (CRUD + query accessors), `db.aggregates.*` (bound aggregates), `db.collections.*` (auto-discovered cross-entity queries), `db.tables.*` (table management)
5. Use the typed client inside `Context.Service` make effects for DI and layer-based testing

```
┌─────────────────────────────────────┐
│  DynamoClient.make({ entities, ... })│ ← typed gateway (binds all members, R = never)
├─────────────────────────────────────┤
│  Aggregate / GeoIndex / EventStore  │  ← orchestration (decompose, assemble, diff)
├─────────────────────────────────────┤
│  Collection / Transaction / Batch   │  ← multi-entity coordination
├─────────────────────────────────────┤
│  Entity                             │  ← domain model + primary key + indexes + CRUD
├─────────────────────────────────────┤
│  Table.make()                       │  ← physical table definition (schema + entities)
├─────────────────────────────────────┤
│  DynamoClient (raw service)         │  ← raw AWS SDK operations
└─────────────────────────────────────┘
```

### Adding New Entities

1. Define model with `Schema.Class` (or `Schema.Struct`) — pure domain fields only. Use `DynamoModel.configure(model, { field: { immutable: true } })` for fields that shouldn't change after creation.
2. Create entity definition with `Entity.make({ model, entityType, primaryKey, indexes?, timestamps?, versioned?, softDelete?, unique? })` — primary key + GSI indexes. Use `collection` property on indexes for cross-entity queries.
3. Register entity on a table: `Table.make({ schema, entities: { ..., MyEntity } })`.
4. Access via typed client: `const db = yield* DynamoClient.make({ entities: { MyEntity }, tables: { MainTable } })` → `db.entities.MyEntity.get(...)`, `db.entities.MyEntity.put(...)`, `db.entities.MyEntity.byIndex({...}).collect()`. Collections auto-discovered: `db.collections.myCollection({...}).collect()`.
5. For services: build the typed client inside `Context.Service` make effects for DI and layer-based testing.
6. Add unit tests in `test/` and update integration test if needed.

### Package split

> **Package split (issue #62):** the pure, AWS-free derivation layer lives in
> `@effect-dynamodb/schema` (`packages/schema/src/`): `DynamoModel`, `DynamoSchema`,
> `KeyComposer`, `ZOrder` (Z-order dimension constructors; the curve algebra — quantization,
> interleave, BIGMIN/LITMAX, capped range planner — is `internal/ZOrderCurve.ts`), the shard
> function and marker (`internal/Shards.ts`), `Errors`,
> `Projection`, `Compression` (the `Compressor` interface + registry
> service for packed storage; no `node:zlib`, guarded by `node-free-guard.test.ts`),
> `ShardLayouts` (the service supplying `"provided"` per-value shard tables, #287), the
> pure packed codec (`internal/PackedCodec.ts`), the blob pointer codec and its vendored
> CRC-64/NVME and SHA-256 (`internal/BlobPointer.ts`, `Crc64Nvme.ts`, `Sha256.ts`), the
> offload guards (`internal/EntityOffload.ts`), `BlobStoreError`, the entity/aggregate derivation internals
> (`EntityConfig`, `EntityTypes`, `EntitySchemas`, `Aggregate*`, `SchemaAccessors`,
> `DefaultCrypto`), and a **pure `Entity.make` / `Aggregate.make`** that return a
> definition carrying the derived `inputSchema` / `updateSchema` / `createSchema`
> (no CRUD ops). It has ZERO `@aws-sdk` in both its runtime graph and `.d.ts`
> (guarded by `packages/schema/test/aws-free-guard.test.ts`). `effect-dynamodb`
> depends on and re-exports the schema package, then adds the AWS runtime below.
> The operational `Entity`/`Aggregate` types in `effect-dynamodb` carry the CRUD
> ops; their `make` shares derivation via the schema package's pure helpers.


The module map, dependencies, data flow and design decisions are in `.claude/rules/architecture.md`.

## Where the detail lives

This file holds what every task needs. Area-specific contracts live in `.claude/rules/`, and each bullet there records a contract or a past regression. A rules file loads by itself when you read or edit a file its `paths` match in this checkout. It doesn't load for a grep, a glob, or a file in another worktree. Before changing code in one of these areas, read the matching rules file in full. When one source file falls in several areas, as `Entity.ts` does, read each of them.

| Before changing… | Read |
|---|---|
| `KeyComposer`, `CompositeCodec`, `DynamoSchema`, key text, `internal/Rekey.ts` | `keys.md`, and `gsi-shapes.md` for any composer or policy-aware update path |
| `Entity.ts`, `BoundCrud`, `EntityOps` / `EntityCombinators`, `EntitySchemas`, `Marshaller` | `entity-writes.md`, `multi-item.md`, `lifecycle-vector.md`, `gsi-shapes.md` |
| `Query.ts`, `BoundQuery`, `RangePlanner`, `ShardMerge`, `Cursor`, `CursorWire`, `CursorSealing`, `CursorSeal`, `Collection`, Z-order, shard layouts | `entity-queries.md` |
| `Transaction`, `Batch`, `TransactPlan`, `TransactableOps`, `TransactWriteOps` | `multi-item.md` |
| Soft delete, retain, restore, entity purge, time series, vector search | `lifecycle-vector.md` |
| `EventStore`, stream purge, `change-feed/`, projections | `eventstore.md`, `storage.md` for purge and `multi-item.md` for `additionalItems` |
| Packed or offloaded storage, `Blob*`, `InstanceReads`, `StoredForm` | `storage.md` |
| `ConsumedCapacity`, `internal/Capacity.ts` | `capacity.md` |
| `Aggregate` (either package), `AggregateWrite` | `aggregates.md` |
| Tests and test helpers | `testing.md` |
| Anything, when you need the module map, dependencies or data flow | `architecture.md` |

`DESIGN.md` is the specification behind all of them. It is large, so search it by section heading.

## Repository Structure

pnpm workspace monorepo:

```
├── packages/
│   ├── schema/                   # @effect-dynamodb/schema — pure, AWS-free derivation layer
│   │   ├── src/                  # DynamoModel, DynamoSchema, KeyComposer, Errors, Projection,
│   │   │                         #   pure Entity.make/Aggregate.make + derivation internals
│   │   └── test/                 # incl. aws-free guard test (no @aws-sdk in dist JS or .d.ts)
│   ├── effect-dynamodb/          # Full library — depends on + re-exports @effect-dynamodb/schema,
│   │   │                         #   adds the AWS runtime (DynamoClient, ops, Batch/Transaction)
│   │   ├── src/                  # Query, Aggregate, CursorSealing and internal/{Cursor,CursorSeal,CursorWire}
│   │   ├── test/
│   │   └── examples/             # Runnable examples — source of truth for doc code snippets
│   ├── effect-dynamodb-geo/      # Geospatial index and search using H3 (depends on effect-dynamodb)
│   │   ├── src/
│   │   └── test/
│   ├── effect-dynamodb-workflow/ # @effect-dynamodb/workflow — durable Effect workflows backed by DynamoDB
│   │   ├── src/
│   │   ├── test/
│   │   └── examples/
│   ├── docs/                     # Documentation site (Astro + Starlight)
│   │   ├── src/content/docs/
│   │   └── e2e/
│   ├── doctest/                  # Doc snippet sync verification (examples ↔ MDX)
│   │   ├── src/                  # MDX extractor, region parser, sync logic
│   │   └── test/                 # Sync, typecheck, and runtime tests
│   └── language-service/         # TS Language Service Plugin (hover tooltips)
│       ├── src/
│       └── test/
├── pnpm-workspace.yaml
├── biome.json
└── package.json                  # Workspace root
```

## Commands

```bash
pnpm build        # Build all packages (tsc)
pnpm test         # Run all tests across workspace
pnpm check        # Type check all packages (tsc --noEmit)
pnpm lint         # Lint + format check (biome check)
pnpm lint:fix     # Auto-fix lint + format issues (biome check --write)
```

All commands run from the repo root.

## Agent Workflow

Do all agent work on a Git worktree, never directly on the user's main checkout.

Use `git worktree add ../effect-dynamodb-<branch-name> -b <branch-name>` (or reuse an existing worktree) so the user's working tree, current branch, and any uncommitted in-flight work remain untouched. This isolation matters because:

- The user routinely has uncommitted WIP on the main checkout for parallel tracks (e.g. `fix/sparse-unique-constraints` alongside an unrelated fix). Agent branch switches on the shared checkout drag that WIP across branches, force repeated `git stash push/pop` juggling, and risk losing changes via stash conflicts or `.DS_Store`-style untracked collisions.
- Worktrees give the agent an independent filesystem path for `pnpm install`, `pnpm test`, and editor state — no contention with whatever the user is running in the main checkout.
- Cleanup is explicit: `git worktree remove <path>` when the PR is merged or abandoned, leaving no orphaned branches on the main checkout.

If the `Agent` tool's `isolation: "worktree"` parameter is available for the task, prefer it. Otherwise, create the worktree explicitly as the first step of any code-modifying task.

## Coding Conventions

### Effect TS Patterns

- **Effect<A, E, R>** — Success, Error, Requirements. Effects are lazy and immutable.
- **Generator style** (`Effect.gen`) for sequential logic; **pipe style** for short transformations.
- **Tagged errors** via `Data.TaggedError` — all errors must be tagged for discrimination. Tagged errors are **yieldable**: prefer `yield* new ErrorClass(...)` over `yield* Effect.fail(new ErrorClass(...))` in generators.
- **Service pattern** — `Context.Service` for all service definitions. Service methods have `R = never`. Tag identifiers use `@package/ServiceName` format.
- **Schema** — `Schema.Class` or `Schema.Struct` for domain models (pure, no DynamoDB concepts). Entity derives DynamoDB-specific types. Use `Schema.decodeUnknownEffect` (not `Sync`) inside effectful code. `Schema.Literals([...])` for literal unions (not `Schema.Literal(...spread)`). `Schema.Union([...])` takes an array. Validation via `.check()` with named check factories.
- **Custom annotations** — Use `Symbol.for()` for identifiers, never string keys. This project uses custom annotations for `DynamoModel.Hidden`, `DynamoModel.identifier`, `DynamoModel.ref`.
- **Dual APIs** — Public library functions transforming a data type must use `Function.dual` for data-first and data-last (pipeable) support.
- **TypeId + Pipeable** — Every data type carries a `TypeId` (unique symbol) and implements `Pipeable` + `Inspectable`. Custom types follow the same triad.
- **Yieldable trait** — `EntityOp`, `EntityDelete`, `BoundPut`, `BoundUpdate`, `BoundDelete` all implement `Pipeable.Pipeable` + `[Symbol.iterator]` (via `Utils.SingleShotGen`) — NOT `Effect.Effect`. They are yieldable in `Effect.gen` (`yield*` works) but cannot be passed to Effect combinators (`Effect.map`, `Effect.flip`, etc.) directly. Use `.asEffect()` to convert to `Effect` when piping to Effect combinators. **`BoundGet` is the one exception and must stay one**: `db.entities.X.get(key)` has always returned a real `Effect`, so it is built on `Effectable.Prototype` and IS an `Effect<A, E, never>` while also carrying the bound-op marker (#108). Making it merely yieldable would break `.pipe(Effect.catchTag("ItemNotFound", …))` at every call site. BoundEntity is the **composition point** — all CRUD methods AND query accessors return fluent builders. CRUD: `db.entities.Users.update(key).set({...}).expectedVersion(3)`, `db.entities.Users.put(input).condition({...})`, `db.entities.Users.delete(key).condition({...})` — every combinator is a method on the builder, no variadic rest-args. Query accessors are injected from collection memberships: `db.entities.Tasks.byProject({...})` returns a `BoundQuery`. `BoundQuery` is a fluent builder: `.filter().select().limit().collect()` / `.fetch()` / `.paginate()` / `.count()`. `scan()` also returns `BoundQuery`.
- **Option over nullable** — `Option<A>` in services and domain logic. Convert at boundaries with `Option.fromNullishOr` (`null` and `undefined`) or `Option.fromNullOr` (`null` only); v4 has no `Option.fromNullable`.
- **No tacit style** — always explicit lambdas: `Effect.map((x) => fn(x))`.
- **`run*` at the edge only** — never `runPromise`/`runSync` inside an Effect.
- **Testing** — `@effect/vitest` with `it.effect` / `it.scoped`. Mock `DynamoClient` via `mockDynamoClientLayer({ putItem: mockPutItem, ... })` from `test/helpers/MockDynamoClient.ts` — it supplies a dying default for every operation, so a test declares only what it exercises and a new operation on `DynamoClientService` needs a default added in exactly one place. Never hand-roll a full `Layer.succeed(DynamoClient, { ... })` literal. Use `Effect.provide(layer, { local: true })` for test isolation.
- **A test runs the Effect it builds** — a test whose body is an Effect is an `it.effect` / `it.scoped` / `it.live` test, or `await`s `Effect.runPromise`. A plain `it("…", () => Effect.gen(…))` returns a lazy Effect vitest never runs, so its assertions never execute and it always passes; an Effect left as a statement instead of `yield*`ed never runs either. `test/unrun-effects-guard.test.ts` enforces this; what it reports and what it leaves alone is in `.claude/rules/testing.md`.
- **In-memory tables** — `test/helpers/InMemoryTables.ts` and `RecordingTable.ts` answer requests as DynamoDB Local does and fail by name (`UnreadableRequest`) on anything they don't model. Declare a table's secondary indexes with `indexesOf(Table.definition(MainTable))`. Details in `.claude/rules/testing.md`.
- **Packages** — There is no `effect/unstable/*` namespace since 4.0.0; import former unstable modules from their top-level paths (`effect/http`, `effect/http-api`). `Config` constructors are PascalCase (`Config.String`, `Config.Int`).
- **Write limits are diagnosed, never pre-checked (#144)** — do not check a limit DynamoDB enforces itself (400 KB per item, 100 items / 4 MB per transaction, 16 MB per request body, 1024-byte sort keys) before sending. Send the write; wrap the DynamoDB call with `diagnoseFailure` from `internal/WriteDiagnosis.ts`, placed after the site's own conditional-failure mapping. It recognises DynamoDB's rejection, confirms it by measuring the request that was sent, and rewrites it into the site's existing tagged error naming the culprit item, with DynamoDB's error kept as the `cause`; anything unrecognised or unconfirmed passes through unchanged, and nothing runs on success. New write sites supply the request (`SentWrite`), the sort-key attributes they write, and targets naming each item. Pre-checks stay only for the library's own invariants (option shapes, one op per item, empty condition parts), definition-time limits and batch chunking.

### Anti-Patterns

Don't:
- Use `Effect.promise` for fallible async — use `Effect.tryPromise`
- Use `Effect.sync` for throwable code — use `Effect.try`
- Use string/generic Error types — use `Data.TaggedError`
- Use `Effect.fail(new TaggedError(...))` in generators — use `yield* new TaggedError(...)` directly
- Have service methods with `R != never` — resolve deps in Layer
- Use `Schema.decodeUnknownSync` in effectful code — use `Schema.decodeUnknownEffect`
- Use `yield* ref` / `yield* deferred` / `yield* fiber` — use `Ref.get`/`Deferred.await`/`Fiber.join` (not Yieldable)
- Use v3 service APIs (`Context.Tag`, `Effect.Service`) — use `Context.Service`
- Use v3 Schema APIs (`Schema.filter`, `Schema.fromKey`, `Schema.Literal`) — use `.check()`, `.withKey()`, `Schema.Literals`
- Use pre-GA names (`SchemaGetter.transformOrFail`, `Config.string`, `effect/unstable/*`) — use `SchemaGetter.transformEffect`, `Config.String`, top-level module paths
- Put DynamoDB concepts in domain models — keep models pure, Entity handles DynamoDB binding
- Pre-check a limit DynamoDB enforces (item size, transaction count/size, key length) — send the write and diagnose the rejection through `internal/WriteDiagnosis.ts`
- Extract `A`/`E`/`R` from entity ops via `Effect.Effect<infer A>` — match against `EntityOp<infer A, ...>` instead
- Resolve the raw client (`yield* DynamoClient`, `Effect.service(DynamoClient)`, …) in library `src/` — use `yield* Capacity.client`, or capacity is never reported (`test/capacity-guard.test.ts`; allowlist: `internal/Capacity.ts`, `DynamoClient.ts`, `internal/TransactPlan.ts`, `VectorSearchEmulation.ts`)
- Call an SDK client's `.send(` without `{ abortSignal: signal }` — an interrupted fiber's request then runs on unseen, retries included (#190, `test/abort-signal-guard.test.ts`)

### TypeScript Conventions

- `strict: true`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax`
- ESM only (`"type": "module"`, NodeNext module resolution, ES2022 target)
- `type` over `interface` (default). `interface` only for declaration merging.
- Union types over enums. `unknown` over `any`. Named exports only.
- `satisfies` for validation + literal preservation.
- **Branded types** — Effect Schema branded types for domain IDs (e.g., `TeamId`, `PlayerId`).
- **Barrel exports** — `src/index.ts` is the sole public entry point. Namespace exports for modules, direct exports for errors and `DynamoClient`.
- **Page cursors (#309).** Every `count()` resumes from its `startFrom` cursor, sealed or unsealed. Preserve 1.52.0's unsealed cursor bytes and requests, except that a plain query or scan count with a cursor sends `ExclusiveStartKey` on its first request. Keep the legacy and v2 codecs inside the page boundary. `Query.execute` and plain `Aggregate.list` seal outgoing cursors. `prepared` and plain `list` open before any read. Never compare sealed cursors by text or log the cursor, opened key or key material. A refusal is `EDD-9094`. Web Crypto uses `globalThis.crypto` only. A failed setup or runtime seal dies with `EDD-9197` and must never return a readable cursor.
- **Compress only inside the seal (#309 OD3).** `compress` on `CursorSealing.layer` or `layerConfig` defaults to false. When enabled, check deflate and inflate at start-up and use `0x03` only when strictly smaller, counting the form byte. Every reader authenticates before inflating, even with compression off. Cap inflated output at 1 MiB (`EDD-9094`). Web compression streams only, with failures dying as `EDD-9197`. Leave compression off when callers can choose key text in a cursor that also holds hidden key text (across positions or within one key), because its length can reveal matches.
- **Bind sealing beside the client.** Merge `CursorSealing.layer` or `layerConfig` where `DynamoClient.make` runs. `requireSealedCursors: true` checks the captured setting or dies with `EDD-9198`. Explicit settings travel like capacity reporting, including `disabled`. With nothing bound, use the running fiber. Keep the setting for deferred stream preparation and pin workflow storage disabled for its progress checks. See `docs/designs/sealed-cursors.md` §18 and `.claude/rules/entity-queries.md`.
- **Definition attribute names are typed from the model** *(owner rule)*. Every definition-time config that names a model attribute (composites, `prefix` / `zorder` entries, `refs` / `edges` keys, `unique`, `timeSeries`, `generatedId`, vector fields, `Collections`, `GeoIndex` fields, …) constrains it to the model's field names, so the editor completes them and a typo is a compile error on that entry; keep the runtime check for untyped callers. Physical attribute names (key `field`s, `configure` renames, timestamp / version / TTL names) stay `string`. Each new position gets a positive case and a `@ts-expect-error` typo case in a `*.types.test.ts`, and a completion check with the language service. Two things silently lose completions: a type parameter whose constraint names itself, and a type parameter with a default of `undefined` that the editor completes inside (inference is blocked there, so the default wins over the constraint). Put the guard on the parameter (`refs?: TRefs & RefsKeyGuard<TModel, TRefs>`, `indexes?: TGsiIndexes & EntityIndexesGuard<…>` for Z-order entry options) and drop the default (`RefsOrNone`). With overloads, the editor types a config from the first overload.

### DynamoDB Conventions

**Single-Table Design:**
- All entities share one physical table using structured key values: `$schema#v1#entity_type#attr1_value#attr2_value`
- `$` sentinel prefix, `#` delimiter for ORM/non-ORM coexistence
- Casing (default: `"lowercase"`) applied to the **entire key** including composite attribute values — `"Male"` and `"male"` produce identical keys. Stored attribute values retain original casing.
- **`DynamoSchema.make({ escapeKeys: true })` decides every key's text, and it's OFF by default for all of 1.x (#183, DESIGN.md "Key text").** On by default is planned for the next major. All or nothing: strings and numbers, partition and sort keys. Off is exactly the text 1.36 composed. Every operation composes the one text its setting chooses, and nothing but `rekey` looks under another: **no second read, second query, move on first write or row check**. A value whose text differs under the other setting sends the same requests as one whose text doesn't (`test/KeyRequests.test.ts`, both settings). Do not add a fallback.
- **Never set any part of the primary key, on any write path, whatever the index structure.** DynamoDB refuses it, and a key changes only by moving the row. No `UpdateExpression` the library builds may name a table key attribute, and no `Put`'s key may differ from the one its values compose (DESIGN.md "Never set a table key attribute"); `test/NoTableKeyWrites.test.ts` records every update and `Put` and fails if one does. Any new write builder must exclude them and join that test. A definition storing a model attribute, system timestamp or version field in a table key attribute throws `EDD-9109` at `Entity.make`, and an aggregate's list or collection key there `EDD-9112` at `Aggregate.make`; an update naming one by its stored name is a `ValidationError` (`test/TableKeyAttributes.test.ts`).
- Index keys go in dedicated GSI attributes: that's the library's principle. An inverted index is supported, not encouraged. One entity uses a physical GSI once (`EDD-9108`), and two key halves share an attribute only with the same fields, order and casing (`EDD-9106`).
- `__edd_e__` entity type discriminator on every item, enforced via FilterExpression on all queries
- Index overloading — generic GSI names (gsi1, gsi2) serve different patterns per entity type. Logical names (`byTenant`) map to physical GSI names.
- Item collections group multiple entity types under the same index for cross-entity queries.
- Key text details (numeric composites, escaping) and everything about `rekey` and rows under other key text: `.claude/rules/keys.md`.

**Operations:**
- Always use `ExpressionAttributeNames` + `ExpressionAttributeValues` (many common names are reserved words)
- Pagination handled via `Stream.paginate`. Batch retry handled in `batchGet`/`batchWrite`.
- `ConditionalCheckFailedException` is expected control flow, not exceptional.
- Transactions: up to 100 items, 2x WCU for writes.
- Interrupting aborts the request (#190): the connection closes and the SDK makes no further attempt, but a write already sent may still be applied. Timeouts are the application's to set (`requestHandler`, `maxAttempts` on the layers, no defaults; never import a platform handler). A timeout or abort is a `DynamoError` with the SDK's error as `cause`; Node's handler also names a dropped connection `TimeoutError`, and `cause.code` tells them apart.
- AWS's reply to a signature or credential refusal can quote the session token. Anything that keeps an AWS SDK error as a `cause` must pass it through `redactCredentialRefusal` (`internal/CredentialRefusal.ts`) first, including any new SDK client (#186).
- An error must not hold values the caller didn't ask to see, because errors reach logs. `key` on a write's error is the primary key composites (`primaryKeyOf`), never the input, which holds encoded values and so a `Schema.RedactedFromValue` field in plaintext. The stored rows `ALL_OLD` returns on an SDK exception stay readable but non-enumerable (`hideReturnedItems`, `internal/ReturnedItem.ts`, in `classifyError`), so read `.Item` directly and never copy an exception or a reason with a spread.

**Key Limits:** Max item 400 KB | BatchWrite 25 | BatchGet 100 | Transaction 100 | GSIs 20 | Query/Scan response 1 MB | Per-partition 3,000 RCU / 1,000 WCU

### Entity Operations

- Bound `getByUnique(name, values, options?)` returns an Effect of `Option<Item>`. Read the sentinel and verify its live holder consistently by default, following a changed pointer once. `None` does not guarantee a write will succeed.

### EventStore Operations

- `stream.purge` (#308) uses the seal marker that append already checks. Keep every existing writer and reader request unchanged. A command load showing a seal skips `evolve` and refuses before `decide`, preserving duplicate-command precedence.
- A fence retires the stream. Write one random `__edd_pt__` on every marked row, including an existing seal. Keep the first token seen or committed. Check the oldest event's mark and token for ascending pieces, fence extensions and object deletes, and each row's token when closing both ends and the snapshot together. If the closing read found no snapshot, check for a late snapshot of this stream by type in that transaction. A different type at that key must survive and allow closing. A call that saw the fence leaves a re-created stream alone. A call still without a fence targets the stream it finds. An old token on a stray snapshot or head above a gap can block later purges of a reused id (L2, L4).
- Before deleting rows, free named own versions regardless of age, including immutable keys on key-per-write stores. Keep and report foreign refs by default. With `deleteForeign: { fromTables: [source] }`, require a nonempty version id and an exact match between the key's trailing `HASHED_KEY_BYTES` and `BlobKeys.objectKey("", target)` for this row and attribute under a named physical source table. Never list foreign prefixes. With `onForeign: "report"` (default), report skipped refs in `foreign` and skip the extra guard read and store lookup on pieces with no selected versions. With `onForeign: "fail"`, confirm the guard before refusing a piece with uncovered refs (`EDD-9199`). Delete none of its rows or objects. Resume with the same settings until `complete`. See `.claude/rules/eventstore.md`, `.claude/rules/storage.md` and `docs/designs/stream-purge.md`.

## Documentation Code Examples

**Examples are the source of truth for all documentation code snippets.** Tutorials and guides use runnable examples in `packages/effect-dynamodb/examples/`. The workflows guide uses `packages/effect-dynamodb-workflow/examples/`.

### How it works

1. **Example files** (`examples/*.ts`) contain complete, runnable programs with `// #region name` / `// #endregion` markers around sections that appear in docs.
2. **MDX code blocks** reference their backing example via `region="name" example="filename.ts"` attributes on the code fence.
3. **Sync tests** (`packages/doctest/`) verify that MDX snippet content matches the corresponding example region.

### Adding or updating documentation code

1. Write or update the **example file first** — it must type-check (`tsconfig.examples.json`) and run against DynamoDB Local.
2. Add `// #region name` / `// #endregion` markers around the code section.
3. In the MDX file, add `region="name" example="filename.ts"` to the code fence and paste the region content (minus imports and `Console.log` lines).
4. Run `pnpm --filter @effect-dynamodb/doctest test` to verify sync.

### Example ↔ MDX mapping

| Tutorial/Guide MDX | Example file |
|---|---|
| `tutorials/starter.mdx` | `examples/starter.ts` |
| `tutorials/crud.mdx` | `examples/crud.ts` |
| `tutorials/gamemanager.mdx` | `examples/cricket.ts` |
| `tutorials/human-resources.mdx` | `examples/hr.ts` |
| `guides/modeling.mdx` | `examples/guide-modeling.ts` |
| `guides/add-only-writes.mdx` | `examples/guide-add-only-writes.ts` |
| `guides/indexes.mdx` | `examples/guide-indexes.ts` |
| `guides/zorder.mdx` | `examples/guide-zorder.ts` |
| `guides/sharding.mdx` | `examples/guide-sharding.ts` |
| `guides/index-policy.mdx` | `examples/guide-index-policy.ts` |
| `guides/queries.mdx` | `examples/guide-queries.ts` |
| `guides/cursor-sealing.mdx` | `examples/guide-cursor-sealing.ts` |
| `guides/expressions.mdx` | `examples/guide-expressions.ts` |
| `guides/timeseries.mdx` | `examples/guide-timeseries.ts` |
| `guides/packed-storage.mdx` | `examples/guide-packed-storage.ts` |
| `guides/vector-search.mdx` | `examples/guide-vector-search.ts` |
| `guides/consumed-capacity.mdx` | `examples/guide-consumed-capacity.ts` |
| `guides/upgrading.mdx` | `examples/guide-upgrade.ts` |
| `guides/workflows.mdx` | `packages/effect-dynamodb-workflow/examples/guide-workflow.ts` |
| ... (all other tutorials/guides follow the same pattern) | |

### Sync normalization

The sync comparison normalizes content by stripping: `Console.log` lines, blank lines, `assertEq`/`assert` lines, `#region`/`#endregion` markers, leading whitespace, inline output comments (`// →`, `// State:`, etc.), and rewriting import paths. Code blocks without `region`/`example` attributes are illustrative-only and not sync-checked.

### Commands

```bash
pnpm --filter @effect-dynamodb/doctest test           # Sync + typecheck verification
pnpm --filter @effect-dynamodb/doctest test:connected  # Runtime execution (needs DynamoDB Local)
```

## Quality Gates

Before committing:
1. `pnpm lint` — zero lint/format errors (Biome)
2. `pnpm check` — zero type errors
3. `pnpm test` — all unit tests pass (uses `vitest.config.ts`; does NOT run the connected suite). Note that Vitest transpiles without type-checking, so a green suite says nothing about types — gate 2 is what compiles `test/` (every package's `tsconfig.test.json` includes the whole `test` directory; issue #106). Never narrow one of those `include` arrays back to a file list.
4. `pnpm --filter effect-dynamodb test:connected` — **all integration tests pass against DynamoDB Local** (uses `vitest.connected.ts`; requires `docker run -d --rm -p 8000:8000 amazon/dynamodb-local`). The blob-offload suites also need MinIO: `docker run -d --rm -p 9000:9000 -e MINIO_ROOT_USER=minioadmin -e MINIO_ROOT_PASSWORD=minioadmin cgr.dev/chainguard/minio server /data` (`S3_ENDPOINT`, default `http://localhost:9000`; `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY`, default `minioadmin`). They skip when DynamoDB Local or MinIO is unreachable, so a run without MinIO has not covered them. Required for any PR that touches `KeyComposer`, `Entity`, `Query`, `Collection`, `Transaction`, `Aggregate`, `EventStore`, `Errors`, the `internal/` Entity helpers, or any test fixture. Unit tests don't cover the same ground: the connected suite catches end-to-end fixture drift, schema-level type widening that only fails on real DDB writes, and policy-aware GSI behavior that mocks can't reproduce.
   On a shared machine, cap vitest's workers by putting the flag straight after the script name: `pnpm --filter effect-dynamodb test:connected --maxWorkers=4` (at the root, `pnpm test --maxWorkers=4` reaches every package). Do not put `--` before it: pnpm passes the `--` through and vitest then ignores the flag, running every worker.
5. `pnpm --filter @effect-dynamodb/doctest test` — doc snippet sync verification passes
6. `npx tsx examples/<name>.ts` — examples run against DynamoDB Local (`docker run -p 8000:8000 amazon/dynamodb-local`). Run after changes to Entity, Query, Table, DynamoSchema, KeyComposer, Collection, Transaction, or Errors. Running an example is not a substitute for gate 4: examples exercise one or two scenarios, the connected suite the cross-product of behaviors.
7. New modules must have corresponding test files in `test/`
8. New errors must use `Data.TaggedError`
8a. New `EDD-xxxx` diagnostic codes are allocated in `DESIGN.md` § Diagnostic Code Registry first, then used in code — never allocated by grepping the source for the highest number. A grep cannot see branches in flight: two parallel branches both took `EDD-9046` for unrelated errors and the collision surfaced only at review. Codes are permanent once released; retire one rather than reusing it.
9. New services must follow `Context.Service` pattern
10. New or updated doc pages must have a backing example file with region markers

Run every gate above before reporting a task complete. Gate 4 is the one most often skipped: it needs DynamoDB Local in Docker and takes a while, but it is required for the modules listed there, and examples passing does not satisfy it. CI catches the gap, at the cost of a CI cycle and a stale review.


### Canonical GSI-composite test-fixture shapes

When changing `KeyComposer.composeGsiKeysForUpdatePolicyAware` or any policy-aware composition path (`Entity.update`, `Entity.append`, retain path, BoundUpdate combinators), cover every shape in `.claude/rules/gsi-shapes.md` (shapes 1 to 18, the Z-order degenerates and the clear scenarios) in the unit suite (`KeyComposer.test.ts`), at the entity wiring layer (`IndexPolicyV3.test.ts`) and in the connected suite (`connected.test.ts`). Each shape is a regression a missing fixture once shipped. `DESIGN.md §7` documents the same shapes alongside the policy semantics.


## PR Conventions

Every PR that resolves a tracked issue references the issue(s) it closes with a GitHub closing keyword (`Closes #N`, `Fixes #N`, or `Resolves #N`) in the PR body; without one the issue stays open after merge and drifts out of sync with reality. A bare `#N` mention (e.g. "relates to #N") does not auto-close; use one keyword per issue. If a PR only partially addresses an issue, reference it without a closing keyword and say so in the PR body.


## Release Workflow

This repo uses [Changesets](https://github.com/changesets/changesets) with **fixed lockstep versioning** across the five publishable packages (`effect-dynamodb`, `@effect-dynamodb/schema`, `@effect-dynamodb/geo`, `@effect-dynamodb/workflow`, `@effect-dynamodb/language-service`). Every push to `main` runs `.github/workflows/release.yml`. It checks for the exact workspace versions on npm and publishes missing versions via Trusted Publishing (OIDC).

**There is no "Version Packages" bot PR.** The required process is:

### Bump PRs (Option A — the required workflow)

Any PR that is intended to trigger a release **must run `pnpm changeset version` as part of that PR**. This means the PR includes, in the same commit set:

1. **The feature/fix code change itself.**
2. **A changeset file** (`.changeset/<name>.md`) created with `pnpm changeset` — declares which packages bump and at what semver level.
3. **The result of `pnpm changeset version`**:
   - The changeset file is **deleted** (consumed).
   - All five package manifests move to the same new version.
   - Each affected package's `CHANGELOG.md` is regenerated with the consumed entry.

The typical authoring loop:

```bash
# 1. Make code changes, tests, docs
# 2. Declare the bump
pnpm changeset                          # interactive — pick packages + semver level
git add .changeset/<generated-name>.md
git commit -m "..."

# 3. Apply the bump in this same PR
pnpm changeset version                  # consumes changeset, bumps versions, writes CHANGELOG
git add -A
git commit -m "Version Packages 0.X.0"
git push
```

When the PR merges, `release.yml` detects the version bump, builds, tests, and publishes. No second PR.

### Chore PRs (no release)

CI-only, test-hygiene, or doc-only changes that should **not** trigger a release still need to satisfy CI's "Require changeset or version bump" gate. Add an **empty changeset** (empty frontmatter, no packages listed) as the explicit "no-release" signal:

```markdown
---
---

Chore: <one-line summary>. No version change.
```

### CI enforcement

`ci.yml` scans `.changeset/` on every PR **targeting `main`**. If any **unconsumed release-declaring changeset** remains (a file with packages listed in its frontmatter), CI fails with a message telling the author to run `pnpm changeset version` and commit the result. Empty chore changesets pass through.

The gate is scoped to `main` so a **stacked release train** can work: several PRs chained onto a `release/**` integration branch, each carrying its own unconsumed changeset, with a single `pnpm changeset version` at the tip producing one version and one CHANGELOG entry for the whole batch. The guarantee is unchanged — nothing reaches `main` with a changeset left unconsumed. CI itself has no `branches` filter and runs on every PR whatever its base, because a stack chains onto `docs/**` / `fix/**` / `feat/**` branches rather than onto `release/**` directly, and a base-branch allowlist would silently leave the intermediate PRs with no CI at all.

### Release ordering

`release.yml` fires on **every** push to `main` and publishes versions missing from npm.
The version bump defines what ships. Work merged afterward waits for the next version.
If a publish fails partway, correct the cause and rerun that workflow run. It checks the
registry again and reconciles package tags and the aggregate release once all five
versions are confirmed.

**The version bump merges last.** `ci.yml`'s "Version bump must merge last" gate enforces
it: a PR that bumps a publishable package version fails if any other open PR into `main`
carries a changeset file or touches publishable `src/`. Empty chore changesets count —
in a batched release they are exactly how the queued PRs are marked. Override with the
`release-order-override` label when the ordering is deliberate.

### Lockstep pins

`effect-dynamodb@X` must install `@effect-dynamodb/schema@X`. Both `@effect-dynamodb/geo@X` and `@effect-dynamodb/workflow@X` require `effect-dynamodb@X`. Keys are composed in the schema package, so a mixed install writes one version's key text with another version's runtime (#191).

Regular dependencies between the five packages use `workspace:*`, which `pnpm pack` publishes as the exact version. The geo and workflow `effect-dynamodb` peers use `workspace:^` in their manifests, and `.pnpmfile.cjs` pins them exactly when packing. A `workspace:*` peer falls out of range on a minor bump, which would make Changesets bump the whole fixed group to the next major.

`.github/scripts/check-lockstep-pins.mjs` checks the packed manifests, in CI on every PR and in `release.yml` before each publish.

### Trusted Publishing setup

Configure all five packages on npmjs.com to trust `jmenga/effect-dynamodb` and `release.yml` with direct publish permission. **Register `@effect-dynamodb/workflow` before its first release.** A newly configured publisher must complete its first successful publish within two days. The workflow publishes via OIDC using `npm publish --provenance --access public`. See the [publishing playbook](PUBLISH.md) and [npm's expiry rules](https://docs.npmjs.com/trusted-publishers/#trusted-publisher-configuration-expiry).

## MCP Servers

- **effect-docs** — Effect TS documentation search. Use `effect_docs_search` to search and `get_effect_doc` to retrieve specific docs. **Note:** May serve v3 documentation until v4 is stable — cross-reference with migration guides.
- v4 source: https://github.com/Effect-TS/effect — ground truth for v4 APIs (effect-smol was the beta-era home)
- v4 migration: https://github.com/Effect-TS/effect/blob/main/MIGRATION.md
