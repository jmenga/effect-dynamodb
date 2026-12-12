import { it } from "@effect/vitest"
import {
  Cause,
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Schema,
  SchemaGetter,
} from "effect"
import { PersistedQueue } from "effect/persistence"
import { TestClock } from "effect/testing"
import { Activity, DurableDeferred, DurableQueue, Workflow } from "effect/workflow"
import { DynamoError } from "effect-dynamodb"

import { expect } from "vitest"
import { DynamoWorkflow, WorkflowDriver, WorkflowOwnershipLost } from "../src/index.js"
import { frozenAt } from "./helpers/ControlledClock.js"
import { config, entity, hint, memory, route } from "./helpers/Memory.js"
import { historyHandler, populateHistory, protectedCount } from "./helpers/ProtectedQueue.js"

const fast = { ...config, routes: {} }
const persisted = (name = "jobs", maxAttempts = 2) =>
  PersistedQueue.make({ name, schema: Schema.NumberFromString, maxAttempts })
const cleanup = { timeToLive: Duration.zero, failedTimeToLive: undefined }
const only = <A>(rows: readonly A[]) => {
  expect(rows).toHaveLength(1)
  return rows[0]!
}

it.effect("keeps delayed offers and retries early when the projected wall clock lags", () => {
  const env = memory(fast)
  return Effect.gen(function* () {
    const clock = yield* Clock.Clock
    const at = (millis: number) => frozenAt(clock, millis, millis - 250)
    const queue = yield* persisted()
    const store = yield* PersistedQueue.PersistedQueueStore
    const driver = yield* WorkflowDriver
    yield* queue
      .offer(1, { id: "delayed", delay: Duration.nanos(99_500_000n) })
      .pipe(Effect.provideService(Clock.Clock, at(1000)))
    const original = env.ticket("queue", "delayed")
    expect(yield* driver.drive(original).pipe(Effect.provideService(Clock.Clock, at(1099)))).toBe(
      "early",
    )
    yield* Effect.scoped(
      store
        .take({
          name: "jobs",
          maxAttempts: 2,
          retryDelay: () => Effect.succeed(Duration.millis(100)),
        })
        .pipe(Effect.andThen(Effect.fail("retry"))),
    ).pipe(Effect.provideService(Clock.Clock, at(1100)), Effect.flip)
    const retry = env.ticket("queue", "delayed")
    expect(yield* driver.drive(retry).pipe(Effect.provideService(Clock.Clock, at(1199)))).toBe(
      "early",
    )
    expect(yield* driver.drive(retry).pipe(Effect.provideService(Clock.Clock, at(1200)))).toBe(
      "queue-notified",
    )
  }).pipe(Effect.provide(env.backend, { local: true }))
})

it.effect("bounds protected queue cleanup and resumes beyond the oldest page", () => {
  const env = memory({ ...config, routes: { History: route } })
  const live = historyHandler().pipe(Layer.provideMerge(env.backend))
  return Effect.gen(function* () {
    yield* populateHistory((id) => Effect.sync(() => env.ticket("run", id)), TestClock.adjust(1))
    const store = yield* PersistedQueue.PersistedQueueStore
    const inspected = () =>
      env.table
        .take()
        .filter(
          ({ command, input }) =>
            command === "TransactGetItems" &&
            JSON.stringify(input.TransactItems).includes("Wf1QueueItem"),
        ).length
    env.table.take()
    yield* store.cleanup(cleanup)
    expect(inspected()).toBe(32)
    expect(env.rows("QueueItem")).toHaveLength(protectedCount + 1)
    yield* TestClock.adjust(1)
    yield* store.cleanup(cleanup)
    expect(inspected()).toBe(2)
    expect(env.rows("QueueItem")).toHaveLength(protectedCount)
    expect(env.rows("QueueItem").every((row) => row.itemId?.S !== "tail")).toBe(true)
  }).pipe(Effect.provide(live, { local: true }))
})

it.effect("retains per-offer dedup, visibility and tail sequence across reopen and cleanup", () => {
  const env = memory({ ...fast, skewMs: 5 }, { shards: 2, slices: 2 })
  return Effect.gen(function* () {
    const queue = yield* persisted()
    const store = yield* PersistedQueue.PersistedQueueStore
    const driver = yield* WorkflowDriver
    yield* queue.offer(1, { id: "same", delay: Duration.millis(10) })
    const initial = env.ticket("queue", "same")
    yield* queue.offer(99, { id: "same", deduplicate: "untilExecuted" })
    yield* queue.offer(3, { id: "infinite", delay: Duration.infinity })
    expect(env.rows("QueueItem")).toHaveLength(1)
    expect(env.ticket("queue", "same")).toEqual(initial)
    expect(yield* driver.drive(initial)).toBe("early")
    yield* TestClock.adjust(14)
    expect(yield* driver.drive(initial)).toBe("early")
    yield* TestClock.adjust(1)
    expect(yield* driver.drive(initial)).toBe("queue-notified")
    expect(
      yield* queue.take((value, metadata) => Effect.succeed([value, metadata.attempts])),
    ).toEqual([1, 1])
    const old = only(env.rows("QueueItem")).incarnation?.S
    yield* queue.offer(2, { id: "next" })
    yield* queue.offer(99, { id: "same" })
    expect(only(env.rows("QueueOrder")).itemId?.S).toBe("next")
    yield* queue.offer(3, { id: "same", deduplicate: "untilExecuted" })
    expect(env.rows("QueueItem").find((row) => row.itemId?.S === "same")?.incarnation?.S).not.toBe(
      old,
    )
    expect(yield* queue.take((value) => Effect.succeed(value))).toBe(2)
    expect(yield* queue.take((value) => Effect.succeed(value))).toBe(3)
    yield* store.cleanup(cleanup)
    expect(env.rows("QueueItem")).toHaveLength(2)
    yield* TestClock.adjust(5)
    yield* store.cleanup(cleanup)
    expect(env.rows("QueueItem")).toHaveLength(0)
    expect(env.rows("QueueValue")).toHaveLength(0)
    expect(env.rows("DueWork")).toHaveLength(0)
    expect(only(env.rows("QueueSequence")).lastSequence?.N).toBe("3")
    expect(
      env.table.requests
        .filter(({ command }) => command === "Query")
        .some(({ input }) => input.ConsistentRead === true && !input.IndexName),
    ).toBe(true)
  }).pipe(Effect.provide(env.backend, { local: true }))
})

