import { it } from "@effect/vitest"
import { Cause, Clock, Deferred, Effect, Exit, Fiber, Layer, Option, Schema } from "effect"
import { TestClock } from "effect/testing"
import { Activity, DurableClock, DurableDeferred, Workflow, WorkflowEngine } from "effect/workflow"
import { expect } from "vitest"
import { WorkflowDriver } from "../src/index.js"
import { frozenAt } from "./helpers/ControlledClock.js"
import { config, entity, memory, route } from "./helpers/Memory.js"

const Task = Workflow.make("Matrix", {
  payload: { id: Schema.String },
  error: Schema.String,
  success: Schema.String,
  idempotencyKey: ({ id }) => id,
})
const Wait = DurableDeferred.make("wait")
const Signal = DurableDeferred.make("signal", { success: Schema.String })
const token = (id: string) =>
  DurableDeferred.tokenFromExecutionId(Signal, { executionId: id, workflow: Task })
const complete = (id: string, value: string) =>
  DurableDeferred.done(Signal, { token: token(id), exit: Exit.succeed(value) })

it.effect("keeps durable sleep early when the projected wall clock lags milliseconds", () => {
  const env = memory({ ...config, routes: { Matrix: route } })
  const live = Task.toLayer(() =>
    DurableClock.sleep({ name: "correction", duration: "100 millis" }).pipe(Effect.as("awake")),
  ).pipe(Layer.provideMerge(env.backend))
  return Effect.gen(function* () {
    const clock = yield* Clock.Clock
    const at = (millis: number) => frozenAt(clock, millis, millis - 250)
    const driver = yield* WorkflowDriver
    const id = yield* Task.execute({ id: "corrected-clock" }, { discard: true })
    yield* driver.drive(env.ticket("run", id)).pipe(Effect.provideService(Clock.Clock, at(1000)))
    const ticket = env.ticket("clock", id)
    expect(yield* driver.drive(ticket).pipe(Effect.provideService(Clock.Clock, at(1099)))).toBe(
      "early",
    )
    expect(yield* driver.drive(ticket).pipe(Effect.provideService(Clock.Clock, at(1100)))).toBe(
      "advanced",
    )
  }).pipe(Effect.provide(live, { local: true }))
})

const phases = [
  "absent",
  "ready",
  "running",
  "parked",
  "failedPark",
  "hardStop",
  "terminal",
  "forgotten",
] as const

for (const phase of phases) {
  it.effect(`handles resume, callback, cooperative and unsafe interrupt in ${phase}`, () => {
    const env = memory({ ...config, retentionMs: 0, routes: { Matrix: route } })
    const entered = Deferred.makeUnsafe<void>()
    const behavior = phase === "failedPark" ? Task.annotate(Workflow.SuspendOnFailure, true) : Task
    const live = behavior
      .toLayer(() => {
        if (phase === "running")
          return Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
        if (phase === "parked") return DurableDeferred.await(Wait).pipe(Effect.as("park"))
        if (phase === "failedPark") return Effect.fail("failed")
        return Effect.succeed("normal")
      })
      .pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const engine = yield* WorkflowEngine.WorkflowEngine
      const id = yield* Task.executionId({ id: phase })
      if (phase !== "absent") yield* Task.execute({ id: phase }, { discard: true })
      if (phase === "running") {
        yield* driver.drive(env.ticket("run", id)).pipe(Effect.forkScoped)
        yield* Deferred.await(entered)
      }
      if (
        phase === "parked" ||
        phase === "failedPark" ||
        phase === "terminal" ||
        phase === "forgotten"
      )
        yield* driver.drive(env.ticket("run", id))
      if (phase === "hardStop") yield* engine.interruptUnsafe(Task, id)
      if (phase === "forgotten") {
        yield* driver.drive(env.ticket("in", id))
        yield* driver.drive(env.ticket("out", id))
        expect(yield* driver.forget({ workflowName: "Matrix", executionId: id })).toBe("marked")
      }
      const rows = () => env.run(id)
      const before = rows()
      const immutable =
        phase === "absent" || phase === "hardStop" || phase === "terminal" || phase === "forgotten"
      yield* complete(id, "first")
      const afterCallback = rows()
      const prior = env.rows("DeferredExit")[0]?.completionId
      yield* complete(id, "duplicate")
      expect(env.rows("DeferredExit")[0]?.completionId).toEqual(prior)
      expect(rows()).toEqual(afterCallback)
      if (phase === "hardStop" || phase === "terminal" || phase === "forgotten")
        expect(prior).toBeUndefined()
      else expect(prior?.S).toBeTruthy()
      if (phase === "running") expect(afterCallback.pending?.S).toBe("automatic")
      if (phase === "parked") expect(afterCallback.state?.S).toBe("ready")
      if (phase === "failedPark" || phase === "ready" || immutable)
        expect(afterCallback).toEqual(before)

      yield* Task.resume(id)
      if (phase === "failedPark") expect(rows().state?.S).toBe("ready")
      if (phase === "running") {
        expect(rows().pending?.S).toBe("explicit")
        const next = DurableDeferred.make("another")
        yield* DurableDeferred.done(next, {
          token: DurableDeferred.tokenFromExecutionId(next, { workflow: Task, executionId: id }),
          exit: Exit.void,
        })
        expect(rows().pending?.S).toBe("explicit")
      }
      yield* Task.interrupt(id)
      const afterCancel = rows()
      yield* Task.interrupt(id)
      expect(rows()).toEqual(afterCancel)
      if (!immutable) expect(afterCancel.cancel?.S).toBe("cooperative")
      yield* engine.interruptUnsafe(Task, id)
      if (immutable) expect(rows()).toEqual(before)
      else {
        expect(rows().state?.S).toBe("hardStop")
        const hard = env.ticket("settle", id)
        yield* engine.interruptUnsafe(Task, id)
        expect(env.ticket("settle", id)).toEqual(hard)
        expect(yield* driver.drive(hard)).toBe("advanced")
        const result = Option.getOrThrow(yield* Task.poll(id))
        expect(
          result._tag === "Complete" &&
            Exit.isFailure(result.exit) &&
            Cause.hasInterruptsOnly(result.exit.cause),
        ).toBe(true)
      }
    }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
  })
}

