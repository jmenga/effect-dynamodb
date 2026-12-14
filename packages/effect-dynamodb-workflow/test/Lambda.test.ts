import { it } from "@effect/vitest"
import { Cause, Deferred, Duration, Effect, Exit, Fiber, Layer, Schema } from "effect"
import { PersistedQueue } from "effect/persistence"
import { TestClock } from "effect/testing"
import { DurableDeferred, DurableQueue, Workflow } from "effect/workflow"
import { expect } from "vitest"
import {
  ActivationHook,
  DispatchError,
  DynamoWorkflow,
  type Hint,
  Lambda,
  WorkflowDriver,
} from "../src/index.js"
import { config, entity, memory, route } from "./helpers/Memory.js"

const ctx = { getRemainingTimeInMillis: () => 30000 }
const small = { getRemainingTimeInMillis: () => config.handoffReserveMs }
const Job = Workflow.make("Job", {
  payload: { id: Schema.String },
  success: Schema.String,
  idempotencyKey: ({ id }) => id,
})
const run = Job.toLayer(({ id }) => Effect.succeed(id))
const reply = (...ids: string[]) => ({
  batchItemFailures: ids.map((itemIdentifier) => ({ itemIdentifier })),
})

it.effect("decodes recorded NEW_AND_OLD_IMAGES and stops at the first malformed MODIFY", () => {
  const env = memory({ ...config, routes: { Job: route } })
  const live = run.pipe(Layer.provideMerge(env.backend))
  return Effect.gen(function* () {
    const first = yield* Job.execute({ id: "first" }, { discard: true })
    const last = yield* Job.execute({ id: "last" }, { discard: true })
    const due = env.rows("DueWork")
    const seen: Hint[] = []
    const dispatcher = {
      notify: (hint: Hint) =>
        Effect.sync(() => {
          seen.push(hint)
        }),
    }
    const images = { StreamViewType: "NEW_AND_OLD_IMAGES" } as const
    const initial = {
      eventName: "INSERT",
      eventID: "initial uuid",
      dynamodb: { ...images, NewImage: due[0]!, SequenceNumber: "101" },
    }
    const future = {
      ...initial,
      dynamodb: { ...images, NewImage: { ...due[1]!, due: { N: "1" } }, SequenceNumber: "102" },
    }
    const other = {
      ...initial,
      dynamodb: { ...images, NewImage: env.run(first), SequenceNumber: "103" },
    }
    const remove = {
      eventName: "REMOVE",
      userIdentity: { type: "Service", principalId: "dynamodb.amazonaws.com" },
      dynamodb: { SequenceNumber: "104" },
    }
    const missingOld = {
      eventName: "MODIFY",
      eventID: "uuid",
      dynamodb: { ...images, NewImage: due[1]!, SequenceNumber: "105" },
    }
    const changed = {
      ...missingOld,
      dynamodb: { ...missingOld.dynamodb, OldImage: due[1]!, SequenceNumber: "106" },
    }
    expect(
      yield* Lambda.streams(
        { Records: [other, remove, initial, future, missingOld, changed] },
        ctx,
        dispatcher,
      ),
    ).toEqual(reply("105"))
    expect(seen).toEqual([env.ticket("run", first)])
    expect(yield* Lambda.streams({ Records: [changed] }, ctx)).toEqual(reply())
    expect(env.run(last).state?.S).toBe("terminal")
    expect(env.run(first).state?.S).toBe("ready")
    expect(yield* Lambda.streams({ Records: [initial] }, small)).toEqual(reply("101"))
    const noSequence = { eventName: "INSERT", dynamodb: { ...images, NewImage: due[0]! } }
    expect(yield* Effect.flip(Lambda.streams({ Records: [noSequence] }, ctx))).toMatchObject({
      _tag: "WorkflowInputError",
      field: "SequenceNumber",
    })
    const wrongView = { ...initial, dynamodb: { ...initial.dynamodb, StreamViewType: "NEW_IMAGE" } }
    expect(yield* Lambda.streams({ Records: [wrongView] }, ctx)).toEqual(reply("101"))
  }).pipe(Effect.provide(live, { local: true }))
})

