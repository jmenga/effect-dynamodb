import type { TransactWriteItem } from "@aws-sdk/client-dynamodb"
import { it } from "@effect/vitest"
import { Deferred, Effect, Fiber, Layer, Option, Schema } from "effect"
import { TestClock } from "effect/testing"
import { Activity, Workflow } from "effect/workflow"
import { DynamoClient, DynamoError } from "effect-dynamodb"
import { describe, expect } from "vitest"
import { classifyError } from "../../effect-dynamodb/src/DynamoClient.js"
import { transactionCanceled } from "../../effect-dynamodb/test/helpers/DynamoExpressions.js"
import {
  AppTable,
  guardedActivation,
  Holds,
  ImportRuns,
  Publish,
  publication,
  Reports,
  recordLosses,
} from "../examples/guide-workflow.js"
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

describe("the guide's import reports", () => {
  for (const target of ["activity", "command"]) {
    it.effect(`appends on claim and rebuilds the fence after a conflict on the ${target}`, () => {
      const env = memory({ ...config, routes: { Publish: route } })
      const live = publication("workflow", "app", Layer.succeed(DynamoClient, env.client))
      return Effect.gen(function* () {
        const driver = yield* WorkflowDriver
        const executionId = yield* Publish.execute(
          { key: "report.csv", rows: 42 },
          { discard: true },
        )
        const margins: number[] = []
        env.faults.beforeTransaction = ({ TransactItems = [] }) => {
          const report = TransactItems.some(({ Put }) => entity(Put?.Item) === "Report")
          const position = TransactItems.findIndex(
            ({ ConditionCheck }) => ConditionCheck?.TableName === "workflow",
          )
          const command =
            !report && position >= 0 && TransactItems.some(({ Put }) => Put?.TableName === "app")
          if (target === "activity" ? !report : !command) return Effect.void
          if (report) expect(position).toBe(0)
          const check = TransactItems[position]?.ConditionCheck
          expect(check?.TableName).toBe("workflow")
          const numbers = Object.values(check!.ExpressionAttributeValues!).flatMap((v) =>
            v.N ? [Number(v.N)] : [],
          )
          // The epoch is 1. The other number is this attempt's lease margin.
          margins.push(numbers.find((v) => v !== 1)!)
          if (margins.length > 1) return Effect.void
          return Effect.fail(
            classifyError("TransactWriteItems")(
              transactionCanceled(
                TransactItems.map((_, i) => ({
                  Code: i === position ? "TransactionConflict" : "None",
                })),
              ),
            ),
          )
        }
        const fiber = yield* driver.drive(env.ticket("run", executionId)).pipe(Effect.forkScoped)
        for (let i = 0; i < 400 && fiber.pollUnsafe() === undefined; i++)
          yield* TestClock.adjust(50)
        expect(yield* Fiber.join(fiber)).toBe("advanced")
        expect(margins).toHaveLength(2)
        expect(margins[1]).toBeGreaterThan(margins[0]!)
        expect((yield* Reports.get({ executionId }).asEffect()).rows).toBe(42)
        const events = yield* ImportRuns.read({ executionId })
        expect(events.map((row) => row.data._tag)).toEqual(["RunStarted", "FileImported"])
        const writes = env.table.requests
          .flatMap(({ command, input }) =>
            command === "TransactWriteItems" ? [input.TransactItems as TransactWriteItem[]] : [],
          )
          .filter((items) => items.some(({ Put }) => Put?.TableName === "app"))
        expect(writes).toHaveLength(3)
        expect(writes[0]![0]?.Put?.Item?.state?.S).toBe("running")
        expect(
          writes[2]!.some(({ ConditionCheck }) => ConditionCheck?.TableName === "workflow"),
        ).toBe(true)
        const result = Option.getOrThrow(yield* Publish.poll(executionId))
        if (result._tag !== "Complete") expect.fail("expected completion")
        yield* result.exit
      }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
    })
  }

  it.effect("records each dead owner and seals the stream with the fifth loss and the park", () => {
    const options = { ...config, routes: { HoldFlow: route }, activation: {} }
    const env = memory(options)
    const app = Layer.merge(env.layer, AppTable.layer({ name: "app" }))
    const backend = env.store
      .layer(options)
      .pipe(Layer.provide(recordLosses.pipe(Layer.provide(app))), Layer.provide(env.layer))
    const started = Array.from({ length: 5 }, () => Deferred.makeUnsafe<void>())
    let bodies = 0
    const live = Flow.toLayer(() =>
      Deferred.succeed(started[bodies++]!, undefined).pipe(Effect.andThen(Effect.never)),
    ).pipe(Layer.provideMerge(Layer.merge(backend, app)))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const executionId = yield* Flow.execute({ id: "lost" }, { discard: true })
      for (const body of started) {
        const fiber = yield* driver.drive(env.ticket("run", executionId)).pipe(Effect.forkScoped)
        yield* Deferred.await(body)
        // Leave the claim in place as if the process died before handing off.
        env.faults.beforeTransaction = () =>
          Effect.fail(
            new DynamoError({ operation: "TransactWriteItems", cause: new Error("down") }),
          )
        yield* Fiber.interrupt(fiber)
        env.faults.beforeTransaction = undefined
        yield* TestClock.adjust(config.leaseMs + 1)
      }
      expect(yield* driver.drive(env.ticket("run", executionId))).toBe("advanced")
      expect(env.run(executionId).state?.S).toBe("parked")
      const latest = yield* ImportRuns.readLatest({ executionId })
      expect(
        latest.events.flatMap(({ data }) => (data._tag === "ActivationLost" ? [data.epoch] : [])),
      ).toEqual([1, 2, 3, 4, 5])
      expect(latest.seal?.data._tag).toBe("RunClosed")
    }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
  })
})