it.effect(
  "rechecks a live deferred miss when completion commits during the first strong lookup",
  () => {
    const env = memory({ ...config, routes: { Matrix: route } })
    const reached = Deferred.makeUnsafe<void>()
    const release = Deferred.makeUnsafe<void>()
    const live = Task.toLayer(() => DurableDeferred.await(Signal)).pipe(
      Layer.provideMerge(env.backend),
    )
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Task.execute({ id: "mid-read" }, { discard: true })
      // Hold the response from the real read, keeping its original miss.
      env.faults.afterSnapshot = (input) => {
        if (
          input.TransactItems?.length !== 1 ||
          !input.TransactItems[0]?.Get?.Key?.sk?.S?.includes("signal")
        )
          return Effect.void
        env.faults.afterSnapshot = undefined
        return Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(release)))
      }
      const driving = yield* driver.drive(env.ticket("run", id)).pipe(Effect.forkScoped)
      yield* Deferred.await(reached)
      yield* complete(id, "between")
      yield* Deferred.succeed(release, undefined)
      expect(yield* Fiber.join(driving)).toBe("advanced")
      expect(yield* Task.execute({ id: "mid-read" })).toBe("between")
      expect(env.run(id).epoch?.N).toBe("1")
    }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
  },
)

it.effect(
  "replans a Park that lost to a callback and keeps the callback if Park wins first",
  () => {
    const env = memory({ ...config, routes: { Matrix: route } })
    const planned = Deferred.makeUnsafe<void>()
    const commitPark = Deferred.makeUnsafe<void>()
    const live = Task.toLayer(() => DurableDeferred.await(Signal)).pipe(
      Layer.provideMerge(env.backend),
    )
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Task.execute({ id: "callback-first" }, { discard: true })
      env.faults.beforeWrite = (items) => {
        if (!items.some((row) => entity(row) === "Wf1Execution" && row.state?.S === "parked"))
          return Effect.void
        env.faults.beforeWrite = undefined
        return Deferred.succeed(planned, undefined).pipe(Effect.andThen(Deferred.await(commitPark)))
      }
      const parking = yield* driver.drive(env.ticket("run", id)).pipe(Effect.forkScoped)
      yield* Deferred.await(planned)
      env.faults.afterWrite = (items) => items.some((row) => entity(row) === "Wf1DeferredExit")
      yield* complete(id, "callback first")
      expect(env.run(id).pending?.S).toBe("automatic")
      yield* Deferred.succeed(commitPark, undefined)
      yield* TestClock.adjust(100)
      expect(yield* Fiber.join(parking)).toBe("advanced")
      expect(env.run(id).state?.S).toBe("ready")
      expect(env.rows("RunResult")).toHaveLength(0)
      yield* driver.drive(env.ticket("run", id))
      expect(yield* Task.execute({ id: "callback-first" })).toBe("callback first")
      const other = yield* Task.execute({ id: "park-first" }, { discard: true })
      yield* driver.drive(env.ticket("run", other))
      expect(env.run(other).state?.S).toBe("parked")
      yield* complete(other, "park first")
      expect(env.run(other).state?.S).toBe("ready")
      yield* driver.drive(env.ticket("run", other))
      expect(yield* Task.execute({ id: "park-first" })).toBe("park first")
    }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
  },
)

