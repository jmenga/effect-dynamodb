import { it } from "@effect/vitest"
import { Deferred, Duration, Effect, Fiber, Layer, Schema, SchemaGetter } from "effect"
import { PersistedQueue } from "effect/persistence"
import { TestClock } from "effect/testing"
import { Activity, DurableClock, DurableQueue, Workflow, WorkflowEngine } from "effect/workflow"
import { DynamoError } from "effect-dynamodb"
import { expect } from "vitest"
import { keyText } from "../../effect-dynamodb/test/helpers/RecordingTable.js"
import { DynamoWorkflow, Lambda, WorkflowDriver } from "../src/index.js"
import { config, memory, route } from "./helpers/Memory.js"

const W = Workflow.make("Ordering", { payload: { id: Schema.String }, idempotencyKey: (p) => p.id })
const options = { ...config, routes: { Ordering: route } }
it.effect("skips compensations even when the supervisor handoff read is delayed", () => {
  const env = memory(options)
  let compensated = 0
  const handoff = Deferred.makeUnsafe<void>()
  const release = Deferred.makeUnsafe<void>()
  let broken = false
  const live = W.toLayer(() =>
    Effect.gen(function* () {
      yield* Workflow.withCompensation(Effect.succeed(1), () =>
        Effect.sync(() => {
          compensated++
        }),
      )
      env.faults.beforeSnapshot = (req) => {
        const keys = req.TransactItems?.map((x) => x.Get?.Key?.pk?.S ?? "") ?? []
        if (keys.some((x) => x.includes("Wf1ActivityExit"))) {
          broken = true
          return Effect.fail(new DynamoError({ operation: "get", cause: "down" }))
        }
        if (broken && keys.length === 1 && keys[0]?.includes("Wf1DueWork"))
          return Deferred.succeed(handoff, undefined).pipe(Effect.andThen(Deferred.await(release)))
        return Effect.void
      }
      yield* Activity.make({ name: "read", execute: Effect.void })
    }),
  ).pipe(Layer.provideMerge(env.backend))
  return Effect.gen(function* () {
    const id = yield* W.execute({ id: "io" }, { discard: true })
    const fiber = yield* WorkflowDriver.use((d) => d.drive(env.ticket("run", id))).pipe(
      Effect.result,
      Effect.forkScoped,
    )
    yield* Deferred.await(handoff)
    yield* TestClock.adjust(10)
    yield* Deferred.succeed(release, undefined)
    expect(yield* Fiber.join(fiber)).toMatchObject({ failure: { _tag: "WorkflowStorageError" } })
    expect(compensated).toBe(0)
  }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
})

it.effect("a queue take I/O failure inside an activity does not commit a business result", () => {
  const env = memory(options)
  const live = W.toLayer(() =>
    Effect.gen(function* () {
      const q = yield* PersistedQueue.make({ name: "nested", schema: Schema.String })
      yield* q.offer("work", { id: "one" }).pipe(Effect.orDie)
      yield* Activity.make({ name: "read", execute: q.take(() => Effect.void).pipe(Effect.orDie) })
    }),
  ).pipe(Layer.provideMerge(env.backend))
  return Effect.gen(function* () {
    const id = yield* W.execute({ id: "io" }, { discard: true })
    env.faults.beforeSnapshot = (req) =>
      req.TransactItems?.some((x) => x.Get?.Key?.pk?.S?.includes("Wf1QueueValue"))
        ? Effect.fail(new DynamoError({ operation: "get", cause: "offline" }))
        : Effect.void
    const result = yield* WorkflowDriver.use((d) => d.drive(env.ticket("run", id))).pipe(
      Effect.result,
    )
    expect([result._tag, env.rows("ActivityExit").length, env.rows("RunResult").length]).toEqual([
      "Failure",
      0,
      0,
    ])
  }).pipe(Effect.provide(live, { local: true }))
})

it.live("finite queue consumes eligible work behind an indefinitely pending retry prefix", () => {
  const env = memory(options)
  let calls = 0
  const Q = DurableQueue.make({
    name: "BudgetQueue",
    payload: { id: Schema.String },
    idempotencyKey: (p) => p.id,
  })
  const live = Layer.merge(
    W.toLayer((p) => DurableQueue.process(Q, p)),
    DynamoWorkflow.queueConsumer(Q, () =>
      Effect.sync(() => {
        calls++
      }),
    ),
  ).pipe(Layer.provideMerge(env.backend))
  const setup = Effect.gen(function* () {
    const raw = yield* PersistedQueue.PersistedQueueStore
    const name = "DurableQueue/BudgetQueue"
    for (let i = 0; i < 4; i++) {
      yield* raw.offer({ name, id: `prefix${i}`, element: 1, isCustomId: true })
      yield* Effect.scoped(
        raw
          .take({ name, maxAttempts: 10, retryDelay: () => Effect.succeed(Duration.infinity) })
          .pipe(Effect.andThen(Effect.fail("retry"))),
      ).pipe(Effect.ignore)
    }
    const id = yield* W.execute({ id: "ready" }, { discard: true })
    const driver = yield* WorkflowDriver
    yield* driver.drive(env.ticket("run", id))
  }).pipe(Effect.provide(live, { local: true }))

  return Effect.gen(function* () {
    yield* setup
    const readIds: string[] = []
    env.faults.beforeSnapshot = (req) => {
      const pk = req.TransactItems?.find((x) => x.Get?.Key?.pk?.S?.includes("Wf1QueueItem"))?.Get
        ?.Key?.pk?.S
      if (pk?.includes("prefix"))
        return Effect.sync(() => readIds.push(pk)).pipe(Effect.andThen(Effect.sleep(10)))
      return Effect.void
    }
    // Without durable progress every sweep re-reads the same prefix and the ready item is never
    // reached, however many sweeps run; allow enough sweeps that a slow machine still gets there.
    for (let i = 0; i < 20 && calls === 0; i++) {
      yield* Lambda.scheduled(
        {},
        { getRemainingTimeInMillis: () => config.handoffReserveMs + 25 },
        { maxPages: 8, maxClaims: 8, pageSize: 1, concurrency: 1 },
      ).pipe(Effect.provide(live, { local: true }))
    }
    expect(calls).toBe(1)
    expect(new Set(readIds).size).toBe(4)
  }).pipe(Effect.scoped)
})

it.effect(
  "a retired queue handler cannot publish a new activity using a still-live workflow epoch",
  () => {
    const env = memory(options)
    const release = Deferred.makeUnsafe<void>()
    let calls = 0
    const live = W.toLayer(() =>
      Effect.gen(function* () {
        const q = yield* PersistedQueue.make({ name: "inside", schema: Schema.String })
        yield* q.offer("message", { id: "m" }).pipe(Effect.orDie)
        const work = Activity.make({
          name: "old-handler",
          execute: Effect.sync(() => {
            calls++
          }),
        })
        const late = yield* q
          .take(() => Deferred.await(release).pipe(Effect.andThen(work), Effect.forkDetach))
          .pipe(Effect.orDie)
        expect(env.rows("QueueItem")[0]?.state?.S).toBe("completed")
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.await(late)
      }),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const id = yield* W.execute({ id: "queue-fence" }, { discard: true })
      yield* WorkflowDriver.use((d) => d.drive(env.ticket("run", id))).pipe(Effect.result)
      expect(env.rows("QueueItem")[0]?.state?.S).toBe("completed")
      expect({ activityRows: env.rows("ActivityExit").length, calls }).toEqual({
        activityRows: 0,
        calls: 0,
      })
    }).pipe(Effect.provide(live, { local: true }))
  },
)