it.effect("uses actual raw take policy, refunds interruption and parks infinite retries", () => {
  const env = memory(fast)
  return Effect.gen(function* () {
    const store = yield* PersistedQueue.PersistedQueueStore
    const name = "raw"
    const id = "retry"
    const delays: number[] = []
    const taking = store.take({
      name,
      maxAttempts: 4,
      retryDelay: (attempts) =>
        Effect.sync(() => {
          delays.push(attempts)
          return attempts === 1 ? Duration.nanos(2_500_000n) : Duration.infinity
        }),
    })
    const offer = (id: string) => store.offer({ name, id, element: null, isCustomId: true })
    yield* offer(id)
    yield* Effect.scoped(taking.pipe(Effect.andThen(Effect.interrupt))).pipe(Effect.exit)
    expect(only(env.rows("QueueItem")).attempts?.N).toBe("0")
    expect(delays).toEqual([])
    yield* Effect.scoped(
      taking.pipe(
        Effect.flatMap((item) => {
          expect(item.attempts).toBe(1)
          return Effect.fail("retry")
        }),
      ),
    ).pipe(Effect.exit)
    expect(only(env.rows("QueueItem")).visibleAt?.N).toBe("3")
    expect(delays).toEqual([1])
    yield* TestClock.adjust(3)
    yield* Effect.scoped(
      taking.pipe(
        Effect.flatMap((item) => {
          expect(item.attempts).toBe(2)
          return Effect.fail("retry")
        }),
      ),
    ).pipe(Effect.exit)
    expect(only(env.rows("QueueItem")).visibleAt).toBeUndefined()
    expect(env.rows("DueWork")).toHaveLength(0)
    expect(delays).toEqual([1, 2])
    yield* offer("tail")
    const taken = yield* Effect.scoped(taking)
    expect(taken).toEqual({ id: "tail", attempts: 1, element: null })
  }).pipe(Effect.provide(env.backend, { local: true }))
})

it.effect(
  "dead-letters poison data, continues with a fresh claim, and redrives at the tail",
  () => {
    const env = memory(fast)
    return Effect.gen(function* () {
      const store = yield* PersistedQueue.PersistedQueueStore
      const driver = yield* WorkflowDriver
      const queue = yield* persisted()
      yield* store.offer({
        name: "jobs",
        id: "poison",
        element: { wrong: "type" },
        isCustomId: true,
      })
      yield* queue.offer(2, { id: "good" })
      expect(yield* queue.take((value) => Effect.succeed(value))).toBe(2)
      const poison = () => env.rows("QueueItem").find((row) => row.itemId?.S === "poison")
      expect(poison()?.lastFailureKind?.S).toBe("decode")
      expect(poison()?.attempts?.N).toBe("1")
      const original = poison()?.incarnation
      yield* store.cleanup(cleanup)
      expect(only(env.rows("QueueItem")).itemId?.S).toBe("poison")
      yield* queue.offer(3, { id: "ahead" })
      expect(yield* driver.redrive("jobs", "poison")).toBe("reopened")
      expect(yield* driver.redrive("jobs", "poison")).toBe("ineligible")
      expect(poison()?.incarnation).toEqual(original)
      expect(poison()?.attempts?.N).toBe("0")
      expect(yield* queue.take((value) => Effect.succeed(value))).toBe(3)
      yield* queue.offer(4, { id: "behind" })
      expect(yield* queue.take((value) => Effect.succeed(value))).toBe(4)
      expect(poison()?.state?.S).toBe("failed")
      yield* store.cleanup({ ...cleanup, failedTimeToLive: Duration.zero })
      expect(env.rows("QueueItem")).toHaveLength(0)
      expect(env.rows("QueueValue")).toHaveLength(0)
    }).pipe(Effect.provide(env.backend, { local: true }))
  },
)

