import { it } from "@effect/vitest"
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Option, Schema } from "effect"
import { TestClock } from "effect/testing"
import { Activity, DurableQueue, Workflow, WorkflowEngine } from "effect/workflow"
import { expect } from "vitest"
import { DynamoWorkflow, WorkflowDriver } from "../src/index.js"
import { config, hint, memory, route } from "./helpers/Memory.js"

// Issue #301: once every fiber an abandoned activation left behind has exited,
// and its handler authority is closed, the same supervisor admits new work
// again. While any of that work is still running it keeps refusing.

const W = Workflow.make("Retiring", { payload: { id: Schema.String }, idempotencyKey: (p) => p.id })
const options = { ...config, routes: { Retiring: route } }

const healthFailure = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) ? Option.getOrUndefined(Cause.findErrorOption(exit.cause)) : undefined

// Let a late fiber's exit and anything it triggers settle before admitting.
const settle = Effect.gen(function* () {
  for (let i = 0; i < 20; i++) {
    yield* Effect.yieldNow
    yield* TestClock.adjust(1)
  }
})

// The "stuck" execution's body is uninterruptible and waits for a release, then
// calls an activity. Every other execution completes at once.
const stuckWorkflow = () => {
  const env = memory(options)
  const entered = Deferred.makeUnsafe<void>()
  const release = Deferred.makeUnsafe<void>()
  const state = { late: undefined as Exit.Exit<void> | undefined }
  const live = W.toLayer(({ id }) =>
    id !== "stuck"
      ? Effect.void
      : Effect.uninterruptible(
          Effect.gen(function* () {
            yield* Deferred.succeed(entered, undefined)
            yield* Deferred.await(release)
            state.late = yield* Effect.exit(Activity.make({ name: "late", execute: Effect.void }))
          }),
        ),
  ).pipe(Layer.provideMerge(env.backend))
  return { env, entered, release, state, live }
}

// Drive "stuck" until its activation runs out of time through the driver's
// timeout and leaves the uninterruptible body behind.
const abandonStuck = (
  env: ReturnType<typeof memory>,
  entered: Deferred.Deferred<void>,
  stuck: string,
) =>
  Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const first = yield* driver
      .drive(env.ticket("run", stuck), { remainingMillis: () => config.handoffReserveMs + 5 })
      .pipe(Effect.exit, Effect.forkScoped)
    yield* Deferred.await(entered)
    for (let i = 0; i < 80 && !first.pollUnsafe(); i++) {
      yield* TestClock.adjust(25)
      yield* Effect.yieldNow
    }
    expect(healthFailure(yield* Fiber.join(first))).toMatchObject({
      _tag: "WorkflowDeadline",
      operation: "Activate",
    })
  })

it.effect(
  "an abandoned workflow body that later exits lets the same supervisor admit another execution",
  () => {
    const { env, entered, release, state, live } = stuckWorkflow()
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const stuck = yield* W.execute({ id: "stuck" }, { discard: true })
      const other = yield* W.execute({ id: "other" }, { discard: true })
      // The first activation ran out of time and left its uninterruptible body behind.
      yield* abandonStuck(env, entered, stuck)
      const leftBehind = env.run(stuck).state?.S
      expect(leftBehind).not.toBe("terminal")

      // While the abandoned body still runs, a different execution is refused.
      const refused = yield* driver.drive(env.ticket("run", other)).pipe(Effect.exit)
      expect(healthFailure(refused)).toMatchObject({
        _tag: "WorkflowDeadline",
        operation: "WorkerHealth",
      })
      expect(env.run(other).state?.S).toBe("ready")

      // The abandoned body finishes; its handler authority is already closed.
      yield* Deferred.succeed(release, undefined)
      yield* settle
      const late = state.late
      expect(late && Exit.isFailure(late) && Cause.hasInterruptsOnly(late.cause)).toBe(true)
      expect(env.rows("ActivityExit")).toHaveLength(0)
      expect(env.run(stuck).state?.S).toBe(leftBehind)

      // Retirement is complete, so the same supervisor admits the other execution.
      const admitted = yield* driver.drive(env.ticket("run", other)).pipe(Effect.exit)
      expect(healthFailure(admitted)).toBeUndefined()
      expect(admitted).toMatchObject({ _tag: "Success", value: "advanced" })
      expect(env.run(other).state?.S).toBe("terminal")
    }).pipe(
      Effect.ensuring(Deferred.succeed(release, undefined)),
      Effect.scoped,
      Effect.provide(live, { local: true }),
    )
  },
)