it.effect(
  "keeps acceptance durable when post-commit dispatch drops and awaits an explicit Streams sender",
  () => {
    const sent: Hint[] = []
    const dispatcher = {
      notify: (hint: Hint) =>
        Effect.sync(() => {
          sent.push(hint)
        }).pipe(
          Effect.andThen(Effect.fail(new DispatchError({ transport: "test", cause: "offline" }))),
        ),
    }
    const env = memory({ ...config, routes: { Job: route }, dispatcher })
    const live = run.pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const id = yield* Job.execute({ id: "dropped" }, { discard: true })
      const hint = env.ticket("run", id)
      expect(sent).toEqual([hint])
      const event = {
        Records: [
          {
            eventName: "INSERT",
            dynamodb: {
              StreamViewType: "NEW_AND_OLD_IMAGES",
              NewImage: env.rows("DueWork")[0]!,
              SequenceNumber: "70",
            },
          },
        ],
      }
      expect(yield* Lambda.streams(event, ctx, dispatcher)).toEqual(reply("70"))
      expect(sent).toEqual([hint, hint])
      expect(env.run(id).state?.S).toBe("ready")
      expect(
        (yield* Lambda.scheduled({}, ctx, { remainingMillis: small.getRemainingTimeInMillis }))
          .pages,
      ).toBe(0)
      expect((yield* Lambda.scheduled({}, ctx, { maxPages: 7 })).advanced).toBe(1)
      expect(env.run(id).state?.S).toBe("terminal")
      expect(yield* Lambda.streams(event, ctx)).toEqual(reply())
    }).pipe(Effect.provide(live, { local: true }))
  },
)

it.effect(
  "handles SQS FIFO failure suffixes, stale and future hints, and rejects missing IDs",
  () => {
    const env = memory({ ...config, routes: { Job: route } })
    const live = run.pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const id = yield* Job.execute({ id: "sqs" }, { discard: true })
      const queue = yield* PersistedQueue.make({ name: "delay", schema: Schema.String })
      yield* queue.offer("later", { id: "future", delay: "1 second" })
      const valid = { messageId: "ok", body: JSON.stringify(env.ticket("run", id)) }
      const future = { messageId: "future", body: JSON.stringify(env.ticket("queue", "future")) }
      const invalid = {
        messageId: "invalid",
        body: JSON.stringify({ ...env.ticket("run", id), v: 2 }),
      }
      const late = { ...valid, messageId: "unprocessed" }
      expect(yield* Lambda.sqs({ Records: [future, valid, invalid, late] }, ctx)).toEqual(
        reply("invalid", "unprocessed"),
      )
      expect(env.run(id).state?.S).toBe("terminal")
      expect(yield* Lambda.sqs({ Records: [valid, future] }, ctx)).toEqual(reply())
      expect(yield* Lambda.sqs({ Records: [valid, late] }, small)).toEqual(
        reply("ok", "unprocessed"),
      )
      expect(yield* Lambda.sqs({ Records: [{ ...valid, body: "{" }] }, ctx)).toEqual(reply("ok"))
      expect(
        yield* Effect.flip(Lambda.sqs({ Records: [invalid, { ...valid, messageId: "" }] }, ctx)),
      ).toMatchObject({ _tag: "WorkflowInputError", field: "messageId" })
    }).pipe(Effect.provide(live, { local: true }))
  },
)

const Tiny = DurableQueue.make({
  name: "Tiny",
  payload: { id: Schema.String },
  idempotencyKey: ({ id }) => id,
})
const Source = Workflow.make("Source", {
  payload: { id: Schema.String },
  idempotencyKey: ({ id }) => id,
})
const source = Source.toLayer(({ id }) => DurableQueue.process(Tiny, { id }))