it.effect("an unsafe interrupt that observed absence cannot revoke a later local start", () => {
  const env = memory(options)
  const absent = Deferred.makeUnsafe<void>()
  const respond = Deferred.makeUnsafe<void>()
  const started = Deferred.makeUnsafe<void>()
  const finish = Deferred.makeUnsafe<void>()
  const live = W.toLayer(() =>
    Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(finish))),
  ).pipe(Layer.provideMerge(env.backend))
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const engine = yield* WorkflowEngine.WorkflowEngine
    const id = yield* W.executionId({ id: "later" })
    env.faults.afterSnapshot = (input) => {
      if (input.TransactItems?.length !== 2) return Effect.void
      env.faults.afterSnapshot = undefined
      return Deferred.succeed(absent, undefined).pipe(Effect.andThen(Deferred.await(respond)))
    }
    const signal = yield* engine.interruptUnsafe(W, id).pipe(Effect.forkScoped)
    yield* Deferred.await(absent)
    yield* W.execute({ id: "later" }, { discard: true })
    const run = yield* driver.drive(env.ticket("run", id)).pipe(Effect.forkScoped)
    yield* Deferred.await(started)
    yield* Deferred.succeed(respond, undefined)
    yield* Fiber.join(signal)
    yield* Deferred.succeed(finish, undefined)
    const outcome = yield* Fiber.join(run)
    expect([outcome, env.run(id).state?.S]).toEqual(["advanced", "terminal"])
  }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
})