it.effect(
  "once an abandoned body exits and its lease runs out, the same supervisor takes the execution back",
  () => {
    const { env, entered, release, live } = stuckWorkflow()
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const stuck = yield* W.execute({ id: "stuck" }, { discard: true })
      yield* abandonStuck(env, entered, stuck)
      const epoch = env.run(stuck).epoch?.N
      yield* Deferred.succeed(release, undefined)
      yield* settle
      // The old activation's lease runs out; the same supervisor claims the
      // execution under a new epoch, replays it and finishes it.
      yield* TestClock.adjust(config.leaseMs + config.skewMs)
      const resumed = yield* driver.drive(env.ticket("run", stuck)).pipe(Effect.exit)
      expect(healthFailure(resumed)).toBeUndefined()
      expect(resumed).toMatchObject({ _tag: "Success", value: "advanced" })
      expect(env.run(stuck).state?.S).toBe("terminal")
      expect(env.run(stuck).epoch?.N).not.toBe(epoch)
      expect(env.rows("ActivityExit")).toHaveLength(1)
    }).pipe(
      Effect.ensuring(Deferred.succeed(release, undefined)),
      Effect.scoped,
      Effect.provide(live, { local: true }),
    )
  },
)

it.effect(
  "an activation interrupted while it waits for its retiring body still holds the worker unhealthy",
  () => {
    const { env, entered, release, live } = stuckWorkflow()
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const stuck = yield* W.execute({ id: "stuck" }, { discard: true })
      const other = yield* W.execute({ id: "other" }, { discard: true })
      // The watchdog hands off at 200 ms and starts a bounded join on the body
      // (at most 50 ms). The driver's own timeout is not due until 300 ms.
      let elapsed = 0
      const first = yield* driver
        .drive(env.ticket("run", stuck), {
          remainingMillis: () => config.handoffReserveMs + 200 - elapsed,
        })
        .pipe(Effect.exit, Effect.forkScoped)
      yield* Deferred.await(entered)
      for (let i = 0; i < 8; i++) {
        elapsed += 25
        yield* TestClock.adjust(25)
        yield* Effect.yieldNow
      }
      for (let i = 0; i < 20; i++) yield* Effect.yieldNow
      expect(first.pollUnsafe()).toBeUndefined()
      // Interrupted mid-join: the body it abandoned is still running.
      yield* Fiber.interrupt(first)
      const refused = yield* driver.drive(env.ticket("run", other)).pipe(Effect.exit)
      expect(healthFailure(refused)).toMatchObject({
        _tag: "WorkflowDeadline",
        operation: "WorkerHealth",
      })
      yield* Deferred.succeed(release, undefined)
      yield* settle
      const admitted = yield* driver.drive(env.ticket("run", other)).pipe(Effect.exit)
      expect(admitted).toMatchObject({ _tag: "Success", value: "advanced" })
    }).pipe(
      Effect.ensuring(Deferred.succeed(release, undefined)),
      Effect.scoped,
      Effect.provide(live, { local: true }),
    )
  },
)