it.effect("redelivers a queue hint whose first take acknowledged a different item", () => {
  const env = memory({ ...config, routes: { Source: route } })
  const checkpoint = Deferred.makeUnsafe<void>()
  const handles: string[] = []
  const live = Layer.merge(
    source,
    DynamoWorkflow.queueConsumer(Tiny, ({ id }) =>
      Effect.sync(() => {
        handles.push(id)
      }),
    ),
  ).pipe(Layer.provideMerge(env.backend))
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    for (const item of ["first", "second"]) {
      const id = yield* Source.execute({ id: item }, { discard: true })
      yield* driver.drive(env.ticket("run", id))
    }
    const second = env.rows("QueueItem").find((item) => item.seq?.N === "2")!.itemId!.S!
    const hint = env.ticket("queue", second)
    const event = { Records: [{ messageId: "second", body: JSON.stringify(hint) }] }
    env.faults.beforeWrite = (items) => {
      if (!items.some((item) => entity(item) === "Wf1QueueSequence" && item.walkAfter?.N === "1"))
        return Effect.void
      env.faults.beforeWrite = undefined
      return Deferred.succeed(checkpoint, undefined).pipe(Effect.andThen(Effect.never))
    }
    const batch = yield* Lambda.sqs(event, ctx).pipe(Effect.forkScoped)
    yield* Deferred.await(checkpoint)
    yield* TestClock.adjust(config.handoffReserveMs)
    expect(yield* Fiber.join(batch)).toEqual(reply("second"))
    expect(handles).toEqual(["first"])
    expect(yield* Lambda.sqs(event, ctx)).toEqual(reply())
    expect(handles).toEqual(["first", "second"])
    expect(yield* driver.drive(hint)).toBe("stale")
  }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
})

it.effect("resumes a bounded queue walk past a newly eligible earlier item", () => {
  const env = memory({ ...config, routes: { Source: route } })
  const handles: string[] = []
  const live = Layer.merge(
    source,
    DynamoWorkflow.queueConsumer(Tiny, ({ id }) =>
      Effect.sync(() => {
        handles.push(id)
      }),
    ),
  ).pipe(Layer.provideMerge(env.backend))
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    for (const item of ["first", "second", "third"]) {
      const id = yield* Source.execute({ id: item }, { discard: true })
      yield* driver.drive(env.ticket("run", id))
    }
    const itemAt = (sequence: string) =>
      env.rows("QueueItem").find((item) => item.seq?.N === sequence)!.itemId!.S!
    const first = itemAt("1")
    const store = yield* PersistedQueue.PersistedQueueStore
    yield* Effect.scoped(
      store
        .take({
          name: "DurableQueue/Tiny",
          maxAttempts: 2,
          retryDelay: () => Effect.succeed(Duration.millis(250)),
        })
        .pipe(Effect.andThen(Effect.fail("retry"))),
    ).pipe(Effect.flip)
    expect(yield* driver.drive(env.ticket("queue", itemAt("2")))).toBe("advanced")
    expect(env.rows("QueueSequence")[0]?.walkAfter?.N).toBe("2")
    yield* TestClock.adjust(250)
    expect(yield* driver.drive(env.ticket("queue", first))).toBe("advanced")
    expect(handles).toEqual(["second", "third"])
    expect(yield* driver.drive(env.ticket("queue", first))).toBe("advanced")
    expect(handles).toEqual(["second", "third", "first"])
  }).pipe(Effect.provide(live, { local: true }))
})

it.effect("returns tagged adapter configuration errors for a public driver decorator", () => {
  const env = memory({ ...config, routes: { Source: route } })
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const decorated = WorkflowDriver.of({
      drive: (hint, options) => driver.drive(hint, options),
      sweep: (options) => driver.sweep(options),
      run: (options) => driver.run(options),
      redrive: (queue, id) => driver.redrive(queue, id),
      forget: (key) => driver.forget(key),
    })
    const register = DynamoWorkflow.queueConsumer(Tiny, () => Effect.void)
    yield* Effect.gen(function* () {
      expect((yield* Lambda.scheduled({}, ctx)).pages).toBeGreaterThan(0)
      for (const adapter of [
        Lambda.sqs({ Records: [{ messageId: "hint", body: "{}" }] }, ctx).pipe(Effect.asVoid),
        Lambda.streams({ Records: [] }, ctx).pipe(Effect.asVoid),
        Layer.build(register).pipe(Effect.asVoid),
      ]) {
        const result = yield* Effect.exit(adapter)
        expect(
          Exit.isFailure(result) && result.cause.reasons.find(Cause.isFailReason)?.error,
        ).toMatchObject({ _tag: "WorkflowConfigError" })
      }
    }).pipe(Effect.provideService(WorkflowDriver, decorated))
  }).pipe(Effect.scoped, Effect.provide(env.backend, { local: true }))
})

