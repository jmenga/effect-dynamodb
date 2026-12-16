# Activation fence, current activation and stream appends in hook writes (#306)

**Status.** Implemented as approved in §2. References to the previous behavior describe 1.51.0. It follows `docs/designs/workflow-activation-hook.md` (#302, called "the hook design" below) and is written against `main` at `b5801d50`, release 1.51.0. All line numbers are for that commit. Files named without a path are `packages/effect-dynamodb-workflow/src/` (`ActivationHook.ts`, `DynamoWorkflow.ts`) and its `internal/` (`Execution.ts`, `Storage.ts`, `Live.ts`, `Supervisor.ts`, `HookInternals.ts`, `ActivationErrors.ts`, `Driver.ts`, `Engine.ts`, `Queue*.ts`), or `packages/effect-dynamodb/src/` (`Transaction.ts`, `EventStore.ts`) and its `internal/` (`TransactWriteOps.ts`, `BlobLedger.ts`, `Capacity.ts`, `OffloadWrite.ts`).

**Decision.** Three additions, in order of importance:

1. `DynamoWorkflow.activationFence`, an effect that returns a condition check on the execution's header row. An application puts it in its own transaction, and DynamoDB refuses that transaction once the activation no longer owns the execution. It is the check the engine puts in its own journal writes, built by the same function.
2. `Continue({ writes })` and `Park({ writes })` accept `EventStream.appendOp(...)`. The append joins the claim or park transaction.
3. `DynamoWorkflow.currentActivation`, a read-only view of the running activation, for logs, idempotency keys and rows that record who wrote them.

The first reverses D2 of the hook design, which left a public fence out.

Terms: **H** is an execution's header row in the workflow store, **T** its run ticket. A **claim** replaces H and moves T in one transaction (two engine items). A **park** replaces H, creates the suspended result and deletes T (three engine items). An **activation** is one claim's run of the body. It is **stale** once its lease has run out or another claim has committed.

---

## 1. Guarantees

**Promised:**

- A transaction that carries the fence commits only if, when DynamoDB applies it, H is `running` with this activation's owner and epoch, and its lease ends after the fence's margin (the time the fence was built, plus the skew setting).
- So once another claim of the execution has committed, no transaction carrying the old activation's fence can commit, however long it was delayed.
- The fence asks DynamoDB exactly what the engine asks when it records an activity's result (`RecordActivity`, `Execution.ts:1452`).
- An append returned by the hook commits with the claim or the park, or not at all.
- A claim lost on the engine's own items is handled as a lost claim, whatever the hook's items did in the same transaction.
- `currentActivation` returns the owner and epoch the committed claim wrote, the ones the hook was given in the call whose decision committed.
- An application that uses none of this sends the same requests as on 1.51.0.

**Not promised:**

- **The identity protects nothing by itself.** A stale body still reads its own owner and epoch. Only a condition DynamoDB checks refuses its writes.
- **A write without the fence is not protected**, even in the same body.
- **The fence doesn't make a write happen once.** A fenced transaction can commit and the process die before the activity's result is recorded. The next activation runs the activity again. The application still needs an idempotent write: a key built from the execution and step, a create-if-absent, or an `expectedVersion`.
- **The lease part is only as fresh as the fence.** A fence built before the lease ran out and sent after it still commits if nobody has claimed the execution. That is safe, since no other activation exists, but it isn't a timeout.
- **The fence is about the activation, not the work inside it.** An activity abandoned by an activation that still owns the execution can commit a fenced write.
- **The hook can still run more than once for one committed claim**, as today.

## 2. Scoping decisions

Each row says whether the item is in, out, or in but changed from the issue's text.

| # | Item | Verdict | Recommendation | Why, and what the alternative costs |
| --- | --- | --- | --- | --- |
| D1 | Public accessor for the current activation | **In** | `DynamoWorkflow.currentActivation: Effect<Option<CurrentActivation>>` with the five fields of the issue | It belongs to every activation, hooked or not, so it goes in `DynamoWorkflow` and not `ActivationHook` (the issue offers both). Cost: one field on the engine's internal run record. |
| D2 | What the accessor returns | **In** | A plain object with the five values, new on each call. Documented as identity, not proof of ownership | Returning the engine's own record would expose mutable protocol state. Adding "am I still the owner" would invite check-then-write code, which the fence exists to replace. |
| D3 | Where the accessor has a value | **In** | A value in the body, activities, forked fibers, finalizers and compensation, including the cleanup claim of a cancellation. `None` in the hook, in queue consumers' handlers and outside | This is already how the engine's internal service behaves (§4.1), so it needs no code. The hook gets the same values in its argument. |
| D4 | Fence helper (optional in the issue) | **In, and the main feature** | `DynamoWorkflow.activationFence` returns a `Transaction.ConditionCheckOp` | Without it the accessor invites writes that look protected and aren't, or conditions on private attribute names. Leaving it out would save about 25 lines and leave the issue's use case unsolved. |
| D5 | What the fence checks | **In** | `state = running`, owner, epoch, and `leaseUntil > now + skew`, through the engine's own `scheck` | The issue's list, unchanged. The engine has a stricter form that also refuses while a cancellation is being delivered. Using that would refuse the writes compensation exists to make. |
| D6 | Fence outside an activation | **In, new** | A compile error in code that can't be in a workflow (the effect requires `WorkflowInstance`); at run time, without a DynamoDB activation, a defect `EDD-9195` | Returning `Option` would let `None` be dropped and the write go unfenced. Cost: code tested on Effect's in-memory engine must look at `currentActivation` first, so the unfenced path is written down (§3.3). |
| D7 | What a failed fence does | **In, new** | Nothing beyond failing the application's transaction. No local check before the send, and no interruption by the fence | DynamoDB is the only authority and the check is free once the transaction is sent. A local check could only refuse earlier, and it would add an error type. The engine's own timers stop the stale body. |
| D8 | How an application recognises a failed fence | **In, new** | Documented rule: put the fence first, then look at position 0 of the standard error (§4.6). No new error and no predicate | `transactWrite` and `append` already report positions. A predicate would be about 15 lines of public API to wrap one comparison. It can be added later without a break. |
| D9 | Where the fence gets the store's table name | **In, new** | The engine adds the store's table service to the body's context | No change in the core package. Cost: a fence sent from a separately created runtime fails with a defect, and nothing is written. The alternative, the name carried on the check, lifts that limit for about six lines in the shared transaction builder. |
| D10 | Stream appends in `Continue({ writes })` | **In** | Accept `StreamAppendOp`, built by the stream's own builder when the claim is sent | As the issue asks. |
| D11 | Stream appends in `Park({ writes })` | **In** | Same path. An append returned with a park that a pending resume overrides commits with the claim instead | The override already works this way for other items. A hook that seals on park must look at `resumeRequested` (§3.3 shows it). |
| D12 | `Transaction.transactWrite` accepts `StreamAppendOp` for everyone | **Out** | Keep the public refusal. Add an internal entry over the same code for the workflow package | Making it public means deciding how `transactWrite` reports `StreamSealed` and `VersionConflict`, a wider error type for existing callers, and reversing decision B5 of `stream-seal.md`. A body doesn't need it: `stream.append(..., { additionalItems: [fence] })` does the job. |
| D13 | Version conflict or sealed stream on a hook's append | **In** | The hook runs again on a fresh snapshot. If it keeps losing, the ticket is deferred by `retryMs` (`EDD-9194`, cause `CallerConditionsLost`) and nothing is claimed | Existing rule, no new branch. A sealed stream never becomes unsealed, so a hook that doesn't read the seal is deferred forever. That is a bug in the hook, and the warning in D17 shows it. `readLatest` reports the seal; `currentVersion` doesn't. |
| D14 | "Same behaviour as `EventStream.append`" | **Changed** | Same version check, event items, inline snapshot, seal, metadata and timestamps. `idempotency`, `additionalItems`, `headProof` and an empty event list stay refused | `appendOp` has refused these since it was added (`EventStore.ts:5132-5146`). The hook's items sit beside the append in `writes`, so nothing is lost. |
| D15 | Declared tables | **In** | The stream's table must be in `ActivationHook.layer`'s `tables`, and can't be the workflow store's table (`EDD-9193`, problems `table` and `store`) | The rule every other item follows. The op gains an internal reference to its table, and the check itself doesn't change. |
| D16 | Missing `BlobStore` or compressor for an appended stream | **Changed** | A hook that binds its stream when its layer is built fails at startup, through the check `EventStore.bind` already makes. The guide's example does this. Otherwise (an unbound stream, or a `bind` in the handler) the ticket is deferred before anything is uploaded or sent (`EDD-9194`, cause `HookDefect`), with the configuration code (`EDD-9115` or `EDD-9078`) in the warning | The issue asks for a clear configuration error. Binding at startup gives one with no new option. The streams an unbound hook will append to aren't known when its layer is built, so its first decision is the earliest point. A bucket that doesn't exist or refuses access is another matter: it is found by the first upload, and stays a retryable storage error |
| D17 | The deferral warning names its cause | **In, found while designing** | Add `workflow.problem` or `workflow.cause`, and `workflow.defect` when the defect's message starts with a library code | Today the warning holds only `EDD-9193` or `EDD-9194` (`Execution.ts:730-736`), so D16 would be invisible. Values stay out: only fixed names and codes are logged. |
| D18 | Uploads of a claim that its time budget stopped before the send | **In, found while designing** | Mark that refusal as "not sent", so the upload is deleted | Today an offloaded **entity** item's object is kept and reported as `inDoubt`, though nothing was sent. A stream append's is usually deleted already, because it uploads before the engine's first budget check (§4.11). One line plus an internal export. |
| D19 | Offloaded entity put in a hook with no `BlobStore` | **In, found while designing** | Treat it as a refused item: deferred (`EDD-9194`, cause `CallerItemsRefused`) | Today it is a retryable storage error, so the ticket stays due and every delivery repeats it. One case in `attribute`. |
| D20 | Item-count and size checks | **Changed** | No check before sending. DynamoDB refuses the transaction, and the refusal is measured on the expanded items | House rule, and what hook items do today. Only the message changes, to mention stream appends. |
| D21 | Committing the application's write and the activity's result in one transaction | **Out** | Documented: make the write idempotent | It would turn "at least once" into "once" for such activities, but needs a new activity API and caller items in `RecordActivity`. Separate feature. |
| D22 | Fences for queue consumers, and for aggregate writes | **Out** | A queue handler has no activation, so it can't compile the fence. `Aggregate.create` and `update` take no extra items, so they can't carry one | Queue items have their own claim and check (`QueueClaim.ts:55-60`), and the issue doesn't ask for it. Extra items on aggregate writes would be a core feature of its own. |
| D23 | Release | **In** | A minor release, with a note on the widened type | `ActivationHook.Write` gains a member, so code that forwards a `Write` to `Transaction.transactWrite` stops compiling. The same note was made when `additionalItems` gained the op (`stream-seal.md`, J2). |
| D24 | Which `BlobStore`, compressors and shard layouts an unbound hook item uses | **In, found while designing** | Those of the context the hook's layer was built in, never those of whoever called the driver | Today an unbound offloaded item uses the store held by the fiber that drives. If that is the workflow's own bucket, application data lands there unnoticed. Cost: about four lines, and a hook that relied on the driver's store must provide it to its own layer. Leaving it would make a missing store (D16) go undetected in the same case. |

**Where the issue's text should change:**

- "Cancelled … after the lease expires" holds for a fence built after the expiry. One built earlier is refused only after a takeover (D5, §4.4).
- The helper shouldn't be optional, and the accessor shouldn't be described as a way to "fence its own writes" by itself (D4).
- "Same version, snapshot and seal behavior as `EventStream.append`" needs the exceptions in D14.
- "Item-count and size checks count the expanded items" describes a check the library deliberately doesn't make (D20).

## 3. Public API

### 3.1 `DynamoWorkflow`

```ts
/** The activation running the current code. An identity, not proof that it still owns the execution. */
export type CurrentActivation = {
  readonly workflowName: string
  readonly executionId: string
  /** The handler revision pinned on the execution, as in ActivationHook.Activation. */
  readonly revision: string
  /** The owner UUID and epoch this activation's claim committed. */
  readonly owner: string
  readonly epoch: number
}

/**
 * The current activation: Some in a workflow body, its activities, their
 * forked fibers, finalizers and compensation; None anywhere else.
 */
export const currentActivation: Effect.Effect<Option.Option<CurrentActivation>>

/**
 * A condition check that this activation still owns its execution, for the
 * application's own transaction. Run it just before the transaction is sent.
 */
export const activationFence: Effect.Effect<
  Transaction.ConditionCheckOp,
  never,
  WorkflowEngine.WorkflowInstance
>
```

`revision` is the handler revision string. It isn't H's internal row version, which the ORM also calls `revision`. The JSDoc says so.

### 3.2 `ActivationHook`

```ts
/** A transaction item the claim (or park) commits with the engine's own. */
export type Write = EventStore.AppendWriteOp | Transaction.TransactWriteUpdateOp
```

`EventStore.AppendWriteOp` is `TransactWriteOp | StreamAppendOp<any>` (`TransactWriteOps.ts:184`), so this only adds the stream append. `Decision`, `Continue`, `Park` and `layer` keep their signatures.

### 3.3 Usage

The examples share these definitions. The runnable version in `examples/guide-workflow.ts` also appends `RunStarted` with the first claim so the walkthrough exercises the hook without a crash.

```ts
const AppTable = Table.make({ schema: AppSchema, entities: { Reports } })

const ImportRuns = EventStore.makeStream({
  table: AppTable,
  streamName: "ImportRun",
  events: [FileImported, ActivationLost, RunClosed],
  streamId: { composite: ["executionId"] },
})
```

**A fenced write in an activity.** The fence goes first, so a stale activation shows as position 0. The put is keyed by the execution, so running the activity twice writes the same row. A lease renewal or another write of this execution can cancel the transaction for a moment, with nothing written (§4.5). Without the retry, that conflict would be recorded as the activity's result and stay. Each try builds a new fence. Both examples use the same retry helper with `TransactionCancelled` from `effect-dynamodb`.

```ts
const retryConflict = Effect.retry({
  while: (error: unknown) =>
    error instanceof TransactionCancelled &&
    error.reasons.some((reason) => reason.code === "TransactionConflict"),
  schedule: Schedule.exponential("20 millis").pipe(Schedule.jittered),
  times: 4,
})

const saveReport = (executionId: string, rows: number) =>
  Activity.make({
    name: "save-report",
    execute: Effect.gen(function* () {
      const fence = yield* DynamoWorkflow.activationFence
      yield* Transaction.transactWrite([fence, Reports.put({ executionId, rows })])
    }).pipe(retryConflict, Effect.orDie),
  })
```

**A fenced command.** The handler retries `VersionConflict`. The helper retries the whole command on `TransactionConflict` before the body converts a failure to a defect. The function form builds a new fence for each attempt. With a plain array, every retry would reuse the first margin.

```ts
const handle = EventStore.commandHandler(importRun, ImportRuns, { retry: 3 })

const recordFile = (executionId: string, key: string) =>
  handle({ executionId }, { key }, {
    additionalItems: () => Effect.map(DynamoWorkflow.activationFence, (fence) => [fence]),
  }).pipe(retryConflict)
```

**A hook that records a lost activation, and closes the run after five.** The stream is bound when the layer is built, not in the handler. `EventStore.bind` checks the stream's `BlobStore` and compressors, so a missing one stops startup instead of deferring every claim (D16).

```ts
const recordLosses = Layer.unwrap(
  Effect.gen(function* () {
    const runs = yield* EventStore.bind(ImportRuns)
    return ActivationHook.layer(
      (activation) =>
        Effect.gen(function* () {
          const died = Option.filter(activation.predecessor, (p) => p.disposition === "ownerDeath")
          if (Option.isNone(died)) return ActivationHook.Continue()

          const id = { executionId: activation.executionId }
          const { version, seal } = yield* runs.readLatest(id, { consistentRead: true })
          const lost = new ActivationLost({ epoch: died.value.epoch })
          const reason = "too many lost activations"
          // A pending resume turns a park into a claim that still commits its writes: don't seal then.
          const close = activation.stalls.deaths >= 5 && !activation.resumeRequested

          // A closed run takes no more events: an append to it would lose every attempt.
          if (seal !== undefined)
            return close ? ActivationHook.Park({ reason }) : ActivationHook.Continue()
          if (!close)
            return ActivationHook.Continue({ writes: [runs.appendOp(id, [lost], version)] })
          return ActivationHook.Park({
            reason,
            writes: [runs.appendOp(id, [lost, new RunClosed({ reason })], version, { seal: true })],
          })
        }),
      { tables: [AppTable] },
    )
  }),
)
```

Once this hook parks and seals the stream, end the execution with `engine.interruptUnsafe(Publish, executionId)`. Resuming it would run `recordFile` against the sealed stream and fail the execution with `StreamSealed`.

**Code that also runs on an engine without activations**, such as a unit test on Effect's in-memory engine:

```ts
const fence = Option.isSome(yield* DynamoWorkflow.currentActivation)
  ? [yield* DynamoWorkflow.activationFence]
  : []
yield* Transaction.transactWrite([...fence, Reports.put({ executionId, rows })])
```

## 4. Mechanism

### 4.1 Where an activation is in context

`Supervisor.runClaimed` builds one run record per claim (`makeLive`, `Supervisor.ts:173`) and provides it to the replay fiber as the internal `Activation` service (`Supervisor.ts:321`). Everything the body starts inherits that fiber's context.

| Code | Sees | Why |
| --- | --- | --- |
| Body, `Effect.fork*` from it | its own activation | Inherited from the replay fiber. `forkDetach` copies the context too |
| Activities | the same | Run in a detached fiber forked from the body's (`Live.ts:487`) |
| Scope finalizers, interrupt handlers, `Workflow.addFinalizer`, compensation | the same | Closed or run inside the replay effect, which holds the service |
| The cleanup claim of a cooperative cancellation | its own, newer epoch | It is an ordinary claim and replay |
| A stale predecessor's body after a takeover | its own old identity | Each claim has its own record, and nothing updates another claim's |
| A child execution driven from inside a body | the child's | `drive`, `sweep` and `run` drop the caller's activation first (`Driver.ts:154-155`, used at `:406`, `:746`, `:788`; `cleanWorkerContext`, `Live.ts:96-104`). The parent's body still sees its own afterwards |
| The hook | nothing | It runs before `runClaimed`, in the driver's cleaned context |
| A queue consumer's handler | nothing | The consumer cleans the context it is built in (`QueueConsumer.ts:52-54`), and a take inside an activation is refused (`QueueStore.ts:134-139`) |
| Code after `Effect.runPromise` on another runtime | nothing | No context crosses a runtime |

The prototype left the stale predecessor and separate runtime to code inspection. A6 and C9 now exercise the stale predecessor after a takeover. F11 and the separate-runtime test cover missing activation and table context.

**Change.** `LiveRun` (`Live.ts:62-79`) gains `revision: string`. `makeLive` takes it from `claim.revision` (`Supervisor.ts:157`). `currentActivation` maps `Effect.serviceOption(Activation)` to the five values, read from `run.owner.key`, `run.owner.owner`, `run.owner.epoch` and `run.revision`. It returns a new object each time, so changing it changes nothing.

The owner and epoch are minted before the hook is called (`Execution.ts:863-864`), given to it (`:892-904`) and written by the same attempt. A retried attempt mints a new owner and calls the hook again, so the body's values are those of the hook call whose decision committed.

### 4.2 What the fence is

The engine's ownership check is `storage.scheck(owner, margin)` (`Storage.ts:627-636`): a `Transaction.check` on H with `state = running`, `owner`, `epoch` and `leaseUntil > margin`. `Storage` gains

```ts
fence: (owner: Owner) =>
  Effect.map(sampleTime, ({ wall }) => scheck(owner, wall + settings.skewMs))
```

and `scheck`'s declared return type becomes `Transaction.ConditionCheckOp`, which it already is. `makeLive` stores `storage.fence(owner)` on the run record, and `activationFence` runs it. The skew setting and the table definition come from the store through that closure. The clock is Effect's `Clock` in the fiber that runs the fence (`sampleTime`, `Storage.ts:96`), so `TestClock` controls it.

The third argument of `scheck`, `bodyAdmission`, adds `cancel ≠ delivering`. It is left out, as `RecordActivity` leaves it out (`Execution.ts:1452`), because compensation and cleanup write while a cancellation is being delivered (D5).

The engine also compares its wall and monotonic clocks before each of its own writes (`leaseRemaining`, `Storage.ts:103-113`). The fence doesn't: that comparison decides whether to send at all, and D7 leaves that to DynamoDB.

### 4.3 Where the table name comes from

The shared transaction builder resolves a check's table name through the entity's table service in the sending fiber (`resolveTableNames`, `TransactableOps.ts:1086-1096`). In 1.51.0, `bindStorage` had that service (`Storage.ts:364-367`) and the body lacked it. `Storage` now exposes `tableContext: Context.pick(table.Tag)(context)` and the supervisor provides it with the activation at `Supervisor.ts:321`.

- `makeLive` also keeps `storage.table.Tag` on `LiveRun`. When a body starts a child drive, `cleanWorkerContext` removes the parent's table service along with the activation so it cannot leak into a hook or queue consumer. The parent retains its own context.
- The service's key is unique to each store definition (`Table.ts:193`), so it can't replace one of the application's. It holds a table name and nothing else.
- It adds no type requirement. The check's table requirement is the general `TableConfig`, which the application's own items already bring.
- The application's `DynamoClient` sends the transaction. It must reach the workflow table: same account, region and endpoint, with `dynamodb:ConditionCheckItem` on that table.
- Verified for `Transaction.transactWrite`, a bound stream's `append({ additionalItems })` and `commandHandler`'s function form, also under an inner `Effect.provide` of another context.
- A fence handed to a different runtime finds no table service. The send fails with a defect ("Service not found: @effect-dynamodb/Table/workflow/…") and nothing is written.

### 4.4 When the margin is taken

The margin is fixed when `activationFence` runs, not when DynamoDB applies the transaction. Let `L` be H's stored lease end.

| Moment of the send | H when DynamoDB applies it | Result |
| --- | --- | --- |
| Soon after the fence | this owner, `L` later than the margin | commits |
| After one or more renewals | this owner, `L` later than before | commits |
| After `L` passed, nobody has claimed, fence built before that | this owner, the same `L` | **commits**. No other activation exists, so no one is being overtaken |
| After `L` passed, fence built after that | this owner, `L` at or before the margin | cancelled |
| After a takeover, a handoff, a park or the end of the execution | another epoch, or not `running` | cancelled, whatever the margin was |

A successor may claim only when `leaseUntil <= now - skew` on its own clock (`Execution.ts:859-860`). A fence is refused from `leaseUntil - skew` on its own clock. So with clocks inside the skew setting, a fence built just before the send is refused before anyone can claim. Outside it, the owner and epoch still decide.

A fence that fails on the lease means the engine considers the run over as well. The first instant it fails is `leaseUntil - skew`, the same value as the owner's local `safeUntil` (`Execution.ts:930`, `:1151`). After that, every engine write from this activation is refused locally and the watchdog stops the body. An application therefore doesn't need to handle a failed fence. Letting the activity fail is right: the engine can't record that failure, so the next activation runs the activity again.

### 4.5 Contention

The fence puts a condition check on H into the application's transaction. DynamoDB cancels a transaction with `TransactionConflict` when another one holds an item it names. Others that name H:

- renewals (every `renewMs`, 10 s by default), resumes, cancellations and handoffs, which replace H;
- the engine's journal writes and signals, which check it;
- other fenced transactions of the same body.

Whether two condition checks of one item conflict on AWS wasn't confirmed, and DynamoDB Local can't show it. The design assumes they do. The engine already lives with this: two activities of one body that end together both check H.

- **Engine side.** A cancellation made only of `TransactionConflict` and `ConditionalCheckFailed` is a conflict (`isConflict`, `Storage.ts:221-241`), and `conflicts` retries it up to 7 attempts with waits from 50 ms to 1 s (`Storage.ts:887-916`). An application that sends many fenced transactions in parallel from one activation could use those up and delay a renewal. The guide says to fence the writes that need it, one transaction where possible.
- **Application side.** `transactWrite` and `append` fail on it without a retry, and `commandHandler`'s `retry` covers `VersionConflict` only. The application retries `TransactionConflict` itself and builds the fence again. Without a retry, a moment's contention can become an activity's recorded failure or the final result of a body that calls `Effect.orDie` on a command. The guide uses one helper for both retries.

Cost: one more item in the application's transaction, at 2 write units per started KB of H. H was under 1 KB in the test store. No extra request.

### 4.6 Recognising a failed fence

| Path | Error | Where the fence shows | What hides it |
| --- | --- | --- | --- |
| `Transaction.transactWrite([fence, ...])` | `TransactionCancelled` | `reasons[0].code === "ConditionalCheckFailed"` | `UniqueConstraintViolation`, when a unique value is taken in the same transaction (`Transaction.ts:538`) |
| `stream.append(..., { additionalItems: [fence, ...] })` | `AdditionalItemConditionFailed` | `indices.includes(0)` | `DuplicateCommand`, `StreamSealed`, `VersionConflict`, a nested append's verdict, a taken unique value (`EventStore.ts:4005-4098`) |
| `commandHandler` with `additionalItems` | the same as `append` | the same | the same. With `retry`, a `VersionConflict` reloads and decides again, and then meets the fence alone |

`reasons` counts expanded items, and a put with unique values expands to several. The fence is always one item, so in first place its position is always 0. `indices` counts the caller's items.

When another error hides the fence, nothing was written either way, so the write is safe. Only the name of the reason differs. "Stale" and "my own condition failed" in one transaction both appear in `reasons` / `indices`.

A command whose decision has no events sends nothing (`commandHandler` skips the function form), so a stale activation gets its answer without a fence. Nothing is written.

### 4.7 Carrying a stream append

On 1.51.0 every engine transition goes through `commit`, which calls `Transaction.transactWrite(items)` (`Storage.ts:454`). That runs `transactWriteCore` (`Transaction.ts:469-559`): prepare, plan, build, send, judge. The prepare step already builds a nested append when told to (`streams: true`, `TransactWriteOps.ts:435-449`), the build step already places its items in the caller's order (`:765-792`), and `judgeCancellation` already judges them (`:1019-1023`). Only `EventStore` passed the flag in that release.

**Change in core**, the smallest that keeps one builder and one verdict rule:

```ts
// Transaction.ts
const transactWriteCore = (
  operations: ReadonlyArray<AppendWriteOp | TransactWriteUpdateOp>,
  streams = false,
) => ... prepareTransactWriteOps(operations, "transactWrite", { plan: true, streams }) ...

/** @internal transactWrite, also accepting stream appends. For the workflow package's claim. */
export const transactWriteAppends = (
  operations: ReadonlyArray<AppendWriteOp | TransactWriteUpdateOp>,
): Effect.Effect<void, TransactWriteError | BlobStoreError, DynamoClient | TableConfig> =>
  Capacity.operation(
    "Transaction.transactWrite",
    undefined,
    BlobLedger.root(transactWriteCore(operations, true)),
  )
```

`commit` calls `transactWriteAppends` for every transition. Without a stream append, the flag changes nothing and the request is the same. `@internal` exports in public namespaces have a precedent (`EventStore.storeRequirementsOf`, `EventStore.ts:347`), and the five packages are released at one version with exact pins.

**Rejected:** building the items in the workflow package. It would need the core package's builder, positions, upload ledger and diagnosis exported or copied. **Rejected:** sending the claim as an `append` with the engine's items as `additionalItems`. That moves the engine's items away from positions 0 to 2, allows one stream only, and reports an engine loss as `AdditionalItemConditionFailed`.

Items per append: the events, one for the version check when `expectedVersion > 0`, one for an inline snapshot.

### 4.8 Attributing a cancelled claim

A cancelled transaction goes through `judgeCancellation` first, as today. Its verdict for a nested append is `stream`, which `transactWriteCore` doesn't single out, so the error is `TransactionCancelled` with DynamoDB's reasons for every position (`Transaction.ts:535-546`). Public `transactWrite` can't get there, because it refuses the op. The engine's `attribute(engineItems)` (`Execution.ts:609-653`) then reads positions, and needs no change for this:

| Engine items (first 2 or 3) | Nested append's items | Other hook items | Loss | Next |
| --- | --- | --- | --- | --- |
| one failed or conflicted | ok | any | `conflict` (`:620`) | claim conflict: read H and T again |
| one failed or conflicted | failed | any | `conflict` | the same. The hook's loss is never reported for a claim that was lost anyway |
| ok | failed (version or seal) | ok | `caller` (`:623`) | the hook runs again |
| ok | `TransactionConflict` | ok | `caller` | the hook runs again |
| ok | failed | own condition failed | `caller` | the hook runs again |
| ok | failed | a guarded put lost its race | `caller` | the hook runs again. The stream verdict comes before `retry`, so the transaction isn't rebuilt in place first |
| ok | failed | a unique value is taken | `caller` | the stream verdict comes first (`:1019-1023`). On the next attempt the unique value stands alone and is `terminal` |
| any throttling or internal code | any | any | none (`:617`) | storage error, as today |

DynamoDB Local reports a reason for every failed position (checked with both an engine item and a nested item failing). If a reply ever left out an engine item's failure, the outcome is still right. A new attempt reads H again and finds the claim gone. A deferral is conditioned on H and T as they were read (`Execution.ts:720`), so it writes nothing if they moved.

An append that can't be built (no events, an event its schema refuses) fails with a `ValidationError` and nothing is sent. `attribute` calls that `terminal` (`:639-649`), H is read again, and the ticket is deferred with `CallerItemsRefused`.

### 4.9 The table check

`checkDecision` (`Execution.ts:656-684`) asks `entityOf` for each write's entity and compares that entity's table key with the store's and the declared ones. A `StreamAppendOp` has no entity, so today it is refused as "not a transaction item".

**Change.** The op carries its table: `_tableTag: { readonly key: string }` on `StreamAppendOp` (`TransactWriteOps.ts:155-173`), set from `config.table.Tag` where the op is made (`EventStore.ts:5199`) and copied by the bound form (`:7303`). `entityOf` returns the op itself when it finds `Symbol.for("effect-dynamodb/StreamAppendOp")`, the way it already recognises a condition check (`Execution.ts:133`). The existing lines then refuse a stream on the store's table (`store`) and on an undeclared one (`table`).

A bound stream's op must be declared too. The check compares table definitions by tag key. The physical table comes from the binding (§8).

`checkDecision` copies the writes array once before validating its entries. The engine checks services, counts items and builds the transaction from that copy, so changing the returned array while a check is suspended cannot change what the engine sends.

A fence can't be used in a hook's items: it names an entity of the store, so it is refused as `store`, and the types refuse it earlier (the hook layer would require `WorkflowInstance`).

### 4.10 BlobStore, compressors and shard layouts

A nested append packs, compresses and uploads while it is being built. A **bound** stream's op uses the services captured by `EventStore.bind` (`EventStore.ts:7271`). An **unbound** one reads them from the fiber that builds it, which is the engine's commit fiber. That has the engine's client and the declared tables (`Storage.ts:518`), over whatever the driver's caller happens to hold. A caller's `BlobStore` may be the workflow's bucket, so an append without its own store would go there unnoticed.

**Change.** `ActivationHook.layer` starts its provided context with `BlobStore`, `Compression` and `ShardLayouts` picked from the context it captured (`ActivationHook.ts:124-125`), before it adds the tables. The field `tables` of `HookInternals` is renamed `services`, because it no longer holds only tables. The driver's own three services are hidden from hook items and from the handler (D24): `commit` omits them from its fiber's context when it was given caller services, and `invoke` omits them from `current` (`ActivationHook.ts:148-151`). So an append behaves the same whoever drives. The engine's items aren't affected, as they are bound and use the services captured with the store (`Storage.ts:362-368`). Unbound offloaded or packed entity items get the same treatment.

**A missing service.** Today's failure for an unbound stream is a defect while the claim is built, which the engine turns into a non-retryable `WorkflowStorageError` for every delivery. Instead:

1. The unbound op carries the stream's existing first-use check, `_check` (`firstUseCheck`, `EventStore.ts:3463-3468`; absent when the stream neither packs with a codec nor offloads, and on a bound op, whose services `bind` has checked).
2. After `checkDecision` passes, `consult` runs each append's `_check` and each unbound entity's `_requireShardTables` with only the hook's services. Bound entity items already carry their client's layouts. A missing required layout gives `EDD-9181`. A failure takes the existing `failed("HookDefect")` path: nothing is uploaded or sent, and the ticket is deferred.
3. When `EventStore.bind` itself dies in the handler, it is already a `HookDefect`. When it dies while the hook's layer is built, the layer fails and nothing starts: the form the guide recommends.
4. On deferral the warning gets `workflow.defect: "EDD-9115"` (or `EDD-9078`, `EDD-9146`, `EDD-9181`). The code is taken from the defect's message with `/^\[(EDD-\d{4})\]/` and nothing else of it is kept. `HandlerFailed` and `WorkflowActivationFailed.cause` gain an optional `code` to carry it.

An offloaded **entity** put without a store fails differently, with a `BlobStoreError` whose reason is `NotProvided` (`OffloadWrite.ts:157`). `storageError` treats every `BlobStoreError` as retryable (`Storage.ts:316`). `attribute` gains a case: that reason is `terminal` (D19). Other reasons, such as a throttled or unavailable store, stay retryable storage errors.

### 4.11 Uploads

Each call of `transactWriteAppends` has its own upload ledger (`BlobLedger.root`), as `transactWrite` has. Only the second and third rows need attention.

| Outcome of the claim attempt | Uploaded objects |
| --- | --- |
| Committed | kept, referenced by the event |
| Refused by the time budget before H is read for the claim | deleted. A stream append uploads before that read, so this is its usual case |
| Refused by the time budget at the send itself | **changed (D18)**: deleted. Today kept and reported as `inDoubt`. An entity item uploads after that read, so this is its usual case |
| Cancelled (any position) | deleted when the attempt ends. The next attempt uploads again |
| Rebuilt in place after a guarded put lost a race | reused: same content, same object, one upload |
| Deferred | deleted, with the attempt that led to it |
| Reply lost, or the fiber interrupted in flight | kept, and reported to `Offload.layerObserver` as `inDoubt`. If the claim did commit, the row references them. If not, `BlobGc` collects them |
| The process dies | kept. `BlobGc` collects the unreferenced ones |

The order comes from the builder. A nested append is built, uploads included, in the prepare step (`TransactWriteOps.ts:448`). H's guarded put then reads H in the build step, and the entity items after it upload there (`:819-823`). A refused read carried no upload, so the ledger rolls the object back. A refused send looks like a request that carried it.

For the third row: `commit` puts the budget check in front of the client's calls (`Storage.ts:445-478`). Its error reaches the ledger as an ordinary `DynamoError`, so the ledger can't tell that nothing was sent (`BlobLedger.ts:1364-1396`). The core package has a mark for this, `Capacity.markNotSent` (`Capacity.ts:827`), which the ledger and the capacity reports both respect. `commit` wraps its error in it, through a second `@internal` export beside `transactWriteAppends`. A stopped claim then also no longer counts as a request in capacity reports, which is correct.

An upload runs while the claim is being built, before the budget check, and isn't bounded by it. A slow upload uses the claim's time and can end it as `WorkflowDeadline`, with the ticket still due.

### 4.12 What a retry reads again

A nested append reads nothing while it is built. Its `expectedVersion` is the number the hook gave it. So:

- the hook must read the version itself, with a consistent read, on every call, and pass that version to `appendOp`. `readLatest` also reports whether the stream is sealed;
- a lost attempt reads H and T again, calls the hook again with a new owner, and builds a new append;
- this repeats up to 7 attempts with the existing backoff, or fewer when the remaining time wouldn't also cover a deferral (`affordsRetry`, `Execution.ts:744-748`);
- the last loss defers the ticket by `retryMs` with `CallerConditionsLost`. Nothing is claimed, and H is unchanged.

An unconditional item has no such protection. A hook that reads state the body writes must condition its items on what it read; an append's version check does that for the stream.

This closes the race the issue describes. A stale body's append either lands before the claim, and then the hook's append fails its version check and the hook sees the new event, or it is sent after the claim, and then its fence fails.

### 4.13 Counts, capacity, tracing, types

- **Item count and size.** The claim has 2 engine items and the park 3, so a hook has at most 97 items after expansion, as today. Over the limit, DynamoDB refuses the transaction, `isTooManyItems` recognises it on the expanded count and the ticket is deferred (`CallerItemsRefused`). The message at `Transaction.ts:503-506` adds nested appends' checks, events and snapshots to its list, when there are any. A 4 MB transaction or a 400 KB item is a `ValidationError` naming the item, also `terminal`.
- **Capacity.** Nested items are part of the claim's one transaction, charged to `Transaction.transactWrite` under `Claim`, as other hook items are. A fence is charged to the application operation that sends it. Building a fence sends nothing. There is no new operation name.
- **Spans and metrics.** None added. `workflow.hook.items` keeps counting what the hook returned, not the expanded items. A retried hook already counts as `Claim/caller-loss`, and a deferral as `Activate/hook-deferred`.
- **Types.** What the compiler refuses: the fence in a hook layer or a queue consumer (both keep the handler's requirements, so `WorkflowInstance` is left over and no layer supplies it); a `Write` or a `StreamAppendOp` passed to public `transactWrite`; `idempotency`, `additionalItems` and `headProof` in `appendOp`. What it allows: the fence in bodies, activities, finalizers and compensation, because `Workflow.toLayer` and `Activity.make` remove `WorkflowInstance` from the requirements. An undeclared table is still found only at run time (hook design §2).

## 5. Failure table

### 5.1 Claim, park and the hook's append

"App items" are everything the hook returned, appends included. H is unchanged in every row that says nothing was committed.

| What happens | Committed | What the application sees | What the engine does next |
| --- | --- | --- | --- |
| Everything holds | claim or park, and all app items | the body runs with the hook's owner and epoch; or the execution is parked | runs the body, or stops |
| H or T moved (another driver claimed, a resume or cancel arrived) | nothing | the hook may be called again with a new owner | reads again. If someone else holds the claim, the delivery ends as stale |
| The append's version is behind the stream | nothing | the hook is called again | retries, up to 7 attempts |
| The stream is sealed | nothing | the hook is called again, and can see the seal | the same |
| H moved **and** the append lost | nothing | as for "H or T moved" | as for "H or T moved". No caller loss is recorded |
| The append keeps losing, or no time is left for another attempt | a deferred ticket only | a warning with `EDD-9194` and `workflow.cause: CallerConditionsLost` | tries again after `retryMs` |
| The append lost **and** a unique value is taken | nothing | the hook is called again | the next attempt is refused for the unique value alone, and is deferred (`CallerItemsRefused`) |
| No events, or an event its schema refuses | a deferred ticket only | a warning, `CallerItemsRefused` | after `retryMs` |
| More than 100 items, over 4 MB, or an item over 400 KB | a deferred ticket only | the same | the same |
| The stream's table isn't declared, or is the workflow store's | a deferred ticket only | a warning with `EDD-9193` and `workflow.problem: table` or `store` | the same |
| Missing `BlobStore` or compressor when binding the stream at layer construction | nothing | layer construction fails with `EDD-9115` or `EDD-9078` | no driver starts |
| Missing `ShardLayouts` for an unbound entity item | a deferred ticket only. Nothing uploaded | a warning with `EDD-9194`, `workflow.cause: HookDefect` and `workflow.defect: EDD-9181` | retries after `retryMs` until the hook layer supplies the layouts |
| Missing `BlobStore` or compressor on first use or binding in the handler | a deferred ticket only. Nothing uploaded | a warning with `EDD-9194`, `workflow.cause: HookDefect` and `workflow.defect: EDD-9115` or `EDD-9078` | retries after `retryMs` and keeps deferring until the configuration is fixed |
| The blob store fails an upload | nothing | `WorkflowStorageError` from `drive`, retryable | the ticket stays due. The next delivery tries again |
| The time budget runs out before the send | nothing. Uploads are deleted (D18) | `WorkflowDeadline` | the ticket stays due |
| Throttling or a service error | nothing, or unknown | `WorkflowStorageError` | reads H to settle an unknown outcome, then as below |
| The reply is lost | unknown | nothing, when H shows this owner: the claim went through, and so did the append | runs the body. If H doesn't show it, a storage error, and the ticket stays due |
| The process dies before the send | nothing | the next driver calls the hook again | another delivery or sweep claims |
| The process dies after the commit | claim and append | the next claim reports this activation as `ownerDeath` | takeover after the lease |
| A `Park` with a pending resume | a claim, with the append | the body runs | a later `Park` is honoured |

### 5.2 The fence

In every row but the first two, nothing in the application's transaction is committed.

| What happens | What the application sees | What the engine does next |
| --- | --- | --- |
| The activation owns the execution | success | records the activity's result |
| Lease run out, no successor, fence built before that | success | stops this body. A later claim takes over and runs the activity again |
| Lease run out, fence built after that | a failed fence (§4.6) | stops this body at its next engine call or timer |
| A successor has claimed | a failed fence | the same |
| Parked, suspended, finished or hard-stopped meanwhile (a detached fiber still writing) | a failed fence | nothing. The execution's state stands |
| The application's own condition fails, the fence holds | the same error, with the fence's position clear | nothing |
| Both fail | the same error, with both positions set | stops this body |
| `TransactionConflict` on H | `TransactionCancelled`, reason `TransactionConflict`. The application retries with a new fence | its own writes retry by themselves |
| The fence is put twice in one transaction | `ValidationError` for a repeated item | nothing |
| The application's role lacks `ConditionCheckItem`, or its client points elsewhere | an access or not-found error | nothing |
| Sent from a separate runtime | a defect, service not found | the activity fails, unless the application handles it |
| `activationFence` without a DynamoDB activation | the defect `EDD-9195` | nothing |
| The fence among a hook's items | a compile error. Forced past it, `EDD-9195` in the hook, so a deferral | after `retryMs` |

## 6. Test plan

Every case names the file it goes in. "Local" suites run on DynamoDB Local, and use MinIO where they say so. Each test that expects no write reads the rows back.

### 6.1 Core: `packages/effect-dynamodb/test/TransactWriteAppends.test.ts` (new)

- **T1** sends, for a bound and an unbound op, the same nested items as `stream.append(..., { additionalItems: [op] })` sends for it: version check, events, snapshot, seal marker.
- **T2** keeps DynamoDB's reason at every position when a plain item and a nested item both fail, and when only one does.
- **T3** sends once when a nested append fails beside a guarded put that lost its race.
- **T4** rebuilds in place when only the guarded put lost, calling the blob store's `put` once for the nested event.
- **T5** reports a transaction over 100 expanded items so that `isTooManyItems` is true, and names nested appends in the message.
- **T6** reports capacity as one `Transaction.transactWrite` operation.
- **T7** with an offloaded entity put: a client error from `transactWriteItems` that is marked not sent deletes the upload, and reports nothing to `Offload.layerObserver`. Without the mark it is kept as `inDoubt`.
- **T8** `appendOp` carries its table's tag, unbound and bound. `_check` is present only on an unbound op of a stream that packs with a codec or offloads.
- The existing refusals of public `transactWrite` (`EventStore.seal.test.ts:839-844`, `EventStore.seal.types.test.ts:212-213`, `ErrorChannels.types.test.ts:242-245`) stay as they are and must pass unchanged.

### 6.2 Workflow unit: `test/CurrentActivation.test.ts` (new)

- **A1** the body, an activity, a forked child, a detached fiber, a scope finalizer, an interrupt handler, `Workflow.addFinalizer` and compensation all see the owner and epoch on H.
- **A2** they equal the values in the hook call whose decision committed, after a first attempt that lost.
- **A3** a cooperative cancellation's cleanup claim sees its own epoch.
- **A4** `None` in the hook on run, wake, takeover and cleanup; in a queue consumer's handler; outside an execution; and in a child's hook when a body drives the child.
- **A5** a child driven from a body sees its own values, and the parent's body sees the parent's again afterwards.
- **A6** after a takeover, the successor's body sees the new epoch and the predecessor's body, still running, sees the old one.
- **A7** changing the returned object changes neither the next read nor the engine's writes.

### 6.3 Workflow unit: `test/ActivationFence.test.ts` (new), on the recording table and `TestClock`

- **F1** the condition equals the one `RecordActivity` sends at the same time: same text, names and values.
- **F2** building a fence sends no request.
- **F3** commits for the live owner through `transactWrite`, `append({ additionalItems })` and both forms of `commandHandler`'s `additionalItems`.
- **F4** after a takeover each of the three fails as §4.6 says, with nothing written.
- **F5** a fence built before the lease ran out commits after it when nobody claimed, and is cancelled once someone has.
- **F6** a fence built at exactly `leaseUntil - skewMs` is refused; one millisecond earlier it commits.
- **F7** a renewal between the fence and the send doesn't fail it.
- **F8** commits from compensation and a finalizer while `cancel` is `delivering`.
- **F9** position 0 tells a failed fence from the application's own failed condition, and both show when both fail.
- **F10** `commandHandler`'s function form builds a new fence for each retry.
- **F11** dies with `EDD-9195` on Effect's in-memory engine, while `currentActivation` is `None` there. Sending a fence built in the body from a separate runtime without the workflow table dies before any request.
- **F12** twice in one transaction is a `ValidationError` naming the repeated item.
- **F13** an activity whose fence failed after a takeover records no result, and the successor runs it again.

### 6.4 Workflow unit: additions to `test/ActivationHook.test.ts`

- **H1** `Continue` with a bound append, and with an unbound one, commits claim and events together.
- **H2** `Park` with a sealing append commits both. A later append fails with `StreamSealed`.
- **H3** a stale version calls the hook again, and the second decision commits once.
- **H4** a version that is always stale defers with `CallerConditionsLost`: H unchanged, no events, 7 calls.
- **H5** a sealed stream calls the hook again, which sees the seal and continues without the append.
- **H6** an engine item and a nested item both failing is a claim conflict: no `Claim/caller-loss` is counted and the new H is honoured.
- **H7** only a nested item failing with `TransactionConflict` calls the hook again.
- **H8** a nested failure with a taken unique value calls the hook again, then defers with `CallerItemsRefused`.
- **H9** an append with no events, one with an event its schema refuses, and one over 100 items, each defer with `CallerItemsRefused`.
- **H10** refuses an append on an undeclared table, bound or not (`table`), and one on the store's own table (`store`).
- **H11** a park that a pending resume overrides commits the append with the claim.
- **H12** an unbound offloading stream, an unbound offloaded entity put and an `EventStore.bind` in the handler use the hook layer's `BlobStore`, also when the driver's caller holds another one. On both `Continue` and `Park` the engine's uploads stay in the workflow store's own `BlobStore`.
- **H13** without a store in the hook layer's context, while the driver's caller holds one: deferred, no upload, no request beyond the deferral, and `workflow.defect` is `EDD-9115`, for an unbound op and for a `bind` that dies in the handler. The same for a missing compressor and `EDD-9078`. A hook layer that binds such a stream while it is built fails to build, with `EDD-9115`, and no request is sent. An unbound entity item without the required shard layouts defers with `EDD-9181` even if the driver has them. It commits with layouts from the hook layer. A bound item uses its own. Mutating the returned array while an append's service check is suspended leaves the validated writes unchanged.
- **H14** an offloaded entity put without a store is deferred with `CallerItemsRefused`. A throttled store stays a retryable storage error.
- **H15** a claim stopped by its budget at the send, after an offloaded entity item's upload, leaves no object and reports none (on 1.51.0 it leaves one). The same for a stream append, stopped at the read of H, which passes before the change too.
- **H16** every warning holds its problem or cause, and no text from the hook's own error.
- **H17** the existing "sends exactly the requests a store without a hook sends" (`:1744`), extended to a full run with an activity, a signal, a renewal, a suspension and a finish, against requests recorded on 1.51.0.

### 6.5 Types: `test/ActivationHook.types.test.ts` and `test/CurrentActivation.types.test.ts` (new)

- **Y1** `Continue` and `Park` accept a bound op, an unbound one and one of an offloading stream.
- **Y2** `@ts-expect-error`: a `Write`, and a `StreamAppendOp`, passed to `Transaction.transactWrite`.
- **Y3** a `Workflow.toLayer` whose body, activity, finalizer and compensation use the fence requires only `WorkflowEngine`.
- **Y4** a hook layer and a queue consumer that use it still require `WorkflowInstance`, so `store.layer`'s result isn't a closed layer.
- **Y5** `currentActivation` has no requirements and no error, and its fields are readonly.
- **Y6** the fence is accepted by `transactWrite` and `additionalItems`, and refused by `Batch.write`.

### 6.6 Connected, on DynamoDB Local

`test/connected.activation-fence.test.ts` (new):

- **C1** F3 and F4 against DynamoDB's own answers.
- **C2** lease expiry during a body's transaction: the fence is built, the transaction is held until the lease has run out, and it commits; built after, it is cancelled.
- **C3** takeover during a body's transaction: held until a second driver has claimed, then cancelled.
- **C4** fenced writes and renewals at the same time, at a short `renewMs`. Inject one `TransactionConflict` on the first report and check the retry uses a fresh fence. Every fenced write commits once and the lease is never lost.

`test/connected.activation-hook.test.ts` (additions):

- **C5** claim and append commit together. Events, version, inline snapshot and seal read back through `read`, `currentVersion` and `readLatest`, equal to a stream written with `append`.
- **C6** the same for a park.
- **C7** another writer appends between the hook's read and the claim: the hook runs twice, and one event is added.
- **C8** both an engine item and the nested item fail: DynamoDB's reasons, and a claim conflict.

`test/connected.activation-processes.test.ts` (additions, separate OS processes):

- **C9** takeover between the hook and the body. Process A is stopped after its claim commits and before its body writes. B takes over, and its hook appends the loss. A continues: its `currentActivation` still shows the old epoch, its fenced append is refused, and B's commits.
- **C10** A dies after sending a claim with an append, with the reply lost. The event is there once, and B's hook reports A as the predecessor.

`test/connected.blobs.test.ts` (additions, MinIO):

- **C11** a hook's append of an offloading stream commits, reads back through the pointer, and leaves one object.
- **C12** a lost attempt's object is deleted, and the committed attempt's stays.

### 6.7 Acceptance points

| Issue | Tests |
| --- | --- |
| Same owner and epoch as the hook and the committed claim | A1, A2 |
| Successor sees the new epoch, the stale body its own | A6, C9 |
| Fenced transaction commits for the live owner | F3, C1 |
| Cancelled after a takeover | F4, C1, C3, C9 |
| Cancelled after the lease expires | F5, F6, C2 |
| Claim and append together or not at all | H1, H3, H4, H6, C5, C7, C8 |
| Same version, snapshot and seal behaviour | T1, H2, C5 |
| Park and append together | H2, C6 |
| Conflict or seal calls the hook again | H3, H5, C7 |
| A lasting conflict defers and claims nothing | H4 |

Run both packages' `test:escape-on` and `test:connected:escape-on` as well, and the standard gates in `CLAUDE.md`. The connected suite is required, since `Transaction` and `EventStore` change.

## 7. Implementation steps

Each step builds, passes its tests and can be reviewed alone. Steps 2 and 3 don't depend on step 1.

1. **Core: carry a stream append.** `internal/TransactWriteOps.ts` (`_tableTag` and `_check` on `StreamAppendOp`; the comments at `:152-153` and `:179-183`), `EventStore.ts` (set them at `:5199`, copy `_tableTag` at `:7303`; the JSDoc at `:2696`), `Transaction.ts` (the `streams` argument, `transactWriteAppends`, the `markNotSent` export, the count message). Tests T1–T8. Rules: `.claude/rules/multi-item.md` and `eventstore.md` (the op now rides in an activation hook's writes too, through the internal entry; public `transactWrite` still refuses it), `capacity.md` (who may mark an error as not sent).
2. **Accessor.** `internal/Live.ts` (`revision`), `internal/Supervisor.ts`, `DynamoWorkflow.ts` (`CurrentActivation`, `currentActivation`). Tests A1–A7, Y5. The internal `currentActivation` in `Live.ts:127` keeps its name; import it under another one.
3. **Fence.** `internal/Storage.ts` (`scheck`'s return type, `fence`, `tableContext`, and both on `type Storage`), `internal/Live.ts` (`fence`, `tableTag` and context cleanup), `internal/Supervisor.ts` (`makeLive`, the table context), `DynamoWorkflow.ts` (`activationFence`). `EDD-9195` is already in the registry. Tests F1–F13, Y3, Y4, Y6, C1–C4.
4. **Appends in hook writes.** `ActivationHook.ts` (`Write`, the captured services, hiding the driver's), `internal/HookInternals.ts` (`tables` becomes `services`), `internal/Storage.ts` (`Write`, `commit` calls `transactWriteAppends` and hides the driver's services from caller items), `internal/Execution.ts` (`entityOf`, the `_check` loop in `consult`). Tests H1–H12, H17, Y1, Y2, C5–C12.
5. **What the design found.** `internal/Storage.ts` (mark the budget's error), `internal/Execution.ts` (`NotProvided` in `attribute`; `workflow.problem`, `workflow.cause` and `workflow.defect` in the warning), `internal/ActivationErrors.ts`, `internal/HookInternals.ts` and `ActivationHook.ts` (the optional `code`). Tests H13–H16.
6. **Documentation.**
   - `examples/guide-workflow.ts` first: regions `fenced-activity`, `fenced-command` and `hook-append`, run by the walkthrough, with a test in `GuideActivation.test.ts`. The activity and command share a retry for `TransactionConflict`, tested by injecting a conflict on each transaction in turn. The hook binds its stream while its layer is built (§3.3).
   - `guides/workflows.mdx`: a section "Fencing your own writes" after "Activation hook", with the rules of §1, the position rule, the `TransactionConflict` retry, and idempotency. In "Activation hook", appends and the services a hook layer captures. In "What commits exactly once", what an append counts as. In "Runtime and deployment permissions", `dynamodb:ConditionCheckItem` on the workflow table for whichever role sends a fence, and application table, index, S3 and KMS permissions for the hook. In "Rolling it out", the new log fields.
   - `reference/api-reference.mdx` `:1414` and `:1506-1507`: `appendOp` also goes in a hook's `writes`.
   - `packages/effect-dynamodb-workflow/README.md`: one sentence each.
   - `DESIGN.md`: a paragraph in §17, and the rows of `EDD-9193` and `EDD-9194` (a stream append's table; a missing service; the warning's fields).
   - `docs/designs/workflow-activation-hook.md` D2 and `stream-seal.md` B5: a pointer to this document.
7. **Release.** A changeset (minor), `pnpm changeset version`, and this document's Status. The changeset names the new exports, the widened `Write` (D23), the three fixes (D17–D19) and where hook items get their services (D24).

## 8. Named limits and open questions

**Named limits**

1. A write without the fence isn't protected, and the identity alone proves nothing (§1).
2. A fenced write can happen more than once across activations. Make it idempotent.
3. A fence built before the lease ran out, and sent after it, commits if nobody has claimed.
4. An activity that an activation abandoned can still commit a fenced write while that activation owns the execution.
5. The fence doesn't look at cancellation.
6. A command that decides no events sends nothing, so its answer isn't fenced.
7. A fence works only in the runtime the engine started the body in. Elsewhere it fails with a defect and writes nothing.
8. The application's client must reach the workflow table: same account and region, with `dynamodb:ConditionCheckItem`.
9. Fenced transactions on one execution conflict with renewals and with each other. The application retries its own.
10. Aggregate writes and `Batch.write` can't carry a fence. A repository method that takes no requirements gets the fence as an argument.
11. A hook's append has no idempotency key, no `additionalItems` and no head proof. A stream whose writers load a record beside it needs that record as another item of the hook's `writes`.
12. A hook that appends without reading the stream consistently can lose every attempt, and one that ignores a seal is deferred until it is fixed. `currentVersion` doesn't report a seal.
13. Uploads for a claim use the claim's time.
14. An object uploaded for a claim whose outcome is unknown stays until `BlobGc` collects it.
15. The hook's `tables` list checks table definitions by tag key and places no restriction on physical table names. A bound stream writes to the physical table it was bound to, even if the hook layer supplies a different physical name for that definition.

**Decided at approval**

1. D16: the guide's hook binds its stream when the layer is built, so a missing `BlobStore` stops startup. The deferral stays for hooks that don't.
2. D9: the separate-runtime limit is accepted.
3. D17–D19 and D24 ship in this change.
4. The guide's fenced activity retries `TransactionConflict` with a new fence.

**Code.** `DESIGN.md` assigns `EDD-9195` to a fence requested without a DynamoDB activation.

## 9. What was checked, and what wasn't

The implementation passed the workflow unit and connected suites in both key modes. Before C4 gained the injected conflict, the connected runs covered C1–C12 on DynamoDB Local and MinIO, including the takeover and lost reply across OS processes. The unit tests cover cleanup writes, missing services, the warning fields, service isolation and both budget stops. H17 compares normalized request fingerprints with the built core and workflow at `b5801d50`.

### Prototype checks before implementation

The mechanism was tried in a throwaway copy of the base commit, against DynamoDB Local, and deleted. The whole change was about 95 added lines in 10 source files, before the parts of step 5 that carry the code to the warning.

**Seen to work:** every row of §4.1 except the two named there; the fence through the three paths of §4.3, its refusal after H's epoch moved, and the separate-runtime defect; the lease rows of §4.4 (with `leaseUntil` set by hand); positions when engine and nested items fail together; a hook's append committed, retried after a stale version, deferred when always stale, and parked with a seal; one upload across an in-place rebuild; the missing-store deferral for an unbound stream; an offloaded entity put's upload kept as `inDoubt` after a budget stop, and deleted with the mark (a stream append's was deleted either way); the compile-time refusals and allowances in §4.13; and the examples in §3.3 type-checked (the hook's body against the base commit). The workflow package's unit suite and the related core suites passed with the change in place.

**Not checked in the prototype:**

- anything on AWS, so in particular whether two condition checks of one item conflict, and whether AWS reports every failed position as DynamoDB Local does (§4.8 doesn't depend on it);
- a real takeover between processes with a fenced write (C9);
- sending a fence from a finalizer or compensation (only that the activation is visible there);
- a compressor missing rather than a blob store;
- the parts written after the prototype: the code in `workflow.defect` and the other log fields (D17), `NotProvided` in `attribute` (D19), and hiding the driver's services (D24);
- why the two kinds of item differ after a budget stop was read from the builder's order, not traced;
- an upload interrupted by the drive's own time cap;
- the connected suites and the documentation checks with the change in place.
