# Workflow activation hook (#302)

**Status.** Design only, not implemented. The base is `feat/298-workflow-tracing` (#299, unreleased `@effect-dynamodb/workflow` 1.50.0). Section numbers like §4 point to `docs/designs/workflow-engine.md`. Every behaviour below is stated against the code on that branch: `src/internal/Execution.ts` (`claim`, `renew`, `pause`, `enterCleanup`, `finish`, `signal`, `wake`), `Storage.ts` (`commit`, `hreplace`, `scheck`, `tmove`), `Supervisor.ts` (`activate`, `runClaimed`, `stop`), `Driver.ts`, `Engine.ts`, `Tracing.ts` and `Definitions.ts`.

**Decision.** Add an optional activation hook, `ActivationHook.Hook`, a `Context.Service`. The driver calls it **inside the claim attempt**, after the claim snapshot has been validated and the new owner and epoch minted, and before the claim transaction is sent. It runs on every claim: first run, wake, handoff, takeover after owner death and cancellation cleanup. It never runs for hard-stop settlement. It returns `Continue` or `Park`, optionally with caller-supplied transaction items. Those items join the claim transaction, so the application's accounting, the acknowledgement of the predecessor and the change of ownership commit together or not at all. `Park` replaces the claim with a direct transition to the existing `parked` state with `failedPark = true`, the representation the oversize Block path already uses. Automatic wakes and old workers already honour it, and only an explicit `resume` or cooperative `interrupt` reopens it. The predecessor (owner, epoch, how it ended) and the journal-progress marker come from the header image the claim already reads. Four optional header attributes, written by header replacements the engine already sends, make that possible. With the hook configured and returning `Continue` with no items, the claim sends exactly the requests it sends today.

---

## 1. What the claim path has today

* **Claim** (§4.3, `Execution.claim`) is a strong `TransactGetItems` of H and the run ticket T, a validation, a fresh owner UUID and `epoch + 1`, and one `TransactWriteItems` with two items: `H.put(running, owner, epoch, leaseUntil, activationTrace, ...)` guarded on revision and state (plus `owner`, `epoch` and `leaseUntil <= now - skew` for a takeover), and the move of T to the recovery ticket. A committed claim is confirmed with one more header read. The `Workflow.Activate` span (#298) is created **before** the commit, so the commit already runs beneath it. A claim that doesn't commit closes the span's scope.
* **What a claim can learn about its predecessor today:**
  * *Takeover.* The image is `running` with the dead owner's `owner`, `epoch` and an expired `leaseUntil`. Owner death is fully known.
  * *Every other ready image.* `pause` (Yield, Park, Block) clears `owner` and `leaseUntil` and keeps `epoch`. The only record of why it ended is the ticket's `readyReason` (`wake` / `handoff`, #298), which conflates a deadline handoff with a withdrawal, an interrupt-only body exit and a timed yield that saw a pending signal. The predecessor's owner and the cause are therefore **not recoverable** without new attributes.
* **Journal progress is not durable.** `RecordActivity` and the other journal writes check the header (`scheck`) and deliberately don't replace it (§4.5: "RecordActivity need not contend on H revision"; a test pins a renewal racing it). The owner-local `LiveRun.activityProgress`, which drives the `Activate/replay-only-handoff` metric, dies with the process.
* **Parked state.** `parked` + `failedPark = true` + a suspended `RunResult` with `failed: true` and no run ticket. `Wake(automatic)` (deferred completion, clock fire, child delivery) leaves it alone. `Wake(explicit)` (`resume`, cooperative `interrupt`) makes it ready with a run ticket due now. `HardInterrupt` hard-stops it. `Results.decode` requires the result's `failed` to equal `failedPark`. 1.49.0 already reads and honours all of this.

## 2. Public API

A new module `src/ActivationHook.ts`, exported from the barrel as the namespace `ActivationHook` (like `DynamoWorkflow`). The namespace keeps its `PredecessorDisposition` apart from the driver's existing top-level `Disposition` (the outcome of `drive`).

```ts
import type { Context, Effect, Layer, Option } from "effect"
import type { Table, Transaction } from "effect-dynamodb"

/** Why this activation was claimed. The same values as the #298 span attribute "workflow.reason". */
export type Reason = "run" | "wake" | "handoff" | "takeover" | "cleanup"

/** How the previous activation of this execution ended. */
export type PredecessorDisposition =
  | "ownerDeath"  // its lease expired without a handoff: crash, kill, lost authority, storage outage
  | "timedYield"  // it handed off at its slice deadline
  | "interrupt"   // it handed off because it was interrupted locally: registration withdrawal,
                  // worker shutdown, an interrupt-only body exit, or no registration at run time
  | "suspended"   // its body suspended: parked and later woken, or requeued on a pending signal
  | "parked"      // this hook parked it and someone resumed it explicitly
  | "blocked"     // the engine parked it for an oversize payload (Block) and someone resumed it

export type Predecessor = {
  readonly owner: string
  readonly epoch: number
  readonly disposition: PredecessorDisposition
  /** The journal marker when the predecessor was claimed. */
  readonly journal: number
}

export type Activation = {
  readonly workflowName: string
  readonly executionId: string
  /** Handler revision pinned on the execution. */
  readonly revision: string
  /** Owner UUID and epoch this claim will commit. */
  readonly owner: string
  readonly epoch: number
  readonly reason: Reason
  /** True while a cooperative cancellation is pending or delivering. Park isn't honoured then (§6.4). */
  readonly cancelling: boolean
  /** Monotonic journal-progress marker as of this claim (§5). */
  readonly journal: number
  readonly predecessor: Option.Option<Predecessor>
}

export type Write = Transaction.TransactWriteOp | Transaction.TransactWriteUpdateOp

export type Decision =
  | { readonly _tag: "Continue"; readonly writes?: ReadonlyArray<Write> }
  | { readonly _tag: "Park"; readonly reason?: string; readonly writes?: ReadonlyArray<Write> }
export const Continue: (options?: { readonly writes?: ReadonlyArray<Write> }) => Decision
export const Park: (options?: { readonly reason?: string; readonly writes?: ReadonlyArray<Write> }) => Decision

export type HookService = {
  readonly onActivation: (activation: Activation) => Effect.Effect<Decision, HookFailure>
}
export class Hook extends Context.Service<Hook, HookService>()(
  "@effect-dynamodb/workflow/ActivationHook",
) {}

/**
 * Builds the hook. The handler runs with the context the layer was built in. The items it
 * returns are sent by the workflow's client, and the ORM resolves each item's table from the
 * fiber's context (entity._tableTag), so every table an item may write is declared in
 * tables: their services become requirements of the layer, are captured when it is built and
 * are provided when the claim transaction is sent. The service method has R = never.
 */
export const layer: <E, R, const Tables extends ReadonlyArray<Table.Any> = readonly []>(
  onActivation: (activation: Activation) => Effect.Effect<Decision, E, R>,
  options?: { readonly tables?: Tables },
) => Layer.Layer<Hook, never, R | TableServices<Tables>>
```

`Table.Any` and `TableServices` are placeholders for whatever names the core package exposes for "any table definition" and "the services its tag requires". `HookFailure` is internal. The layer maps any typed failure or defect of the handler into it and keeps the original only as a private cause (as `WorkflowStorageError` keeps an ORM error), so nothing the application put in its error reaches a log.

**Options.** `Options` gains one field. The service itself is not a plain value in `Options`, because its items need the context their tables are bound in:

```ts
type ActivationOptions = {
  /** Upper bound on one hook call. Default 5,000 ms. Must be < activationSliceMs - handoffReserveMs. */
  readonly timeoutMs?: number
  /** How far a failed or refused hook call pushes the ticket out (§9). Default 30,000 ms. */
  readonly retryMs?: number
}
type Options = { /* existing fields */ readonly activation?: ActivationOptions }
```

`Backend.layer` becomes generic on its options. Configuring `activation` puts `ActivationHook.Hook` in the layer's requirements, so forgetting to provide it is a compile error rather than a silently disabled hook:

```ts
readonly layer: <const O extends Options>(options: O) => Layer.Layer<
  Engine | WorkflowDriver | Store | Factory, DriverError,
  DynamoClient | TableConfig | B | (O extends { readonly activation: object } ? ActivationHook.Hook : never)
>
```

Validation (`WorkflowConfigError`, `EDD-9187`, settings `activation.timeoutMs` and `activation.retryMs`): positive safe integers, and `timeoutMs < activationSliceMs - handoffReserveMs`.

The type-level requirement doesn't fire for options typed as plain `Options`. So the layer also reads the service with `Effect.serviceOption(ActivationHook.Hook)` whenever `activation` is set, and fails acquisition with `WorkflowConfigError` (`EDD-9187`, setting `activation`) when it's missing: the hook is never silently off. Without `activation`, a provided `Hook` is not read.

**Errors.** Two new `Data.TaggedError` classes in `Errors.ts`, exported but **not** added to `DriverError` (§9): `WorkflowActivationRefused` (`EDD-9193`; fields `operation`, `target`, and `problem` from a closed set) and `WorkflowActivationFailed` (`EDD-9194`; fields `operation`, `target`, and `cause` redacted to a tag). `Disposition` and `SweepStats` don't change.

**Resume.** No new API. Effect's `WorkflowEngine.resume` (`workflow.resume(executionId)`) already maps to `Wake(explicit)` (§4.6). Apart from cancellation, that is the only way out of a `failedPark` park.

Typical assembly:

```ts
const hook = ActivationHook.layer((a) =>
  Effect.gen(function* () {
    const db = yield* AppDb // the application's typed client, built with DynamoClient.make
    const stats = yield* db.entities.Stalls.get({ id: a.executionId }).pipe(Effect.option)
    const stalled = Option.match(a.predecessor, {
      onNone: () => 0,
      onSome: (p) =>
        p.disposition === "ownerDeath" || (p.disposition === "timedYield" && a.journal === p.journal)
          ? Option.match(stats, { onNone: () => 1, onSome: (s) => s.count + 1 })
          : 0,
    })
    const writes = [
      db.entities.Stalls.put({ id: a.executionId, count: stalled, epoch: a.epoch })
        .condition(/* the count read above */),
    ]
    return stalled >= 5
      ? ActivationHook.Park({ reason: "stalled", writes })
      : ActivationHook.Continue({ writes })
  }),
)
// The second argument: ActivationHook.layer(handler, { tables: [AppTable] }), the table holding Stalls.
const engine = store.layer({ routes, activation: {} }).pipe(Layer.provide(hook) /* , client + tables */)
```

## 3. Where the hook runs

The hook runs inside `Execution.claim`'s attempt, which already sits inside `conflicts` (retry on a lost condition) and the `Workflow.Claim` capacity operation:

1. Take a strong snapshot of H + T. Validate generation, kind, due, state, wire, lane and the expired lease, exactly as today, and check the registration.
2. Mint the owner UUID and `epoch + 1`. Compute the reason with the #298 rule. Open the `Workflow.Activate` span, as today.
3. **New.** Derive `Activation` from the image (§4, §5). Run `onActivation` in a child span `Workflow.ActivationHook`, with the hook's captured context plus the driver's tracer and clock, bounded by `min(timeoutMs, sliceBudget)`. The hook fiber is detached and awaited with that timeout, as `awaitDispatch` does, so an uninterruptible hook can't hold the invocation.
4. **New.** Validate the decision (§7.4). A failure, a timeout or a refusal goes to §9, and no claim is sent.
5. Resample the clock and compute `leaseUntil` and the recovery due **after** the hook, so hook time doesn't eat the new owner's lease. The takeover guard `leaseUntil <= expired` still holds, since time only moves forward. `requireBudget` runs as today; with the reserve exhausted nothing is sent (`WorkflowDeadline`, as today).
6. Commit one transaction: the engine's items **first**, then the caller's items in order (§7). `Continue` sends today's claim items plus the new header attributes. `Park` sends the park items (§6).
7. On `Continue`, confirm ownership and run the body, as today. On `Park`, skip the confirmation, publish to local result listeners and return `advanced`.

A lost condition re-runs the whole attempt: a fresh snapshot, a fresh owner, and the hook again. So the hook is **invoked at least once per committed claim, and possibly for claims that never commit**: losing races, competing drivers, crashes before the send. Only the items it returns are guaranteed to commit exactly once (§8). The guide says so, and says to keep the hook free of other side effects.

**Why before the commit, and not in `runClaimed`.** The issue asks for the hook to run "after the claim" and for its writes to go "in the claim transaction". Both can hold only if "after the claim" means after the claim *decision*: a transaction's items are fixed before it is sent. The alternative, where the hook runs under the new lease and a fenced acknowledgement transaction follows, is compared in §7.1. Running before the commit means no lease is held while the hook runs, so no heartbeat or watchdog needs to cover it. The timeout and the slice budget bound its time.

| Claim | `reason` | `predecessor` | Notes |
| --- | --- | --- | --- |
| First run (epoch 0 → 1) | `run` | none | `journal` is 0. |
| Wake after the body suspended | `wake` | `suspended` | Parked and woken by a completion, or requeued because a signal was pending at Park. |
| Handoff at the slice deadline | `handoff` (`wake` if a signal arrived meanwhile) | `timedYield` | The disposition is stored separately from `readyReason`, so a pending signal doesn't hide the timed yield. |
| Handoff after local interruption | `handoff` / `wake` | `interrupt` | |
| Takeover after owner death | `takeover` | `ownerDeath` | Owner and epoch from the expired running image. |
| Resume after this hook parked it | `wake` | `parked` | |
| Resume after Block | `wake` | `blocked` | |
| Cooperative cancellation (ready, parked or taken over) | `cleanup` (`takeover` if the lease expired) | as above | `cancelling: true`. `Park` isn't honoured (§6.4). |
| Hard-stop settlement | none | none | No hook: no body runs, no owner is claimed, and nothing may veto a hard stop. |
| A row written before this release | as #298 | see §12 | |

## 4. Predecessor and disposition

**Stored on H.** All four attributes are optional and additive, under the v1 wire:

| Attribute | Written by | Value |
| --- | --- | --- |
| `lastOwner` | Yield, Park and Block (the existing `hreplace` in `pause`), and a hook `Park` claim | The releasing owner's UUID. Cleared by every claim. |
| `lastEnd` | the same | The disposition (`timedYield`, `interrupt`, `suspended`, `blocked` or `parked`). Cleared by every claim. |
| `journal` | every header replacement under the owner's fence, except the claim (§5) | The journal marker. |
| `claimJournal` | every claim | The marker at that claim. |

The epoch isn't stored again. A release keeps `epoch` on H, and only a claim or a `HardInterrupt` (which ends terminal) moves it.

**Every ending mapped.** Each way an activation stops, taken from `Supervisor.runClaimed` and `stop`:

| How the activation stopped | Durable write | Next claim sees |
| --- | --- | --- |
| Body completed or faulted | Finish (terminal) | no next claim |
| Body suspended and parked | Park (`pause` with a result) | `suspended` |
| Body suspended and requeued (pending signal or cancel) | Park, ending ready | `suspended` |
| `stop` handoff, reason `deadline` | Yield | `timedYield` |
| `stop` handoff, reason `withdrawal` | Yield | `interrupt` |
| Interrupt-only body exit | Yield | `interrupt` |
| No registration in `runClaimed` | Yield | `interrupt` |
| Oversize payload | Block | `blocked` (once resumed) |
| Hook `Park` | park claim (§6) | `parked` (once resumed) |
| `revoked`, a `problem` error, a crash or a kill | none | `ownerDeath` (the running image with an expired lease) |
| `HardInterrupt` | hardStop, then settled terminal | no next claim |
| Hook failure or refusal | the ticket is deferred and H is unchanged (§9) | the **previous** predecessor again, since no claim committed |

**Derivation at a claim:**

* H is `running` (an expired takeover): `{ owner: h.owner, epoch: h.epoch, disposition: "ownerDeath", journal: h.claimJournal ?? 0 }`.
* H is `ready` with `lastEnd` and `lastOwner`: `{ owner: h.lastOwner, epoch: h.epoch, disposition: h.lastEnd, journal: h.claimJournal ?? 0 }`.
* Otherwise there is none: epoch 0, or a row whose release a 1.49.0 worker wrote (§12).

The claim clears `lastOwner` and `lastEnd`. A stale ending can therefore never be attributed to a later activation, even after an old worker's release that doesn't write them.

The fields are written whether or not a hook is configured, so a store that turns the hook on later reports predecessors from its first hooked claim. The cost is about 80 bytes on the header item and no request (§13).

`ownerDeath` means precisely "the lease expired without a durable handoff". The durable view can't tell apart a crash, a SIGKILL, a worker that lost authority (a wall-clock jump, a revocation) and a storage outage that stopped renewals, so it covers all of them.

## 5. Journal-progress marker

**What counts.** An entry of the execution's journal committed by one of its own activations under the source fence: an activity exit (`RecordActivity`, not a cache hit), a signal receipt, a clock entry, a child admission or link, a deferred exit the body completed itself, and a queue offer made by the body. Replay hits don't count. External inputs (a callback's deferred exit, a clock firing, a child's result) don't count either, because they aren't progress of the body until it records something after them. This is the notion behind the `Activate/replay-only-handoff` metric, widened from activities to every journal row the owner writes.

**Options.**

| Option | Extra requests | Items and bytes | Accuracy | Direction of error |
| --- | --- | --- | --- | --- |
| **A. Watermark on H** (recommended). The live run counts its committed journal writes. Every header replacement it already makes under its fence (Renew every `renewMs`, Yield, Park, Block, Finish, EnterCooperativeCleanup, a body signal to its own execution) writes `journal = claimJournal + count`. | none | ~10 bytes on H | Exact for a quiet ending. Two cases undercount. On owner death it's the value at the last renewal, so up to `renewMs` (10 s) of progress is missing. A journal write still in flight when the releasing owner reads its count, or one whose reply was lost and later reconciled, can also be missed. | **False "no progress" after owner death.** An execution whose every activation dies before its first renewal shows no progress, though each one committed entries. |
| B. Epoch stamp row. Each journal transaction also puts a tiny `Wf1Progress` row `{ epoch }` unconditionally, and the claim snapshot reads it in its existing `TransactGetItems`. | none | +1 write item per journal transaction (about +1 WCU, doubled for a transaction), +1 read item per claim, and a new entity the collector must delete | Adds an exact "did the dead predecessor commit anything" bit. Not a count, because concurrent activity commits land out of order. | none for that bit |
| C. Counter row with a conditional `ADD` or a compare-and-set | +1 consistent read per journal transaction (the ORM plans an update with a read), or compare-and-set conflicts between parallel activities | +1 item | exact count | none, but contention |
| D. Counter on H incremented by each journal write | +1 planner read per write | none | exact | none, but it breaks §4.5's no-contention rule and the pinned renew-versus-record test |
| E. Takeover-only query. Stamp `writerEpoch` on new journal rows; on takeover, query each journal entity of X filtered on the dead epoch | 1 to 5 queries per takeover, reading up to the whole journal | none on the normal path | exact bit on death | none; the cost is proportional to the history on every takeover |

**Recommendation: A.** The issue's own policy doesn't need progress for owner death: "the owner dies repeatedly" counts as no progress by itself. Progress is the test only for timed yields, where A is exact. The guide documents the lag on death. B is the owner's call if exactness on death is wanted. Its cost can be limited to stores that configure the hook.

**Monotonic.** Only the owner writes `journal`, always as `claimJournal + count` with `count` non-decreasing. Every other header replacement (callbacks, pins, wakes) spreads the image it read and is serialized with the owner by the revision guard, so it carries the value forward. `checkedInt` refuses overflow (`EDD-9191`). The one exception is a 1.49.0 worker: when it replaces H it drops the field, and the marker restarts at 0 (§12).

**Exposed as** `Activation.journal` (the marker now) and `Predecessor.journal` (the marker at the predecessor's claim). Progress since the predecessor started is `activation.journal - predecessor.journal`. It is a marker, not a row count.

## 6. Decisions

### 6.1 Continue

The claim transaction is today's two items (H put to `running`, T moved to recovery), followed by the caller's items. The H put also writes `claimJournal` and clears `lastOwner` and `lastEnd`.

### 6.2 Park

Instead of the claim, the same guarded H put goes **directly** to the park state, and the run ticket is deleted:

* `H.put` carries the claim's guards: revision and state, plus the expired-lease guard on a takeover. It writes `state: "parked"`, `failedPark: true` and `epoch + 1`, with no owner or lease. It sets `pending: "none"` and clears `pendingTrace`. It sets `activationTrace` to this activation's span, `lastOwner` to the minted owner, `lastEnd: "parked"`, and `claimJournal = journal`. `cancel` and `pins` are preserved; `cancel` is `none` here, by §6.4.
* `RunResult.create` writes a v1 suspended result, encoded with the pinned registration's result codec: `Workflow.Suspended({ failed: true, cause: Cause.die({ _tag: "ActivationParked", reason }) })`. That is Block's shape with a different defect value. As an internal write, it bypasses the payload limit, as Block's does. The result guard expects no prior result (the §4.3 invariant).
* `T` is deleted under its generation, its kind and `due <= now` (`tdelete`).

That makes three engine items. A lost reply is reconciled, as the claim's is, by its own predicate on a fresh H read: `state: "parked"`, the new epoch, and `lastOwner` equal to the minted owner. The epoch moves so the parking activation has an identity of its own and any delayed write of a dead predecessor is fenced; such a write also fails on `state`. No owner is held: the body never starts and the payload is never loaded. `reason` is optional text of at most 1,024 UTF-8 bytes. Pollers and joiners read it, so the guide says not to put personal data in it.

### 6.3 How later claims honour a park

A parked execution has no run ticket, so nothing can claim it: not a sweep, a stream record, a redelivered or stale hint (its generation is gone), or a takeover (there's no lease). Every route that would make it claimable again goes through `Wake` (§4.6):

| Event while hook-parked | Result |
| --- | --- |
| Deferred completion, callback, or a queue handler's completion | `D` is committed. `Wake(automatic)` ignores `failedPark`, so it stays parked. The exit is replayed after a resume. |
| Clock deadline | `FireClock` marks `C` fired and creates `D`; it stays parked. |
| Child result delivered (`in` job) | Automatic wake; it stays parked. |
| Explicit `resume` | It becomes ready, the result is deleted, and a run ticket is due now. The next claim runs the hook again with `predecessor.disposition = "parked"`, and the hook may park again. |
| Cooperative `interrupt` (from a caller, or from a terminal parent's `cancelChildren`) | It becomes ready with `cancel = cooperative`. The cleanup claim doesn't honour `Park` (§6.4), so **the body runs again**: it replays, and fresh activities run until it reaches a suspension point, where the interrupt is delivered and compensation runs. Against the issue's "park before running more work", only `interruptUnsafe` ends a parked execution without running any body. |
| `interruptUnsafe` | hardStop, settled without the hook. |
| Poll, execute, join | `Some(Suspended{ failed: true, cause })`. A parent joining it gets the suspension without `failed` (§4.2) and waits as any parent of a parked child does. |
| Sweeps and retention | Nothing to visit. A parked execution is never terminal, so finite retention never forgets it, and it keeps its pins on its own children. |
| Queue items it offered before parking | Processed normally by queue workers; their deferred completions are kept. |

`failedPark` already behaves this way in 1.49.0, so a 1.49.0 worker in the fleet also honours a hook park.

### 6.4 Park during cancellation

When the image has `cancel != "none"`, the hook still runs (with `cancelling: true`, so it can account). `Park` is then treated as `Continue` with its items, and the `Activate/park-overridden` counter is incremented. Otherwise cooperative cancellation could never be delivered to a hook-parked execution. `pause`'s own rule ("replay immediately if cancel is cooperative or delivering") would also send an execution that was parked and then requeued round a hot loop.

On a taken-over image with `pending: "explicit"`, the engine doesn't refuse a park: the claim consumes `pending` today too, and the hook decides.

## 7. Atomicity

### 7.1 Options

| | **A. Items in the claim transaction** (recommended) | B. Fenced acknowledgement after the claim |
| --- | --- | --- |
| When the hook runs | Before the claim commits, on the proposed owner and epoch | After the claim, under the new lease, before the body |
| Application writes | Join the claim (or park) transaction | A second transaction: the caller's items, `scheck` or `hreplace` on owner and epoch, clearing the unacknowledged predecessor, and the park items |
| Extra requests | **None**, beyond what the caller's own items need (an ORM planner read for a versioned or planned item) | +1 `TransactWriteItems`, and +1 planner read since H is versioned, whenever there is anything to acknowledge, park or write |
| Crash between claim and acknowledgement | Impossible: they are one commit | Possible. It needs a durable unacknowledged list on H. A crash loop, the target scenario, grows that list, so it must be bounded (for example the oldest entry plus counts by disposition), and a single `predecessor` field no longer describes it. |
| Supervision of the hook | None needed, since no lease is held. Bounded by the timeout and the slice budget | Must run inside `runClaimed`'s supervised region (heartbeat, watchdog), before `load` |
| Hook invoked for claims that don't commit | Yes | No |
| Park | One transaction; no lease is ever taken | A claim, then a park: two owner transitions |

A gives the atomicity of the issue's first alternative for free. It also makes item 4 (a durable predecessor until acknowledged) follow from the existing image: there is no separate acknowledgement to lose. B's one advantage is a hook that runs knowing it owns the execution, and accounting doesn't need that. **Recommendation: A only.** A public fence for writes made later, for example by the body, is out of scope.

### 7.2 Request and item budget

* The engine's items come first: 2 for `Continue` and 3 for `Park`. The caller's items follow in order, after the ORM's expansion (unique sentinels, retained snapshots, `ConditionCheck`s added for planned updates). DynamoDB enforces the 100-action, 4 MB and 400 KB limits. As everywhere in this library, nothing is pre-checked. A rejection comes back as the ORM's diagnosis (`TooManyItems`, item or transaction size, `RepeatedItem`) and is handled as a hook failure (§9). The guide gives 97 caller items, after expansion, as the practical ceiling.
* All items go through one `Transaction.transactWrite` sent by the workflow's `DynamoClient`. Caller items may target the application's own tables, provided they are **in the same account and region**; a DynamoDB transaction can't span either. Their table services are the ones declared in `ActivationHook.layer(…, { tables })`, captured when the layer is built and merged under the workflow's own context, so the workflow's client and table tag win. An item on an undeclared table is refused (§7.4).
* The engine's own guards are unchanged. Caller items add only their own conditions, plus whatever the ORM plans for them: a planner read for a versioned put or a planned update, or a read-first guarded put. Those reads run inside the claim attempt and pass through `commit`'s `requireBudget` gate, like the engine's own planner read.

### 7.3 Attributing a cancelled claim

Today `isConflict` classifies a `ConditionalCheckFailed`, `ItemAlreadyExists`, `OptimisticLockError`, `ConcurrentModification` or a cancellation whose reasons are all `None` / `ConditionalCheckFailed` / `TransactionConflict` as a conflict, and `conflicts` retries six times before raising a retryable `WorkflowStorageError`. With caller items in the transaction, that would blame the claim for the caller's losses and spin on a condition that never holds. What the public `Transaction.transactWrite` reports decides the attribution:

* **`TransactionCancelled`.** Its `reasons` are DynamoDB's raw cancellation reasons, one per **expanded** item, in send order (`transactWriteCore` builds them from `CancellationReasons` after `judgeCancellation` found plain conditions). Each engine op expands to exactly one item, because no workflow entity has a unique constraint or retained versions, so positions `0..k-1` are the engine's (k is 2 or 3). A `ConditionalCheckFailed` or `TransactionConflict` there is a **claim conflict**, handled exactly as today. A failure only at positions `>= k` is a **caller loss**.
* **`OptimisticLockError` or `ConcurrentModification`.** `transactWrite` raises these after its own re-plans (`GUARDED_TRANSACTION_ATTEMPTS`) for a guarded item that kept losing, and they carry no position. The engine's H put is versioned, so either side may have lost. Both re-run the attempt, and the next attempt's snapshot settles it: if H's revision is the one the failed attempt read, the caller lost; otherwise the claim did.
* **Only the caller's items can raise** `UniqueConstraintViolation`, `ItemNotFound` or `ConditionalCheckFailed` (a planned update or patch), `RefNotFound`, `TransactionOverflow`, a `ValidationError` whose `entityType` isn't a `Wf1` entity, or a `TooManyItems` / size / `RepeatedItem` diagnosis on a transaction carrying caller items. Each is a **hook failure** (§9). The engine's own payload-size refusal keeps its `isSizeRefusal` path.
* **Transport and service errors** (`DynamoError`, throttling, `InternalServerError`) stay storage errors, with today's retry and reconciliation.

A caller loss re-runs the attempt within the same `conflicts` budget, so the hook rereads its own state. Once the budget is spent, it's a hook failure (§9), **not** a storage error, so a condition that can never hold defers the ticket instead of spinning. A unit test pins every branch, including positions after ORM expansion of a caller entity with a unique constraint (§14).

### 7.4 What a decision may not contain (`EDD-9193`)

The following are refused before anything is sent, as `WorkflowActivationRefused` with a `problem`:

* a value that isn't a `Decision`;
* a `writes` entry that isn't a transaction descriptor;
* an item on an entity whose table isn't among the hook's declared `tables` (its table service wouldn't be in the transaction's context);
* an item on **any entity of the workflow store**, matched by identity against `store.table.entities`. The hook must not write H, T, the result or a queue row, and a write to this execution's own keys would be a repeated item anyway;
* a park `reason` that isn't a string of at most 1,024 UTF-8 bytes.

These checks enforce the library's own invariants, not DynamoDB limits, so running them first doesn't break the "diagnose, don't pre-check" rule. A refusal is handled as in §9.

## 8. Exactly-once predecessor reporting

**Claim.** Each displaced activation is acknowledged in exactly one committed claim (or park), and the caller's items in that claim commit exactly once with it. The hook may be *invoked* for it more than once.

**Why.** The predecessor is a function of the H image: the expired running owner, or `lastOwner`, `lastEnd` and `epoch`. It stays readable until a claim replaces H. Every claim is conditioned on the revision it read, so at most one claim commits from a given image, and the next image describes the activation that claim created. A hooked claim carries the caller's items in that same transaction.

| Crash or race | What commits | What the next claim reports |
| --- | --- | --- |
| A dies; B's driver crashes while the hook runs, or before the send | nothing | A again (the image is unchanged) |
| B commits, then dies before the body (the acceptance's "crashes before acknowledging") | B's claim and B's items, which accounted for A | B (`ownerDeath`). A is never reported again. |
| B's claim reply is lost | The existing `reconciled` check (owner and recovery generation) settles it. If it committed, B runs and A is accounted once. If not, B fails the drive and a later attempt re-derives A. A delayed commit of B and a retry B′ share one revision guard, so at most one of them commits. | as left by the winner |
| B and C race on the same image | at most one of them | the winner's successor |
| B's hook fails or is refused | only the deferral (§9); H is unchanged | A again |

**Limits.** A worker without the hook (a mixed configuration, or a 1.49.0 worker) consumes the image without reporting it (§12). If the hook writes anything outside its returned items, the engine gives those writes no atomicity.

## 9. Hook failure, timeout and deadlines

A hook that fails, dies, times out or is refused (`EDD-9193`) **doesn't claim**. Neither does one whose items DynamoDB refuses, or whose conditions keep losing past the `conflicts` budget. Instead the engine commits one small deferral transaction:

* `hcheck(H)` on the revision and state as read;
* `tmove(T)` to a fresh generation due at `now + retryMs`, keeping its kind, `readyReason` and `signalTrace`.

`drive` returns `yielded`, because the ticket has durably handed off. The adapters already apply that rule to a handed-off claim. The failure is reported through the `Activate/hook-failed` or `Activate/hook-refused` counter, an error status on the `Workflow.ActivationHook` span carrying the tagged error, and a structured warning with the target digest and the `EDD` code.

Why not the alternatives:

* **Leave the ticket due.** Every sweep pass and the stream shard would re-run a broken hook immediately: a hot loop.
* **Let the lease lapse, or yield.** The next hook call would then see the failure as `ownerDeath` or `timedYield`, exactly the false signal the hook exists to act on.
* **Fail open (run the body) or fail closed (park).** Both decide the application's policy for it.

A deferral delays more than the hook. `Wake` on a ready row keeps its ticket, so a resume, an interrupt or a completion that arrives during the delay waits up to `retryMs`. A hook that keeps failing also blocks cleanup claims, so cooperative cancellation can't be delivered until it's fixed; `interruptUnsafe` still works, because settlement doesn't run the hook.

If the deferral transaction itself loses (H or T changed), there is nothing to defer, and the new state is driven normally. If it fails with a storage error, `drive` fails as today and the ticket stays as it was.

* **Timeout.** The bound is `min(timeoutMs, sliceBudget)`, where `sliceBudget` is today's `available - handoffReserveMs`. The hook therefore always leaves the reserve for the claim or deferral commit.
* **Handoff reserve and deadlines.** `requireBudget` runs after the hook and before the send. If the reserve is exhausted, nothing is sent and `WorkflowDeadline` is returned, which is the current behaviour for a claim. The lease is computed after the hook (§3, step 5).
* **Health.** A hook that overruns its timeout is detached and interrupted. Nothing was claimed, so it holds no authority, and it doesn't mark the supervisor unhealthy. That keeps it clear of #301.
* **Errors stay out of `DriverError`.** Adding union members would be a visible type change for exhaustive matches, and a deferred ticket is a handled outcome. This is an owner decision (§17, D12).

## 10. Tracing, metrics and capacity

* `Workflow.ActivationHook` is a child of `Workflow.Activate`. Its attributes are `workflow.hook.decision` (`continue`, `park`, `failed`, `refused` or `overridden`), `workflow.hook.items` (the item count) and `workflow.journal.progressed` (a boolean, when there is a predecessor).
* `Workflow.Activate` gains `workflow.predecessor.disposition`. The existing `previous` link already points at the predecessor's span (its `activationTrace`), and gains the attribute `workflow.disposition`. A park claim stores its span as `activationTrace`, so the activation after a resume links back to the parking activation.
* Counters, with bounded labels and no identifiers: `Activate/hook-continue`, `hook-park`, `hook-failed`, `hook-refused`, `park-overridden`, `hook-deferred`, and `Activate/predecessor-<disposition>`. A histogram `ActivationHook` records the call duration.
* Capacity: the hook's own requests run under a nested `Workflow.ActivationHook` operation inside `Workflow.Claim`. The caller's items are part of the claim transaction and are charged to `Workflow.Claim`. The deferral is `Workflow.ActivationDefer`, which must be added to the capacity coverage test.

## 11. Lambda adapters and the driver

There is no API change. The hook runs inside `drive`, within the invocation's `remainingMillis` and reserve. A park claim returns `advanced` and a deferral returns `yielded`, so `Lambda.sqs` and `Lambda.streams` acknowledge both. The streams adapter sees a deferral as a `MODIFY` with a future due, which it already filters, and a park as a `REMOVE`, which it already skips. `SweepStats` counts them under `advanced` and `yielded`. Queue consumers' claims are a separate protocol and don't run the hook.

## 12. Compatibility with 1.49.0

* **Rows.** Every new attribute is optional, and the v1 wire, keys, index and conditions are unchanged. A 1.49.0 header has none of `lastOwner`, `lastEnd`, `journal` or `claimJournal`. A ready row then reports **no** predecessor, because the engine doesn't invent one. An expired running row reports `ownerDeath` with `journal` 0. A parked 1.49.0 row that is resumed later reports none. There is no backfill.
* **1.49.0 readers** ignore the new fields (struct decode), read a hook park as an ordinary failed suspension, and never claim it, since it has no ticket.
* **1.49.0 writers** that replace H write their own schema and drop the new fields, as #298 documents for its trace fields. During a rolling deploy, a release written by an old worker loses its disposition, and the marker restarts at 0. 1.49.0 workers also run bodies without consulting the hook. The guide's rule: finish deploying this release to every worker, then set `activation`.
* **Mixed configuration within this release.** A worker without `activation` claims and runs normally and consumes the predecessor silently, so every worker serving the routes must configure the hook. A runtime check is possible: stamp `hooked: true` on H at the first hooked claim and refuse unhooked claims of such rows. It would strand executions when a hook is removed on purpose, so it's left out (§17, D15).

## 13. Request cost

| Path | Requests compared with today |
| --- | --- |
| No `activation` configured | Same request count. The header grows by about 80 bytes, since claims and releases now write `claimJournal`, `lastOwner`, `lastEnd` and `journal` (D17). |
| Hook returns `Continue` with no items | Identical, apart from the hook's own reads. |
| Hook returns `Continue` with items | Same request count. The claim transaction carries more items, and the ORM may plan reads for the caller's items. |
| Hook returns `Park` | One request fewer than a claim (no confirmation after the commit), and no replay or payload load. |
| Hook fails or is refused | The snapshot plus one deferral `TransactWriteItems`, instead of a claim. |
| Renew, Yield, Park, Block, Finish | Identical requests; the marker rides on the existing header replacement. |
| Journal writes | Identical; the count is kept locally. |

The recording-table baselines (`SweepBudget.test.ts` and the #298 request-count tests) must keep their request counts, with or without a hook that returns `Continue` with no items. Request bodies change: because of D17, the planner snapshot fixtures for claim, Renew, Yield, Park, Block and Finish gain the new attributes even without a hook.

## 14. Test plan

Every test below is first shown failing on the base branch, before the implementation, either through a missing export or through an assertion on the behaviour.

**Unit tests** use in-memory tables, TestClock and failure injection, in a new `test/ActivationHook.test.ts` unless noted.

| Acceptance | Unit scenarios |
| --- | --- |
| **1. After owner death, the predecessor is reported exactly once, including when the new owner crashes before acknowledging** | A claims, its activation is dropped without a handoff, and its lease expires. B's hook sees `{ owner: A, epoch: 1, disposition: "ownerDeath" }` and returns an accounting put conditioned on absence, keyed by the predecessor's epoch. (a) Stop B's claim transaction before the send (the existing "drop before send" injection): the next claim reports A again, and there is exactly one accounting row for A. (b) Apply B's claim, then lose its reply: reconciled, one row. (c) Commit B, then abandon B before the body (a fault after the claim commit): C's hook sees B only, and rows A and B exist exactly once each. (d) Two drivers race on the same image: one row. (e) A caller condition loses once: the hook runs again with fresh state. A condition that keeps losing: deferral, no claim, `EDD-9194`. |
| **2. A timed yield with no journal progress is reported as such, and progress resets it** | A body replays only cached activities until the slice deadline (the `ReplayCeiling` helper). The next hook sees `timedYield` with `activation.journal === predecessor.journal`, and a sample accounting hook increments a stall counter. An activation then records a new activity before its deadline: the next hook sees `journal > predecessor.journal`, and the counter resets to 0 through the hook's items. Also covered: the marker across a renewal; the `interrupt` (withdrawal, interrupt-only exit), `suspended` (park then wake, requeue on a pending signal) and `blocked` dispositions; a timed yield with a pending signal is still `timedYield`; on owner death the marker equals its value at the last renewal. |
| **3. `park` stops the body from running and is honoured on every later claim** | The hook returns `Park`. The handler is invoked 0 times and the Invocation is never read. H is parked, with `failedPark`, epoch + 1 and `lastEnd: parked`. The result is suspended with the `ActivationParked` cause, T is deleted, and a poll returns the suspension. The caller's items commit atomically: a failing caller condition means no park and no write. Then a deferred completion, a clock fire, a child result delivery, a redelivered stale hint and a full sweep each leave it parked, without invoking the body or the hook. An explicit resume invokes the hook with `predecessor.disposition = "parked"`. `Park` again: still no body. Resume and `Continue`: the body runs. A cooperative interrupt of a parked execution leads to a cleanup claim, `Park` is overridden (counter), and compensation runs. `interruptUnsafe` settles without a hook call. Park from an expired takeover image. A reader with the 1.49.0 schema decodes the parked result. |
| **4. The hook runs on replay** | Start, suspend on a deferred, complete it, wake. The hook is invoked twice (`run`, then `wake`), and the activity before the suspension executes once (cached on replay). Handoff and takeover replays also invoke the hook. Hard-stop settlement doesn't. |

Supporting unit tests:

* **Request planner snapshots** (`Transitions.test.ts`). Exact items and guards for continue, park and deferral. Engine items first, with cancellation reasons mapped by position after ORM expansion (a caller entity with a unique constraint). No update of a physical key. The new attributes on Yield, Park, Block, Renew and Finish.
* **Refusals** (`EDD-9193`): a decision of the wrong shape, an item on a store entity, an item on an undeclared table, a reason that is too long.
* **Attribution** (§7.3): an engine-position cancellation counts as a claim conflict, a caller-position one as a caller loss; `OptimisticLockError` on a caller's versioned item with H unchanged counts as a caller loss, and the same error after a concurrent H change as a claim conflict; `UniqueConstraintViolation` and `ItemNotFound` from caller items go to a deferral; a throttling error stays a storage error.
* **Hook presence**: `activation` set with no `Hook` provided, under options typed as plain `Options`, fails acquisition with `EDD-9187`.
* **Failures** (`EDD-9194`): a typed failure, a defect, a timeout with an uninterruptible hook (the invocation isn't held), an item that is too large, too many items. Each defers by `retryMs`, `drive` returns `yielded`, and the supervisor stays healthy.
* **Budgets.** A hook that consumes the slice leads to `WorkflowDeadline` with nothing sent. The lease is computed after the hook.
* **Request counts** (`SweepBudget.test.ts` and the #298 counts): identical without a hook and with a hook that returns `Continue` with no items.
* **Tracing** (`Tracing.test.ts`): the hook span and its attributes, the `previous` link's disposition, and a park's `activationTrace` linked after a resume.
* **Capacity coverage**: `Workflow.ActivationHook` and `Workflow.ActivationDefer`.
* **Compatibility**: 1.49.0 header fixtures (ready, running with an expired lease, parked) follow the predecessor rules of §12. A replacement with the 1.49.0 schema drops the fields.
* **Configuration and types**: `timeoutMs` and `retryMs` validation (`EDD-9187`). A `*.types.test.ts` showing that `layer({ activation })` requires `ActivationHook.Hook` and `layer({})` doesn't.
* **Lambda** (`Lambda.test.ts`): a deferral and a park are acknowledged, and the deferred ticket's `MODIFY` record is filtered as future.

**Connected tests** run against DynamoDB Local on :8295, in separate worker processes through `test/helpers/worker.ts`. The worker gains a `hook` command (account, park or fail). Its items write an accounting entity on a second table in the same DynamoDB Local, through the application's own `DynamoClient.make`. The existing `claim` barrier (before or after) still matches the claim transaction, since its Execution put is still `running`. The park transaction needs a new `parkClaim` barrier.

| Acceptance | Connected scenario |
| --- | --- |
| 1 | Process A runs a `hold` job and is SIGKILLed. Process B claims with the account hook, pauses at the **before-claim** barrier (hook done, nothing sent) and is SIGKILLed. Process C takes over, and its hook sees A; there is one accounting row for A. C pauses at the **after-claim** barrier and is SIGKILLed. Process D sees C only. Rows A and C exist exactly once, read back through real ORM reads. |
| 2 | With a controlled worker clock and a short slice, a replay-only job yields. The header carries `lastEnd: timedYield` and an unchanged `journal`, and the next hook reports no progress. An `apply` step committed before the next yield advances the marker, and the stall row resets. |
| 3 | The park hook parks a job, and the caller's row commits in the same real transaction. A second process drives the stale hint, runs a scheduled sweep and completes the job's deferred: no handler event, and the job stays parked. A third process resumes it, and the hook is consulted again. Also the cooperative-interrupt and hard-interrupt variants. |
| 4 | Kill after RecordActivity (the existing barrier). The takeover replay invokes the hook with `takeover`, and the external sink sees the activity once. |

The connected suite also covers the deferral against the real index (with a small `retryMs`, the ticket reappears on the GSI after the delay) and an application table in the same transaction under `escapeKeys: true`.

## 15. Diagnostic codes

These are allocated in `DESIGN.md` § Diagnostic Code Registry on this branch:

* **`EDD-9193`**: workflow activation hook decision. The hook returned something the engine refuses to send: not a decision, an item that isn't a transaction descriptor, an item on a table the hook didn't declare, an item on a workflow store entity, or a park reason that isn't a string of at most 1,024 UTF-8 bytes. Nothing is claimed, and the ticket is deferred by `activation.retryMs`.
* **`EDD-9194`**: workflow activation hook failure. The hook failed, died or timed out, DynamoDB refused its items, or their conditions kept failing. Nothing is claimed, and the ticket is deferred by `activation.retryMs`.

The configuration settings reuse `EDD-9187`. A reason that is too long is `EDD-9193`, not `EDD-9191`, because it's a misuse of the hook, not a protocol domain.

## 16. Named limits

* The hook is invoked at least once per committed claim, and may run for claims that never commit. Only its returned items commit exactly once.
* The marker lags by up to `renewMs` on owner death (§5). Progress means confirmed progress.
* Caller items must be in the workflow table's account and region. They share DynamoDB's transaction limits with the engine's 2 or 3 items.
* A worker without the hook, or a 1.49.0 worker, consumes predecessors silently and drops the new attributes.
* An explicit `resume` of a **ready** execution is a no-op today, so a resume racing a claim that parks is lost. Resume after the park commits.
* A hook-parked execution is retained until it is resumed or hard-interrupted.
* A cooperative interrupt of a hook-parked execution runs the body until its next suspension point (§6.3). Only `interruptUnsafe` stops it without running anything.
* A deferral delays signals that arrive meanwhile by up to `retryMs`, and a persistently failing hook blocks cooperative cancellation (§9).
* Caller items may only write tables declared in `ActivationHook.layer(…, { tables })`.

## 17. Scoping decisions for the owner

Each item is marked in, out or changed against the issue's proposal, with a recommendation.

| # | Question | Options | Recommendation | Why |
| --- | --- | --- | --- | --- |
| D1 | When the hook runs | (a) inside the claim attempt, before the commit; (b) after the claim, under the lease | **(a)**. **Changed** from the issue's literal "after the claim". | Only (a) can put caller writes in the claim transaction (item 3) without an extra request or an acknowledgement window. |
| D2 | Atomicity mechanisms | items in the claim transaction; a fenced write after the claim; both | **The claim transaction only.** The fenced write is **out**. | The fenced write costs 1 to 2 extra requests per activation and needs a bounded unacknowledged list. Nothing in the use case needs it. |
| D3 | Durable predecessor until acknowledged (item 4) | a stored unacknowledged list; derive it from the header image, with the committed claim as the acknowledgement | **Derive it.** **Changed.** | Exactly-once acknowledgement by construction, and no list that grows without bound in a crash loop. |
| D4 | Predecessor shape | a single `Option<Predecessor>`; a list | **Single**, as in the issue | Under D3, at most one displaced activation is ever unacknowledged. |
| D5 | Dispositions | the issue's three; add `suspended`, `parked` and `blocked` | **Add the three.** **In**, beyond the issue. | Every activation ending needs a value (§4), and "resumed after my park" matters to a park policy. `ownerDeath` is defined as a lease that expired without a handoff. |
| D6 | Journal marker | A (watermark), B (epoch stamp), C to E (§5) | **A**, with B optional | Zero cost, and exact where the issue needs progress (timed yields). B buys exactness on death for one more item per journal write. |
| D7 | What counts as progress | activities only; every journal row the owner writes | **Every journal row the owner writes** (activities, receipts, clocks, child links, its own deferreds, queue offers) | A body that only signals or starts children is making progress too. |
| D8 | Parked representation | reuse `parked` + `failedPark` (Block's shape); a new state | **Reuse** | A new state literal fails 1.49.0's decoder, and every transition would need a case for it. Old workers, automatic wakes and explicit resume already honour the existing state. |
| D9 | Resume API | Effect's `resume`; a new `WorkflowDriver.resume(key)` by name | **Effect's `resume`.** A management call by name is **out**. | It already maps to the explicit wake. Add a call by name later if operators need one without the workflow definition. |
| D10 | Park while cancelling | override it to continue; don't call the hook on cleanup claims; let it park | **Call the hook, override `Park`** | Accounting still happens, and cancellation stays deliverable. |
| D11 | Hook failure or timeout | defer the ticket by `retryMs`; fail open; fail closed; leave the ticket due | **Defer** | No hot loop, no false `ownerDeath` or `timedYield`, and no policy decided by the engine. |
| D12 | Surfacing failures | metric, span and log, with `drive` returning `yielded`; or add the two errors to `DriverError` and count them in `SweepStats.errors` | **Metric, span and log** | No public type change, and a deferred ticket is a handled outcome. |
| D13 | Where the hook is configured | a plain value in `Options`; a `Context.Service` plus timing in `Options.activation`, with `Backend.layer` requiring the service when configured | **Service plus timing.** **Changed.** | The items need their tables' services (declared through `tables`), so the hook must be built in a layer. The typed requirement, plus an `EDD-9187` refusal at acquisition, prevents a silently missing hook. |
| D14 | Hard-stop settlement | no hook; a hook without a veto | **No hook** | No body runs, and nothing should veto a hard stop. |
| D15 | Enforcing the hook across the fleet | document it; stamp `hooked` on H and refuse unhooked claims | **Document it** | Enforcement would strand executions when a hook is removed on purpose. |
| D16 | Legacy rows without the new fields | no predecessor; `disposition: "unknown"` | **No predecessor** (owner death is still reported) | The engine shouldn't fabricate a predecessor, or add a union member that exists only for a migration window. |
| D17 | Writing the new header fields without a hook | always; only with `activation` | **Always** | About 80 bytes and no requests, and predecessors are accurate from the first hooked claim. |
| D18 | A stall counter kept by the engine | add `stalls` on H; leave accounting to the application | **Out** | Policies differ: does `suspended` count, do deaths? The hook's items already make the application's accounting atomic. |
| D19 | Park from a takeover image | allow; refuse | **Allow** | That is the "owner dies repeatedly" case. |
| D20 | Queue consumer claims | run the hook there too; workflow claims only | **Workflow claims only** | Queue items aren't executions, and they have their own attempts and dead letters. |
| D21 | Cooperative interrupt of a hook-parked execution | run the body until the next suspension point, as for any parked execution; settle it without running the body | **As for any parked execution** | Cancellation semantics stay uniform. An application that must run nothing uses `interruptUnsafe`. Making cooperative cancel skip the body would need a new cancellation path. |