it.effect(
  "reconciles dropped queue offer, claim, renew and ack replies at their committed epochs",
  () => {
    const env = memory(fast)
    return Effect.gen(function* () {
      const queue = yield* persisted()
      const release = yield* Deferred.make<void>()
      const claimed = yield* Deferred.make<void>()
      env.faults.afterWrite = (items) => items.some((row) => entity(row) === "Wf1QueueValue")
      yield* queue.offer(9, { id: "loss" })
      expect(env.faults.afterWrite).toBeUndefined()
      env.faults.afterWrite = (items) => items.some((row) => row.claimEpoch?.N === "1")
      const work = yield* queue
        .take((value) =>
          Deferred.succeed(claimed, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as(value),
          ),
        )
        .pipe(Effect.forkScoped)
      yield* Deferred.await(claimed)
      expect(env.faults.afterWrite).toBeUndefined()
      const ticket = env.ticket("queue", "loss")
      // The renewal runs on the claim's heartbeat fiber, so wait for its write to reach the hook
      // rather than assuming it has committed once the clock has moved.
      let renewed!: () => void
      const renewal = new Promise<void>((resolve) => {
        renewed = resolve
      })
      env.faults.afterWrite = (items) => {
        const hit = items.some((row) => row.leaseUntil?.N === "1100")
        if (hit) renewed()
        return hit
      }
      yield* TestClock.adjust(100)
      yield* Effect.promise(() => renewal)
      expect(env.faults.afterWrite).toBeUndefined()
      expect(env.ticket("queue", "loss").generation).not.toBe(ticket.generation)
      env.faults.afterWrite = (items) => items.some((row) => row.state?.S === "completed")
      yield* Deferred.succeed(release, undefined)
      expect(yield* Fiber.join(work)).toBe(9)
      const item = only(env.rows("QueueItem"))
      expect(item.state?.S).toBe("completed")
      expect(item.attempts?.N).toBe("1")
      expect(item.claimEpoch?.N).toBe("1")
      expect(env.rows("QueueOrder")).toHaveLength(0)
      expect(env.faults.afterWrite).toBeUndefined()
    }).pipe(Effect.scoped, Effect.provide(env.backend, { local: true }))
  },
)

const Jobs = DurableQueue.make({
  name: "Jobs",
  payload: { value: Schema.String },
  success: Schema.String,
  error: Schema.String,
  idempotencyKey: ({ value }) => value,
})
const Producer = Workflow.make("Producer", {
  payload: { value: Schema.String },
  success: Schema.String,
  error: Schema.String,
  idempotencyKey: ({ value }) => value,
})
const producer = Producer.toLayer(({ value }) => DurableQueue.process(Jobs, { value }))

it.effect(
  "registers a finite consumer, delivers a typed business failure and protects source dedup until forgotten",
  () => {
    const env = memory({ ...fast, routes: { Producer: route }, retentionMs: 0 })
    const live = Layer.merge(
      producer,
      DynamoWorkflow.queueConsumer(Jobs, () => Effect.fail("business")),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const store = yield* PersistedQueue.PersistedQueueStore
      const id = yield* Producer.execute({ value: "source" }, { discard: true })
      expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
      expect(env.run(id).state?.S).toBe("parked")
      const item = env.ticket("queue")
      expect(yield* driver.drive(item)).toBe("advanced")
      expect(yield* driver.drive(item)).toBe("stale")
      expect(only(env.rows("QueueItem")).state?.S).toBe("completed")
      yield* store.cleanup(cleanup)
      expect(env.rows("QueueValue")).toHaveLength(1)
      yield* driver.drive(env.ticket("run", id))
      expect(yield* Effect.flip(Producer.execute({ value: "source" }))).toBe("business")
      yield* driver.drive(env.ticket("in", id))
      yield* driver.drive(env.ticket("out", id))
      expect(yield* driver.forget({ workflowName: "Producer", executionId: id })).toBe("marked")
      yield* store.cleanup(cleanup)
      expect(env.rows("QueueValue")).toHaveLength(0)
    }).pipe(Effect.provide(live, { local: true }))
  },
)