it.effect(
  "keeps the fired clock's first exit after a lost response and retires a clock on a terminal run",
  () => {
    const env = memory({ ...config, routes: { Matrix: route } })
    const clock = DurableClock.make({ name: "clock", duration: "1 millis" })
    const live = Task.toLayer(({ id }) =>
      DurableClock.sleep({ name: clock.name, duration: clock.duration }).pipe(Effect.as(id)),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const engine = yield* WorkflowEngine.WorkflowEngine
      const id = yield* Task.execute({ id: "fire" }, { discard: true })
      yield* driver.drive(env.ticket("run", id))
      const due = env.ticket("clock", id)
      yield* TestClock.adjust(1)
      env.faults.afterWrite = (items) => items.some((row) => row.state?.S === "fired")
      expect(yield* driver.drive(due)).toBe("advanced")
      expect(env.faults.afterWrite).toBeUndefined()
      const first = env.rows("DeferredExit")[0]?.completionId
      yield* DurableDeferred.done(clock.deferred, {
        token: DurableDeferred.tokenFromExecutionId(clock.deferred, {
          workflow: Task,
          executionId: id,
        }),
        exit: Exit.void,
      })
      expect(env.rows("DeferredExit")[0]?.completionId).toEqual(first)
      expect(yield* driver.drive(due)).toBe("stale")
      const other = yield* Task.execute({ id: "retire" }, { discard: true })
      yield* driver.drive(env.ticket("run", other))
      yield* engine.interruptUnsafe(Task, other)
      yield* driver.drive(env.ticket("settle", other))
      yield* TestClock.adjust(1)
      expect(yield* driver.drive(env.ticket("clock", other))).toBe("advanced")
      expect(env.rows("ClockEntry").find((row) => row.executionId?.S === other)?.state?.S).toBe(
        "retired",
      )
      expect(env.rows("DeferredExit")).toHaveLength(1)
    }).pipe(Effect.provide(live, { local: true }))
  },
)

it.effect(
  "accepts own, sibling and finalizer completions without preempting their producer",
  () => {
    const env = memory({ ...config, routes: { Matrix: route } })
    const success = DurableDeferred.make("finalizer")
    const sibling = Deferred.makeUnsafe<void>()
    const release = Deferred.makeUnsafe<void>()
    let finalizers = 0
    const live = Task.toLayer(({ id }, executionId) =>
      Effect.gen(function* () {
        yield* Workflow.addFinalizer(() =>
          DurableDeferred.done(success, {
            token: DurableDeferred.tokenFromExecutionId(success, { workflow: Task, executionId }),
            exit: Exit.void,
          }).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                finalizers++
              }),
            ),
          ),
        )
        if (id === "own") {
          yield* complete(executionId, "own result")
          return yield* DurableDeferred.await(Signal)
        }
        return yield* Effect.all(
          [
            Deferred.await(sibling).pipe(Effect.andThen(DurableDeferred.await(Signal))),
            Activity.make({
              name: "sibling-completion",
              execute: Deferred.succeed(sibling, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(complete(executionId, "sibling result")),
              ),
            }),
          ],
          { concurrency: 2 },
        ).pipe(Effect.map(([value]) => value))
      }),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const own = yield* Task.execute({ id: "own" }, { discard: true })
      yield* driver.drive(env.ticket("run", own))
      expect(yield* Task.execute({ id: "own" })).toBe("own result")
      const id = yield* Task.execute({ id: "sibling" }, { discard: true })
      const first = yield* driver.drive(env.ticket("run", id)).pipe(Effect.forkScoped)
      yield* Deferred.await(sibling)
      yield* Effect.yieldNow
      yield* Deferred.succeed(release, undefined)
      expect(yield* Fiber.join(first)).toBe("advanced")
      if (env.run(id).state?.S === "ready") yield* driver.drive(env.ticket("run", id))
      expect(env.run(id).state?.S).toBe("terminal")
      expect(yield* Task.execute({ id: "sibling" })).toBe("sibling result")
      expect(finalizers).toBe(2)
      expect(env.rows("DeferredExit")).toHaveLength(4)
    }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
  },
)

it.effect(
  "replans Finish around a racing callback and ignores callbacks after terminal publication",
  () => {
    const env = memory({ ...config, routes: { Matrix: route } })
    const live = Task.toLayer(() => Effect.succeed("finished")).pipe(
      Layer.provideMerge(env.backend),
    )
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Task.execute({ id: "finish-race" }, { discard: true })
      const planned = yield* Deferred.make<void>()
      const commitFinish = yield* Deferred.make<void>()
      env.faults.beforeWrite = (items) => {
        if (!items.some((item) => item.state?.S === "terminal")) return Effect.void
        env.faults.beforeWrite = undefined
        return Deferred.succeed(planned, undefined).pipe(
          Effect.andThen(Deferred.await(commitFinish)),
        )
      }
      const finishing = yield* driver.drive(env.ticket("run", id)).pipe(Effect.forkScoped)
      yield* Deferred.await(planned)
      yield* complete(id, "concurrent")
      expect(env.run(id).pending?.S).toBe("automatic")
      const callback = env.rows("DeferredExit")[0]
      yield* Deferred.succeed(commitFinish, undefined)
      yield* TestClock.adjust(100)
      expect(yield* Fiber.join(finishing)).toBe("advanced")
      expect(yield* Task.execute({ id: "finish-race" })).toBe("finished")
      const late = DurableDeferred.make("late")
      yield* DurableDeferred.done(late, {
        token: DurableDeferred.tokenFromExecutionId(late, { executionId: id, workflow: Task }),
        exit: Exit.void,
      })
      expect(env.rows("DeferredExit")).toEqual([callback])
      expect(
        env
          .rows("DueWork")
          .map((item) => item.kind?.S)
          .sort(),
      ).toEqual(["in", "out"])
    }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
  },
)