it.effect(
  "sweeps registered queue lanes, refunds a timed-out handler and advances the walk",
  () => {
    const env = memory({ ...config, routes: { Source: route } })
    const handles: string[] = []
    const reached = Deferred.makeUnsafe<void>()
    const live = Layer.merge(
      source,
      DynamoWorkflow.queueConsumer(Tiny, ({ id }) =>
        Effect.sync(() => {
          handles.push(id)
        }).pipe(
          Effect.andThen(() =>
            id === "first" && handles.length === 1
              ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.void,
          ),
        ),
      ),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      for (const item of ["first", "next"]) {
        const id = yield* Source.execute({ id: item }, { discard: true })
        yield* driver.drive(env.ticket("run", id))
      }
      const second = env.rows("QueueItem").find((item) => item.seq?.N === "2")!.itemId!.S!
      const running = yield* driver
        .drive(env.ticket("queue", second), { remainingMillis: () => 150 })
        .pipe(Effect.forkScoped)
      yield* Deferred.await(reached)
      yield* TestClock.adjust(50)
      expect(yield* Fiber.join(running)).toBe("yielded")
      const first = env.rows("QueueItem").find((item) => item.seq?.N === "1")!
      expect(first.state?.S).toBe("pending")
      expect(first.attempts?.N).toBe("0")
      expect(
        (yield* Lambda.scheduled({}, ctx, { maxPages: 9, maxClaims: 8, concurrency: 1 })).advanced,
      ).toBeGreaterThanOrEqual(2)
      for (let i = 0; i < 3 && handles.length < 3; i++) {
        yield* Lambda.scheduled({}, ctx, { maxPages: 8, concurrency: 1 })
      }
      expect(handles).toEqual(["first", "next", "first"])
    }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
  },
)

it.effect(
  "rejects conflicting scoped queue registrations and removes the lane when its scope closes",
  () => {
    const env = memory({ ...config, routes: { Source: route } })
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Source.execute({ id: "scope" }, { discard: true })
      yield* driver.drive(env.ticket("run", id))
      const ticket = env.ticket("queue")
      const register = DynamoWorkflow.queueConsumer(Tiny, () => Effect.void)
      const problem = yield* Effect.flip(
        Effect.gen(function* () {
          yield* Layer.build(register)
          yield* Layer.build(DynamoWorkflow.queueConsumer(Tiny, () => Effect.void))
        }).pipe(Effect.scoped),
      )
      expect(problem).toMatchObject({
        _tag: "WorkflowRevisionError",
        target: expect.stringMatching(/^[a-f0-9]{64}$/),
      })
      expect(yield* driver.drive(ticket)).toBe("queue-notified")
    }).pipe(Effect.provide(source.pipe(Layer.provideMerge(env.backend)), { local: true }))
  },
)

it.effect("reports a bounded empty take when another worker settles the hinted item", () => {
  const env = memory({ ...config, routes: { Source: route } })
  const live = Layer.merge(
    source,
    DynamoWorkflow.queueConsumer(Tiny, () => Effect.die("unexpected handler")),
  ).pipe(Layer.provideMerge(env.backend))
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const store = yield* PersistedQueue.PersistedQueueStore
    const id = yield* Source.execute({ id: "contested" }, { discard: true })
    yield* driver.drive(env.ticket("run", id))
    const checked = yield* Deferred.make<void>()
    const continueDrive = yield* Deferred.make<void>()
    env.faults.afterSnapshot = (input) => {
      if (!input.TransactItems?.some(({ Get }) => Get?.Key?.pk?.S?.includes("Wf1QueueItem")))
        return Effect.void
      env.faults.afterSnapshot = undefined
      return Deferred.succeed(checked, undefined).pipe(
        Effect.andThen(Deferred.await(continueDrive)),
      )
    }
    const driving = yield* driver.drive(env.ticket("queue")).pipe(Effect.forkScoped)
    yield* Deferred.await(checked)
    yield* Effect.scoped(
      store.take({
        name: "DurableQueue/Tiny",
        maxAttempts: 10,
        retryDelay: () => Effect.succeed(Duration.zero),
      }),
    )
    yield* Deferred.succeed(continueDrive, undefined)
    expect(yield* Fiber.join(driving)).toBe("queue-notified")
    expect(env.rows("QueueItem")[0]?.state?.S).toBe("completed")
  }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
})