it.effect(
  "runs the actual replicated upstream worker and rejects the old claim after redelivery",
  () => {
    const env = memory({ ...fast, routes: { Producer: route } })
    const live = producer.pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const first = yield* Deferred.make<void>()
      const second = yield* Deferred.make<void>()
      const oldReturn = yield* Deferred.make<void>()
      const newReturn = yield* Deferred.make<void>()
      const stale = yield* Deferred.make<Exit.Exit<void>>()
      const id = yield* Producer.execute({ value: "replicated" }, { discard: true })
      yield* driver.drive(env.ticket("run", id))
      const itemId = only(env.rows("QueueItem")).itemId!.S!
      const deferred = DurableDeferred.make(`DurableQueue/Jobs/${itemId}`, {
        success: Schema.String,
      })
      const token = DurableDeferred.tokenFromExecutionId(deferred, {
        workflow: Producer,
        executionId: id,
      })
      let calls = 0
      env.faults.beforeWrite = (items) =>
        items.some((row) => row.claimEpoch?.N === "1" && Number(row.leaseUntil?.N) > 1000)
          ? Effect.never
          : Effect.void
      yield* DurableQueue.makeWorker(
        Jobs,
        () =>
          Effect.gen(function* () {
            if (++calls === 1) {
              return yield* Effect.uninterruptible(
                Effect.gen(function* () {
                  yield* Deferred.succeed(first, undefined)
                  yield* Deferred.await(oldReturn)
                  const exit = yield* Effect.exit(
                    DurableDeferred.done(deferred, { token, exit: Exit.succeed("old") }),
                  )
                  yield* Deferred.succeed(stale, exit)
                  return "old"
                }),
              )
            }
            yield* Deferred.succeed(second, undefined)
            yield* Deferred.await(newReturn)
            return "new"
          }),
        { concurrency: 2 },
      ).pipe(Effect.forkScoped)
      yield* Deferred.await(first)
      expect(only(env.rows("QueueItem")).claimEpoch?.N).toBe("1")
      yield* TestClock.adjust(1000)
      yield* Deferred.await(second)
      expect(only(env.rows("QueueItem")).claimEpoch?.N).toBe("2")
      yield* Deferred.succeed(oldReturn, undefined)
      const rejected = yield* Deferred.await(stale)
      expect(Exit.isFailure(rejected) && Cause.hasDies(rejected.cause)).toBe(true)
      expect(env.rows("DeferredExit")).toHaveLength(0)
      expect(only(env.rows("QueueItem")).state?.S).toBe("processing")
      expect(only(env.rows("QueueItem")).attempts?.N).toBe("2")
      const acknowledged = yield* Deferred.make<void>()
      env.faults.afterWrite = (items) => {
        if (items.some((item) => item.state?.S === "completed")) {
          Deferred.doneUnsafe(acknowledged, Effect.void)
        }
        return false
      }
      yield* Deferred.succeed(newReturn, undefined)
      yield* Deferred.await(acknowledged)
      expect(only(env.rows("QueueItem")).state?.S).toBe("completed")
      expect(env.rows("DeferredExit")).toHaveLength(1)
      yield* driver.drive(env.ticket("run", id))
      expect(yield* Producer.execute({ value: "replicated" })).toBe("new")
      expect(calls).toBe(2)
    }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
  },
)

it.effect(
  "rejects an old successful scope's ack after takeover even when its local clock still permits it",
  () => {
    const env = memory(fast)
    return Effect.gen(function* () {
      const queue = yield* persisted()
      const first = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const second = yield* Deferred.make<void>()
      const finish = yield* Deferred.make<void>()
      const oldAck = yield* Deferred.make<void>()
      const sendAck = yield* Deferred.make<void>()
      const clock = yield* Clock.Clock
      // Model a stalled owner clock independently of the successor. Its
      // local gate remains open, so the strong storage fence rejects the ack.
      const frozen: Clock.Clock = {
        currentTimeMillisUnsafe: () => 0,
        currentTimeMillis: Effect.succeed(0),
        currentTimeNanosUnsafe: () => 0n,
        currentTimeNanos: Effect.succeed(0n),
        monotonicTimeNanosUnsafe: () => 0n,
        monotonicTimeNanos: Effect.succeed(0n),
        sleep: () => Effect.never,
      }
      yield* queue.offer(1, { id: "stale-ack" })
      const old = yield* queue
        .take(() =>
          Deferred.succeed(first, undefined).pipe(Effect.andThen(Deferred.await(release))),
        )
        .pipe(Effect.provideService(Clock.Clock, frozen), Effect.result, Effect.forkScoped)
      yield* Deferred.await(first)
      env.faults.beforeWrite = (items) => {
        if (!items.some((row) => row.state?.S === "completed")) return Effect.void
        env.faults.beforeWrite = undefined
        return Deferred.succeed(oldAck, undefined).pipe(Effect.andThen(Deferred.await(sendAck)))
      }
      yield* Deferred.succeed(release, undefined)
      yield* Deferred.await(oldAck)
      yield* TestClock.adjust(1000)
      const successor = yield* queue
        .take(() =>
          Deferred.succeed(second, undefined).pipe(Effect.andThen(Deferred.await(finish))),
        )
        .pipe(Effect.provideService(Clock.Clock, clock), Effect.forkScoped)
      yield* Deferred.await(second)
      yield* Deferred.succeed(sendAck, undefined)
      const result = yield* Fiber.join(old)
      expect(
        result._tag === "Failure" && result.failure.cause instanceof WorkflowOwnershipLost,
      ).toBe(true)
      if (result._tag === "Failure")
        expect(result.failure.cause).toMatchObject({ operation: "QueueAck", epoch: 1 })
      expect(only(env.rows("QueueItem"))).toMatchObject({
        state: { S: "processing" },
        claimEpoch: { N: "2" },
      })
      yield* Deferred.succeed(finish, undefined)
      yield* Fiber.join(successor)
      expect(only(env.rows("QueueItem")).state?.S).toBe("completed")
      const ack = env.table.requests
        .filter(({ command }) => command === "TransactWriteItems")
        .flatMap(({ input }) => input.TransactItems)
        .find(
          ({ Put }) => Put?.Item?.state?.S === "completed" && Put.Item.claimEpoch?.N === "1",
        )?.Put
      expect(ack).toBeDefined()
      expect(Object.values(ack?.ExpressionAttributeNames ?? {})).toEqual(
        expect.arrayContaining([
          "revision",
          "incarnation",
          "claimEpoch",
          "owner",
          "leaseUntil",
          "state",
        ]),
      )
    }).pipe(Effect.scoped, Effect.provide(env.backend, { local: true }))
  },
)