it.effect("a worker that cannot retire a finite consumer stops admitting more handlers", () => {
  const env = memory(options)
  const Q = DurableQueue.make({
    name: "Stuck",
    payload: { id: Schema.String },
    idempotencyKey: (p) => p.id,
  })
  const release = Deferred.makeUnsafe<void>()
  const entered = Deferred.makeUnsafe<void>()
  let active = 0,
    peak = 0
  const live = Layer.merge(
    W.toLayer((p) => DurableQueue.process(Q, p)),
    DynamoWorkflow.queueConsumer(Q, () =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          active++
          peak = Math.max(peak, active)
          yield* Deferred.succeed(entered, undefined)
          yield* Deferred.await(release)
          active--
        }),
      ),
    ),
  ).pipe(Layer.provideMerge(env.backend))
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    for (const id of ["first", "second"]) {
      const x = yield* W.execute({ id }, { discard: true })
      yield* driver.drive(env.ticket("run", x))
    }
    const hints = env
      .rows("DueWork")
      .filter((r) => r.kind?.S === "queue")
      .map((r) => ({ v: 1 as const, workId: r.workId!.S!, generation: r.generation!.S! }))
    const outcomes = []
    for (const hint of hints) {
      const f = yield* driver
        .drive(hint, { remainingMillis: () => config.handoffReserveMs + 5 })
        .pipe(Effect.result, Effect.forkScoped)
      yield* Deferred.await(entered)
      yield* TestClock.adjust(110)
      outcomes.push(yield* Fiber.join(f))
    }
    expect(peak).toBe(1)
    expect(outcomes).toMatchObject([
      { _tag: "Failure", failure: { _tag: "WorkflowDeadline", operation: "QueueConsume" } },
      { _tag: "Failure", failure: { _tag: "WorkflowDeadline", operation: "WorkerHealth" } },
    ])
    expect(yield* driver.sweep().pipe(Effect.flip)).toMatchObject({
      _tag: "WorkflowDeadline",
      operation: "WorkerHealth",
    })
  }).pipe(
    Effect.ensuring(Deferred.succeed(release, undefined)),
    Effect.scoped,
    Effect.provide(live, { local: true }),
  )
})

it.effect(
  "Streams reports the failed sequence when its sender dies after forwarding the prefix",
  () => {
    const env = memory(options)
    const live = W.toLayer(() => Effect.void).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      yield* W.execute({ id: "one" }, { discard: true })
      yield* W.execute({ id: "two" }, { discard: true })
      const Records = env.rows("DueWork").map((row, i) => ({
        eventName: "INSERT" as const,
        dynamodb: {
          StreamViewType: "NEW_AND_OLD_IMAGES" as const,
          NewImage: row,
          SequenceNumber: String(i + 1),
        },
      }))
      let forwards = 0
      const response = yield* Lambda.streams(
        { Records },
        { getRemainingTimeInMillis: () => 20000 },
        {
          notify: () =>
            ++forwards === 1 ? Effect.void : Effect.die(new Error("sender unavailable")),
        },
      ).pipe(Effect.exit)
      expect(forwards).toBe(2)
      expect(response).toMatchObject({
        _tag: "Success",
        value: { batchItemFailures: [{ itemIdentifier: "2" }] },
      })
    }).pipe(Effect.provide(live, { local: true }))
  },
)

for (const legacy of [false, true]) {
  it.effect(
    legacy
      ? "uses the reader cutoff for a legacy delayed item with zero writer skew"
      : "can take a delayed item after the skew setting changes",
    () => {
      const env = memory({ ...config, routes: {}, skewMs: legacy ? 0 : 10 })
      const key = {
        name: "queue",
        id: "abc",
        element: 1,
        isCustomId: true,
        delay: Duration.millis(1),
      }
      const second = env.store
        .layer({ ...config, routes: {}, skewMs: 20 })
        .pipe(Layer.provide(env.layer))
      return Effect.gen(function* () {
        yield* PersistedQueue.PersistedQueueStore.use((s) => s.offer(key)).pipe(
          Effect.provide(env.backend, { local: true }),
        )
        if (legacy) {
          const { delayed: _, dueAt: __, ...item } = env.rows("QueueItem")[0]!
          env.table.items.set(keyText(item.pk!.S!, item.sk!.S!), item)
        }
        yield* TestClock.adjust(11)
        expect(
          yield* WorkflowDriver.use((driver) => driver.drive(env.ticket("queue"))).pipe(
            Effect.provide(second, { local: true }),
          ),
        ).toBe("early")
        yield* TestClock.adjust(10)
        const result = yield* PersistedQueue.PersistedQueueStore.use((s) =>
          s.take({
            name: key.name,
            maxAttempts: 3,
            retryDelay: () => Effect.succeed(Duration.zero),
          }),
        ).pipe(Effect.scoped, Effect.provide(second, { local: true }), Effect.result)
        expect(result).toMatchObject({ _tag: "Success", success: { element: 1 } })
      })
    },
  )
}

