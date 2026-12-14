import { it } from "@effect/vitest"
import { Effect, Fiber, Layer, Schema } from "effect"
import { TestClock } from "effect/testing"
import { Activity, Workflow } from "effect/workflow"
import { describe, expect } from "vitest"
import { AppTable, guardedActivation, Holds } from "../examples/guide-workflow.js"
import { WorkflowDriver } from "../src/index.js"
import { config, entity, memory, route } from "./helpers/Memory.js"

const Flow = Workflow.make("HoldFlow", {
  payload: { id: Schema.String },
  success: Schema.String,
  idempotencyKey: ({ id }) => id,
})

describe("the guide's operator hold", () => {
  it.effect("parks an execution whose hold is placed after the hook read it", () => {
    const options = {
      ...config,
      routes: { HoldFlow: route },
      activationSliceMs: 30_000,
      leaseMs: 40_000,
      activation: {},
    }
    const env = memory(options)
    const services = Layer.mergeAll(env.layer, AppTable.layer({ name: "app" }))
    const backend = env.store
      .layer(options)
      .pipe(
        Layer.provide(guardedActivation.pipe(Layer.provide(services))),
        Layer.provide(env.layer),
      )
    let bodies = 0
    const live = Flow.toLayer(() =>
      Effect.sync(() => {
        bodies++
        return "done"
      }),
    ).pipe(Layer.provideMerge(backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Flow.execute({ id: "held" }, { discard: true })
      let placed = false
      // An operator places the hold between the hook's read and the claim's send.
      env.faults.beforeTransaction = (input) => {
        const claim = (input.TransactItems ?? []).some(
          ({ Put }) => entity(Put?.Item) === "Wf1Execution" && Put?.Item?.state?.S === "running",
        )
        if (!claim || placed) return Effect.void
        placed = true
        return Holds.put({ workflowName: "HoldFlow", note: "maintenance" })
          .asEffect()
          .pipe(Effect.provide(services), Effect.orDie, Effect.asVoid)
      }
      const fiber = yield* driver.drive(env.ticket("run", id)).pipe(Effect.forkScoped)
      for (let i = 0; i < 400 && fiber.pollUnsafe() === undefined; i++) yield* TestClock.adjust(50)
      expect(yield* Fiber.join(fiber)).toBe("advanced")
      expect(placed).toBe(true)
      expect(bodies).toBe(0)
      expect(env.run(id).state?.S).toBe("parked")
    }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
  })

  it.effect("audits an idle timed yield but not one that wrote a journal entry", () => {
    const options = { ...config, routes: { HoldFlow: route }, activation: {} }
    const env = memory(options)
    const services = Layer.mergeAll(env.layer, AppTable.layer({ name: "app" }))
    const backend = env.store
      .layer(options)
      .pipe(
        Layer.provide(guardedActivation.pipe(Layer.provide(services))),
        Layer.provide(env.layer),
      )
    const step = Activity.make({
      name: "step",
      success: Schema.String,
      execute: Effect.succeed("ok"),
    })
    // Records one activity, then runs until its deadline: the first activation progresses, and
    // every later one replays the cached activity and yields idle.
    const live = Flow.toLayer(() => step.pipe(Effect.andThen(Effect.never))).pipe(
      Layer.provideMerge(backend),
    )
    const audited = () =>
      [...env.table.items.values()]
        .filter((item) => entity(item) === "Displaced")
        .map((item) => [Number(item.epoch?.N), item.disposition?.S])
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Flow.execute({ id: "audited" }, { discard: true })
      const activate = Effect.gen(function* () {
        const fiber = yield* driver.drive(env.ticket("run", id)).pipe(Effect.forkScoped)
        for (let i = 0; i < 400 && fiber.pollUnsafe() === undefined; i++)
          yield* TestClock.adjust(50)
        expect(yield* Fiber.join(fiber)).toBe("yielded")
        expect(env.run(id).lastEnd?.S).toBe("timedYield")
      })
      yield* activate
      yield* activate
      // Epoch 1 wrote the activity, so the second claim audits nothing.
      expect(audited()).toEqual([])
      yield* activate
      // Epoch 2 only replayed it, so the third claim audits that idle yield.
      expect(audited()).toEqual([[2, "timedYield"]])
    }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
  })
})