it.effect(
  "recovers a failure between deferred completion and ack and preserves the first exit",
  () => {
    const env = memory({ ...fast, routes: { Producer: route } })
    let calls = 0
    const live = Layer.merge(
      producer,
      DynamoWorkflow.queueConsumer(Jobs, () =>
        Effect.sync(() => (++calls === 1 ? "original" : "duplicate")),
      ),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Producer.execute({ value: "after-deferred" }, { discard: true })
      yield* driver.drive(env.ticket("run", id))
      env.faults.beforeWrite = (items) =>
        items.some((item) => item.state?.S === "completed")
          ? Effect.fail(new DynamoError({ operation: "TransactWriteItems", cause: "Ack was lost" }))
          : Effect.void
      expect(yield* Effect.flip(driver.drive(env.ticket("queue")))).toMatchObject({
        _tag: "WorkflowStorageError",
        operation: "QueueAck",
        uncertain: true,
      })
      const completion = only(env.rows("DeferredExit")).completionId?.S
      expect(only(env.rows("QueueItem")).state?.S).toBe("processing")
      env.faults.beforeWrite = undefined
      yield* TestClock.adjust(1000)
      expect(yield* driver.drive(env.ticket("queue"))).toBe("advanced")
      expect(calls).toBe(2)
      expect(only(env.rows("DeferredExit")).completionId?.S).toBe(completion)
      expect(only(env.rows("QueueItem")).attempts?.N).toBe("2")
      expect(only(env.rows("QueueItem")).state?.S).toBe("completed")
      yield* driver.drive(env.ticket("run", id))
      expect(yield* Producer.execute({ value: "after-deferred" })).toBe("original")
    }).pipe(Effect.provide(live, { local: true }))
  },
)

it.effect(
  "settles an expired final attempt under the next taker's policy and redrives without changing evidence",
  () => {
    const env = memory(fast)
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const queue = yield* persisted()
      const last = yield* persisted("jobs", 1)
      const claimed = yield* Deferred.make<void>()
      yield* queue.offer(1, { id: "expired" })
      yield* queue.offer(2, { id: "following" })
      env.faults.beforeWrite = (items) =>
        items.some((row) => row.claimEpoch?.N === "1" && Number(row.leaseUntil?.N) > 1000)
          ? Effect.never
          : Effect.void
      yield* queue
        .take(() => Deferred.succeed(claimed, undefined).pipe(Effect.andThen(Effect.never)))
        .pipe(Effect.forkScoped)
      yield* Deferred.await(claimed)
      yield* TestClock.adjust(1000)
      env.faults.beforeWrite = undefined
      expect(yield* last.take((value) => Effect.succeed(value))).toBe(2)
      const item = () => env.rows("QueueItem").find((row) => row.itemId?.S === "expired")
      const value = env.rows("QueueValue").find((row) => row.itemId?.S === "expired")
      expect(item()).toMatchObject({
        state: { S: "failed" },
        attempts: { N: "1" },
        claimEpoch: { N: "1" },
        lastFailureKind: { S: "exhausted" },
      })
      expect(yield* driver.redrive("jobs", "expired")).toBe("reopened")
      expect(env.rows("QueueValue").find((row) => row.itemId?.S === "expired")).toEqual(value)
      expect(
        yield* last.take((value, metadata) => Effect.succeed([value, metadata.attempts])),
      ).toEqual([1, 1])
      expect(item()?.claimEpoch?.N).toBe("2")
    }).pipe(Effect.scoped, Effect.provide(env.backend, { local: true }))
  },
)

it.effect("rejects a delayed cleanup transaction after an untilExecuted reopen", () => {
  const env = memory(fast)
  return Effect.gen(function* () {
    const store = yield* PersistedQueue.PersistedQueueStore
    const queue = yield* persisted()
    yield* queue.offer(1, { id: "reuse" })
    yield* queue.take(() => Effect.void)
    const cleanupPlanned = yield* Deferred.make<void>()
    const send = yield* Deferred.make<void>()
    env.faults.beforeTransaction = (input) => {
      if (input.TransactItems?.filter(({ Delete }) => !!Delete).length !== 3) return Effect.void
      env.faults.beforeTransaction = undefined
      return Deferred.succeed(cleanupPlanned, undefined).pipe(Effect.andThen(Deferred.await(send)))
    }
    const cleaning = yield* store.cleanup(cleanup).pipe(Effect.forkScoped)
    yield* Deferred.await(cleanupPlanned)
    yield* queue.offer(2, { id: "reuse", deduplicate: "untilExecuted" })
    yield* Deferred.succeed(send, undefined)
    yield* Fiber.join(cleaning)
    const item = only(env.rows("QueueItem"))
    expect(item.state?.S).toBe("pending")
    expect(only(env.rows("QueueValue")).incarnation).toEqual(item.incarnation)
    expect(yield* queue.take((value) => Effect.succeed(value))).toBe(2)
  }).pipe(Effect.scoped, Effect.provide(env.backend, { local: true }))
})