it.effect("keeps a defect in a payload decoder outside the durable workflow outcome", () => {
  let bodyCalls = 0
  let broken = true
  const text = Schema.String.pipe(
    Schema.decodeTo(Schema.String, {
      encode: SchemaGetter.transform((s) => s),
      decode: SchemaGetter.transformEffect((value) =>
        broken ? Effect.die(new Error("private codec dependency")) : Effect.succeed(value),
      ),
    }),
  )
  const W = Workflow.make("Decode", {
    payload: { id: Schema.String, text },
    idempotencyKey: (p) => p.id,
  })
  const env = memory({ ...config, routes: { Decode: route } })
  const live = W.toLayer(() =>
    Effect.sync(() => {
      bodyCalls++
    }),
  ).pipe(Layer.provideMerge(env.backend))
  return Effect.gen(function* () {
    const id = yield* W.execute({ id: "x", text: "good" }, { discard: true })
    const result = yield* WorkflowDriver.use((d) => d.drive(env.ticket("run", id))).pipe(
      Effect.result,
    )
    expect(bodyCalls).toBe(0)
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "WorkflowWireError", entity: "Invocation", cause: { _tag: "CodecDefect" } },
    })
    expect(JSON.stringify(result)).not.toContain("private codec dependency")
    expect(env.run(id).state?.S).toBe("running")
    expect(env.rows("RunResult")).toHaveLength(0)
    const recovery = env.ticket("run", id)
    broken = false
    yield* TestClock.adjust(config.leaseMs)
    expect(yield* WorkflowDriver.use((driver) => driver.drive(recovery))).toBe("advanced")
    expect(bodyCalls).toBe(1)
  }).pipe(Effect.provide(live, { local: true }))
})

it.effect(
  "returns an unstarted SQS item when reserve is reached between preflight and activation",
  () => {
    const W = Workflow.make("Budget", {
      payload: { id: Schema.String },
      idempotencyKey: (p) => p.id,
    })
    const env = memory({ ...config, routes: { Budget: route } })
    const live = W.toLayer(() => Effect.void).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const id = yield* W.execute({ id: "b" }, { discard: true })
      let n = 0
      const ctx = { getRemainingTimeInMillis: () => (++n <= 4 ? 1000 : 99) }
      const result = yield* Lambda.sqs(
        {
          Records: ["first", "unprocessed"].map((messageId) => ({
            messageId,
            body: JSON.stringify(env.ticket("run", id)),
          })),
        },
        ctx,
      )
      expect(env.run(id).state?.S).toBe("ready")
      expect(result).toEqual({
        batchItemFailures: [{ itemIdentifier: "first" }, { itemIdentifier: "unprocessed" }],
      })
      n = 0
      const image = env.rows("DueWork")[0]!
      expect(
        yield* Lambda.streams(
          {
            Records: ["1", "2"].map((SequenceNumber) => ({
              eventName: "INSERT",
              dynamodb: { StreamViewType: "NEW_AND_OLD_IMAGES", NewImage: image, SequenceNumber },
            })),
          },
          ctx,
        ),
      ).toEqual({ batchItemFailures: [{ itemIdentifier: "1" }] })
      expect(env.run(id).state?.S).toBe("ready")
    }).pipe(Effect.provide(live, { local: true }))
  },
)