it.effect(
  "returns a failed sequence on deadline even when an explicit sender masks interruption",
  () => {
    const env = memory({ ...config, routes: { Job: route } })
    const live = run.pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      yield* Job.execute({ id: "sender" }, { discard: true })
      const sending = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const records = {
        Records: [
          {
            eventName: "INSERT",
            dynamodb: {
              NewImage: env.rows("DueWork")[0]!,
              StreamViewType: "NEW_AND_OLD_IMAGES",
              SequenceNumber: "32",
            },
          },
        ],
      }
      const dispatch = Lambda.streams(
        records,
        {
          getRemainingTimeInMillis: () => config.handoffReserveMs + 5,
        },
        {
          notify: () =>
            Effect.uninterruptible(
              Deferred.succeed(sending, undefined).pipe(Effect.andThen(Deferred.await(release))),
            ),
        },
      )
      const adapter = yield* dispatch.pipe(Effect.forkScoped)
      yield* Deferred.await(sending)
      yield* TestClock.adjust(5)
      expect(yield* Fiber.join(adapter)).toEqual(reply("32"))
      yield* Deferred.succeed(release, undefined)
    }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
  },
)

it.effect(
  "closes bounded handler authority when uninterruptible work outlasts the invocation",
  () => {
    const env = memory({ ...config, routes: { Source: route } })
    const running = Deferred.makeUnsafe<void>()
    const release = Deferred.makeUnsafe<void>()
    const late = Deferred.makeUnsafe<Exit.Exit<void>>()
    const live = Layer.merge(
      source,
      DynamoWorkflow.queueConsumer(Tiny, ({ id }) =>
        Effect.uninterruptible(
          Effect.gen(function* () {
            yield* Deferred.succeed(running, undefined)
            yield* Deferred.await(release)
            const item = env.rows("QueueItem")[0]!.itemId!.S!
            const deferred = DurableDeferred.make(`DurableQueue/Tiny/${item}`)
            const executionId = yield* Source.executionId({ id })
            const token = DurableDeferred.tokenFromExecutionId(deferred, {
              workflow: Source,
              executionId,
            })
            yield* Deferred.succeed(
              late,
              yield* Effect.exit(DurableDeferred.done(deferred, { token, exit: Exit.void })),
            )
          }),
        ),
      ),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Source.execute({ id: "budget-lease" }, { discard: true })
      yield* driver.drive(env.ticket("run", id))
      const visible = env.ticket("queue")
      const request = Lambda.sqs(
        {
          Records: [
            {
              messageId: "remaining",
              body: JSON.stringify(visible),
            },
          ],
        },
        { getRemainingTimeInMillis: () => config.handoffReserveMs + 5 },
      )
      const batch = yield* request.pipe(Effect.forkScoped)
      yield* Deferred.await(running)
      yield* TestClock.adjust(config.handoffReserveMs + 5)
      expect(yield* Fiber.join(batch)).toEqual(reply("remaining"))
      for (const next of [
        request.pipe(Effect.asVoid),
        Lambda.streams({ Records: [] }, ctx).pipe(Effect.asVoid),
        Lambda.scheduled({}, ctx).pipe(Effect.asVoid),
      ]) {
        const result = yield* Effect.exit(next)
        expect(
          Exit.isFailure(result) && result.cause.reasons.find(Cause.isFailReason)?.error,
        ).toMatchObject({ _tag: "WorkflowDeadline", operation: "WorkerHealth" })
      }
      const recovery = env.ticket("queue")
      yield* Deferred.succeed(release, undefined)
      const stale = yield* Deferred.await(late)
      expect(
        Exit.isFailure(stale) && stale.cause.reasons.find(Cause.isDieReason)?.defect,
      ).toMatchObject({ _tag: "WorkflowOwnershipLost" })
      expect(env.rows("DeferredExit")).toHaveLength(0)
      expect(env.ticket("queue")).toEqual(recovery)
      expect(env.rows("QueueItem")[0]?.state?.S).toBe("processing")
    }).pipe(
      Effect.scoped,
      Effect.provide(live, { local: true }),
      Effect.ensuring(Deferred.succeed(release, undefined)),
      Effect.andThen(
        Lambda.scheduled({}, ctx).pipe(
          Effect.tap((stats) => Effect.sync(() => expect(stats.pages).toBeGreaterThan(0))),
          Effect.provide(live, { local: true }),
        ),
      ),
    )
  },
)