it.effect(
  "pages a strong order walk past delayed entries and resumes cleanup across queues",
  () => {
    const env = memory(fast)
    return Effect.gen(function* () {
      const store = yield* PersistedQueue.PersistedQueueStore
      const queue = yield* persisted()
      const voids = yield* PersistedQueue.make({ name: "void", schema: Schema.Void })
      for (let i = 0; i < 34; i++) yield* queue.offer(i, { id: `delayed-${i}`, delay: "1 second" })
      yield* queue.offer(99)
      expect(yield* queue.take((value) => Effect.succeed(value))).toBe(99)
      expect(
        env.table.requests
          .filter(({ command }) => command === "Query")
          .some(({ input }) => input.ConsistentRead && input.ExclusiveStartKey),
      ).toBe(true)
      yield* voids.offer(undefined, { id: "absent-element" })
      expect(yield* voids.take((value) => Effect.succeed(value))).toBeUndefined()
      yield* TestClock.adjust(1000)
      for (let i = 0; i < 34; i++) {
        yield* TestClock.adjust(1)
        expect(yield* queue.take((value) => Effect.succeed(value))).toBe(i)
      }
      yield* store.cleanup(cleanup)
      expect(env.rows("QueueItem")).toHaveLength(4)
      yield* store.cleanup(cleanup)
      expect(env.rows("QueueItem")).toHaveLength(0)
      expect(env.rows("QueueOrder")).toHaveLength(0)
      expect(env.rows("QueueSequence")).toHaveLength(2)
    }).pipe(Effect.provide(env.backend, { local: true }))
  },
)

it.effect(
  "uses upstream cleanup defaults of 30 days for completed items and indefinite for failed",
  () => {
    const env = memory(fast)
    return Effect.gen(function* () {
      const queue = yield* persisted("jobs", 1)
      yield* queue.offer(1, { id: "completed" })
      yield* queue.take(() => Effect.void)
      yield* queue.offer(2, { id: "failed" })
      yield* Effect.flip(queue.take(() => Effect.fail("failure")))
      const period = Duration.days(30)
      yield* TestClock.adjust(Duration.subtract(period, Duration.millis(1)))
      const queryCount = () =>
        env.table.requests.filter(({ command }) => command === "Query").length
      const before = queryCount()
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Layer.build(PersistedQueue.layerCleanup({ interval: "1 day" }))
          yield* Effect.yieldNow
        }),
      )
      expect(env.rows("QueueItem")).toHaveLength(2)
      // The first pass skips the lane when its cutoff is before the Unix epoch.
      expect(queryCount()).toBe(before)
      yield* TestClock.adjust(1)
      const cleaned = yield* Deferred.make<void>()
      env.faults.afterWrite = () => {
        if (env.rows("QueueItem").length === 1) Deferred.doneUnsafe(cleaned, Effect.void)
        return false
      }
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Layer.build(PersistedQueue.layerCleanup({ interval: "1 day" }))
          yield* Deferred.await(cleaned)
        }),
      )
      expect(only(env.rows("QueueItem")).itemId?.S).toBe("failed")
      expect(only(env.rows("DueWork")).kind?.S).toBe("queueFailed")
    }).pipe(Effect.provide(env.backend, { local: true }))
  },
)

it.effect(
  "reports unresolved settlement instead of returning the failed handler's domain error",
  () => {
    const env = memory(fast)
    return Effect.gen(function* () {
      const queue = yield* persisted()
      yield* queue.offer(1, { id: "uncertain-retry" })
      env.faults.beforeWrite = (items) =>
        items.some((row) => row.state?.S === "pending" && row.claimEpoch?.N === "1")
          ? Effect.fail(
              new DynamoError({ operation: "TransactWriteItems", cause: "Retry reply missing" }),
            )
          : Effect.void
      const failure = yield* Effect.flip(queue.take(() => Effect.fail("domain")))
      expect(failure).toMatchObject({
        _tag: "PersistedQueueError",
        cause: { _tag: "WorkflowStorageError", operation: "QueueRetry", uncertain: true },
      })
      expect(only(env.rows("QueueItem")).state?.S).toBe("processing")
      expect(only(env.rows("DueWork")).kind?.S).toBe("queue")
    }).pipe(Effect.provide(env.backend, { local: true }))
  },
)

it.effect("refuses nested generic takes before claiming the inner item", () => {
  const env = memory(fast)
  return Effect.gen(function* () {
    const outer = yield* persisted("outer")
    const inner = yield* persisted("inner")
    yield* outer.offer(1, { id: "outer" })
    yield* inner.offer(2, { id: "inner" })
    const result = yield* outer.take(() =>
      inner.take((value) => Effect.succeed(value)).pipe(Effect.result),
    )
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "PersistedQueueError", cause: { operation: "QueueTake" } },
    })
    expect(env.rows("QueueItem").find((row) => row.itemId?.S === "inner")).toMatchObject({
      state: { S: "pending" },
      attempts: { N: "0" },
    })
  }).pipe(Effect.provide(env.backend, { local: true }))
})

