import { Effect, Schedule, Schema } from "effect"
import { PersistedQueue } from "effect/persistence"
import { Activity, DurableClock, DurableDeferred, DurableQueue, Workflow } from "effect/workflow"
import { route } from "./ConnectedClient.js"

export const Job = Workflow.make("Job", {
  payload: { id: Schema.String, mode: Schema.String, value: Schema.String },
  success: Schema.String,
  error: Schema.String,
  idempotencyKey: ({ id }) => id,
})

export const Jobs = DurableQueue.make({
  name: "Jobs",
  payload: { id: Schema.String },
  success: Schema.String,
  idempotencyKey: ({ id }) => id,
})

export const Callback = DurableDeferred.make("answer", { success: Schema.String })

export const routes = { Job: route }
export const timerDelay = 350

export type Event = {
  readonly name: string
  readonly attempt?: number
  readonly key?: string
  readonly value?: unknown
}

export const handler = (
  report: (event: Event) => Effect.Effect<void>,
  external: (event: Event) => Effect.Effect<void>,
) =>
  Job.toLayer(({ id, mode, value }) =>
    Effect.gen(function* () {
      yield* report({ name: "handler" })
      switch (mode) {
        case "apply":
          return yield* Activity.make({
            name: "apply",
            success: Schema.String,
            execute: Effect.gen(function* () {
              const attempt = yield* Activity.CurrentAttempt
              const key = yield* Activity.idempotencyKey("apply", { includeAttempt: true })
              yield* external({ name: "apply", attempt, key })
              return value
            }),
          })
        case "retry":
          return yield* Activity.make({
            name: "try",
            success: Schema.String,
            error: Schema.String,
            execute: Effect.gen(function* () {
              const attempt = yield* Activity.CurrentAttempt
              yield* report({ name: "attempt", attempt })
              if (attempt === 1) return yield* Effect.fail("retry")
              return value
            }),
          }).pipe(Activity.retry({ times: 1, schedule: Schedule.spaced(timerDelay) }))
        case "sleep":
          yield* DurableClock.sleep({ name: "positive", duration: timerDelay })
          return value
        case "hold":
          yield* external({ name: "hold" })
          return value
        case "detached":
          yield* Job.execute(
            { id: `child-${id}`, mode: "plain", value },
            { discard: true, detached: true },
          )
          return value
        case "signal":
          yield* DurableDeferred.succeed(Callback, {
            token: DurableDeferred.tokenFromExecutionId(Callback, {
              workflow: Job,
              executionId: value,
            }),
            value: "stale signal",
          })
          return value
        case "nested-take":
          return yield* Activity.make({
            name: "nested-take",
            success: Schema.String,
            execute: Effect.gen(function* () {
              const queue = yield* PersistedQueue.make({ name: "nested", schema: Schema.String })
              return yield* queue
                .take((item) => Effect.succeed(item))
                .pipe(
                  Effect.catch(() => report({ name: "take-refused" }).pipe(Effect.as("refused"))),
                )
            }),
          })
        case "terminal-success":
        case "terminal-failure":
          yield* Workflow.addFinalizer((exit) =>
            Activity.make({
              name: "terminal-finalizer",
              execute: report({ name: "terminal-finalizer", value: exit._tag }),
            }),
          )
          if (mode === "terminal-failure") return yield* Effect.fail(value)
          return value
        case "cleanup-linked":
        case "cleanup-detached":
        case "cleanup-offer":
        case "cleanup-callback":
        case "cleanup": {
          yield* Workflow.addFinalizer(() =>
            Activity.make({ name: "cancel-cleanup", execute: external({ name: "cleanup" }) }),
          )
          const completion = yield* DurableDeferred.await(Callback)
          if (mode === "cleanup-offer") return yield* DurableQueue.process(Jobs, { id })
          if (mode === "cleanup-callback") {
            yield* DurableDeferred.succeed(Callback, {
              token: DurableDeferred.tokenFromExecutionId(Callback, {
                workflow: Job,
                executionId: "other-execution",
              }),
              value: "unwanted callback",
            })
          }
          if (mode === "cleanup-linked" || mode === "cleanup-detached") {
            yield* Job.execute(
              { id: `child-${id}`, mode: "plain", value },
              { discard: true, detached: mode === "cleanup-detached" },
            )
          }
          yield* Activity.make({
            name: "after-cleanup-callback",
            execute: report({ name: "callback-body" }),
          })
          return completion
        }
        case "wait":
          return yield* DurableDeferred.await(Callback)
        case "queue":
          return yield* DurableQueue.process(Jobs, { id })
        default:
          return value
      }
    }),
  )
