import { Cause, Context, Duration, Effect, Exit, Fiber, Latch, Option, type Schema } from "effect"
import { PersistedQueue } from "effect/persistence"
import { ConsumedCapacity } from "effect-dynamodb"
import { type DriverError, WorkflowConfigError, WorkflowDeadline } from "../Errors.js"
import type { Execution } from "./Execution.js"
import { currentActivation, currentInstance, requestStop } from "./Live.js"
import { checkedInt, component, itemId } from "./Protocol.js"
import { type Claim, claimLost, currentClaim, QueueClaim } from "./QueueClaim.js"
import { queueStorage } from "./QueueStorage.js"
import {
  digestTarget,
  leaseRemaining,
  operation,
  type Storage,
  sampleTime,
  signalMetrics,
} from "./Storage.js"
import { badWire } from "./Wire.js"

type Handoff = { claim?: Claim; failure?: PersistedQueue.PersistedQueueError }

class QueueHandoff extends Context.Service<QueueHandoff, Handoff>()(
  "@effect-dynamodb/workflow/QueueHandoff",
) {}

type TakeBudget = {
  expired: boolean
  claimed: boolean
  readonly requireBudget: Effect.Effect<void, WorkflowDeadline>
  active?: { readonly claim: Claim; readonly stopRenewal: () => void } | undefined
}

export class FiniteTake extends Context.Service<FiniteTake, TakeBudget>()(
  "@effect-dynamodb/workflow/FiniteTake",
) {}

export function stopTake(budget: TakeBudget) {
  budget.expired = true
  if (!budget.active) return
  budget.active.claim.gate.accepting = false
  budget.active.stopRenewal()
}

const empty = Symbol("QueueEmpty")
export const isEmpty = (error: PersistedQueue.PersistedQueueError) => error.cause === empty

const queueError = (message: string, cause: unknown) =>
  new PersistedQueue.PersistedQueueError({ message, cause })

const stopActivation = Effect.fnUntraced(function* (error: DriverError) {
  const run = yield* currentActivation
  if (!run) return false
  const instance = yield* currentInstance
  if (run.accepting) requestStop(run, { kind: "problem", error }, instance)
  return true
})

const failQueue = Effect.fnUntraced(function* (message: string, error: DriverError) {
  if (yield* stopActivation(error)) return yield* Effect.interrupt
  return yield* queueError(message, error)
})

export const makeQueueFactory = Effect.gen(function* () {
  const factory = yield* PersistedQueue.makeFactory
  return PersistedQueue.PersistedQueueFactory.of({
    make: <S extends Schema.Constraint>(options: Parameters<typeof factory.make<S>>[0]) =>
      factory.make(options).pipe(
        Effect.map((queue) => ({
          ...queue,
          take: <A, E, R>(
            f: (
              value: S["Type"],
              metadata: { readonly id: string; readonly attempts: number },
            ) => Effect.Effect<A, E, R>,
          ) =>
            Effect.suspend(() => {
              const handoff: Handoff = {}
              const take = queue
                .take((value, metadata) =>
                  Effect.suspend(
                    (): Effect.Effect<A, E | PersistedQueue.PersistedQueueError, R> => {
                      const claim = handoff.claim
                      if (!claim)
                        return failQueue("Missing queue claim", badWire("QueueTake", "QueueItem"))
                      return Effect.suspend(() => f(value, metadata)).pipe(
                        Effect.provideService(QueueClaim, claim),
                      )
                    },
                  ),
                )
                .pipe(Effect.provideService(QueueHandoff, handoff))
              return Effect.uninterruptibleMask((restore) =>
                Effect.gen(function* () {
                  const exit = yield* Effect.exit(restore(take))
                  if (handoff.failure) return yield* handoff.failure
                  return yield* exit
                }),
              )
            }),
        })),
      ),
  })
})

