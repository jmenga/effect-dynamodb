import { Context, type Effect } from "effect"
import type { DispatchError, DriverError, ExecutionKey } from "./Errors.js"

export type Hint = {
  readonly v: 1
  readonly workId: string
  readonly generation: string
}

export interface Dispatcher {
  readonly notify: (hint: Hint) => Effect.Effect<void, DispatchError>
}

export type DriveOptions = {
  readonly remainingMillis?: () => number
}

export type SweepOptions = DriveOptions & {
  readonly maxPages?: number
  readonly maxClaims?: number
  readonly pageSize?: number
  readonly concurrency?: number
}

export type Disposition = "advanced" | "yielded" | "stale" | "early" | "queue-notified"

export type SweepStats = {
  readonly pages: number
  readonly examined: number
  readonly advanced: number
  readonly stale: number
  readonly early: number
  readonly yielded: number
  readonly queueNotified: number
  readonly errors: number
  readonly oldestDueMs: number
}

export type DriverService = {
  readonly drive: (hint: Hint, options?: DriveOptions) => Effect.Effect<Disposition, DriverError>
  readonly sweep: (options?: SweepOptions) => Effect.Effect<SweepStats, DriverError>
  readonly run: (
    options?: SweepOptions & {
      readonly intervalMs?: number
      /** Maximum delay between successive idle sweeps. Set to intervalMs for a fixed delay. */
      readonly maxIdleIntervalMs?: number
    },
  ) => Effect.Effect<never, DriverError>
  readonly redrive: (
    queue: string,
    id: string,
  ) => Effect.Effect<"reopened" | "ineligible", DriverError>
  readonly forget: (
    key: ExecutionKey,
  ) => Effect.Effect<"marked" | "ineligible" | "absent" | "forgotten", DriverError>
}

export class WorkflowDriver extends Context.Service<WorkflowDriver, DriverService>()(
  "@effect-dynamodb/workflow/WorkflowDriver",
) {}
