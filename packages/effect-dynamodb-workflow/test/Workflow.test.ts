import { it } from "@effect/vitest"
import { Effect, Exit, Layer, Option, Schedule, Schema } from "effect"
import { TestClock } from "effect/testing"
import { Activity, DurableClock, DurableDeferred, Workflow, WorkflowEngine } from "effect/workflow"
import { expect } from "vitest"
import { DynamoWorkflow, WorkflowDriver } from "../src/index.js"
import { entity, hint, memory } from "./helpers/Memory.js"

const route = { current: "1", supported: ["1"] }
const config = {
  skewMs: 0,
  leaseMs: 1000,
  renewMs: 100,
  activationSliceMs: 800,
  handoffReserveMs: 100,
}

it.effect("runs upstream workflow and activity wrappers and publishes two delivery jobs", () => {
  const env = memory({ ...config, routes: { Task: route } })
  const Task = Workflow.make("Task", {
    payload: { id: Schema.String, quantity: Schema.NumberFromString },
    success: Schema.NumberFromString,
    idempotencyKey: ({ id }) => id,
  })
  let attempts = 0
  const handler = Task.toLayer(({ quantity }) =>
    Activity.make({
      name: "calculate",
      success: Schema.NumberFromString,
      execute: Effect.sync(() => {
        attempts++
        return quantity + 1
      }),
    }),
  )
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const id = yield* Task.execute({ id: "task", quantity: 7 }, { discard: true })
    const initial = env.ticket("run", id)
    expect(yield* Task.poll(id)).toEqual(Option.none())
    expect(yield* driver.drive(initial)).toBe("advanced")
    expect(yield* driver.drive(initial)).toBe("stale")
    expect(attempts).toBe(1)
    expect(yield* Task.execute({ id: "task", quantity: 100 })).toBe(8)
    expect(
      env
        .rows("DueWork")
        .map((row) => row.kind?.S)
        .sort(),
    ).toEqual(["in", "out"])
    const finishing = env.table.requests.find(
      (request) =>
        request.command === "TransactWriteItems" &&
        request.input.TransactItems.some(
          ({ Put }: { Put?: { Item: any } }) => entity(Put?.Item) === "Wf1RunResult",
        ),
    )
    expect(finishing?.input.TransactItems).toHaveLength(5)
  }).pipe(Effect.provide(handler.pipe(Layer.provideMerge(env.backend))))
})

it.effect("adopts an early callback and keeps the first immutable exit", () => {
  const env = memory({ ...config, routes: { Callback: route } })
  const completion = DurableDeferred.make("done", { success: Schema.String })
  const Callback = Workflow.make("Callback", {
    payload: { id: Schema.String },
    success: Schema.String,
    idempotencyKey: ({ id }) => id,
  })
  const handler = Callback.toLayer(() => DurableDeferred.await(completion))
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const id = yield* Callback.executionId({ id: "early" })
    const token = DurableDeferred.tokenFromExecutionId(completion, {
      workflow: Callback,
      executionId: id,
    })
    yield* DurableDeferred.done(completion, { token, exit: Exit.succeed("first") })
    yield* DurableDeferred.done(completion, { token, exit: Exit.succeed("later") })
    expect(env.rows("Execution")).toHaveLength(0)
    expect(env.rows("DueWork")).toHaveLength(0)
    yield* Callback.execute({ id: "early" }, { discard: true })
    expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
    expect(yield* Callback.execute({ id: "early" })).toBe("first")
    expect(env.rows("DeferredExit")).toHaveLength(1)
  }).pipe(Effect.provide(handler.pipe(Layer.provideMerge(env.backend))))
})

it.effect("recovers a positive sleep and scheduled Activity.retry with a new engine", () => {
  const env = memory({ ...config, routes: { Timed: route } })
  const Timed = Workflow.make("Timed", {
    payload: { id: Schema.String },
    success: Schema.String,
    error: Schema.String,
    idempotencyKey: ({ id }) => id,
  })
  const executions: number[] = []
  const handler = Timed.annotate(Workflow.SuspendOnFailure, true).toLayer(() =>
    Effect.gen(function* () {
      yield* DurableClock.sleep({ name: "initial", duration: 10 })
      return yield* Activity.make({
        name: "request",
        success: Schema.String,
        error: Schema.String,
        execute: Effect.gen(function* () {
          const attempt = yield* Activity.CurrentAttempt
          executions.push(attempt)
          return attempt === 1 ? yield* Effect.fail("retry") : "complete"
        }),
      }).pipe(Activity.retry({ schedule: Schedule.spaced(30), times: 1 }))
    }),
  )
  const live = () =>
    handler.pipe(
      Layer.provideMerge(
        env.store
          .layer({
            ...config,
            routes: { Timed: route },
          })
          .pipe(Layer.provide(env.layer)),
      ),
    )
  return Effect.gen(function* () {
    const id = yield* Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Timed.execute({ id: "clock" }, { discard: true })
      yield* driver.drive(env.ticket("run", id))
      expect((yield* Timed.poll(id)).pipe(Option.getOrThrow)._tag).toBe("Suspended")
      expect(yield* driver.drive(env.ticket("clock", id))).toBe("early")
      return id
    }).pipe(Effect.provide(live()))
    yield* TestClock.adjust(10)
    yield* Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      yield* driver.drive(env.ticket("clock", id))
      yield* driver.drive(env.ticket("run", id))
      expect(executions).toEqual([1])
      expect(env.rows("ClockEntry")).toHaveLength(2)
    }).pipe(Effect.provide(live()))
    yield* TestClock.adjust(30)
    yield* Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      yield* driver.drive(env.ticket("clock", id))
      yield* driver.drive(env.ticket("run", id))
      expect(yield* Timed.execute({ id: "clock" })).toBe("complete")
      expect(executions).toEqual([1, 2])
    }).pipe(Effect.provide(live()))
  })
})

