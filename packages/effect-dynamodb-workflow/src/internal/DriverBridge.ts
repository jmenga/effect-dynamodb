import type { Effect, Option } from "effect"
import type { Entity } from "effect-dynamodb"
import type { DriverError } from "../Errors.js"
import type { Disposition, DriveOptions, DriverService, Hint } from "../WorkflowDriver.js"
import type { FiniteTake } from "./QueueStore.js"

export type StreamRecord = Entity.StreamRecordLike & {
  readonly dynamodb?:
    | (Entity.StreamRecordLike["dynamodb"] & { readonly SequenceNumber?: string })
    | undefined
}

export type Consume = Effect.Effect<boolean, DriverError, FiniteTake>
export const DriverBridge: unique symbol = Symbol.for("@effect-dynamodb/workflow/DriverBridge")

export type BoundDriver = DriverService & {
  readonly [DriverBridge]: {
    readonly reserveMs: number
    readonly streamHint: (record: StreamRecord) => Effect.Effect<Option.Option<Hint>, DriverError>
    readonly driveBatch: (
      hint: Hint,
      options: DriveOptions,
    ) => Effect.Effect<Disposition, DriverError>
    readonly register: (queueName: string, one: Consume) => Effect.Effect<() => void, DriverError>
  }
}

export const bridgeOf = (driver: DriverService) => (driver as BoundDriver)[DriverBridge]