it.effect(
  "a finite consumer that later exits lets the same supervisor admit another handler",
  () => {
    const env = memory(options)
    const Q = DurableQueue.make({
      name: "Slow",
      payload: { id: Schema.String },
      idempotencyKey: (p) => p.id,
    })
    const release = Deferred.makeUnsafe<void>()
    const entered = Deferred.makeUnsafe<void>()
    let active = 0,
      peak = 0,
      handled = 0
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
            handled++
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
      expect(hints).toHaveLength(2)
      const [abandoned, next] = hints as [(typeof hints)[0], (typeof hints)[0]]
      const f = yield* driver
        .drive(abandoned, { remainingMillis: () => config.handoffReserveMs + 5 })
        .pipe(Effect.result, Effect.forkScoped)
      yield* Deferred.await(entered)
      yield* TestClock.adjust(110)
      expect(yield* Fiber.join(f)).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "WorkflowDeadline", operation: "QueueConsume" },
      })
      // Still running: refused.
      expect(yield* driver.drive(next).pipe(Effect.flip)).toMatchObject({
        _tag: "WorkflowDeadline",
        operation: "WorkerHealth",
      })

      yield* Deferred.succeed(release, undefined)
      yield* settle
      expect(handled).toBe(1)

      // Retired: the same supervisor admits the next handler, one at a time.
      const admitted = yield* driver.drive(next).pipe(Effect.result)
      expect(admitted).toMatchObject({ _tag: "Success" })
      expect(handled).toBe(2)
      expect(peak).toBe(1)
    }).pipe(
      Effect.ensuring(Deferred.succeed(release, undefined)),
      Effect.scoped,
      Effect.provide(live, { local: true }),
    )
  },
)

it.effect(
  "an activation interrupted as it starts retiring its body still holds the worker unhealthy",
  () => {
    const env = memory(options)
    const entered = Deferred.makeUnsafe<void>()
    const release = Deferred.makeUnsafe<void>()
    let instance: WorkflowEngine.WorkflowInstance["Service"] | undefined
    const live = W.toLayer(({ id }) =>
      id !== "stuck"
        ? Effect.void
        : Effect.uninterruptible(
            Effect.gen(function* () {
              instance = yield* WorkflowEngine.WorkflowInstance
              yield* Deferred.succeed(entered, undefined)
              yield* Deferred.await(release)
            }),
          ),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const stuck = yield* W.execute({ id: "stuck" }, { discard: true })
      const other = yield* W.execute({ id: "other" }, { discard: true })
      // The watchdog hands off at 200 ms and marks the instance abandoned. The
      // next time sample is the one the retirement takes before its bounded
      // join: the drive is interrupted right there.
      let elapsed = 0
      let first: Fiber.Fiber<unknown, unknown> | undefined
      let interrupted = false
      first = yield* driver
        .drive(env.ticket("run", stuck), {
          remainingMillis: () => {
            if (instance?.abandoned && first && !interrupted) {
              interrupted = true
              first.interruptUnsafe()
            }
            return config.handoffReserveMs + 200 - elapsed
          },
        })
        .pipe(Effect.exit, Effect.forkScoped)
      yield* Deferred.await(entered)
      for (let i = 0; i < 8; i++) {
        elapsed += 25
        yield* TestClock.adjust(25)
        yield* Effect.yieldNow
      }
      for (let i = 0; i < 20; i++) yield* Effect.yieldNow
      expect(interrupted).toBe(true)
      yield* Fiber.await(first)
      // The body it left behind is still running, so other work is refused.
      const refused = yield* driver.drive(env.ticket("run", other)).pipe(Effect.exit)
      expect(healthFailure(refused)).toMatchObject({
        _tag: "WorkflowDeadline",
        operation: "WorkerHealth",
      })
      expect(env.run(other).state?.S).toBe("ready")
      yield* Deferred.succeed(release, undefined)
      yield* settle
      const admitted = yield* driver.drive(env.ticket("run", other)).pipe(Effect.exit)
      expect(admitted).toMatchObject({ _tag: "Success", value: "advanced" })
    }).pipe(
      Effect.ensuring(Deferred.succeed(release, undefined)),
      Effect.scoped,
      Effect.provide(live, { local: true }),
    )
  },
)