it.effect("routes a decorated queue settlement failure through the workflow stop path", () => {
  const env = memory(options)
  const live = W.toLayer(() =>
    Effect.gen(function* () {
      const queue = yield* PersistedQueue.make({ name: "nested", schema: Schema.String })
      yield* queue.offer("work", { id: "one" }).pipe(Effect.orDie)
      yield* Activity.make({
        name: "take",
        execute: queue.take(() => Effect.void).pipe(Effect.orDie),
      })
    }),
  ).pipe(Layer.provideMerge(env.backend))
  return Effect.gen(function* () {
    const id = yield* W.execute({ id: "settlement" }, { discard: true })
    env.faults.beforeWrite = (items) =>
      items.some((item) => item.__edd_e__?.S === "Wf1QueueItem" && item.state?.S === "completed")
        ? Effect.fail(new DynamoError({ operation: "TransactWriteItems", cause: "offline" }))
        : Effect.void
    const failed = yield* WorkflowDriver.use((d) => d.drive(env.ticket("run", id))).pipe(
      Effect.flip,
    )
    expect(failed).toMatchObject({ _tag: "WorkflowStorageError", operation: "QueueAck" })
    expect(env.rows("ActivityExit")).toHaveLength(0)
    expect(env.rows("RunResult")).toHaveLength(0)
    expect(env.rows("QueueItem")[0]?.state?.S).toBe("processing")
  }).pipe(Effect.provide(live, { local: true }))
})

for (const entity of ["ActivityExit", "ClockEntry"] as const) {
  it.effect(`rejects ${entity} when the queue claim retires between read and commit`, () => {
    const env = memory(options)
    const sending = Deferred.makeUnsafe<void>()
    const release = Deferred.makeUnsafe<void>()
    let claimCheck = false
    env.faults.beforeTransaction = (request) => {
      if (!request.TransactItems?.some(({ Put }) => Put?.Item?.__edd_e__?.S === `Wf1${entity}`))
        return Effect.void
      claimCheck = request.TransactItems.some(
        ({ ConditionCheck }) =>
          ConditionCheck?.Key?.pk?.S?.includes("Wf1QueueItem") &&
          Object.values(ConditionCheck.ExpressionAttributeNames ?? {}).includes("claimEpoch"),
      )
      env.faults.beforeTransaction = undefined
      return Deferred.succeed(sending, undefined).pipe(Effect.andThen(Deferred.await(release)))
    }
    const live = W.toLayer(() =>
      Effect.gen(function* () {
        const queue = yield* PersistedQueue.make({ name: "race", schema: Schema.String })
        yield* queue.offer("work", { id: "one" }).pipe(Effect.orDie)
        const work =
          entity === "ActivityExit"
            ? Activity.make({ name: "late", execute: Effect.void })
            : DurableClock.sleep({ name: "late", duration: "1 second" })
        const pending = yield* queue
          .take(() =>
            work.pipe(
              Effect.forkDetach,
              Effect.tap(() => Deferred.await(sending)),
            ),
          )
          .pipe(Effect.orDie)
        expect(env.rows("QueueItem")[0]?.state?.S).toBe("completed")
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.await(pending)
      }),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const id = yield* W.execute({ id: entity }, { discard: true })
      expect(yield* WorkflowDriver.use((d) => d.drive(env.ticket("run", id)))).toBe("stale")
      expect(claimCheck).toBe(true)
      expect(env.rows(entity)).toHaveLength(0)
      expect(env.rows("RunResult")).toHaveLength(0)
    }).pipe(Effect.provide(live, { local: true }))
  })
}

it.effect(
  "reports a finite queue batch record when budget runs out inside the pre-claim read",
  () => {
    const env = memory(options)
    const queue = DurableQueue.make({
      name: "BudgetRead",
      payload: { id: Schema.String },
      idempotencyKey: (payload) => payload.id,
    })
    let calls = 0
    const live = Layer.merge(
      W.toLayer((payload) => DurableQueue.process(queue, payload)),
      DynamoWorkflow.queueConsumer(queue, () =>
        Effect.sync(() => {
          calls++
        }),
      ),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const id = yield* W.execute({ id: "queue-budget" }, { discard: true })
      yield* WorkflowDriver.use((driver) => driver.drive(env.ticket("run", id)))
      const body = JSON.stringify(env.ticket("queue"))
      let queueReads = 0
      let remaining = 1000
      env.faults.beforeSnapshot = (request) =>
        Effect.sync(() => {
          const queueRead = request.TransactItems?.some(({ Get }) =>
            Get?.Key?.pk?.S?.includes("Wf1QueueItem"),
          )
          if (queueRead && ++queueReads === 2) remaining = config.handoffReserveMs
        })
      const result = yield* Lambda.sqs(
        {
          Records: [{ messageId: "unstarted", body }],
        },
        { getRemainingTimeInMillis: () => remaining },
      )
      expect(result).toEqual({ batchItemFailures: [{ itemIdentifier: "unstarted" }] })
      expect(env.rows("QueueItem")[0]?.state?.S).toBe("pending")
      expect(calls).toBe(0)
    }).pipe(Effect.provide(live, { local: true }))
  },
)