it.effect("refuses a generic take inside a workflow activity before claiming the item", () => {
  const env = memory({ ...fast, routes: { Producer: route } })
  let handled = 0
  const live = Producer.toLayer(() =>
    Activity.make({
      name: "take",
      success: Schema.String,
      execute: Effect.gen(function* () {
        const queue = yield* persisted()
        return yield* queue
          .take(() =>
            Effect.sync(() => {
              handled++
              return "taken"
            }),
          )
          .pipe(
            Effect.catch((error) =>
              Effect.succeed(error.cause instanceof Error ? error.cause.name : error._tag),
            ),
          )
      }),
    }),
  ).pipe(Layer.provideMerge(env.backend))
  return Effect.gen(function* () {
    const queue = yield* persisted()
    yield* queue.offer(1, { id: "one" })
    const id = yield* Producer.execute({ value: "nested" }, { discard: true })
    const driver = yield* WorkflowDriver
    expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
    expect(handled).toBe(0)
    expect(only(env.rows("QueueItem"))).toMatchObject({
      state: { S: "pending" },
      attempts: { N: "0" },
    })
  }).pipe(Effect.provide(live, { local: true }))
})

it.effect("releases an interrupted finite handler without completing its durable deferred", () => {
  const env = memory({ ...fast, routes: { Producer: route } })
  let calls = 0
  const live = Layer.merge(
    producer,
    DynamoWorkflow.queueConsumer(Jobs, () =>
      Effect.suspend(() => (++calls === 1 ? Effect.interrupt : Effect.succeed("retried"))),
    ),
  ).pipe(Layer.provideMerge(env.backend))
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const id = yield* Producer.execute({ value: "finite-interrupt" }, { discard: true })
    yield* driver.drive(env.ticket("run", id))
    expect(yield* driver.drive(env.ticket("queue")).pipe(Effect.exit)).toMatchObject({
      _tag: "Success",
      value: "yielded",
    })
    expect(env.rows("DeferredExit")).toHaveLength(0)
    expect(only(env.rows("QueueItem"))).toMatchObject({
      state: { S: "pending" },
      attempts: { N: "0" },
    })
    expect(yield* driver.drive(env.ticket("queue"))).toBe("advanced")
    expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
    expect(yield* Producer.execute({ value: "finite-interrupt" })).toBe("retried")
  }).pipe(Effect.provide(live, { local: true }))
})

it.effect("settles a stored interrupt-only exit from the upstream durable queue worker", () => {
  const env = memory({ ...fast, routes: { Producer: route } })
  const live = producer.pipe(Layer.provideMerge(env.backend))
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const id = yield* Producer.execute({ value: "worker-interrupt" }, { discard: true })
    yield* driver.drive(env.ticket("run", id))
    const ack = yield* Deferred.make<void>()
    env.faults.afterWrite = (rows) => {
      if (rows.some((row) => entity(row) === "Wf1QueueItem" && row.state?.S === "completed"))
        Deferred.doneUnsafe(ack, Effect.void)
      return false
    }
    yield* DurableQueue.makeWorker(Jobs, () => Effect.interrupt).pipe(Effect.forkScoped)
    yield* Deferred.await(ack)
    expect(env.rows("DeferredExit")).toHaveLength(1)
    expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
    expect(env.run(id).state?.S).toBe("terminal")
    expect(yield* Producer.poll(id)).toMatchObject({
      _tag: "Some",
      value: { _tag: "Complete", exit: { _tag: "Failure" } },
    })
  }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
})

it.effect("pins finite queue consumer handler and codec services over driver services", () => {
  class Backend extends Context.Service<Backend, string>()("workflow-test/QueueBackend") {}
  const encoded = Schema.String.pipe(
    Schema.decodeTo(Schema.String, {
      decode: SchemaGetter.transformEffect((value: string) =>
        Effect.map(Backend, (service) => `${service}:${value}`),
      ),
      encode: SchemaGetter.passthrough(),
    }),
  )
  const jobs = DurableQueue.make({
    name: "PinnedJobs",
    payload: { value: encoded },
    success: Schema.String,
    idempotencyKey: ({ value }) => value,
  })
  const env = memory({ ...fast, routes: { Producer: route } })
  const registered = Producer.toLayer(({ value }) => DurableQueue.process(jobs, { value })).pipe(
    Layer.provide(Layer.succeed(Backend, "producer")),
  )
  const consume = DynamoWorkflow.queueConsumer(jobs, ({ value }) =>
    Effect.map(Backend, (service) => `${service}/${value}`),
  ).pipe(Layer.provide(Layer.succeed(Backend, "consumer")))
  const live = Layer.merge(registered, consume).pipe(Layer.provideMerge(env.backend))
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const id = yield* Producer.execute({ value: "job" }, { discard: true })
    yield* driver.drive(env.ticket("run", id))
    yield* driver.drive(env.ticket("queue"))
    yield* driver.drive(env.ticket("run", id))
    expect(yield* Producer.execute({ value: "job" })).toBe("consumer/consumer:job")
  }).pipe(Effect.provide(live, { local: true }), Effect.provideService(Backend, "ambient"))
})