it.effect(
  "the worker stays unhealthy until the last of two abandoned workflow bodies exits",
  () => {
    const env = memory(options)
    const entered = { a: Deferred.makeUnsafe<void>(), b: Deferred.makeUnsafe<void>() }
    const release = { a: Deferred.makeUnsafe<void>(), b: Deferred.makeUnsafe<void>() }
    const live = W.toLayer(({ id }) =>
      id !== "a" && id !== "b"
        ? Effect.void
        : Effect.uninterruptible(
            Effect.gen(function* () {
              yield* Deferred.succeed(entered[id], undefined)
              yield* Deferred.await(release[id])
            }),
          ),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const a = yield* W.execute({ id: "a" }, { discard: true })
      const b = yield* W.execute({ id: "b" }, { discard: true })
      const other = yield* W.execute({ id: "other" }, { discard: true })
      // Both activations run out of time and leave their bodies behind.
      const drives = yield* Effect.forEach([a, b], (id) =>
        driver
          .drive(env.ticket("run", id), { remainingMillis: () => config.handoffReserveMs + 5 })
          .pipe(Effect.exit, Effect.forkScoped),
      )
      yield* Deferred.await(entered.a)
      yield* Deferred.await(entered.b)
      for (let i = 0; i < 80 && drives.some((f) => !f.pollUnsafe()); i++) {
        yield* TestClock.adjust(25)
        yield* Effect.yieldNow
      }
      for (const f of drives)
        expect(healthFailure(yield* Fiber.join(f))).toMatchObject({
          _tag: "WorkflowDeadline",
          operation: "Activate",
        })
      const refusedWhileBoth = yield* driver.drive(env.ticket("run", other)).pipe(Effect.exit)
      expect(healthFailure(refusedWhileBoth)).toMatchObject({ operation: "WorkerHealth" })

      // One of them exits; the other is still running, so work is still refused.
      yield* Deferred.succeed(release.a, undefined)
      yield* settle
      const refusedWhileOne = yield* driver.drive(env.ticket("run", other)).pipe(Effect.exit)
      expect(healthFailure(refusedWhileOne)).toMatchObject({ operation: "WorkerHealth" })
      expect(env.run(other).state?.S).toBe("ready")

      // The last one exits: the worker admits work again.
      yield* Deferred.succeed(release.b, undefined)
      yield* settle
      const admitted = yield* driver.drive(env.ticket("run", other)).pipe(Effect.exit)
      expect(admitted).toMatchObject({ _tag: "Success", value: "advanced" })
    }).pipe(
      Effect.ensuring(Deferred.succeed(release.a, undefined)),
      Effect.ensuring(Deferred.succeed(release.b, undefined)),
      Effect.scoped,
      Effect.provide(live, { local: true }),
    )
  },
)

const slowQueue = () => {
  const env = memory(options)
  const Q = DurableQueue.make({
    name: "Slow",
    payload: { id: Schema.String },
    idempotencyKey: (p) => p.id,
  })
  const release = Deferred.makeUnsafe<void>()
  const entered = Deferred.makeUnsafe<void>()
  const counts = { active: 0, peak: 0, handled: 0 }
  const live = Layer.merge(
    W.toLayer((p) => DurableQueue.process(Q, p)),
    DynamoWorkflow.queueConsumer(Q, () =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          counts.active++
          counts.peak = Math.max(counts.peak, counts.active)
          yield* Deferred.succeed(entered, undefined)
          yield* Deferred.await(release)
          counts.active--
          counts.handled++
        }),
      ),
    ),
  ).pipe(Layer.provideMerge(env.backend))
  const hints = Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    for (const id of ["first", "second"]) {
      const x = yield* W.execute({ id }, { discard: true })
      yield* driver.drive(env.ticket("run", x))
    }
    const found = env
      .rows("DueWork")
      .filter((r) => r.kind?.S === "queue")
      .map((r) => ({ v: 1 as const, workId: r.workId!.S!, generation: r.generation!.S! }))
    expect(found).toHaveLength(2)
    return found as [(typeof found)[0], (typeof found)[0]]
  })
  return { env, release, entered, counts, live, hints }
}

