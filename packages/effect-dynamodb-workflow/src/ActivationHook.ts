import { Context, Effect, Layer, Option } from "effect"
import type { EventStore, Table, Transaction } from "effect-dynamodb"
import { WorkflowConfigError } from "./Errors.js"
import {
  defectCode,
  HandlerFailed,
  type HookInternals,
  hookStorage,
  registerHook,
  withoutDriverStorage,
} from "./internal/HookInternals.js"

/** Why this activation was claimed. The same values as the span attribute "workflow.reason". */
export type Reason = "run" | "wake" | "handoff" | "takeover" | "cleanup"

/** How the previous activation of this execution ended. */
export type PredecessorDisposition =
  /** Its lease expired without a handoff: crash, kill, lost authority, storage outage. */
  | "ownerDeath"
  /** It handed off at its deadline after at least `minBodyMs` of body time. */
  | "timedYield"
  /**
   * It handed off because it was interrupted locally: registration withdrawal,
   * worker shutdown, a deadline handoff after less than `minBodyMs` of body
   * time, an interrupt-only body exit, or no registration at run time.
   */
  | "interrupt"
  /**
   * Its body suspended: parked and later woken, or requeued on a pending signal,
   * resume or cancellation, including a body the engine stopped for an oversize payload.
   */
  | "suspended"
  /** This hook parked it and someone resumed it explicitly. */
  | "parked"
  /**
   * The engine parked it for an oversize payload and someone resumed it. A block
   * that a pending resume or cancellation requeued instead is `suspended`.
   */
  | "blocked"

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
  /** True while a cooperative cancellation is pending or delivering. Park is still honoured. */
  readonly cancelling: boolean
  /**
   * True when a resume or cooperative interrupt arrived while the predecessor ran. Park is then
   * overridden once: the body runs, and the park's `writes` commit with the claim.
   */
  readonly resumeRequested: boolean
  /** Monotonic journal-progress marker as of this claim. */
  readonly journal: number
  /**
   * Predecessors that died, and timed yields without a journal entry, counting this claim's.
   * Journal progress resets both, except that a death always adds to `deaths`.
   */
  readonly stalls: { readonly deaths: number; readonly idleYields: number }
  readonly predecessor: Option.Option<Predecessor>
}

/** A transaction item the claim (or park) commits with the engine's own. */
export type Write = EventStore.AppendWriteOp | Transaction.TransactWriteUpdateOp

export type Decision =
  | { readonly _tag: "Continue"; readonly writes?: ReadonlyArray<Write> }
  | { readonly _tag: "Park"; readonly reason?: string; readonly writes?: ReadonlyArray<Write> }

/** Claim the execution and run its body, committing `writes` with the claim. */
export const Continue = (options?: { readonly writes?: ReadonlyArray<Write> }): Decision =>
  options?.writes === undefined
    ? { _tag: "Continue" }
    : { _tag: "Continue", writes: options.writes }

/**
 * Park the execution instead of claiming it, committing `writes` with the park.
 * Only an explicit resume or a cooperative interrupt reopens it. Pollers and
 * joiners read `reason`, so keep personal data out of it.
 */
export const Park = (options?: {
  readonly reason?: string
  readonly writes?: ReadonlyArray<Write>
}): Decision => ({
  _tag: "Park",
  ...(options?.reason !== undefined && { reason: options.reason }),
  ...(options?.writes !== undefined && { writes: options.writes }),
})

declare const HookTypeId: unique symbol
/** Opaque. Only {@link layer} builds it, with the handler's captured context and declared tables. */
export type HookService = { readonly [HookTypeId]: typeof HookTypeId }

export class Hook extends Context.Service<Hook, HookService>()(
  "@effect-dynamodb/workflow/ActivationHook",
) {}

const tableError = new WorkflowConfigError({
  operation: "ActivationHook.layer",
  setting: "activation.tables",
})

/**
 * Builds the hook. The handler runs with the context the layer was built in.
 * The handler and its unbound items get `BlobStore`, `Compression` and
 * `ShardLayouts` from this layer, never from whoever calls the driver.
 * Declare every table the hook may write in `tables`. The layer captures
 * those table services for the workflow client's transaction. A missing
 * service fails the layer with `WorkflowConfigError` (`EDD-9187`, setting
 * `activation.tables`). A bound stream keeps its physical table name.
 */
export const layer = <E, R>(
  onActivation: (activation: Activation) => Effect.Effect<Decision, E, R>,
  options?: { readonly tables?: ReadonlyArray<Table.Table> },
): Layer.Layer<Hook, WorkflowConfigError, R> =>
  Layer.effect(
    Hook,
    Effect.gen(function* () {
      const captured = yield* Effect.context<R>()
      let services = hookStorage(captured) as Context.Context<never>
      const tableKeys = new Set<string>()
      for (const table of options?.tables ?? []) {
        if (typeof table !== "object" || table === null || table._tag !== "Table")
          return yield* tableError
        const config = yield* Effect.serviceOption(table.Tag)
        if (Option.isNone(config)) return yield* tableError
        services = Context.add(services, table.Tag, config.value) as Context.Context<never>
        tableKeys.add(table.Tag.key)
      }
      const invoke: HookInternals["invoke"] = (activation, driver) =>
        Effect.suspend(() => onActivation(activation)).pipe(
          Effect.catchCause((cause) => {
            const kind = cause.reasons.some((reason) => reason._tag === "Fail")
              ? "failure"
              : cause.reasons.some((reason) => reason._tag === "Die")
                ? "defect"
                : "interrupt"
            const code = kind === "defect" ? defectCode(cause) : undefined
            return Effect.fail(new HandlerFailed({ kind, ...(code && { code }) }))
          }),
          Effect.updateContext<never, R>(
            (current) =>
              Context.merge(
                Context.merge(withoutDriverStorage(current), captured),
                driver,
              ) as Context.Context<R>,
          ),
        )
      const service = Object.freeze({}) as HookService
      registerHook(service, { invoke, services, tableKeys })
      return service
    }),
  )
