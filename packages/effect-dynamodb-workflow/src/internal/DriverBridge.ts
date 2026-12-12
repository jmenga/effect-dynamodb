import { Effect, type Option } from "effect"
import type { Entity } from "effect-dynamodb"
import { type DriverError, WorkflowConfigError, type WorkflowDeadline } from "../Errors.js"
import type { Disposition, DriveOptions, DriverService, Hint } from "../WorkflowDriver.js"
import type { FiniteTake } from "./QueueStore.js"

export type StreamRecord = Entity.StreamRecordLike & {
  readonly dynamodb?:
    | (Entity.StreamRecordLike["dynamodb"] & { readonly SequenceNumber?: string })
    | undefined
}

export type Consume = Effect.Effect<boolean, DriverError, FiniteTake>
type DriverBridge = {
  readonly reserveMs: number
  readonly checkHealth: () => Effect.Effect<void, WorkflowDeadline>
  readonly streamHint: (record: StreamRecord) => Effect.Effect<Option.Option<Hint>, DriverError>
  readonly driveBatch: (
    hint: Hint,
    options: DriveOptions,
  ) => Effect.Effect<Disposition, DriverError>
  readonly register: (queueName: string, one: Consume) => Effect.Effect<() => void, DriverError>
}

const bridges = new WeakMap<DriverService, DriverBridge>()

export function bindDriver(driver: DriverService, bridge: DriverBridge) {
  bridges.set(driver, bridge)
  return driver
}

export const bridgeOf = Effect.fnUntraced(function* (driver: DriverService, operation: string) {
  const bridge = bridges.get(driver)
  if (!bridge) return yield* new WorkflowConfigError({ operation, setting: "WorkflowDriver" })
  return bridge
})