it.effect("settles an unsafe interrupt and collects the run behind a permanent marker", () => {
  const env = memory({ ...config, retentionMs: 0, routes: { Halt: route } })
  const Halt = Workflow.make("Halt", {
    payload: { id: Schema.String },
    idempotencyKey: ({ id }) => id,
  })
  let executed = false
  const handler = Halt.toLayer(() =>
    Effect.sync(() => {
      executed = true
    }),
  )
  return Effect.gen(function* () {
    const id = yield* Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const engine = yield* WorkflowEngine.WorkflowEngine
      const id = yield* Halt.execute({ id: "halt" }, { discard: true })
      const initial = env.ticket("run", id)
      yield* engine.interruptUnsafe(Halt, id)
      expect(yield* driver.drive(initial)).toBe("stale")
      return id
    }).pipe(Effect.provide(handler.pipe(Layer.provideMerge(env.backend))))
    yield* Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      yield* driver.drive(env.ticket("settle", id))
      expect(executed).toBe(false)
      const key = { workflowName: "Halt", executionId: id }
      expect(yield* driver.forget(key)).toBe("ineligible")
      yield* driver.drive(env.ticket("in", id))
      yield* driver.drive(env.ticket("out", id))
      expect(yield* driver.forget(key)).toBe("marked")
      for (let i = 0; i < 6; i++) yield* driver.drive(env.ticket("collect", id))
      expect(env.rows("Invocation")).toHaveLength(0)
      expect(env.rows("DueWork")).toHaveLength(0)
      expect(env.rows("Execution")[0]?.handlerRevision).toBeUndefined()
      expect(yield* Halt.poll(id)).toEqual(Option.none())
      expect(yield* driver.forget(key)).toBe("forgotten")
      const failed = yield* Effect.exit(Halt.execute({ id: "halt" }, { discard: true }))
      expect(Exit.isFailure(failed) && failed.cause.reasons[0]).toMatchObject({
        _tag: "Die",
        defect: { _tag: "WorkflowExpired" },
      })
    }).pipe(Effect.provide(env.backend))
  })
})

it.effect("reconciles lost Start, Claim, RecordActivity and Finish replies", () => {
  const env = memory({ ...config, routes: { Lost: route } })
  const Lost = Workflow.make("Lost", {
    payload: { id: Schema.String },
    success: Schema.String,
    idempotencyKey: ({ id }) => id,
  })
  let activityCalls = 0
  const handler = Lost.toLayer(() =>
    Effect.gen(function* () {
      env.faults.afterWrite = (items) => items.some((item) => entity(item) === "Wf1ActivityExit")
      const value = yield* Activity.make({
        name: "once",
        success: Schema.String,
        execute: Effect.sync(() => {
          activityCalls++
          return "committed"
        }),
      })
      env.faults.afterWrite = (items) => items.some((item) => entity(item) === "Wf1RunResult")
      return value
    }),
  )
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    env.faults.afterWrite = (items) => items.some((item) => entity(item) === "Wf1Invocation")
    const id = yield* Lost.execute({ id: "lost" }, { discard: true })
    env.faults.afterWrite = (items) => items.some((item) => item.state?.S === "running")
    yield* driver.drive(env.ticket("run", id))
    expect(yield* Lost.execute({ id: "lost" })).toBe("committed")
    expect(activityCalls).toBe(1)
    expect(env.rows("Invocation")).toHaveLength(1)
    expect(env.rows("DueWork").map(hint)).toHaveLength(2)
    expect(env.faults.afterWrite).toBeUndefined()
  }).pipe(
    Effect.provide(handler.pipe(DynamoWorkflow.forRevision("1"), Layer.provideMerge(env.backend))),
  )
})
