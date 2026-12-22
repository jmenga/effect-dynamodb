# @effect-dynamodb/workflow

## 1.56.0

### Minor Changes

- [#316](https://github.com/jmenga/effect-dynamodb/pull/316) [`81a7f07`](https://github.com/jmenga/effect-dynamodb/commit/81a7f07b38899e6ab8a6e83819166c31760864aa) Thanks [@jmenga](https://github.com/jmenga)! - On a copied or restored table, `Entity.purge(key)` now logs the foreign object versions it leaves before deleting any rows. Pass `{}` to also get the refs in `report.foreign`. With `onForeign: "fail"`, purge refuses before any delete and lists the refs in the `ValidationError`'s `ForeignVersionsFound` cause (`EDD-9200`).

  A test fake typed as `purge`'s own type (`vi.fn<Docs["purge"]>()`, `Pick<Docs, "purge">`) no longer compiles with `() => Effect.void`, because `purge` is now overloaded. Cast the fake, or type it as the key-only function your code calls.

  Multi-item operations now refuse `purge`, `restore`, `getVersion` and `deleted.get` (`EDD-9202`). Previously a purge could delete just the live row, and a read could return the live item.

- [#316](https://github.com/jmenga/effect-dynamodb/pull/316) [`5dc2db2`](https://github.com/jmenga/effect-dynamodb/commit/5dc2db299ee9aafe8942e290c2571bee9c22f90e) Thanks [@jmenga](https://github.com/jmenga)! - Add `onForeign: "fail"` to `stream.purge` ([#315](https://github.com/jmenga/effect-dynamodb/issues/315)). If a piece names a foreign version that `deleteForeign.fromTables` doesn't cover, the purge stops before deleting any of that piece's rows or objects. The stream is already fenced. The `ValidationError` (`EDD-9199`) carries an `UncoveredForeignVersions` cause with that piece's uncovered refs. Use the option on every call. The default, `"report"`, still deletes the rows and returns the refs in `report.foreign`.

## 1.55.0

## 1.54.1

## 1.54.0

### Minor Changes

- [#311](https://github.com/jmenga/effect-dynamodb/pull/311) [`7dcb7cd`](https://github.com/jmenga/effect-dynamodb/commit/7dcb7cd195dd116e455ea8689e3ef89946e38166) Thanks [@jmenga](https://github.com/jmenga)! - Seal page cursors with application keys so clients cannot read the key of a filtered-out row or alter a position unnoticed. Provide `CursorSealing.layer` or `layerConfig` beside the client layer. Set `requireSealedCursors: true` on `DynamoClient.make` to fail at bind if no sealing key reached the client.

  For rolling deployments, give all readers the keys before choosing a sealing key. Use `acceptUnsealed: true` while old cursors are still in use. Without the layer, cursors keep their existing format.

  Set `compress: true` to shorten sealed cursors when possible. Leave it off when caller-chosen text and text the caller is not given can share a cursor, even within one key, since its length can reveal matches.

  On plain queries and scans, `count()` now resumes from a `startFrom` cursor. Previously it counted from the beginning.

## 1.53.0

### Minor Changes

- [`c0bfa7d`](https://github.com/jmenga/effect-dynamodb/commit/c0bfa7d5b1fd9a91f44301cb215d3d7d980f258d) Thanks [@mixja](https://github.com/mixja)! - Add `stream.purge(streamId, options?)` on bound and unbound EventStore streams.
  It retires one stream and deletes its events, snapshot, command sentinels and
  own offloaded object versions. Stop writers and drain consumers first. Use
  `expectedVersion` to guard the start and `maxRows` to bound each call. Resume
  after interruption and repeat while `complete` is false. Once a call sees or
  commits a purge fence, it leaves a replacement stream and its objects alone.
  Wait for calls that have yet to see a fence and for redeliveries to stop
  before reusing the id.

  Each piece and the closing delete named versions before their rows, even
  for recent uploads. A copied or restored table keeps and reports foreign
  versions by default. To also delete pinned versions from a retired source,
  pass `deleteForeign: { fromTables: [source] }` on every call. The key hashes
  must match the same row and attribute under a named physical table. The
  leading prefix may differ. Empty version ids and mismatched keys stay in
  `report.foreign`. Only name sources whose versions no other copy needs.

  When a load shows a seal, `commandHandler` now refuses the command before
  folding the events. This keeps a partial purge from passing a history with
  gaps to the reducer. Existing writers and readers send the same requests.

## 1.52.0

### Minor Changes

- [`66823a4`](https://github.com/jmenga/effect-dynamodb/commit/66823a4afcbb801c7a1f56587a502436248c07a4) Thanks [@mixja](https://github.com/mixja)! - Protect a workflow's DynamoDB writes after a takeover and append events with an activation hook ([#306](https://github.com/jmenga/effect-dynamodb/issues/306)).
  - Include the check returned by `DynamoWorkflow.activationFence` in your transaction or a stream's `additionalItems`. After another worker claims the execution, DynamoDB refuses transactions carrying the previous activation's check. Build a new fence on each retry and keep the write idempotent. `DynamoWorkflow.currentActivation` returns an optional `DynamoWorkflow.CurrentActivation` for logging and attribution. Reading it alone protects nothing.
  - Return a stream's `appendOp` in `ActivationHook.Continue` or `ActivationHook.Park` to commit its events, optional inline snapshot and seal with the decision. Declare the stream's table on the hook layer.
  - Deferral warnings now include `workflow.problem` or `workflow.cause` and, when available, a library code in `workflow.defect`. A budget stop before the send now rolls back uploaded objects. An offloaded entity put without a configured `BlobStore` now defers with `CallerItemsRefused`.

  **Upgrading.** `ActivationHook.Write` now includes `EventStore.StreamAppendOp`. Public `Transaction.transactWrite` still rejects stream appends. Give arrays you forward to it the narrower type `ReadonlyArray<Transaction.TransactWriteOp | Transaction.TransactWriteUpdateOp>`.

  Provide `BlobStore`, `Compression` and `ShardLayouts` to the hook layer. Its handler and unbound items no longer use the driver's storage services. Bound clients and streams keep their own services. Bind streams when building the layer to catch missing services at startup.

## 1.51.0

### Minor Changes

- [`25bbd3e`](https://github.com/jmenga/effect-dynamodb/commit/25bbd3ee6ccabecf351cd1a61ddc2a66f546b256) Thanks [@mixja](https://github.com/mixja)! - Workflows can run an activation hook before each activation claims an execution ([#302](https://github.com/jmenga/effect-dynamodb/issues/302)). Set `activation` on the store's options and provide `ActivationHook.layer(onActivation, { tables })`. The hook is told why the execution is being claimed, how the previous activation ended (its owner died, it yielded at its deadline, was interrupted, suspended, or was parked) and whether the workflow's journal has moved on since, with counts of the owner deaths and idle yields in a row. It answers `ActivationHook.Continue` to run the body or `ActivationHook.Park` to park the execution without running any of it, and either answer can carry transaction items on your own tables, which commit atomically with the claim or the park. A parked execution stays parked until it is resumed or interrupted. A hook that fails, times out or returns something the engine can't send defers the work by `activation.retryMs` (`EDD-9193`, `EDD-9194`). Deploy this release to every process that uses the workflow table before you set `activation`: processes on earlier releases (1.49.0 to 1.50.1) run bodies without the hook and drop the header's new progress fields when they write it.

  `effect-dynamodb`: `Transaction.isTooManyItems(error)` tells you whether a failed transaction was refused for holding more items than DynamoDB allows, without reading its message.

## 1.50.1

### Patch Changes

- [`41aabb2`](https://github.com/jmenga/effect-dynamodb/commit/41aabb25cd04eeea65c326de8443a391af821a0f) Thanks [@mixja](https://github.com/mixja)! - A running workflow no longer loses its execution to a slow header read. If a read of the execution header was sent before the lease was renewed and only answered after the renewal committed, it carried the old lease. Once the clock had passed that old lease, the activation treated itself as no longer the owner and stopped, and the execution then waited for its own renewed lease to run out before anyone could pick it up again. That read is now checked against the lease this activation renewed, and only when the header still names the same owner and epoch. A header naming another owner or epoch, or a renewed lease that has really expired, still stops the activation.

- [`64185a1`](https://github.com/jmenga/effect-dynamodb/commit/64185a179106b30378b2e80f324ea2f3ec3647d8) Thanks [@mixja](https://github.com/mixja)! - A worker that abandoned uninterruptible work now admits work again once that work has exited. When an activation's body or a finite queue consumer outlasted its bounded shutdown, the worker refused every later activation, finite queue consumption, hint, sweep and Lambda invocation with `WorkflowDeadline` operation `WorkerHealth` until the process restarted or the runtime was rebuilt, even after the abandoned work had finished. It now refuses only while that work is still running; its handler authority was already closed when it was abandoned. An activation interrupted while it waited for its body to retire, or as it began retiring it, left the worker healthy while that body kept running; it now holds the worker unhealthy the same way. A finite queue drive cancelled while its consumer ran let another drive start a second handler beside it until the handoff reserve had passed; the worker is now unhealthy from the moment the drive is cancelled until that consumer exits. Work that never exits still keeps the worker unhealthy, so disposing and rebuilding the runtime on `WorkerHealth` remains the advice for Lambda and long-running hosts.

## 1.50.0

### Minor Changes

- [`4cf8134`](https://github.com/jmenga/effect-dynamodb/commit/4cf81348934d419bbba7e684956bbe8fd491f4f2) Thanks [@mixja](https://github.com/mixja)! - Each workflow activation stays in its driver's trace and links to the workflow's admission, previous activation, and wake signal when available. Activations and their descendants use the stored admission sampling decision, with a sampled wake signal enabling sampling for that activation. Executions without a stored origin follow the driver. Child workflows inherit the parent activation's decision at admission. `workflow.delay_ms` reports the time between the work becoming due and the activation starting, using the ticket or the prior lease expiry plus skew. Tracing uses the existing DynamoDB requests.

## 1.49.0

### Minor Changes

- [`a13031f`](https://github.com/jmenga/effect-dynamodb/commit/a13031fce13785bdc7b964d504b4aa4a466a87ae) Thanks [@mixja](https://github.com/mixja)! - Add `@effect-dynamodb/workflow`, a durable workflow engine for Effect workflows on DynamoDB ([#295](https://github.com/jmenga/effect-dynamodb/issues/295)). It implements Effect's `WorkflowEngine` and `PersistedQueueStore` over the public ORM, with revision-pinned admission, fenced leases, recorded activity exits, durable clocks and scheduled `Activity.retry`, deferred callbacks before start, paged child-workflow delivery, cooperative and hard interrupts, opt-in retention, and optional S3 offload. Fenced finalizer activities can run on completion and after cooperative cancellation. Keep historical result codecs registered for the full retention horizon. Use `DurableQueue.process` for workflow-owned work. Generic `PersistedQueue.take` requires an independent consumer and is refused inside a workflow or a queue handler using the backend’s decorated factory. A `WorkflowDriver` recovers work from a sharded due index. Its recurring sweep reports partial failures and backs off between empty passes up to a configurable `maxIdleIntervalMs`. Lambda adapters drive it from a schedule, DynamoDB Streams or SQS. See the workflows guide for provisioning, IAM, operating limits and telemetry.

- Cancellation takeover replays recorded workflow signals to reconstruct compensation. Child admission rechecks the caller’s authority after payload encoding. Claim and handoff snapshot retries respect the activation’s handoff reserve. An interrupted finite queue handler refunds its attempt and lets the queue walk advance to later items.