export function queues(storage: Storage, execution: Execution, slices: number) {
  const settings = storage.settings
  const waiting = new Map<string, { readonly latch: Latch.Latch; count: number }>()
  const wake = (name: string) =>
    Effect.sync(() => {
      const waiter = waiting.get(name)
      waiting.delete(name)
      waiter?.latch.openUnsafe()
    })
  const durable = queueStorage(storage, execution, slices, wake)

  const settleFailure = (handoff: Handoff | undefined, error: DriverError) =>
    Effect.sync(() => {
      if (handoff) handoff.failure = queueError("Queue settlement was not confirmed", error)
    }).pipe(
      Effect.andThen(signalMetrics("QueueSettlement", error._tag)),
      Effect.andThen(
        handoff ? Effect.void : Effect.logWarning("Queue settlement failed", error._tag),
      ),
    )

  const store = PersistedQueue.PersistedQueueStore.of({
    offer: (options) =>
      durable.offer(options).pipe(Effect.catch((error) => failQueue("Queue offer failed", error))),

    take: (options) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.withFiber((taker) =>
          Effect.gen(function* () {
            if ((yield* currentActivation) || (yield* currentClaim)) {
              return yield* queueError(
                "Queue takes require an independent worker. Use DurableQueue.process in workflows.",
                new WorkflowConfigError({ operation: "QueueTake", setting: "independentWorker" }),
              )
            }
            const handoff = Option.getOrUndefined(yield* Effect.serviceOption(QueueHandoff))
            const finite = Option.getOrUndefined(yield* Effect.serviceOption(FiniteTake))
            yield* component(options.name, 128, "queueName").pipe(
              Effect.mapError((error) => queueError("Invalid queue", error)),
            )
            yield* checkedInt(options.maxAttempts, "queueMaxAttempts", 1).pipe(
              Effect.mapError((error) => queueError("Invalid take policy", error)),
            )
            while (true) {
              if (handoff?.failure) return yield* handoff.failure
              if (finite?.expired) return yield* Effect.interrupt
              // Subscribe before reading, so an offer made during the walk cannot
              // slip between the last empty query and the wait.
              const waiter = waiting.get(options.name) ?? { latch: Latch.makeUnsafe(), count: 0 }
              waiting.set(options.name, waiter)
              waiter.count++
              const found = yield* durable
                .find(options.name, options.maxAttempts, restore, finite?.requireBudget)
                .pipe(
                  Effect.flatMap((found) =>
                    found || finite
                      ? Effect.succeed(found)
                      : restore(waiter.latch.await.pipe(Effect.timeoutOption("1 second"))).pipe(
                          Effect.as(undefined),
                        ),
                  ),
                  Effect.ensuring(
                    Effect.sync(() => {
                      waiter.count--
                      if (waiter.count === 0 && waiting.get(options.name) === waiter)
                        waiting.delete(options.name)
                    }),
                  ),
                  Effect.catch((error) => failQueue("Queue claim failed", error)),
                )
              if (!found) {
                if (finite) return yield* queueError("Queue has no eligible item", empty)
                continue
              }

              const { claim, attempts } = found
              if (handoff) handoff.claim = claim
              let retiring = false
              let unavailable = false
              const heartbeat = yield* Effect.forkDetach(
                Effect.interruptible(
                  Effect.gen(function* () {
                    while (!retiring && claim.gate.open) {
                      yield* Effect.sleep(settings.renewMs)
                      if (!retiring && claim.gate.open) yield* durable.renew(claim)
                    }
                  }).pipe(
                    Effect.tapError((error) => signalMetrics("QueueRenew", error._tag)),
                    Effect.ignore,
                    Effect.updateContext<never, never>(ConsumedCapacity.detachContext),
                  ),
                ),
              )
              if (finite) {
                finite.claimed = true
                finite.active = { claim, stopRenewal: () => heartbeat.interruptUnsafe() }
              }
              const watchdog = yield* Effect.forkDetach(
                Effect.interruptible(
                  Effect.gen(function* () {
                    while (claim.gate.open) {
                      const left = leaseRemaining(claim.gate, yield* sampleTime, settings.skewMs)
                      if (left <= 0) {
                        claim.gate.open = false
                        heartbeat.interruptUnsafe()
                        if (!retiring) taker.interruptUnsafe()
                        yield* signalMetrics("QueueClaim", "abandoned")
                        return
                      }
                      yield* Effect.sleep(Math.max(1, Math.min(left, settings.watchMs, 250)))
                    }
                  }),
                ),
              )
              yield* Effect.addFinalizer((exit) =>
                Effect.gen(function* () {
                  retiring = true
                  claim.gate.accepting = false
                  heartbeat.interruptUnsafe()
                  const complete = Effect.gen(function* () {
                    // No new renew can begin. Join the in-flight renew before
                    // sampling the settlement fence and reading the exact ticket.
                    yield* Fiber.await(heartbeat)
                    if (unavailable) return
                    if (!claim.gate.open) return yield* claimLost(claim, "QueueSettlement")
                    if (Exit.isSuccess(exit)) {
                      yield* durable.settle(claim, { state: "completed" })
                    } else if (PersistedQueue.isDeadLetterCause(exit.cause)) {
                      yield* durable.settle(claim, { state: "failed", reason: "decode" })
                    } else if (Cause.hasInterruptsOnly(exit.cause)) {
                      yield* durable.settle(claim, {
                        state: "pending",
                        refund: true,
                        delay: Duration.zero,
                      })
                      return
                    } else if (attempts >= options.maxAttempts) {
                      yield* durable.settle(claim, { state: "failed", reason: "exhausted" })
                    } else {
                      const delay = yield* options.retryDelay(attempts)
                      yield* durable.settle(claim, { state: "pending", refund: false, delay })
                      return
                    }
                    yield* found.checkpoint.pipe(
                      Effect.catch((error) => signalMetrics("QueueOrder", error._tag)),
                    )
                  })
                  const worker = yield* Effect.forkDetach(Effect.interruptible(complete))
                  const left = leaseRemaining(claim.gate, yield* sampleTime, settings.skewMs)
                  const result = yield* Effect.interruptible(Fiber.await(worker)).pipe(
                    Effect.timeoutOption(Math.max(1, Math.min(left, settings.handoffReserveMs))),
                  )
                  claim.gate.open = false
                  if (finite?.active?.claim === claim) finite.active = undefined
                  watchdog.interruptUnsafe()
                  if (Option.isNone(result)) {
                    worker.interruptUnsafe()
                    return yield* settleFailure(
                      handoff,
                      new WorkflowDeadline({
                        operation: "QueueSettlement",
                        target: yield* digestTarget(itemId(claim.key)),
                        handoffKnown: false,
                      }),
                    )
                  }
                  const outcome = result.value
                  if (Exit.isFailure(outcome)) {
                    const failure = outcome.cause.reasons.find(Cause.isFailReason)
                    yield* settleFailure(
                      handoff,
                      failure?.error ?? badWire("QueueSettlement", "QueueItem"),
                    )
                  }
                }),
              )
              if (finite?.expired) {
                stopTake(finite)
                return yield* Effect.interrupt
              }
              const element = yield* restore(
                operation("QueueDecode", itemId(claim.key), durable.load(claim)),
              ).pipe(
                Effect.tapError(() =>
                  Effect.sync(() => {
                    unavailable = true
                  }),
                ),
                Effect.catch((error) => failQueue("Queue value unavailable", error)),
              )
              return { id: claim.key.itemId, attempts, element }
            }
          }),
        ),
      ),

    cleanup: (options) =>
      operation("QueueCleanup", "queue", durable.cleanup(options)).pipe(
        Effect.catch((error) => failQueue("Queue cleanup failed", error)),
      ),
  })

  return { ...durable, store, wake }
}

export type Queues = ReturnType<typeof queues>