it.effect("uses the registered claim-aware queue factory inside a workflow", () => {
  const env = memory({ ...fast, routes: { Producer: route } })
  const live = producer.pipe(Layer.provideMerge(env.backend))
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const id = yield* Producer.execute({ value: "factory" }, { discard: true })
    const ambient = PersistedQueue.PersistedQueueFactory.of({
      make: () => Effect.die("ambient queue factory was used"),
    })
    expect(
      yield* driver
        .drive(env.ticket("run", id))
        .pipe(Effect.provideService(PersistedQueue.PersistedQueueFactory, ambient)),
    ).toBe("advanced")
    expect(env.run(id).state?.S).toBe("parked")
    expect(only(env.rows("QueueItem")).state?.S).toBe("pending")
  }).pipe(Effect.provide(live, { local: true }))
})

for (const next of ["replacement incarnation", "later failed delivery"] as const) {
  it.effect(`cannot redrive a ${next} after a delayed transaction`, () => {
    const env = memory(fast)
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const queue = yield* persisted("jobs", 1)
      const failDelivery = () => queue.take(() => Effect.fail("failed")).pipe(Effect.flip)
      yield* queue.offer(1, { id: "same" })
      expect(yield* failDelivery()).toBe("failed")
      const original = only(env.rows("QueueItem"))
      const planned = yield* Deferred.make<void>()
      const send = yield* Deferred.make<void>()
      env.faults.beforeWrite = (items) => {
        if (!items.some((row) => entity(row) === "Wf1QueueSequence")) return Effect.void
        env.faults.beforeWrite = undefined
        return Deferred.succeed(planned, undefined).pipe(Effect.andThen(Deferred.await(send)))
      }
      const delayed = yield* driver.redrive("jobs", "same").pipe(Effect.forkScoped)
      yield* Deferred.await(planned)
      if (next === "replacement incarnation") {
        yield* queue.offer(2, { id: "same", deduplicate: "untilExecuted" })
      } else {
        expect(yield* driver.redrive("jobs", "same")).toBe("reopened")
      }
      expect(yield* failDelivery()).toBe("failed")
      const successor = only(env.rows("QueueItem"))
      expect(successor.incarnation?.S === original.incarnation?.S).toBe(
        next === "later failed delivery",
      )
      expect(successor.state?.S).toBe("failed")
      yield* Deferred.succeed(send, undefined)
      yield* TestClock.adjust(100)
      expect(yield* Fiber.join(delayed)).toBe("ineligible")
      expect(only(env.rows("QueueItem"))).toEqual(successor)
    }).pipe(Effect.scoped, Effect.provide(env.backend, { local: true }))
  })
}

it.effect("redrives the selected failure after an unrelated tail sequence changes", () => {
  const env = memory(fast)
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const queue = yield* persisted("jobs", 1)
    yield* queue.offer(1, { id: "same" })
    yield* queue.take(() => Effect.fail("failed")).pipe(Effect.flip)
    const planned = yield* Deferred.make<void>()
    const send = yield* Deferred.make<void>()
    env.faults.beforeWrite = (items) => {
      if (!items.some((row) => entity(row) === "Wf1QueueSequence")) return Effect.void
      env.faults.beforeWrite = undefined
      return Deferred.succeed(planned, undefined).pipe(Effect.andThen(Deferred.await(send)))
    }
    const delayed = yield* driver.redrive("jobs", "same").pipe(Effect.forkScoped)
    yield* Deferred.await(planned)
    yield* queue.offer(2, { id: "ahead" })
    yield* Deferred.succeed(send, undefined)
    yield* TestClock.adjust(100)
    expect(yield* Fiber.join(delayed)).toBe("reopened")
    expect(yield* queue.take((value) => Effect.succeed(value))).toBe(2)
    expect(yield* queue.take((value) => Effect.succeed(value))).toBe(1)
  }).pipe(Effect.scoped, Effect.provide(env.backend, { local: true }))
})

it.effect("processes B from B's hint despite an always-interrupting earlier item A", () => {
  const env = memory({ ...fast, routes: { Producer: route } })
  const calls: string[] = []
  const live = Layer.merge(
    producer,
    DynamoWorkflow.queueConsumer(Jobs, ({ value }) =>
      Effect.suspend(() => {
        calls.push(value)
        return value === "A" ? Effect.interrupt : Effect.succeed("processed B")
      }),
    ),
  ).pipe(Layer.provideMerge(env.backend))
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const a = yield* Producer.execute({ value: "A" }, { discard: true })
    yield* driver.drive(env.ticket("run", a))
    const aHint = env.ticket("queue")
    const b = yield* Producer.execute({ value: "B" }, { discard: true })
    yield* driver.drive(env.ticket("run", b))
    const bHint = hint(
      env.rows("DueWork").find((row) => row.kind?.S === "queue" && row.workId?.S !== aHint.workId)!,
    )

    expect(yield* driver.drive(bHint)).toBe("yielded")
    const refunded = env.rows("QueueItem").find((row) => row.seq?.N === "1")
    expect(refunded).toMatchObject({ state: { S: "pending" }, attempts: { N: "0" } })
    for (let i = 0; i < 4 && !calls.includes("B"); i++) {
      yield* driver.drive(bHint)
    }
    expect(calls).toEqual(["A", "B"])
    expect(yield* driver.drive(env.ticket("run", b))).toBe("advanced")
    expect(yield* Producer.execute({ value: "B" })).toBe("processed B")
  }).pipe(Effect.provide(live, { local: true }))
})
