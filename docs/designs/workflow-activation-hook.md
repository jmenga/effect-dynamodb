# Workflow activation hook (#302)

**Status.** Implemented on `feat/302-activation-hook`, rebased on `main` at `@effect-dynamodb/workflow` 1.50.1 (with #303); not merged or released: `src/ActivationHook.ts`, `src/internal/HookInternals.ts`, `src/internal/ActivationErrors.ts` and the claim in `src/internal/Execution.ts`, tested by `test/ActivationHook.test.ts`, `test/ActivationState.test.ts`, `test/ActivationHook.types.test.ts`, `test/connected.activation-hook.test.ts`, `test/connected.activation-processes.test.ts` (the cross-process scenarios of §14, through `test/helpers/worker.ts` and `test/helpers/HookApp.ts`), `test/connected.lineage.test.ts` and `test/GuideActivation.test.ts` (the guide's hook), and documented in the workflow guide's "Activation hook" section (`examples/guide-workflow.ts`). Where the implementation departs from the text below, the text has been changed to match and the change is marked **Implementation note**. The design was written when the base was `feat/298-workflow-tracing` (#299, unreleased `@effect-dynamodb/workflow` 1.50.0). Section numbers like §4 point to `docs/designs/workflow-engine.md`. Every behaviour below is stated against the code on that branch: `src/internal/Execution.ts` (`claim`, `renew`, `pause`, `enterCleanup`, `finish`, `signal`, `wake`), `Storage.ts` (`commit`, `hreplace`, `scheck`, `tmove`), `Supervisor.ts` (`activate`, `runClaimed`, `stop`), `Driver.ts`, `Engine.ts`, `Tracing.ts` and `Definitions.ts`.

**Decision.** Add an optional activation hook, `ActivationHook.Hook`, a `Context.Service`. The driver calls it **inside the claim attempt**, after the claim snapshot has been validated and the new owner and epoch minted, and before the claim transaction is sent. It runs on every claim: first run, wake, handoff, takeover after owner death and cancellation cleanup. It never runs for hard-stop settlement. It returns `Continue` or `Park`, optionally with caller-supplied transaction items. Those items join the claim transaction, so the application's accounting, the acknowledgement of the predecessor and the change of ownership commit together or not at all. `Park` replaces the claim with a direct transition to the existing `parked` state with `failedPark = true`, the representation the oversize Block path already uses. Automatic wakes and old workers already honour it, and only an explicit `resume` or cooperative `interrupt` reopens it. The predecessor (owner, epoch, how it ended) and the journal-progress marker come from the header image the claim already reads. Six optional header attributes, written by header replacements the engine already sends, make that possible, including two no-progress counts the engine keeps so that the common policy needs no request of its own (§5.1, D18). With the hook configured and returning `Continue` with no items, the claim sends exactly the requests it sends today.

---

## 1. What the claim path has today

* **Claim** (§4.3, `Execution.claim`) is a strong `TransactGetItems` of H and the run ticket T, a validation, a fresh owner UUID and `epoch + 1`, and one `TransactWriteItems` with two items: `H.put(running, owner, epoch, leaseUntil, activationTrace, ...)` guarded on revision and state (plus `owner`, `epoch` and `leaseUntil <= now - skew` for a takeover), and the move of T to the recovery ticket. `Execution` is versioned (`revision`), so before that transaction the ORM plans the H put with a consistent `GetItem` of H, which `commit` gates with `requireBudget`. A committed claim is confirmed with one more header read. The `Workflow.Activate` span (#298) is created **before** the commit, so the commit already runs beneath it. A claim that doesn't commit closes the span's scope.
* **What a claim can learn about its predecessor today:**
  * *Takeover.* The image is `running` with the dead owner's `owner`, `epoch` and an expired `leaseUntil`. Owner death is fully known.
  * *Every other ready image.* `pause` (Yield, Park, Block) clears `owner` and `leaseUntil` and keeps `epoch`. The only record of why it ended is the ticket's `readyReason` (`wake` / `handoff`, #298), which conflates a deadline handoff with a withdrawal, an interrupt-only body exit and a timed yield that saw a pending signal. The predecessor's owner and the cause are therefore **not recoverable** without new attributes.
* **Journal progress is not durable.** `RecordActivity` and the other journal writes check the header (`scheck`) and deliberately don't replace it (§4.5: "RecordActivity need not contend on H revision"; a test pins a renewal racing it). The owner-local `LiveRun.activityProgress`, which drives the `Activate/replay-only-handoff` metric, dies with the process.
* **Parked state.** `parked` + `failedPark = true` + a suspended `RunResult` with `failed: true` and no run ticket. `Wake(automatic)` (deferred completion, clock fire, child delivery) leaves it alone. `Wake(explicit)` (`resume`, cooperative `interrupt`) makes it ready with a run ticket due now. `HardInterrupt` hard-stops it. `Results.decode` requires the result's `failed` to equal `failedPark`. The releases before this one (1.49.0 to 1.50.1) already read and honour all of this.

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
  | "timedYield"  // it handed off at its deadline after at least minBodyMs of body time
  | "interrupt"   // it handed off because it was interrupted locally: registration withdrawal,
                  // worker shutdown, a deadline handoff after less than minBodyMs of body time,
                  // an interrupt-only body exit, or no registration at run time
  | "suspended"   // its body suspended: parked and later woken, or requeued on a pending signal,
                  // resume or cancellation, including a body stopped for an oversize payload (Block)
  | "parked"      // this hook parked it and someone resumed it explicitly
  | "blocked"     // the engine parked it for an oversize payload (Block) and someone resumed it;
                  // a Block requeued on a pending resume or cancellation is "suspended"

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
  /** True while a cooperative cancellation is pending or delivering. Park is still honoured (§6.4). */
  readonly cancelling: boolean
  /** True when a resume or cooperative interrupt arrived while the predecessor ran (pending: "explicit"). Park is then overridden once (§6.4). */
  readonly resumeRequested: boolean
  /** Monotonic journal-progress marker as of this claim (§5). */
  readonly journal: number
  /** Claims since the last progress, counting this claim's predecessor, by kind (§5.1). */
  readonly stalls: { readonly deaths: number; readonly idleYields: number }
  readonly predecessor: Option.Option<Predecessor>
}

export type Write = Transaction.TransactWriteOp | Transaction.TransactWriteUpdateOp

export type Decision =
  | { readonly _tag: "Continue"; readonly writes?: ReadonlyArray<Write> }
  | { readonly _tag: "Park"; readonly reason?: string; readonly writes?: ReadonlyArray<Write> }
export const Continue: (options?: { readonly writes?: ReadonlyArray<Write> }) => Decision
export const Park: (options?: { readonly reason?: string; readonly writes?: ReadonlyArray<Write> }) => Decision

declare const HookTypeId: unique symbol
/** Opaque. Only layer builds it, with the handler's captured context and declared tables. */
export type HookService = { readonly [HookTypeId]: typeof HookTypeId }
export class Hook extends Context.Service<Hook, HookService>()(
  "@effect-dynamodb/workflow/ActivationHook",
) {}

/**
 * Builds the hook. The handler runs with the context the layer was built in. The items it
 * returns are sent by the workflow's client, and the ORM resolves each item's table from the
 * fiber's context (entity._tableTag), so every table an item may write is declared in
 * tables: the layer reads each declared table's service when it is built, captures it and
 * provides it when the claim transaction is sent.
 */
export const layer: <E, R>(
  onActivation: (activation: Activation) => Effect.Effect<Decision, E, R>,
  options?: { readonly tables?: ReadonlyArray<Table.Table> },
) => Layer.Layer<Hook, WorkflowConfigError, R>
```

`Table.Table` stands for whatever name the core package exposes for any table definition. `HookService` is opaque, so a `Hook` can't be built with `Layer.succeed(ActivationHook.Hook, { ... })`, which would carry neither the captured context nor the declared tables and would have every item refused or unable to resolve its table. The store's acquisition also checks the brand, and refuses any other value with `WorkflowConfigError` (`EDD-9187`, setting `activation`). The layer maps any typed failure or defect of the handler into an internal failure and keeps the original only as a private cause (as `WorkflowStorageError` keeps an ORM error), so nothing the application put in its error reaches a log.

**Declared tables aren't type-checked.** Every table's `Tag` is `Context.Service<TableConfig, TableConfig>`, so the services of any list of tables collapse to `TableConfig`, which `Backend.layer` already requires: forgetting `AppTable.layer` compiles. So the layer doesn't list them among its requirements: it reads each declared table's tag with `Effect.serviceOption` when it is built, and fails with `WorkflowConfigError` (`EDD-9187`, setting `activation.tables`) when one is missing.

**Options.** `Options` gains one field. The service itself is not a plain value in `Options`, because its items need the context their tables are bound in:

```ts
type ActivationOptions = {
  /** Upper bound on one hook call. Default min(5,000 ms, ⌊(activationSliceMs - handoffReserveMs - minBodyMs) / 2⌋). */
  readonly timeoutMs?: number
  /** Least time the body must have left after the hook for the claim to be sent, and the least body time
   *  for a deadline handoff to count as timedYield (§9). Default min(1,000 ms, ⌊(activationSliceMs - handoffReserveMs) / 4⌋). */
  readonly minBodyMs?: number
  /** How far a failed or refused hook call pushes the ticket out (§9). Default 30,000 ms. */
  readonly retryMs?: number
}
type Options = { /* existing fields */ readonly activation?: ActivationOptions }
```

`Backend.layer` gains an overload. Configuring `activation` puts `ActivationHook.Hook` in the layer's requirements, so forgetting to provide it is a compile error rather than a silently disabled hook:

```ts
readonly layer: {
  (options: Options & { readonly activation: ActivationOptions }): Layer.Layer<
    Engine | WorkflowDriver | Store | Factory, DriverError, DynamoClient | TableConfig | B | ActivationHook.Hook
  >
  (options: Options): Layer.Layer<Engine | WorkflowDriver | Store | Factory, DriverError, DynamoClient | TableConfig | B>
}
```

**Implementation note:** the first implementation was one generic, `<const O extends Options>(options: O)`, with the requirement computed from `O`. Inferring `O` from an object literal turns off excess-property checking at every depth, so `layer({ routes, activaton: {} })` compiled and built a store without its hook, and `activation: { timeoutMs: 100, minBdyMs: 10 }` compiled too. Two plain overloads keep the checks: a literal matches the first only when it holds `activation`, and a misspelled key fails both. Options typed as plain `Options` still pick the second, which is why acquisition also checks for the hook (`EDD-9187`).

Validation (`WorkflowConfigError`, `EDD-9187`, settings `activation.timeoutMs`, `activation.minBodyMs` and `activation.retryMs`): positive safe integers, and `timeoutMs + minBodyMs < activationSliceMs - handoffReserveMs`. The defaults of `timeoutMs` and `minBodyMs` are derived from the store's own slice, so `activation: {}` is valid on any store where `activationSliceMs - handoffReserveMs >= 4` (on a smaller one it fails with setting `activation`). Only a value the application sets can fail the sum check, and the error names that setting.

The type-level requirement doesn't fire for options typed as plain `Options`. So the layer also reads the service with `Effect.serviceOption(ActivationHook.Hook)` whenever `activation` is set, and fails acquisition with `WorkflowConfigError` (`EDD-9187`, setting `activation`) when it's missing: the hook is never silently off. Without `activation`, a provided `Hook` is not read.

**Errors.** Two new `Data.TaggedError` classes in `src/internal/ActivationErrors.ts`, kept internal (**Implementation note:** not in `Errors.ts`, which the barrel re-exports whole, so a class there would be public) and **not** added to `DriverError` (§9): `WorkflowActivationRefused` (`EDD-9193`; fields `operation`, `target`, and `problem` from a closed set) and `WorkflowActivationFailed` (`EDD-9194`; fields `operation`, `target`, and `cause` redacted to a tag). No public signature carries them, since the service is opaque and `drive` handles both. They appear only as the hook span's error status and in the structured warning, where the `EDD` code is the public contract. `Disposition` and `SweepStats` don't change.

**Resume.** No new API. Effect's `WorkflowEngine.resume` (`workflow.resume(executionId)`) already maps to `Wake(explicit)` (§4.6). Apart from cancellation, that is the only way out of a `failedPark` park.

Typical assembly:

```ts
// The common policy needs no request: the engine keeps the no-progress counts (§5.1).
// Deaths get a higher threshold: a throttling burst can end activations as owner deaths (§4).
const stalled = (a: ActivationHook.Activation) => a.stalls.deaths >= 10 || a.stalls.idleYields >= 5
const hook = ActivationHook.layer((a) =>
  Effect.succeed(stalled(a) ? ActivationHook.Park({ reason: "stalled" }) : ActivationHook.Continue()),
)
const engine = store.layer({ routes, activation: {} }).pipe(Layer.provide(hook) /* , client + tables */)

// A policy that also keeps an audit trail writes it in the claim transaction. The row is keyed
// by the predecessor's epoch and created only if absent, so it needs no read, and it is written
// only when there is something to record.
const audited = ActivationHook.layer(
  (a) =>
    Effect.gen(function* () {
      const db = yield* AppDb // the application's typed client, built with DynamoClient.make
      const writes = Option.match(a.predecessor, {
        onNone: () => [],
        onSome: (p) =>
          p.disposition === "ownerDeath" || p.disposition === "timedYield"
            ? [db.entities.Displaced.create({ id: a.executionId, epoch: p.epoch, owner: p.owner, disposition: p.disposition })]
            : [],
      })
      return stalled(a)
        ? ActivationHook.Park({ reason: "stalled", writes })
        : ActivationHook.Continue({ writes })
    }),
  { tables: [AppTable] }, // the table holding Displaced
)
```

A hook that keeps its own counter instead must read it with a consistent read (`Entity.consistentRead()`), condition its write on the value it read (a guarded put's version check doesn't fence the hook's read, §7.2), write only when the count changes, and let a failed read fail the hook. `Effect.option` would also turn a throttled read into "no row" and restart the count.

## 3. Where the hook runs

The hook runs inside `Execution.claim`'s attempt, which already sits inside `conflicts` (retry on a lost condition) and the `Workflow.Claim` capacity operation:

1. Take a strong snapshot of H + T. Validate generation, kind, due, state, wire, lane and the expired lease, exactly as today, and check the registration.
2. Mint the owner UUID and `epoch + 1`. Compute the reason with the #298 rule. Open the `Workflow.Activate` span, as today.
3. **New.** Derive `Activation` from the image (§4, §5). Run `onActivation` in a child span `Workflow.ActivationHook`, with the hook's captured context plus the driver's tracer and clock. The call starts only while `sliceBudget > minBodyMs`, and is bounded by `min(timeoutMs, sliceBudget - minBodyMs)` (§9). The hook fiber is forked detached and awaited with that timeout, so an uninterruptible hook can't hold the invocation, but **not** through `awaitDispatch` as it stands: that applies `ConsumedCapacity.detachContext`, which drops `Tracer.ParentSpan` and the current capacity operation. The hook fiber keeps both (as `keepParentSpan` does for live work), so its span is a child of `Workflow.Activate` and its requests nest under `Workflow.Claim` (§10). A hook still running after its timeout is re-rooted by the capacity scope rule.
4. **New.** Validate the decision (§7.4). A failure, a timeout or a refusal goes to §9, and no claim is sent.
5. Resample the clock and compute `leaseUntil` and the recovery due **after** the hook, so hook time doesn't eat the new owner's lease. The takeover guard `leaseUntil <= expired` still holds, since time only moves forward. The claim is sent only while `sliceBudget >= minBodyMs`, and `requireBudget` gates the planner reads and the send as today; below either, nothing is sent (`WorkflowDeadline`). With `activation` configured, the body's slice is measured from the commit, not from the start of `activate`, so hook time doesn't eat it either (§9).
6. Commit one transaction: the engine's items **first**, then the caller's items in order (§7). `Continue` sends today's claim items plus the new header attributes. `Park` sends the park items (§6).
7. On `Continue`, confirm ownership and run the body, as today. On `Park`, skip the confirmation, publish to local result listeners and return `advanced`.

A lost condition re-runs the whole attempt: a fresh snapshot, a fresh owner, and the hook again. So the hook is **invoked at least once per committed claim, and possibly for claims that never commit**: losing races, competing drivers, crashes before the send. Only the items it returns are guaranteed to commit exactly once (§8, D23). Such races aren't rare: duplicate hints are normal (a dispatcher `notify` after Yield and the stream's `MODIFY` for the same ticket, plus sweeps), so two drivers routinely snapshot the same ticket. Today the race window runs from the snapshot to the commit; with a hook it includes the hook, so the loser also runs the hook and its reads before losing (§13). The guide says so, and says to keep the hook free of other side effects.

**Why before the commit, and not in `runClaimed`.** The issue asks for the hook to run "after the claim" and for its writes to go "in the claim transaction". Both can hold only if "after the claim" means after the claim *decision*: a transaction's items are fixed before it is sent. The alternative, where the hook runs under the new lease and a fenced acknowledgement transaction follows, is compared in §7.1. Running before the commit means no lease is held while the hook runs, so no heartbeat or watchdog needs to cover it. The timeout and the slice budget bound its time.

| Claim | `reason` | `predecessor` | Notes |
| --- | --- | --- | --- |
| First run (epoch 0 → 1) | `run` | none | `journal` is 0. |
| Wake after the body suspended | `wake` | `suspended` | Parked and woken by a completion, or requeued because a signal was pending at Park. |
| Handoff at the slice deadline | `handoff` (`wake` if a signal arrived meanwhile) | `timedYield` | The disposition is stored separately from `readyReason`, so a pending signal doesn't hide the timed yield. A deadline handoff after less than `minBodyMs` of body time is `interrupt` (§9). |
| Handoff after local interruption | `handoff` / `wake` | `interrupt` | Includes a deadline handoff whose body ran less than `minBodyMs` (§9). |
| Takeover after owner death | `takeover` | `ownerDeath` | Owner and epoch from the expired running image. |
| Resume after this hook parked it | `wake` | `parked` | |
| Resume after Block | `wake` | `blocked` | A block requeued on a pending resume or cancellation instead of parking is `suspended`. |
| Cooperative cancellation (ready, parked or taken over) | `cleanup` (`takeover` if the lease expired) | as above | `cancelling: true`. `Park` is honoured and keeps the cancellation pending (§6.4). |
| Hard-stop settlement | none | none | No hook: no body runs, no owner is claimed, and nothing may veto a hard stop. |
| A row written before this release | as #298 | see §12 | |

## 4. Predecessor and disposition

**Stored on H.** All six attributes are optional and additive, under the v1 wire:

| Attribute | Written by | Value |
| --- | --- | --- |
| `lastOwner` | Yield, Park and Block (the existing `hreplace` in `pause`), and a hook `Park` claim | The releasing owner's UUID. Cleared by every claim. |
| `lastEnd` | the same | The disposition (`timedYield`, `interrupt`, `suspended`, `blocked` or `parked`), chosen once the transition knows whether it parks: a Block that doesn't park records `suspended`, so `blocked` always means the engine parked the execution and someone resumed it. **Implementation note:** the first implementation chose it before that decision, so a Block requeued under a pending cancellation recorded `blocked` with nothing parked. Cleared by every claim. Declared as plain text, not `Schema.Literals`, so a later release that adds a disposition doesn't make this release fail to decode H; a value this release doesn't know reads as no predecessor. |
| `journal` | every header replacement under the owner's fence, except the claim (§5) | The journal marker. |
| `claimJournal` | every claim, restated by every header replacement under the owner's fence (§5) | The marker at that claim. |
| `stallDeaths`, `stallYields` | every claim, and a hook `Park` claim | The no-progress counts (§5.1). |

The epoch isn't stored again. A release keeps `epoch` on H, and only a claim or a `HardInterrupt` (which ends terminal) moves it.

**Every ending mapped.** Each way an activation stops, taken from `Supervisor.runClaimed` and `stop`:

| How the activation stopped | Durable write | Next claim sees |
| --- | --- | --- |
| Body completed or faulted | Finish (terminal) | no next claim |
| Body suspended and parked | Park (`pause` with a result) | `suspended` |
| Body suspended and requeued (pending signal or cancel) | Park, ending ready | `suspended` |
| `stop` handoff, reason `deadline`, after at least `minBodyMs` of body time | Yield | `timedYield` |
| `stop` handoff, reason `deadline`, after less than `minBodyMs` of body time (§9) | Yield | `interrupt` |
| `stop` handoff, reason `withdrawal` | Yield | `interrupt` |
| Interrupt-only body exit | Yield | `interrupt` |
| No registration in `runClaimed` | Yield | `interrupt` |
| Oversize payload, parked | Block | `blocked` (once resumed) |
| Oversize payload, requeued (pending resume or cancel) | Block, ending ready | `suspended` |
| Hook `Park` | park claim (§6) | `parked` (once resumed) |
| `revoked`, a `problem` error, a crash or a kill | none | `ownerDeath` (the running image with an expired lease) |
| `HardInterrupt` | hardStop, then settled terminal | no next claim |
| Hook failure or refusal | the ticket is deferred and H is unchanged (§9) | the **previous** predecessor again, since no claim committed |

**Derivation at a claim:**

* H is `running` (an expired takeover): `{ owner: h.owner, epoch: h.epoch, disposition: "ownerDeath", journal: h.claimJournal ?? 0 }`.
* H is `ready` with `lastOwner` and a `lastEnd` this release knows: `{ owner: h.lastOwner, epoch: h.epoch, disposition: h.lastEnd, journal: h.claimJournal ?? 0 }`.
* Otherwise there is none: epoch 0, a row whose release a process of a release before this one wrote or dropped (§12), or a `lastEnd` from a later release.

The claim clears `lastOwner` and `lastEnd`. A stale ending can therefore never be attributed to a later activation, even after an old worker's release that doesn't write them.

The fields are written whether or not a hook is configured, so a store that turns the hook on later reports predecessors from its first hooked claim. The cost is about 110 bytes on the header item and no request (§13).

`ownerDeath` means precisely "the lease expired without a durable handoff". The durable view can't tell apart a crash, a SIGKILL, a worker that lost authority (a wall-clock jump, a revocation) and a storage outage that stopped renewals, so it covers all of them.

It also covers a `problem` stop. Any `DriverError` an engine call raises inside the body, such as one journal write still throttled after the ORM's retries, stops the activation with nothing durable written (`Live.ts` raises the stop, and `Supervisor.stop` fails the drive). The lease then expires, and the next claim reports `ownerDeath`. Under sustained throttling, consecutive activations can therefore end as `ownerDeath` though nothing is wrong with the body, and `stalls.deaths` counts them (§5.1). The guide says so, and recommends parking on deaths at a higher threshold than on idle yields, which the separate counts allow, as the sample does. Telling the two apart durably would need a write after a storage failure, from an owner whose authority is uncertain (D25).

## 5. Journal-progress marker

**What counts.** An entry of the execution's journal committed by one of its own activations under the source fence: an activity exit (`RecordActivity`, not a cache hit), a signal receipt, a clock entry, a child admission or link, a deferred exit the body completed itself, and a queue offer made by the body. Replay hits don't count. External inputs (a callback's deferred exit, a clock firing, a child's result) don't count either, because they aren't progress of the body until it records something after them. This is the notion behind the `Activate/replay-only-handoff` metric, widened from activities to every journal row the owner writes.

**Options.**

| Option | Extra requests | Items and bytes | Accuracy | Direction of error |
| --- | --- | --- | --- | --- |
| **A. Watermark on H** (recommended). The live run counts its committed journal writes. Every header replacement it already makes under its fence (Renew every `renewMs`, Yield, Park, Block, Finish, EnterCooperativeCleanup, a body signal to its own execution) writes `journal = claimJournal + count` and restates `claimJournal`. | none | ~10 bytes on H | Each journal write is counted as soon as its commit succeeds, before any confirming read (such as `RecordActivity`'s second snapshot), and a release computes the marker after the body's closing join in `stopBody`. Undercounts remain. On owner death it's the value at the last renewal, so up to `renewMs` (10 s) of progress is missing. A write the stop interrupted after DynamoDB applied it (#190), one still running when the closing join times out, or one whose reply was lost and later reconciled, is never counted. | **False "no progress"**, mainly after owner death: an execution whose every activation dies before its first renewal shows no progress, though each one committed entries. Rarely after a deadline handoff, when a write in flight at the stop commits unseen. |
| B. Epoch stamp row. Each journal transaction also puts a tiny `Wf1Progress` row `{ epoch }` unconditionally, and the claim snapshot reads it in its existing `TransactGetItems`. | none | +1 write item per journal transaction (about +1 WCU, doubled for a transaction), +1 read item per claim, and a new entity the collector must delete | Adds an exact "did the dead predecessor commit anything" bit. Not a count, because concurrent activity commits land out of order. | none for that bit |
| C. Counter row with a conditional `ADD` or a compare-and-set | +1 consistent read per journal transaction (the ORM plans an update with a read), or compare-and-set conflicts between parallel activities | +1 item | exact count | none, but contention |
| D. Counter on H incremented by each journal write | +1 planner read per write | none | exact | none, but it breaks §4.5's no-contention rule and the pinned renew-versus-record test |
| E. Takeover-only query. Stamp `writerEpoch` on new journal rows; on takeover, query each journal entity of X filtered on the dead epoch | 1 to 5 queries per takeover, reading up to the whole journal | none on the normal path | exact bit on death | none; the cost is proportional to the history on every takeover |

**Recommendation: A.** The issue's own policy doesn't need progress for owner death: "the owner dies repeatedly" counts as no progress by itself. Progress is the test only for timed yields. There A counts every write the run saw commit, and its one miss, a write interrupted at the stop that commits anyway, errs towards "no progress": a stall counted one claim early. The guide documents the lag on death. B is the owner's call if exactness on death is wanted. Its cost can be limited to stores that configure the hook.

**Monotonic.** Only the owner writes `journal`, always as `claimJournal + count` with `count` non-decreasing, and every fenced owner write also restates `claimJournal` from the owner's memory, so a field another writer dropped is restored at the owner's next fenced write. Every other header replacement in this release (callbacks, pins, wakes, delivery flags, cancel requests) spreads the image it read (`{ ...withoutRevision(h) }`; `activeHeader` narrows the type and keeps every decoded field, so the six attributes only need declaring on the `Execution` schema) and is serialized with the owner by the revision guard, so it carries all six forward. A test pins each such site (§14). `checkedInt` refuses overflow (`EDD-9191`). The one exception is a process of a release before this one (1.49.0 to 1.50.1): when it replaces H it drops the fields (§12).

**Exposed as** `Activation.journal` (the marker now) and `Predecessor.journal` (the marker at the predecessor's claim). Progress since the predecessor started is `activation.journal - predecessor.journal`. It is a marker, not a row count.

### 5.1 No-progress counts

Every claim (and park claim) writes `stallDeaths` and `stallYields`, computed from the image it read, and the hook sees the new values as `Activation.stalls.deaths` and `Activation.stalls.idleYields`. They count owner deaths and idle timed yields since the last progress, by how the predecessor ended. Progress is `activation.journal > predecessor.journal`:

| Predecessor | `deaths` | `idleYields` |
| --- | --- | --- |
| `ownerDeath` | previous + 1. The marker isn't consulted: it lags on death, and the issue counts repeated deaths as no progress by themselves. | 0 with progress, otherwise unchanged |
| `timedYield` without progress | unchanged | previous + 1 |
| `timedYield` or `interrupt` with progress, `suspended`, `parked` or `blocked` | 0 | 0 |
| `interrupt` without progress | unchanged | unchanged: a withdrawal, a shutdown or a starved deadline handoff says nothing about the body |
| none | 0 | 0 |

"Previous" is the stored value, or 0. **Implementation note:** the first implementation left both counts alone after every `interrupt`, and `idleYields` after every death, so an activation that recorded an activity and was then withdrawn didn't end a run of idle yields, and the sample policy could park a workflow that was making progress. They are separate because the two kinds deserve different thresholds: a death can come from the storage layer (§4), an idle yield only from the body. `timedYield` already means a body that had at least `minBodyMs` (§9), so a yield at the tail of an invocation never counts. Together they cost about 25 bytes on H and no request, since the claim already rewrites the whole header. A deferral commits nothing, so the next claim computes the same values again. A policy other than this rule (counting `suspended`, say) keeps its own accounting through items. `checkedInt` refuses overflow. A replacement by a release before this one drops them, which restarts both at 0 (§12).

## 6. Decisions

### 6.1 Continue

The claim transaction is today's two items (H put to `running`, T moved to recovery), followed by the caller's items. The H put also writes `claimJournal` and clears `lastOwner` and `lastEnd`.

### 6.2 Park

Instead of the claim, the same guarded H put goes **directly** to the park state, and the run ticket is deleted:

* `H.put` carries the claim's guards: revision and state, plus the expired-lease guard on a takeover. It writes `state: "parked"`, `failedPark: true` and `epoch + 1`, with no owner or lease. It sets `pending: "none"` and clears `pendingTrace`. It sets `activationTrace` to this activation's span, `lastOwner` to the minted owner, `lastEnd: "parked"`, `claimJournal = journal` and the no-progress counts (§5.1). `cancel` and `pins` are preserved, so a park during cancellation keeps the cancellation pending (§6.4).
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
| Cooperative `interrupt` (from a caller, or from a terminal parent's `cancelChildren`) | It becomes ready with `cancel = cooperative`, and the cleanup claim's hook sees predecessor `parked` and `cancelling: true`. If it continues, **the body runs again**: it replays, and fresh activities run until it reaches a suspension point, where the interrupt is delivered and compensation runs. If it parks again, the cancellation stays pending (§6.4). Against the issue's "park before running more work", only `interruptUnsafe` ends a parked execution without running any body. |
| `interruptUnsafe` | hardStop, settled without the hook. |
| Poll, execute, join | `Some(Suspended{ failed: true, cause })`. A parent joining it gets the suspension without `failed` (§4.2) and waits as any parent of a parked child does. |
| Sweeps and retention | Nothing to visit. A parked execution is never terminal, so finite retention never forgets it, and it keeps its pins on its own children. |
| Queue items it offered before parking | Processed normally by queue workers; their deferred completions are kept. |

`failedPark` already behaves this way in the releases before this one (1.49.0 to 1.50.1), so a worker of one of them in the fleet also honours a hook park.

### 6.4 Park during cancellation, and a pending resume

When the image has `cancel != "none"`, the hook runs with `cancelling: true` and its `Park` is **honoured**. The park claim keeps `cancel`, so the cancellation stays pending, and the next explicit wake makes the execution ready and consults the hook again. That wake is a `resume`: a second `interrupt` is a no-op, because `Execution.signal` treats an `Interrupt` on a row whose `cancel` is already set as one. `interruptUnsafe` always settles it, since settlement runs no hook.

Overriding `Park` while cancelling would reopen the loop the hook exists to stop. A body that kills its owner never reaches the suspension point where the interrupt is delivered, and every cleanup and takeover claim has `cancel != "none"`, so an override would rerun it without end. Effect's default `interrupt` and a terminal parent's `cancelChildren` both take that path. With the no-progress counts, the loop is bounded: the cleanup claim after a park sees `parked` and resets the counts, the body gets N more activations, and then the hook parks it again with the cancellation still pending. A park claim goes straight to `parked`, so `pause`'s rule ("replay immediately if cancel is cooperative or delivering") doesn't apply to it.

This makes a new combination reachable: `parked` with `failedPark` and `cancel` `cooperative` or `delivering` (`pause` never parks while cancelling, so no release before this one writes it). Every reader of a parked row already handles it without looking at `cancel`. `Wake(automatic)` leaves it parked. `Wake(explicit)` from `resume` makes it ready and keeps `cancel`, so the next claim is a cleanup claim; a terminal parent's `cancelChildren` delivery calls `wake` directly with the same result. `Interrupt` is a no-op (`cancel` is set). `HardInterrupt` settles it and clears `cancel`. `Results.decode` reads the failed suspension as for any `failedPark`. A process of a release before this one takes the same paths, since none of them changed, except that its cleanup claim runs the body without the hook. A child that a terminal parent's `cancelChildren` woke and the hook parked again has no parent left to wake it: only a `resume` or `interruptUnsafe` ends it (§16).

When the image has `pending: "explicit"` (a resume or a cooperative interrupt arrived while the predecessor ran, so `resumeRequested` is true), `Park` is treated as `Continue` with its items, and `Activate/park-overridden` is incremented. A park writes `pending: "none"`, so honouring it would consume the operator's request with no effect; `pause` refuses to park in the same case. The image can be a takeover's (the predecessor died) or a ready row the predecessor released: when the predecessor suspends or yields with an explicit request pending, `pause` requeues it ready and keeps `pending: "explicit"` for the next claim (it clears `automatic`). The items are kept, not dropped: this claim consumes the predecessor, so an item that accounts for it can commit in no later one (§8). An item that records the park itself would then record a park that didn't happen, so such a hook checks `resumeRequested` first; the guide says so. The claim clears `pending`, so the override costs at most one activation per explicit wake. A resume of a parked row sets `pending: "none"` itself, so it doesn't trigger the override.

**Implementation note:** the design first had `pause` clear `pending` on every release, so only a takeover image could carry the request and a resume followed by a suspension or a yield was consumed by a hook park. `pause` now keeps `explicit` on a ready release. A release before this one still clears it, so with one of its workers in the fleet a resume that arrived while that worker ran isn't seen by the next hook.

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

* The engine's items come first: 2 for `Continue` and 3 for `Park`. The caller's items follow in order, after the ORM's expansion (unique sentinels, retained snapshots, `ConditionCheck`s added for planned updates). DynamoDB enforces the 100-action, 4 MB and 400 KB limits. As everywhere in this library, nothing is pre-checked. A rejection comes back as the ORM's diagnosis (`TooManyItems`, item or transaction size, `RepeatedItem`) and is handled as a hook failure (§9). `TooManyItems` arrives as a `DynamoError`, not a `ValidationError`, so it needs the recognition §7.3 describes. The guide gives 97 caller items, after expansion, as the practical ceiling.
* All items go through one transaction sent by the workflow's `DynamoClient`. Since [#306](workflow-activation-fence.md#47-carrying-a-stream-append) the engine uses the internal `Transaction.transactWriteAppends` for every transition. Caller items may target the application's own tables, provided they are **in the same account and region**; a DynamoDB transaction can't span either. Their table services are the ones declared in `ActivationHook.layer(…, { tables })`, captured when the layer is built and merged under the workflow's own context, so the workflow's client and table tag win. An item on an undeclared table is refused (§7.4).
* The engine's own guards are unchanged. Caller items add only their own conditions, plus whatever the ORM plans for them: a planner read for a versioned put or a planned update, or a read-first guarded put. Those reads run inside the claim attempt. `commit`'s gate today wraps only the client's `getItem` and `transactWriteItems`. It is extended to `query`, which the retained-history read of a retain-versioned caller entity uses (`highestRetainedVersion`), so every planner read of a caller item passes `requireBudget`.
* **A guarded caller item doesn't fence the hook's read.** For a versioned or unique caller put, `transactWrite` plans, sends and, on a lost race, plans and sends again from a fresh read, up to `GUARDED_TRANSACTION_ATTEMPTS` times, all inside one engine attempt. It doesn't return to the engine in between, so the hook isn't re-run. Each plan takes the version from its own read, so the version check protects only that read. A hook that reads a row and computes an item from it must condition the item on what it read; otherwise a concurrent change between the hook's read and the send is overwritten by a value computed from the older read. The guide says so.

### 7.3 Attributing a cancelled claim

Today `isConflict` classifies a `ConditionalCheckFailed`, `ItemAlreadyExists`, `OptimisticLockError`, `ConcurrentModification` or a cancellation whose reasons are all `None` / `ConditionalCheckFailed` / `TransactionConflict` as a conflict, and `conflicts` retries six times before raising a retryable `WorkflowStorageError`. With caller items in the transaction, that would blame the claim for the caller's losses and spin on a condition that never holds. What the public `Transaction.transactWrite` reports decides the attribution:

* **`TransactionCancelled`.** Its `reasons` are DynamoDB's raw cancellation reasons, one per **expanded** item, in send order (`transactWriteCore` builds them from `CancellationReasons` after `judgeCancellation` found plain conditions). Each engine op expands to exactly one item, because no workflow entity has a unique constraint or retained versions, so positions `0..k-1` are the engine's (k is 2 or 3). A `ConditionalCheckFailed` or `TransactionConflict` there is a **claim conflict**, handled exactly as today. A failure only at positions `>= k` is a **caller loss**.
* **`OptimisticLockError` or `ConcurrentModification`.** `transactWrite` raises these after its own re-plans (`GUARDED_TRANSACTION_ATTEMPTS`) for a guarded item that kept losing, and they carry no position. The engine's H put is versioned, so either side may have lost. Both re-run the attempt, and the next attempt's snapshot settles it: if H's revision is the one the failed attempt read, the caller lost; otherwise the claim did.
* **Only the caller's items can raise** `UniqueConstraintViolation`, `ItemNotFound` or `ConditionalCheckFailed` (a planned update or patch), `RefNotFound`, `TransactionOverflow`, a `ValidationError` whose `entityType` isn't one of the store's own entities, a size / `RepeatedItem` diagnosis on a transaction carrying caller items, a `DynamoValidationError` (DynamoDB refused the request as written, such as an unaliased reserved word in a caller's condition) or a `ResourceNotFoundError` (a caller's table doesn't exist). The engine's own items are well formed and the H re-read below proves the store's table, so the last two are the caller's, and every resend would be refused the same way. **Implementation note:** the first implementation left those two to the transport rule, so a hook returning an invalid expression made every delivery a retryable storage error with the ticket still due. These are terminal for the caller's items, but they don't prove that the claim's own guard held. `judgeCancellation` returns a guarded caller item's `Fail` verdict (`UniqueConstraintViolation`) before it looks at the engine's position 0, so a claim that lost its race at H while a caller sentinel was also taken still surfaces as the caller's error. So before blaming the hook, the engine re-reads H (one consistent `GetItem`, on this path only), settling it as the next attempt's snapshot settles an `OptimisticLockError`. If H's revision has moved from the one the attempt read, it's a **claim conflict**, retried as today. Otherwise it's a **hook failure** (§9). The engine's own payload-size refusal keeps its `isSizeRefusal` path.
* **`TooManyItems`** is rewritten by `transactWrite` into a `DynamoError` (`operation: "TransactWriteItems"`), the tag the transport rule below claims. The classifier recognises it before that rule applies, by a marker the core gives it, never by message text: today the diagnosis survives only as the message of the `Error` that `withCause` builds, so the core gains a small exported predicate for it (or keeps the diagnosis tag on the cause). On a transaction carrying caller items it is a hook failure. Without caller items it can't happen, since the engine sends 2 or 3 items.
* **Transport and service errors** (any other `DynamoError`, throttling, `InternalServerError`) stay storage errors, with today's retry and reconciliation.

A caller loss re-runs the attempt within the same `conflicts` budget, so the hook rereads its own state. When the budget is spent, the attribution of the **last** attempt's loss decides. The last attempt is the final one of `conflicts`, or the first after which the claim's remaining budget couldn't pay for a retry and still send the deferral: a caller or ambiguous loss is retried only while `sliceBudget - minBodyMs` exceeds the longest wait that retry's backoff can take, plus `timeoutMs` (the next attempt's hook bound), plus the slowest round trip the claim has seen so far: an attempt's time without its hook, which is its reads and its claim transaction. The backoff is 50 ms before the first retry, doubling each time, jittered by up to 1.2 times and capped at 1 s, so the waits it can take are 60, 120, 240, 480, 960 and 1,000 ms (`conflictBackoffUpperMs`, beside the schedule). **Implementation notes:** the first implementation retried until the final attempt whatever the budget, so on a short slice the backoff spent the budget first, the next attempt returned `WorkflowDeadline` with nothing sent, and each redelivery started the count over with the ticket still due: a condition that never holds ran the hook on every delivery and never deferred. The second assumed the 1 s cap before every retry and left the round trip out. The first made a single transient conflict on a caller item defer the ticket by `retryMs` on an 800 ms slice, though the first retry waits at most 60 ms and its send would have succeeded. The second let a claim transaction taking 2,050 ms of a 4,000 ms slice retry on every delivery, run out of budget on the retry's loss and return `WorkflowDeadline` with the ticket due, delivery after delivery. A caller loss is a hook failure (§9), **not** a storage error, so a condition that can never hold defers the ticket instead of spinning. A retry the rule judged affordable can still run out of budget when its round trip is slower than any the claim had seen, such as a read that slows down on top of a hook that runs to its full bound, and that leaves the ticket due. Each delivery measures from nothing, so the next one defers at its first loss only when that first attempt is as slow; when a retry is consistently slower than the first attempt of its delivery, every delivery can return `WorkflowDeadline` this way. That residual stays: a round trip is known only once it is paid. The H re-read that a terminal or ambiguous loss needs, and the deferral after it, aren't in the sum either: `minBodyMs` is what's left to pay for them, so a `minBodyMs` set below a store round trip can end the same way. The default is ample, and the guide says to keep it well above one request. A claim conflict keeps today's retryable `WorkflowStorageError`, so a merely contended execution is neither deferred nor counted as hook-failed. A unit test pins every branch, including positions after ORM expansion of a caller entity with a unique constraint (§14).

### 7.4 What a decision may not contain (`EDD-9193`)

The following are refused before anything is sent, as `WorkflowActivationRefused` with a `problem`:

* a value that isn't a `Decision`, or one that throws when the engine reads it;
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

**Limits.** A worker without the hook (a mixed configuration, or a worker of a release before this one) consumes the image without reporting it (§12). If the hook writes anything outside its returned items, the engine gives those writes no atomicity.

## 9. Hook failure, timeout and deadlines

A hook that fails, dies, outlives its own `timeoutMs` or is refused (`EDD-9193`) **doesn't claim**. Neither does one whose items DynamoDB refuses, or whose conditions keep losing past the `conflicts` budget. Instead the engine commits one small deferral transaction:

* `hcheck(H)` on the revision and state as read;
* `tmove(T)` to a fresh generation due at `now + retryMs`, keeping its kind, `readyReason` and `signalTrace`.

`drive` returns `yielded`, because the ticket has durably handed off. The adapters already apply that rule to a handed-off claim. The failure is reported through the `Activate/hook-failed` or `Activate/hook-refused` counter, an error status on the `Workflow.ActivationHook` span carrying the tagged error, and a structured warning with the target digest and the `EDD` code.

Why not the alternatives:

* **Leave the ticket due.** Every sweep pass and the stream shard would re-run a broken hook immediately: a hot loop.
* **Let the lease lapse, or yield.** The next hook call would then see the failure as `ownerDeath` or `timedYield`, exactly the false signal the hook exists to act on.
* **Fail open (run the body) or fail closed (park).** Both decide the application's policy for it.

A deferral delays more than the hook. `Wake` on a ready row keeps its ticket, so a resume, an interrupt or a completion that arrives during the delay waits up to `retryMs`. A hook that keeps failing also blocks cleanup claims, so cooperative cancellation can't be delivered until it's fixed; `interruptUnsafe` still works, because settlement doesn't run the hook.

If the deferral transaction itself loses (H or T changed), there is nothing to defer, and the new state is driven normally. If it fails with a storage error, `drive` fails as today and the ticket stays as it was.

* **Budgets with a hook.** Before the claim, `sliceBudget` is today's value, measured from the start of `activate` and bounded by the invocation's `remainingMillis`. Today's gate `sliceBudget > 0` becomes `sliceBudget > minBodyMs`, and the hook is bounded by `min(timeoutMs, sliceBudget - minBodyMs)`. The engine records which of the two bounds was in force.
* **The deferral's budget.** The deferral runs no body, so its send needs only budget left before the reserve (`sliceBudget > 0`), not the `minBodyMs` the claim needs. **Implementation note:** the first implementation sent it under the claim's gate, so a caller loss whose claim round trip took the budget below `minBodyMs` returned `WorkflowDeadline` with the ticket still due.
* **Timeout.** A hook that outlives `timeoutMs` while that was the bound is a hook failure. So is a decision that arrives past the bound: a synchronous hook holds the event loop, so the timer can't fire before it answers, and the engine compares the call's measured time with the bound after it returns (**Implementation note:** the first implementation accepted such a decision and claimed). When the timer cuts the hook off, at least `minBodyMs` of budget is then left, so the deferral's gate holds. A synchronous hook can overrun that budget and more before the engine sees its decision, a named limit (§16). A hook cut short by the budget (`sliceBudget - minBodyMs < timeoutMs`) isn't a failure: the result is `WorkflowDeadline` with nothing sent, no count and no warning, and the ticket stays due, as for any claim the invocation has no time for. So a healthy hook is never deferred because a sweep or a Lambda batch reached it late.
* **After the hook.** The claim is sent only while `sliceBudget >= minBodyMs`. Below it nothing is sent (`WorkflowDeadline`). `requireBudget` still gates every planner read and the send (§7.2), and the lease is computed after the hook (§3, step 5).
* **The body's slice.** With `activation` configured, the body's slice is measured from the claim's commit, not from the start of `activate` (`began` is resampled after the commit, before `runClaimed`), so neither the snapshot nor the hook comes out of it; `remainingMillis` still bounds it. The drive's own cap, `max(30 s, activationSliceMs)` from the start of `drive`, restarts at the commit, and the timeout `drive` puts around the activation follows it, so with the default 30 s slice a 4 s hook still leaves the body 25 s; the caller's `remainingMillis` still bounds both. With `activation` configured, `drive` and `driveBatch` read the caller's budget as a countdown from the drive's first sample of it, `min(sample, first sample − time since the drive started)`, so a `remainingMillis` that doesn't count down isn't renewed when the cap restarts, and a live countdown reads as before. **Implementation note:** the second implementation sampled it afresh at each check, so with a fixed `() => 2000` the restarted cap let a hooked body run 3.2 s and commit, where the drive without a hook stops at 2 s. A sweep reads it as before, since its cap never restarts. The cap restarts as each request of the claim is sent and again the moment the claim commits, before the engine reads its ownership back, so neither a slow read-back nor a lost reply can let the old cap interrupt a committed claim. A claim that then loses gains no retries from it, since the slice still bounds those. **Implementation note:** the second implementation restarted it only after that read, so a read-back that crossed the old cap returned `WorkflowDeadline` with the claim committed, the header `running` and no body run until the lease lapsed. The third restarted it only once the commit was known, so a lost reply left the read that reconciles it under the old cap, with the same result and a false `ownerDeath` on the next claim. The restart applies to `drive` and `driveBatch` only, a named limit for `sweep`: a sweep's own cap is the caller's budget to each claim it drives and doesn't restart, so hook time still comes out of a swept claim's body (with the default slice and a 4 s hook, even the first claim's body gets about 21 s), and the `minBodyMs` gate covers only starvation below `minBodyMs`. **Implementation note:** the first implementation restarted only the slice, so with the default slice the drive's cap, which started before the claim, still charged the hook's time to the body. With the gate above, a committed claim leaves the body at least `minBodyMs`, less the commit itself. Without `activation`, the timing doesn't change, including claims sent with 1 ms of budget (D22); only the classification below applies.
* **Starved yields aren't stalls.** A deadline handoff records `timedYield` only when its body ran for at least `minBodyMs` (the configured value, or the default of §2 on a store without `activation`), measured from the claim's commit to the handoff decision. A shorter one records `interrupt`, which leaves both counts unchanged (§5.1). The classification uses the body time the predecessor had, not which bound ended it: on Lambda the invocation's `remainingMillis` is usually below `activationSliceMs` when an activation starts, and without `activation` the drive's own 30 s fallback starts before the slice does, so judging by the binding bound would classify every deadline handoff as `interrupt` and no idle yield would ever count. With the gate above, a hooked claim's body has at least `minBodyMs`, so only a slow commit or a store without `activation` produces a starved yield. The guide says to set `minBodyMs` to at least the time the body needs to record its first journal entry.
* **Health.** A hook that overruns its timeout is detached and interrupted. Nothing was claimed, so it holds no authority, and it doesn't mark the supervisor unhealthy. That keeps it clear of #301.
* **Errors stay out of `DriverError`.** Adding union members would be a visible type change for exhaustive matches, and a deferred ticket is a handled outcome. This is an owner decision (§17, D12).

## 10. Tracing, metrics and capacity

* `Workflow.ActivationHook` is a child of `Workflow.Activate`. Its attributes are `workflow.hook.decision` (`continue`, `park`, `failed`, `refused`, `overridden` or `deadline`), `workflow.hook.items` (the item count) and `workflow.journal.progressed` (a boolean, when there is a predecessor). **Implementation note:** when DynamoDB refuses the caller's items or their conditions keep losing, the hook span has already ended with the decision it returned, so `workflow.hook.decision: failed` is set on the span current at the commit (the claim's), and the hook span keeps `continue` or `park`.
* `Workflow.Activate` gains `workflow.predecessor.disposition`. The existing `previous` link already points at the predecessor's span (its `activationTrace`), and gains the attribute `workflow.disposition`. A park claim stores its span as `activationTrace`, so the activation after a resume links back to the parking activation.
* Counters, with bounded labels and no identifiers: `Activate/hook-continue`, `hook-park`, `hook-failed`, `hook-refused`, `park-overridden`, `hook-deferred`, and `Activate/predecessor-<disposition>`. A histogram `ActivationHook` records the call duration.
* Capacity: the hook's own requests run under a nested `Workflow.ActivationHook` operation inside `Workflow.Claim`. The hook fiber keeps the capacity context and the parent span for this reason (§3, step 3). The caller's items are part of the claim transaction and are charged to `Workflow.Claim`. The deferral is `Workflow.ActivationDefer`, which must be added to the capacity coverage test.

## 11. Lambda adapters and the driver

There is no API change. The hook runs inside `drive`, within the invocation's `remainingMillis` and reserve. A hook cut short by that budget returns `WorkflowDeadline`, as an out-of-time claim does today. A park claim returns `advanced` and a deferral returns `yielded`, so `Lambda.sqs` and `Lambda.streams` acknowledge both. The streams adapter sees a deferral as a `MODIFY` with a future due, which it already filters, and a park as a `REMOVE`, which it already skips. `SweepStats` counts them under `advanced` and `yielded`. Queue consumers' claims are a separate protocol and don't run the hook.

## 12. Compatibility with releases before this one (1.49.0 to 1.50.1)

* **Rows.** Every new attribute is optional, and the v1 wire, keys, index and conditions are unchanged. A header written by any release from 1.49.0 to 1.50.1 has none of `lastOwner`, `lastEnd`, `journal`, `claimJournal`, `stallDeaths` or `stallYields`. A ready row then reports **no** predecessor, because the engine doesn't invent one. An expired running row reports `ownerDeath` with `journal` 0. A parked row from one of those releases that is resumed later reports none. There is no backfill.
* **Readers of a release before this one** ignore the new fields (struct decode), read a hook park as an ordinary failed suspension, and never claim it, since it has no ticket. A hook park made while cancelling (§6.4) takes the same paths there: automatic wakes leave it, `Interrupt` is a no-op, `HardInterrupt` settles it, and a `resume` makes it ready for a cleanup claim, which such a worker runs without the hook.
* **Writers of a release before this one** that replace H write their own schema and drop all six fields, as #298 documents for its trace fields. That isn't only a release written by an old worker. Any such process that replaces H drops them: a pin change from child admission or outbound release, a wake from a delivery or a clock, and a client's `resume` or `interrupt` of a running row. Because every fenced owner write in this release restates `claimJournal` and `journal` from memory (§5), a drop during an activation is repaired at the owner's next renewal. If the owner dies first, both read 0 and the next claim reports no progress, the safe direction, rather than false progress. A dropped `lastOwner` / `lastEnd` on a ready row reports no predecessor, and dropped counts restart at 0. Their workers also run bodies without consulting the hook, and their `pause` clears a pending explicit request on a ready release (§6.4). The guide's rule: finish deploying this release to every process that uses the table, workers and clients alike, then set `activation`; no process of a release before this one (1.49.0 to 1.50.1) may touch the table once the hook is relied on.
* **Later releases.** `lastEnd` is plain text, so a release that adds a disposition doesn't break this release's decode of H; this release reads an unknown value as no predecessor.
* **Mixed configuration within this release.** A worker without `activation` claims and runs normally and consumes the predecessor silently, so every worker serving the routes must configure the hook. A runtime check is possible: stamp `hooked: true` on H at the first hooked claim and refuse unhooked claims of such rows. It would strand executions when a hook is removed on purpose, so it's left out (§17, D15).

## 13. Request cost

| Path | Requests compared with today |
| --- | --- |
| No `activation` configured | Same request count. The header grows by about 110 bytes, since claims and releases now write `claimJournal`, `lastOwner`, `lastEnd`, `journal`, `stallDeaths` and `stallYields` (D17). |
| Hook returns `Continue` with no items | Identical. A hook that reads, such as one keeping its own counter, adds its own reads on every claim; the engine's no-progress counts (§5.1) let the common policy read nothing. |
| Hook returns `Continue` with items | Same request count. The claim transaction carries more items, each a transactional write (twice the WCU of a plain write), and the ORM may plan reads for the caller's items. |
| Duplicate hints on one ticket | Today the losing driver pays a snapshot and loses at the commit. With a hook it also runs the hook, and the hook's reads, before losing. Duplicate hints are normal (a dispatcher `notify` after Yield plus the stream's `MODIFY`, and sweeps), so in such a deployment a hook that reads should expect up to one extra call per handoff. |
| Hook returns `Park` | One request fewer than a claim (no confirmation after the commit), and no replay or payload load. |
| Hook fails or is refused | The snapshot plus one deferral `TransactWriteItems`, instead of a claim. |
| Hook cut short by the invocation's budget, or too little body time left | The snapshot only; nothing is sent (`WorkflowDeadline`). |
| A caller's terminal error (§7.3) | One more consistent `GetItem` of H, to attribute it. |
| Renew, Yield, Park, Block, Finish | Identical requests; the marker rides on the existing header replacement. |
| Journal writes | Identical; the count is kept locally. |

The recording-table baselines (`SweepBudget.test.ts` and the #298 request-count tests) must keep their request counts, with or without a hook that returns `Continue` with no items. Request bodies change: because of D17, the planner snapshot fixtures for claim, Renew, Yield, Park, Block and Finish gain the new attributes even without a hook.

## 14. Test plan

Every test below is first shown failing on the base branch, before the implementation, either through a missing export or through an assertion on the behaviour.

**Unit tests** use in-memory tables, TestClock and failure injection, in a new `test/ActivationHook.test.ts` unless noted.

| Acceptance | Unit scenarios |
| --- | --- |
| **1. After owner death, the predecessor is reported exactly once, including when the new owner crashes before acknowledging** | A claims, its activation is dropped without a handoff, and its lease expires. B's hook sees `{ owner: A, epoch: 1, disposition: "ownerDeath" }` and returns an accounting put conditioned on absence, keyed by the predecessor's epoch. (a) Stop B's claim transaction before the send (the existing "drop before send" injection): the next claim reports A again (the hook is called for A twice; exactly once applies to what commits, D23), and there is exactly one accounting row for A. (b) Apply B's claim, then lose its reply: reconciled, one row. (c) Commit B, then abandon B before the body (a fault after the claim commit): C's hook sees B only, and rows A and B exist exactly once each. (d) Two drivers race on the same image: one row. (e) A caller condition loses once: the hook runs again with fresh state. A condition that keeps losing: deferral, no claim, `EDD-9194`. |
| **2. A timed yield with no journal progress is reported as such, and progress resets it** | A body replays only cached activities until the slice deadline (the `ReplayCeiling` helper). The next hook sees `timedYield` with `activation.journal === predecessor.journal`, and `stalls.idleYields` increments. An activation then records a new activity before its deadline: the next hook sees `journal > predecessor.journal`, and both counts reset to 0. An accounting hook's own counter, kept through items, follows the same steps. Also covered: the marker across a renewal; the `interrupt` (withdrawal, interrupt-only exit), `suspended` (park then wake, requeue on a pending signal, a Block requeued under a pending cancellation) and `blocked` dispositions; a timed yield with a pending signal is still `timedYield`; on owner death the marker equals its value at the last renewal; a journal write in flight at a deadline handoff that commits before the closing join ends is counted; both counts follow every row of §5.1, `interrupt` leaving them unchanged unless it made progress; a deadline handoff after less than `minBodyMs` of body time is `interrupt`, and one after more is `timedYield` even when the invocation's `remainingMillis`, not the slice, ended it; a `problem` stop (a journal write failing in the body) counts in `stalls.deaths` only. |
| **3. `park` stops the body from running and is honoured on every later claim** | The hook returns `Park`. The handler is invoked 0 times and the Invocation is never read. H is parked, with `failedPark`, epoch + 1 and `lastEnd: parked`. The result is suspended with the `ActivationParked` cause, T is deleted, and a poll returns the suspension. The caller's items commit atomically: a failing caller condition means no park and no write. Then a deferred completion, a clock fire, a child result delivery, a redelivered stale hint and a full sweep each leave it parked, without invoking the body or the hook. An explicit resume invokes the hook with `predecessor.disposition = "parked"`. `Park` again: still no body. Resume and `Continue`: the body runs. A cooperative interrupt of a parked execution leads to a cleanup claim with `cancelling: true`: `Continue` runs compensation, and `Park` parks again with `cancel` kept, after which a resume consults the hook again. A takeover image with `pending: "explicit"`, and a ready release after a resume or cooperative interrupt that arrived while the predecessor ran (it then suspended, or yielded at its deadline): `Park` is overridden once (counter), and the next claim honours it. A hook park made while cancelling: H is `parked` with `failedPark` and `cancel` kept; an automatic wake leaves it, a second `interrupt` is a no-op, a `resume` leads to a cleanup claim, `interruptUnsafe` settles it, a poll returns the suspension, and a `cancelChildren` delivery to such a child makes it ready once. A reader with an earlier release's schema handles the same row. `interruptUnsafe` settles without a hook call. Park from an expired takeover image. A reader with an earlier release's schema decodes the parked result. |
| **4. The hook runs on replay** | Start, suspend on a deferred, complete it, wake. The hook is invoked twice (`run`, then `wake`), and the activity before the suspension executes once (cached on replay). Handoff and takeover replays also invoke the hook. Hard-stop settlement doesn't. |

Supporting unit tests:

* **Request planner snapshots** (`Transitions.test.ts`). Exact items and guards for continue, park and deferral. Engine items first, with cancellation reasons mapped by position after ORM expansion (a caller entity with a unique constraint). No update of a physical key. The new attributes on Yield, Park, Block, Renew and Finish.
* **Refusals** (`EDD-9193`): a decision of the wrong shape, an item on a store entity, an item on an undeclared table, a reason that is too long, a decision that throws when read.
* **Attribution** (§7.3): an engine-position cancellation counts as a claim conflict, a caller-position one as a caller loss; `OptimisticLockError` on a caller's versioned item with H unchanged counts as a caller loss, and the same error after a concurrent H change as a claim conflict; `UniqueConstraintViolation` and `ItemNotFound` from caller items go to a deferral when H is unchanged, and `UniqueConstraintViolation` from a caller sentinel while H also changed counts as a claim conflict (the H re-read); `TooManyItems` (a `DynamoError`) on a transaction with caller items goes to a deferral, not a storage error; a spent `conflicts` budget whose final loss was a claim conflict stays a retryable `WorkflowStorageError`; a throttling error stays a storage error; a `DynamoValidationError` from a caller's condition (an unaliased reserved word) goes to a deferral at once when H is unchanged, and so does a `ValidationError` of an application entity whose type only starts with `Wf1`; a caller condition that keeps losing on an 800 ms slice retries twice and defers while the budget can still send the deferral, since each retry is budgeted for the backoff it takes, and defers when the claim's round trip left less than `minBodyMs`; a single transient conflict on a caller item is retried, not deferred; and a claim transaction taking 2,050 ms of a 4,000 ms slice defers at the first delivery rather than retrying into `WorkflowDeadline`. The tests with tight margins move the clock only to a sleep the drive waits on, or from a fault, never while the drive awaits real work such as a digest. Each conflict backoff stays within the bound the rule assumes (`Storage.test.ts`). The guide's hook (`test/GuideActivation.test.ts`) parks on a hold placed between its read and the claim's send, and audits an idle timed yield but not one that wrote a journal entry.
* **Hook presence**: `activation` set with no `Hook` provided, under options typed as plain `Options`, fails acquisition with `EDD-9187`. A `Hook` provided with `Layer.succeed` rather than `ActivationHook.layer` is refused at acquisition (`EDD-9187`). A declared table whose layer isn't provided fails the hook layer with `EDD-9187` (`activation.tables`).
* **Failures** (`EDD-9194`): a typed failure, a defect, a timeout on `timeoutMs` with an uninterruptible hook (the invocation isn't held), a synchronous hook that answers after `timeoutMs` (live clock), an item that is too large, too many items (the `DynamoError` route). Each defers by `retryMs`, `drive` returns `yielded`, and the supervisor stays healthy.
* **Budgets.** A hook cut short by the invocation's budget leads to `WorkflowDeadline` with nothing sent, no count and no deferral; one cut short by `timeoutMs` defers. A claim with less than `minBodyMs` left after the hook isn't sent. The lease and the body's slice start after the hook, so a claim reached with a nearly spent slice still gives the body at least `minBodyMs`. A deadline handoff is `timedYield` after at least `minBodyMs` of body time and `interrupt` after less, whichever bound ended it. Without `activation`, the slice still starts at `activate`, and the default `minBodyMs` still classifies handoffs. With the default 30 s slice and a 4 s hook, the body gets the slice less the reserve from the commit, 25 s, and with a caller reporting 27 s it gets 18 s. A committed claim whose ownership read-back crosses the drive's first cap still runs its body, and so does one whose reply was lost and whose reconciling read crosses it. A caller whose `remainingMillis` always reports 2 s isn't renewed when the cap restarts, so the body hands off 1.5 s after the drive started, and a live countdown that runs into the reserve during the read-back still yields with no body run.
* **Carry-forward.** Every non-owner header replacement (wake, pin admission and release, delivery flags, cancel request, callback completion) keeps `journal`, `claimJournal`, `lastOwner`, `lastEnd`, `stallDeaths` and `stallYields`. Every fenced owner write restates `claimJournal`. A replacement with an earlier release's schema during an activation is repaired by the next renewal, and an owner death before it reports no progress.
* **Planner reads.** A retain-versioned caller entity's retained-history `query` passes `requireBudget`. A versioned caller put without a condition on the hook's read loses a concurrent update inside one engine attempt (pinning the documented limit), and one conditioned on that read doesn't.
* **Request counts** (`SweepBudget.test.ts` and the #298 counts): identical without a hook and with a hook that returns `Continue` with no items.
* **Tracing** (`Tracing.test.ts`): the hook span as a child of `Workflow.Activate`, and its attributes, the `previous` link's disposition, and a park's `activationTrace` linked after a resume.
* **Capacity coverage**: `Workflow.ActivationHook`, nested under `Workflow.Claim`, and `Workflow.ActivationDefer`.
* **Compatibility**: header fixtures of the earlier releases (ready, running with an expired lease, parked) follow the predecessor rules of §12. A replacement with an earlier release's schema drops the fields. An earlier worker's automatic wake (a deferred completion, a clock fire, a child delivery) leaves a hook park parked. A header with an unknown `lastEnd` decodes and reports no predecessor.
* **Configuration and types**: `timeoutMs`, `minBodyMs` and `retryMs` validation (`EDD-9187`); `activation: {}` is valid on a store with `activationSliceMs: 10000, handoffReserveMs: 5000` (derived defaults). A `*.types.test.ts` showing that `layer({ activation })` requires `ActivationHook.Hook` and `layer({})` doesn't, and that a misspelled `activation`, or a misspelled key inside it, doesn't compile.
* **Lambda** (`Lambda.test.ts`): a deferral and a park are acknowledged, and the deferred ticket's `MODIFY` record is filtered as future.

**Connected tests** run against DynamoDB Local on :8295, in separate worker processes through `test/helpers/worker.ts`. The worker gains a `hook` command (account, park or fail). Its items write an accounting entity on a second table in the same DynamoDB Local, through the application's own `DynamoClient.make`. The existing `claim` barrier (before or after) still matches the claim transaction, since its Execution put is still `running`. The park transaction needs a new `parkClaim` barrier.

**Implementation note:** the cross-process scenarios are in `test/connected.activation-processes.test.ts`. The application side (an accounting entity keyed by execution, kind and epoch, on a table whose schema sets `escapeKeys: true`, with a row key holding a space and `#`) is `test/helpers/HookApp.ts`, shared by the worker and the coordinator; each hook call is reported to the coordinator over IPC. The `parkClaim` barrier matches an Execution put that is `parked` with `lastEnd: parked`. The coordinator process completes the deferred and sends the `resume` and `interrupt` itself, and drives each claim in a fresh worker. Acceptance 2 runs in process, with a controlled slice rather than a controlled worker clock: `test/connected.activation-hook.test.ts` has the hook see idle timed yields, the count rising and progress resetting it, and `test/connected.lineage.test.ts` pins the same attributes on the real header without a hook, with deaths counted across processes. Other in-process connected tests in `test/connected.activation-hook.test.ts` cover items committed once per claim, a deferral on a caller's taken unique value read from DynamoDB's own reasons, and the parked row.

| Acceptance | Connected scenario |
| --- | --- |
| 1 | Process A runs a `hold` job and is SIGKILLed. Process B claims with the account hook, pauses at the **before-claim** barrier (hook done, nothing sent) and is SIGKILLed. Process C takes over, and its hook sees A; there is one accounting row for A. C pauses at the **after-claim** barrier and is SIGKILLed. Process D sees C only. Rows A and C exist exactly once, read back through real ORM reads. |
| 2 | With a controlled worker clock and a short slice, a replay-only job yields. The header carries `lastEnd: timedYield` and an unchanged `journal`, and the next hook reports no progress. An `apply` step committed before the next yield advances the marker, and the stall row resets. |
| 3 | The park hook parks a job, and the caller's row commits in the same real transaction. A second process drives the stale hint, runs a scheduled sweep and completes the job's deferred: no handler event, and the job stays parked. A third process resumes it, and the hook is consulted again. Also the cooperative-interrupt and hard-interrupt variants. |
| 4 | Kill after RecordActivity (the existing barrier). The takeover replay invokes the hook with `takeover`, and the external sink sees the activity once. |

The connected suite also covers the deferral against the real index (with a small `retryMs`, the ticket reappears on the GSI after the delay) and an application table in the same transaction under `escapeKeys: true`. **Implementation note:** the deferral test uses `retryMs: 10000`, long enough that a sweep from a freshly started worker process runs before the ticket is due, and asserts that it did.

## 15. Diagnostic codes

These are allocated in `DESIGN.md` § Diagnostic Code Registry on this branch:

* **`EDD-9193`**: workflow activation hook decision. The hook returned something the engine refuses to send: not a decision, an item that isn't a transaction descriptor, an item on a table the hook didn't declare, an item on a workflow store entity, or a park reason that isn't a string of at most 1,024 UTF-8 bytes. Nothing is claimed, and the ticket is deferred by `activation.retryMs`.
* **`EDD-9194`**: workflow activation hook failure. The hook failed, died or outlived its own `activation.timeoutMs`, DynamoDB refused its items, or their conditions kept failing. A hook cut short by the invocation's budget is not a failure (§9). Nothing is claimed, and the ticket is deferred by `activation.retryMs`.

The configuration settings (`activation`, `activation.timeoutMs`, `activation.minBodyMs`, `activation.retryMs` and `activation.tables`, plus a `Hook` not built by `ActivationHook.layer`) reuse `EDD-9187`. A reason that is too long is `EDD-9193`, not `EDD-9191`, because it's a misuse of the hook, not a protocol domain.

## 16. Named limits

* The hook is invoked at least once per committed claim, and may run for claims that never commit, routinely so with duplicate hints. Only its returned items commit exactly once (D23).
* The marker lags by up to `renewMs` on owner death (§5). Progress means confirmed progress: a journal write interrupted at a handoff after DynamoDB applied it isn't counted.
* `ownerDeath` includes a `problem` stop, such as one journal write still throttled after the ORM's retries (§4, D25).
* Caller items must be in the workflow table's account and region. They share DynamoDB's transaction limits with the engine's 2 or 3 items.
* A worker without the hook, or a worker of a release before this one (1.49.0 to 1.50.1), consumes predecessors silently. Any process of those releases that replaces H drops the new attributes, and its `pause` drops a pending explicit request (§12).
* An explicit `resume` of a **ready** execution is a no-op today, so a resume racing a claim that parks is lost. Resume after the park commits.
* A hook-parked execution is retained until it is resumed or hard-interrupted.
* A cooperative interrupt of a hook-parked execution runs the body until its next suspension point, unless the hook parks it again (§6.3, §6.4). A hook that parks while cancelling leaves the cancellation pending until an explicit wake. Only `interruptUnsafe` stops it without running anything.
* A deferral delays signals that arrive meanwhile by up to `retryMs`, and a persistently failing hook blocks cooperative cancellation (§9).
* Caller items may only write tables declared in `ActivationHook.layer(…, { tables })`. A declared table whose layer is missing fails when the hook layer is built, not at compile time (§2).
* A guarded (versioned or unique) caller item's version check fences only the ORM's own planner read, not the hook's (§7.2).
* A hook that reads pays for those reads on each losing driver of a duplicate hint too (§13).
* With `activation` configured, a claim is not sent with less than `minBodyMs` of body time left, so an invocation's tail leaves more work to the next one (§9).
* A claim retry is budgeted for the slowest round trip its delivery has seen, so a retry slower than every earlier attempt can still run out of budget before it defers, leaving the ticket due for that delivery; when retries are consistently slower than each delivery's first attempt, every delivery can end that way. So can one with a `minBodyMs` below a store round trip, which leaves no room for the header re-read and the deferral (§7.3).
* On a deployment whose invocations are shorter than `timeoutMs + minBodyMs + handoffReserveMs`, a hook that hangs is always cut short by the budget, so it is never deferred and runs again at each invocation (§9). The guide says to size `timeoutMs` to the invocation.
* A synchronous hook holds the event loop, so `timeoutMs` can't cut it short. Its late decision is refused as a timeout (§9), but one that runs on into `handoffReserveMs` leaves no budget to send the deferral: `drive` returns `WorkflowDeadline`, the ticket stays due, and the hook runs again at each delivery for as long as it overruns. The engine doesn't guard against it, since only the hook can stop holding the loop. The guide says to keep a hook's synchronous work well under `timeoutMs`.
* A park overridden by a pending resume still commits its items with the claim, so an item recording the park must depend on `resumeRequested` (§6.4).
* A hook park made while cancelling keeps the cancellation pending. A second `interrupt` is a no-op, so only a `resume` or `interruptUnsafe` reopens it, and a child that a terminal parent's `cancelChildren` woke and the hook parked again has no one left to wake it (§6.4).

## 17. Scoping decisions for the owner

Each item is marked in, out or changed against the issue's proposal, with a recommendation.

| # | Question | Options | Recommendation | Why |
| --- | --- | --- | --- | --- |
| D1 | When the hook runs | (a) inside the claim attempt, before the commit; (b) after the claim, under the lease | **(a)**. **Changed** from the issue's literal "after the claim". | Only (a) can put caller writes in the claim transaction (item 3) without an extra request or an acknowledgement window. |
| D2 | Atomicity mechanisms | items in the claim transaction; a fenced write after the claim; both | **The claim transaction only.** The fenced write is **out**. | The fenced write costs 1 to 2 extra requests per activation and needs a bounded unacknowledged list. Nothing in the use case needs it. [The activation fence](workflow-activation-fence.md) adds a check for later application writes and stream appends in the claim itself. |
| D3 | Durable predecessor until acknowledged (item 4) | a stored unacknowledged list; derive it from the header image, with the committed claim as the acknowledgement | **Derive it.** **Changed.** | Exactly-once acknowledgement by construction, and no list that grows without bound in a crash loop. |
| D4 | Predecessor shape | a single `Option<Predecessor>`; a list | **Single**, as in the issue | Under D3, at most one displaced activation is ever unacknowledged. |
| D5 | Dispositions | the issue's three; add `suspended`, `parked` and `blocked` | **Add the three.** **In**, beyond the issue. | Every activation ending needs a value (§4), and "resumed after my park" matters to a park policy. `ownerDeath` is defined as a lease that expired without a handoff. |
| D6 | Journal marker | A (watermark), B (epoch stamp), C to E (§5) | **A**, with B optional. **Changed** wording: A is no longer called exact. | Zero cost, and it counts every journal write the run saw commit, which is what timed yields need. It misses a write interrupted at a handoff after DynamoDB applied it, erring towards "no progress". B buys exactness on death for one more item per journal write. |
| D7 | What counts as progress | activities only; every journal row the owner writes | **Every journal row the owner writes** (activities, receipts, clocks, child links, its own deferreds, queue offers) | A body that only signals or starts children is making progress too. |
| D8 | Parked representation | reuse `parked` + `failedPark` (Block's shape); a new state | **Reuse** | A new state literal fails the earlier releases' decoder, and every transition would need a case for it. Old workers, automatic wakes and explicit resume already honour the existing state. |
| D9 | Resume API | Effect's `resume`; a new `WorkflowDriver.resume(key)` by name | **Effect's `resume`.** A management call by name is **out**. | It already maps to the explicit wake. Add a call by name later if operators need one without the workflow definition. |
| D10 | Park while cancelling | override it to continue; don't call the hook on cleanup claims; honour it, the hook deciding with `cancelling` | **Honour it.** **Changed** from "override". | Overriding reopens the crash loop for a body that kills its owner: every cleanup and takeover claim has `cancel != none`, the body never reaches the suspension point where the interrupt is delivered, and it would rerun without end (Effect's default `interrupt` and `cancelChildren` both take this path). Honoured, the park keeps the cancellation pending, the next explicit wake consults the hook again, and `interruptUnsafe` always settles it. |
| D11 | Hook failure or timeout | defer the ticket by `retryMs`; fail open; fail closed; leave the ticket due | **Defer** | No hot loop, no false `ownerDeath` or `timedYield`, and no policy decided by the engine. |
| D12 | Surfacing failures | metric, span and log, with `drive` returning `yielded`; or add the two errors to `DriverError` and count them in `SweepStats.errors` | **Metric, span and log** | No public type change, and a deferred ticket is a handled outcome. The two error classes aren't exported either, since no public signature carries them. |
| D13 | Where the hook is configured | a plain value in `Options`; a `Context.Service` plus timing in `Options.activation`, with `Backend.layer` requiring the service when configured | **Service plus timing.** **Changed.** | The items need their tables' services, so the hook must be built in a layer. The service is opaque, so only `ActivationHook.layer` builds it, with the captured context and tables. The typed requirement, plus an `EDD-9187` refusal at acquisition (missing, or not built by the layer), prevents a silently missing or hollow hook. Declared tables aren't type-checked, since every table's tag requires `TableConfig`; a missing table layer fails the hook layer with `EDD-9187`. |
| D14 | Hard-stop settlement | no hook; a hook without a veto | **No hook** | No body runs, and nothing should veto a hard stop. |
| D15 | Enforcing the hook across the fleet | document it; stamp `hooked` on H and refuse unhooked claims | **Document it** | Enforcement would strand executions when a hook is removed on purpose. |
| D16 | Legacy rows without the new fields | no predecessor; `disposition: "unknown"` | **No predecessor** (owner death is still reported) | The engine shouldn't fabricate a predecessor, or add a union member that exists only for a migration window. |
| D17 | Writing the new header fields without a hook | always; only with `activation` | **Always** | About 110 bytes and no requests, and predecessors and the counts are accurate from the first hooked claim. |
| D18 | No-progress counts kept by the engine | add `stallDeaths` and `stallYields` on H with a fixed rule (§5.1); one combined streak; leave all accounting to the application | **In**, two counts with the fixed rule. **Changed** from out. | The claim already rewrites H and holds the predecessor and the marker, so the counts cost about 25 bytes and no request, and the common hook becomes a pure function. Two counts, because a death can come from the storage layer (D25) and deserves a higher threshold than an idle yield. Left to the application, every claim pays a read and a transactional write (twice the WCU) and needs `tables`. Other policies still keep their own counts through items. |
| D19 | Park from a takeover image | allow; refuse | **Allow** | That is the "owner dies repeatedly" case. |
| D20 | Queue consumer claims | run the hook there too; workflow claims only | **Workflow claims only** | Queue items aren't executions, and they have their own attempts and dead letters. |
| D21 | Cooperative interrupt of a hook-parked execution | run the body until the next suspension point, as for any parked execution; settle it without running the body | **As for any parked execution**, with the cleanup claim consulting the hook (D10) | Cancellation semantics stay uniform, and the hook may park again. An application that must run nothing uses `interruptUnsafe`. Making cooperative cancel skip the body would need a new cancellation path. |
| D22 | Hook time and the body's slice | keep the hook inside the body's slice with every timeout a failure; or: a timeout set by the invocation's budget is `WorkflowDeadline`, a `minBodyMs` floor before the send, the body's slice measured from the commit, and a deadline handoff after less than `minBodyMs` of body time recorded as `interrupt` | **The second.** The floor, the slice restart and the budget rule apply only with `activation` configured; the classification uses the default `minBodyMs` without it. **In**, new. | The drive's own cap moves with the slice (§9), bounded by the caller's `remainingMillis`. Otherwise a claim reached late in a batch commits with almost no body time, hands off at once and records `timedYield` with no progress, a false stall the engine makes and the very signal the hook parks on, and a healthy hook cut short there is deferred and reported as failing. Classifying by which bound ended the slice instead would make every Lambda deadline handoff `interrupt`, since `remainingMillis` usually binds there. Without `activation`, today's timing stays, including claims sent with 1 ms of budget. |
| D23 | What "reported exactly once" means (acceptance 1) | the hook is called exactly once per predecessor; the hook's items commit exactly once, with the hook called at least once | **Items exactly once.** **Changed** from the issue's wording. | A call can't be exactly once: a crash or a lost race after the hook and before the commit loses the call's outcome, and duplicate hints make such races routine. Test 1(a) expects A to be reported again. Exactly once applies to what commits. |
| D24 | `Park` on an image with a pending explicit resume | honour it (the resume is consumed); override it once; refuse the claim | **Override once**, exposing `resumeRequested`. **In**, new. | A park writes `pending: "none"`, so honouring it drops the operator's resume silently; `pause` refuses to park in the same case, and keeps `pending: "explicit"` when it requeues so the next claim sees it (§6.4). The claim clears `pending`, so the override costs one activation per explicit wake. |
| D25 | A `problem` stop (one engine call failing in the body) | report it as `ownerDeath`; write a best-effort Yield with a new `lastEnd` | **Report it as `ownerDeath`**, counted in `stalls.deaths` apart from idle yields (D18), and document it. **In**, new. | A write after a storage failure would usually fail too, and an owner whose authority is uncertain shouldn't write. The guide warns that sustained throttling can look like repeated deaths, and the sample parks on deaths at a higher threshold. |

D1 to D21 keep their numbers. This revision changed the recommendation of D10 and D18, the rationale of D6, D12, D13, D17 and D21, and added D22 to D25.

## 18. Review notes

Findings from the design review not applied as proposed, one sentence each:

* **Storing the slice the predecessor actually had**, so the hook can discount starved yields: not added as an attribute, because the release already measures its body time and records a deadline handoff after less than `minBodyMs` as `interrupt` (D22), which keeps starved yields out of `timedYield` and out of the counts.
* **A durable disposition for a `problem` stop**, distinct from owner death: not applied (D25), because it needs a write after a storage failure from an owner whose authority is uncertain, which would usually fail as well.
* **Making the hook failure the service method's public error type**: not applied, because with the service opaque there is no public method, so both error classes stay internal (D12).
* **Honouring `Park` while cancelling only when the predecessor is `ownerDeath`**: not chosen, because a body whose replay outlives its slice loops the same way through timed yields, so the hook decides in every case (D10).
* **Applying the minimum body budget and the slice restart without `activation`**: left out, because the no-hook path must keep today's timing and requests, and starved yields matter only to a hook (D22).
* **Guarding against a synchronous hook that overruns its timeout into the reserve**: not done in code, because a synchronous hook holds the event loop and only the hook can stop doing so; it is a named limit instead (§16), and the guide says to keep a hook's synchronous work well under `timeoutMs`.