// Start a drive of the next hint and let it run without moving the clock, so
// no retirement wait can time out meanwhile.
const tryNext = (hint: { v: 1; workId: string; generation: string }) =>
  Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const f = yield* driver.drive(hint).pipe(Effect.result, Effect.forkScoped)
    for (let i = 0; i < 50 && !f.pollUnsafe(); i++) yield* Effect.yieldNow
    return f
  })

it.effect(
  "a cancelled finite queue drive holds the worker unhealthy until its consumer exits",
  () => {
    const { release, entered, counts, live, hints } = slowQueue()
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const [cancelled, next] = yield* hints
      const f = yield* driver.drive(cancelled).pipe(Effect.result, Effect.forkScoped)
      yield* Deferred.await(entered)
      // The drive is cancelled while its uninterruptible handler runs.
      yield* Fiber.interrupt(f)
      const during = yield* tryNext(next)
      expect(counts.peak).toBe(1)
      expect(during.pollUnsafe()).toMatchObject({
        _tag: "Success",
        value: {
          _tag: "Failure",
          failure: { _tag: "WorkflowDeadline", operation: "WorkerHealth" },
        },
      })

      // The consumer finishes within its retirement reserve and exits.
      yield* Deferred.succeed(release, undefined)
      // Without moving the clock, wait for the consumer to commit and exit:
      // admission reopens only once its fiber has exited, however long the
      // settlement takes on a slow runner.
      for (let i = 0; i < 1000 && counts.handled < 1; i++) yield* Effect.yieldNow
      expect(counts.handled).toBe(1)
      let admitted = yield* driver.drive(next).pipe(Effect.result)
      for (let i = 0; i < 100 && admitted._tag === "Failure"; i++) {
        expect(admitted.failure).toMatchObject({ operation: "WorkerHealth" })
        for (let j = 0; j < 20; j++) yield* Effect.yieldNow
        admitted = yield* driver.drive(next).pipe(Effect.result)
      }
      expect(admitted).toMatchObject({ _tag: "Success" })
      expect(counts.handled).toBe(2)
      expect(counts.peak).toBe(1)
    }).pipe(
      Effect.ensuring(Deferred.succeed(release, undefined)),
      Effect.scoped,
      Effect.provide(live, { local: true }),
    )
  },
)

it.effect(
  "an activation whose time budget throws as it starts retiring its body still holds the worker unhealthy",
  () => {
    const env = memory(options)
    const entered = Deferred.makeUnsafe<void>()
    const release = Deferred.makeUnsafe<void>()
    let instance: WorkflowEngine.WorkflowInstance["Service"] | undefined
    const live = W.toLayer(({ id }) =>
      id !== "stuck"
        ? Effect.void
        : Effect.uninterruptible(
            Effect.gen(function* () {
              instance = yield* WorkflowEngine.WorkflowInstance
              yield* Deferred.succeed(entered, undefined)
              yield* Deferred.await(release)
            }),
          ),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const stuck = yield* W.execute({ id: "stuck" }, { discard: true })
      const other = yield* W.execute({ id: "other" }, { discard: true })
      // The watchdog hands off at 200 ms and marks the instance abandoned. The
      // next time sample is the one the retirement takes before its bounded
      // join: the budget callback throws right there.
      let elapsed = 0
      let interrupted = false
      const first = yield* driver
        .drive(env.ticket("run", stuck), {
          remainingMillis: () => {
            if (instance?.abandoned && !interrupted) {
              interrupted = true
              throw new Error("budget unavailable")
            }
            return config.handoffReserveMs + 200 - elapsed
          },
        })
        .pipe(Effect.exit, Effect.forkScoped)
      yield* Deferred.await(entered)
      for (let i = 0; i < 8; i++) {
        elapsed += 25
        yield* TestClock.adjust(25)
        yield* Effect.yieldNow
      }
      for (let i = 0; i < 20; i++) yield* Effect.yieldNow
      expect(interrupted).toBe(true)
      yield* Fiber.await(first)
      // The body it left behind is still running, so other work is refused.
      const refused = yield* driver.drive(env.ticket("run", other)).pipe(Effect.exit)
      expect(healthFailure(refused)).toMatchObject({
        _tag: "WorkflowDeadline",
        operation: "WorkerHealth",
      })
      expect(env.run(other).state?.S).toBe("ready")
      yield* Deferred.succeed(release, undefined)
      yield* settle
      const admitted = yield* driver.drive(env.ticket("run", other)).pipe(Effect.exit)
      expect(admitted).toMatchObject({ _tag: "Success", value: "advanced" })
    }).pipe(
      Effect.ensuring(Deferred.succeed(release, undefined)),
      Effect.scoped,
      Effect.provide(live, { local: true }),
    )
  },
)

