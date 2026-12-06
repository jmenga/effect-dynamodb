import { Data } from "effect"

export type ExecutionKey = {
  readonly workflowName: string
  readonly executionId: string
}

type Operation = {
  readonly operation: string
}

export class WorkflowConfigError extends Data.TaggedError("WorkflowConfigError")<
  Operation & { readonly setting: string }
> {
  readonly code = "EDD-9187"
}

export class WorkflowRevisionError extends Data.TaggedError("WorkflowRevisionError")<
  Operation & {
    readonly workflowName?: string
    readonly revision?: string
    readonly queueName?: string
  }
> {
  readonly code = "EDD-9188"
}

export class WorkflowWireError extends Data.TaggedError("WorkflowWireError")<
  Operation & {
    readonly entity: string
    readonly field?: string
    readonly wire?: number
    readonly cause?: unknown
  }
> {
  readonly code = "EDD-9189"
}

export class WorkflowExpired extends Data.TaggedError("WorkflowExpired")<Operation & ExecutionKey> {
  readonly code = "EDD-9190"
}

export class WorkflowLimitError extends Data.TaggedError("WorkflowLimitError")<
  Operation & { readonly component: string }
> {
  readonly code = "EDD-9191"
}

export class WorkflowPayloadTooLarge extends Data.TaggedError("WorkflowPayloadTooLarge")<
  Operation & { readonly entity: string; readonly field: string; readonly cause: unknown }
> {
  readonly code = "EDD-9192"
}

export class WorkflowStorageError extends Data.TaggedError("WorkflowStorageError")<
  Operation & {
    readonly target: string
    readonly cause: unknown
    readonly retryable: boolean
    readonly uncertain: boolean
  }
> {}

export class WorkflowOwnershipLost extends Data.TaggedError("WorkflowOwnershipLost")<
  Operation & { readonly target: string; readonly epoch: number }
> {}

export class WorkflowDeadline extends Data.TaggedError("WorkflowDeadline")<
  Operation & { readonly target?: string; readonly handoffKnown: boolean }
> {}

export class DispatchError extends Data.TaggedError("DispatchError")<{
  readonly transport: string
  readonly cause: unknown
}> {}

export class WorkflowInputError extends Data.TaggedError("WorkflowInputError")<
  Operation & { readonly field: string }
> {}

export type DriverError =
  | WorkflowConfigError
  | WorkflowRevisionError
  | WorkflowWireError
  | WorkflowExpired
  | WorkflowLimitError
  | WorkflowPayloadTooLarge
  | WorkflowStorageError
  | WorkflowOwnershipLost
  | WorkflowDeadline
  | DispatchError
  | WorkflowInputError
