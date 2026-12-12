import { Cause, Context, Effect, Exit, Layer, Schema, Tracer } from "effect"
import { PersistedQueue } from "effect/persistence"
import { DurableDeferred, type DurableQueue, type WorkflowEngine } from "effect/workflow"
import type { DriverError } from "../Errors.js"
import { WorkflowStorageError } from "../Errors.js"
import { WorkflowDriver } from "../WorkflowDriver.js"
import { bridgeOf } from "./DriverBridge.js"
import { cleanWorkerContext, workerRuntimeContext } from "./Live.js"
import { FiniteTake, isEmpty } from "./QueueStore.js"
import { digestTarget } from "./Storage.js"

type QueueCodecServices<P extends Schema.Top, S extends Schema.Top, E extends Schema.Top> =
  | P["EncodingServices"]
  | P["DecodingServices"]
  | S["EncodingServices"]
  | E["EncodingServices"]

const isDriverError = (error: unknown): error is DriverError =>
  typeof error === "object" &&
  error !== null &&
  "_tag" in error &&
  typeof error._tag === "string" &&
  (error._tag.startsWith("Workflow") || error._tag === "DispatchError")

export function queueConsumer<P extends Schema.Top, S extends Schema.Top, E extends Schema.Top, R>(
  queue: DurableQueue.DurableQueue<P, S, E>,
  handler: (payload: P["Type"]) => Effect.Effect<S["Type"], E["Type"], R>,
): Layer.Layer<
  never,
  DriverError,
  | WorkflowDriver
  | WorkflowEngine.WorkflowEngine
  | PersistedQueue.PersistedQueueFactory
  | R
  | QueueCodecServices<P, S, E>
> {
  return Layer.effectDiscard(
    Effect.gen(function* () {
      const name = `DurableQueue/${queue.name}`
      const driver = yield* WorkflowDriver
      const bridge = yield* bridgeOf(driver, "QueueConsumer")
      const persisted = yield* PersistedQueue.make({
        name,
        schema: Schema.Struct({
          token: DurableDeferred.Token,
          traceId: Schema.String,
          spanId: Schema.String,
          sampled: Schema.Boolean,
          payload: queue.payloadSchema,
        }),
      })
      const context = cleanWorkerContext(
        yield* Effect.context<WorkflowEngine.WorkflowEngine | R | QueueCodecServices<P, S, E>>(),
      )
      const consume = persisted
        .take((decoded) => {
          // The generic Struct type also admits optional/mutable schema variants.
          const item = decoded as {
            readonly token: DurableDeferred.Token
            readonly payload: P["Type"]
            readonly traceId: string
            readonly spanId: string
            readonly sampled: boolean
          }
          return Effect.suspend(() => handler(item.payload)).pipe(
            Effect.exit,
            Effect.flatMap((exit) =>
              Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
                ? Effect.failCause(exit.cause as Cause.Cause<never>)
                : DurableDeferred.done(queue.deferred, { token: item.token, exit }),
            ),
            Effect.withSpan(
              "Workflow.QueueHandler",
              {
                parent: Tracer.externalSpan({
                  traceId: item.traceId,
                  spanId: item.spanId,
                  sampled: item.sampled,
                }),
              },
              { captureStackTrace: false },
            ),
          )
        })
        .pipe(
          Effect.as(true),
          Effect.updateContext((caller: Context.Context<FiniteTake>) =>
            Context.merge(
              context,
              Context.merge(workerRuntimeContext(caller), Context.pick(FiniteTake)(caller)),
            ),
          ),
          Effect.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause as Cause.Cause<never>)
            for (const reason of cause.reasons) {
              if (Cause.isFailReason(reason)) {
                if (isEmpty(reason.error)) return Effect.succeed(false)
                if (isDriverError(reason.error.cause)) return Effect.fail(reason.error.cause)
              }
              if (Cause.isDieReason(reason) && isDriverError(reason.defect))
                return Effect.fail(reason.defect)
            }
            return digestTarget(name).pipe(
              Effect.flatMap((target) =>
                Effect.fail(
                  new WorkflowStorageError({
                    operation: "QueueConsume",
                    target,
                    cause: { _tag: "QueueConsumerFailure" },
                    retryable: false,
                    uncertain: false,
                  }),
                ),
              ),
            )
          }),
        )
      yield* Effect.acquireRelease(bridge.register(name, consume), (remove) => Effect.sync(remove))
    }),
  )
}