it.effect(
  "bounds direct adapter record counts and rejects oversized SQS bodies before parsing",
  () => {
    const env = memory({ ...config, routes: { Job: route } })
    const live = run.pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const ctx = { getRemainingTimeInMillis: () => 20_000 }
      const id = yield* Job.execute({ id: "large-body" }, { discard: true })
      const hint = JSON.stringify(env.ticket("run", id))
      const record = { messageId: "oversized", body: hint + " ".repeat(8192) }
      expect(
        yield* Lambda.sqs({ Records: [record, { messageId: "next", body: hint }] }, ctx),
      ).toEqual(reply("oversized", "next"))
      expect(env.run(id).state?.S).toBe("ready")
      expect(
        yield* Lambda.sqs({ Records: Array(10_001).fill(record) }, ctx).pipe(Effect.flip),
      ).toMatchObject({ _tag: "WorkflowInputError", field: "Records" })
      const stream = { eventName: "REMOVE", dynamodb: { SequenceNumber: "1" } }
      expect(
        yield* Lambda.streams({ Records: Array(10_001).fill(stream) }, ctx).pipe(Effect.flip),
      ).toMatchObject({ _tag: "WorkflowInputError", field: "Records" })
    }).pipe(Effect.provide(live, { local: true }))
  },
)

it.effect(
  "acknowledges a parking claim and a deferred one, and filters the deferral as future",
  () => {
    const options = { ...config, routes: { Job: route }, activation: { retryMs: 60_000 } }
    const env = memory(options)
    const kinds = new Map<string, "park" | "defer">()
    const hook = ActivationHook.layer((a) =>
      kinds.get(a.executionId) === "park"
        ? Effect.succeed(ActivationHook.Park())
        : Effect.fail("unavailable"),
    )
    const live = run.pipe(
      Layer.provideMerge(
        env.store.layer(options).pipe(Layer.provide(hook), Layer.provide(env.layer)),
      ),
    )
    return Effect.gen(function* () {
      const parked = yield* Job.execute({ id: "parked" }, { discard: true })
      const deferred = yield* Job.execute({ id: "deferred" }, { discard: true })
      kinds.set(parked, "park")
      kinds.set(deferred, "defer")
      const record = (messageId: string, id: string) => ({
        messageId,
        body: JSON.stringify(env.ticket("run", id)),
      })
      const before = env.ticket("run", deferred)
      const oldImage = env.rows("DueWork").find((row) => row.workId?.S === before.workId)!
      expect(
        yield* Lambda.sqs({ Records: [record("park", parked), record("defer", deferred)] }, ctx),
      ).toEqual(reply())
      expect(env.run(parked).state?.S).toBe("parked")
      expect(env.run(deferred).state?.S).toBe("ready")
      const newImage = env.rows("DueWork").find((row) => row.workId?.S === before.workId)!
      expect(Number(newImage.due?.N)).toBeGreaterThan(Number(oldImage.due?.N))
      // The deferral's MODIFY carries a future due, which the streams adapter filters.
      const seen: Hint[] = []
      const dispatcher = { notify: (hint: Hint) => Effect.sync(() => void seen.push(hint)) }
      const modify = {
        eventName: "MODIFY",
        eventID: "deferral",
        dynamodb: {
          StreamViewType: "NEW_AND_OLD_IMAGES",
          NewImage: newImage,
          OldImage: oldImage,
          SequenceNumber: "301",
        },
      }
      expect(yield* Lambda.streams({ Records: [modify] }, ctx, dispatcher)).toEqual(reply())
      expect(seen).toEqual([])
      expect(env.run(deferred).state?.S).toBe("ready")
    }).pipe(Effect.provide(live, { local: true }))
  },
)
