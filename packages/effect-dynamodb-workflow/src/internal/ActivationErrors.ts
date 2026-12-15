import { Data } from "effect"

/**
 * Kept internal and out of `DriverError` (design #302 §2, D12): no public
 * signature carries these, and `drive` handles both by deferring the ticket.
 * They appear only as the hook span's error status and in the structured
 * warning, where the code is the public contract.
 */

/** What a refused decision broke (design #302 §7.4). */
export type RefusalProblem = "decision" | "write" | "table" | "store" | "reason"

export class WorkflowActivationRefused extends Data.TaggedError("WorkflowActivationRefused")<{
  readonly operation: string
  readonly target: string
  readonly problem: RefusalProblem
}> {
  readonly code = "EDD-9193"
}

/** Why a hook call failed; the original error is never kept here. */
export type FailureCause =
  | "HookFailure"
  | "HookDefect"
  | "HookInterrupted"
  | "HookTimeout"
  | "CallerItemsRefused"
  | "CallerConditionsLost"

export class WorkflowActivationFailed extends Data.TaggedError("WorkflowActivationFailed")<{
  readonly operation: string
  readonly target: string
  readonly cause: { readonly _tag: FailureCause; readonly code?: string }
}> {
  readonly code = "EDD-9194"
}