it.effect(
  "a cancelled queue drive holds the worker before its handler's interrupt finalizer can wake a sibling",
  () => {
    const W = Workflow.make("Producer", {
      payload: { id: Schema.String },
      idempotencyKey: (p) => p.id,
    })
    const Q = DurableQueue.make({
      name: "Jobs",
      payload: { id: Schema.String },
      idempotencyKey: (p) => p.id,
    })
    const env = memory({ ...config, routes: { Producer: route } })
    const firstEntered = Deferred.makeUnsafe<void>()
    const siblingRead = Deferred.makeUnsafe<void>()
    const resumeRead = Deferred.makeUnsafe<void>()
    const finishCleanup = Deferred.makeUnsafe<void>()
    let handlers = 0
    let cleanupStarted = false
    const live = Layer.merge(
      W.toLayer((p) => DurableQueue.process(Q, p)),
      DynamoWorkflow.queueConsumer(Q, () =>
        Effect.suspend(() => {
          handlers++
          if (handlers === 2) return Effect.void
          return Deferred.succeed(firstEntered, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() =>
              Effect.gen(function* () {
                cleanupStarted = true
                yield* Deferred.succeed(resumeRead, undefined)
                yield* Deferred.await(finishCleanup)
              }),
            ),
          )
        }),
      ),
    ).pipe(Layer.provideMerge(env.backend))

    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      for (const id of ["first", "second"]) {
        const executionId = yield* W.execute({ id }, { discard: true })
        yield* driver.drive(env.ticket("run", executionId))
      }
      const [first, second] = env
        .rows("DueWork")
        .filter((row) => row.kind?.S === "queue")
        .map(hint)
      const cancelled = yield* driver.drive(first!).pipe(Effect.forkScoped)
      yield* Deferred.await(firstEntered)

      // Delay the sibling's QueueItem read, upstream of consumeOne's health check.
      env.faults.afterSnapshot = (request) => {
        if (
          !request.TransactItems?.some((item) => item.Get?.Key?.pk?.S?.includes("Wf1QueueItem"))
        ) {
          return Effect.void
        }
        env.faults.afterSnapshot = undefined
        return Deferred.succeed(siblingRead, undefined).pipe(
          Effect.andThen(Deferred.await(resumeRead)),
        )
      }
      const sibling = yield* driver.drive(second!).pipe(Effect.result, Effect.forkScoped)
      yield* Deferred.await(siblingRead)
      for (let i = 0; i < 10; i++) yield* Effect.yieldNow

      // No time elapses. Only cancellation of the active first drive can unblock the sibling.
      yield* Fiber.interrupt(cancelled)
      const outcome = yield* Fiber.join(sibling)
      expect(cleanupStarted).toBe(true)
      expect(yield* driver.drive(first!).pipe(Effect.flip)).toMatchObject({
        operation: "WorkerHealth",
      })
      expect({ handlers, outcome }).toMatchObject({
        handlers: 1,
        outcome: { _tag: "Failure", failure: { operation: "WorkerHealth" } },
      })
    }).pipe(
      Effect.ensuring(Deferred.succeed(resumeRead, undefined)),
      Effect.ensuring(Deferred.succeed(finishCleanup, undefined)),
      Effect.scoped,
      Effect.provide(live, { local: true }),
    )
  },
)
