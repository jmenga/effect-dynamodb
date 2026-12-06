import { TransactionCanceledException } from "@aws-sdk/client-dynamodb"
import { it } from "@effect/vitest"
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Metric, Option, Schema } from "effect"
import { TestClock } from "effect/testing"
import { Activity, DurableDeferred, Workflow, WorkflowEngine } from "effect/workflow"
import { DynamoError } from "effect-dynamodb"
import { expect } from "vitest"
import { WorkflowDriver } from "../src/index.js"
import { config, hint, memory, route } from "./helpers/Memory.js"

const Child = Workflow.make("Child", {
  payload: { id: Schema.String },
  success: Schema.String,
  idempotencyKey: ({ id }) => id,
})
const Parent = Workflow.make("Parent", {
  payload: { id: Schema.String },
  success: Schema.String,
  idempotencyKey: ({ id }) => id,
})

it.effect(
  "pins awaited and discarded children, skips detached children, and releases links one page at a time",
  () => {
    const env = memory({ ...config, retentionMs: 0, routes: { Parent: route, Child: route } })
    const live = Layer.merge(
      Child.toLayer(({ id }) => Effect.succeed(id)),
      Parent.toLayer(({ id }) =>
        Effect.gen(function* () {
          yield* Child.execute({ id: "detached" }, { discard: true, detached: true })
          yield* Child.execute({ id: "discarded" }, { discard: true })
          return yield* Child.execute({ id })
        }),
      ),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const child = yield* Child.executionId({ id: "shared" })
      const parent = yield* Parent.execute({ id: "shared" }, { discard: true })
      yield* driver.drive(env.ticket("run", parent))
      expect(env.run(parent).state?.S).toBe("parked")
      expect(env.run(child).pins?.N).toBe("1")
      expect(env.rows("ParentOf")).toHaveLength(2)
      expect(env.rows("ChildOf")).toHaveLength(2)
      const detached = yield* Child.executionId({ id: "detached" })
      expect(env.run(detached).pins?.N).toBe("0")
      yield* driver.drive(env.ticket("run", child))
      const inbound = env.ticket("in", child)
      yield* driver.drive(inbound)
      expect(yield* driver.drive(inbound)).toBe("stale")
      const continuation = env
        .rows("DueWork")
        .find((row) => row.kind?.S === "in" && row.target?.L?.[1]?.S === child)
      if (continuation) yield* driver.drive(hint(continuation))
      expect(env.run(child).pins?.N).toBe("1")
      yield* driver.drive(env.ticket("out", child))
      expect(yield* driver.forget({ workflowName: "Child", executionId: child })).toBe("ineligible")
      yield* driver.drive(env.ticket("run", parent))
      expect(yield* Parent.execute({ id: "shared" })).toBe("shared")
      yield* driver.drive(env.ticket("out", parent))
      expect(env.rows("ChildOf")).toHaveLength(1)
      yield* driver.drive(env.ticket("out", parent))
      expect(env.rows("ChildOf")).toHaveLength(0)
      expect(env.rows("ParentOf")).toHaveLength(0)
      expect(env.run(child).pins?.N).toBe("0")
      expect(yield* driver.forget({ workflowName: "Child", executionId: child })).toBe("marked")
    }).pipe(Effect.provide(live, { local: true }))
  },
)

it.effect(
  "late parents see terminal results after inbound traversal and share a child until their individual releases",
  () => {
    const env = memory({ ...config, retentionMs: 0, routes: { Parent: route, Child: route } })
    const live = Layer.merge(
      Child.toLayer(() => Effect.succeed("terminal")),
      Parent.toLayer(() => Child.execute({ id: "shared" })),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const child = yield* Child.execute({ id: "shared" }, { discard: true })
      yield* driver.drive(env.ticket("run", child))
      yield* driver.drive(env.ticket("in", child))
      yield* driver.drive(env.ticket("out", child))
      const one = yield* Parent.execute({ id: "one" }, { discard: true })
      const two = yield* Parent.execute({ id: "two" }, { discard: true })
      yield* driver.drive(env.ticket("run", one))
      yield* driver.drive(env.ticket("run", two))
      expect(yield* Parent.execute({ id: "one" })).toBe("terminal")
      expect(yield* Parent.execute({ id: "two" })).toBe("terminal")
      expect(env.run(child).pins?.N).toBe("2")
      yield* driver.drive(env.ticket("out", one))
      expect(env.run(child).pins?.N).toBe("1")
      yield* driver.drive(env.ticket("out", two))
      expect(env.run(child).pins?.N).toBe("0")
      expect(yield* driver.forget({ workflowName: "Child", executionId: child })).toBe("marked")
    }).pipe(Effect.provide(live, { local: true }))
  },
)

it.effect(
  "a linked child interruption is catchable in the parent and a hard-stop parent does not cancel a child",
  () => {
    const env = memory({ ...config, routes: { Parent: route, Child: route } })
    const waiting = DurableDeferred.make("wait")
    const live = Layer.merge(
      Child.toLayer(() => DurableDeferred.await(waiting).pipe(Effect.as("child"))),
      Parent.toLayer(({ id }) =>
        Child.execute({ id }).pipe(Effect.catchDefect(() => Effect.succeed("caught"))),
      ),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const engine = yield* WorkflowEngine.WorkflowEngine
      const parent = yield* Parent.execute({ id: "catch" }, { discard: true })
      const child = yield* Child.executionId({ id: "catch" })
      yield* driver.drive(env.ticket("run", parent))
      yield* engine.interruptUnsafe(Child, child)
      yield* driver.drive(env.ticket("settle", child))
      yield* driver.drive(env.ticket("in", child))
      yield* driver.drive(env.ticket("run", parent))
      expect(yield* Parent.execute({ id: "catch" })).toBe("caught")

      const stopped = yield* Parent.execute({ id: "stop" }, { discard: true })
      const survivor = yield* Child.executionId({ id: "stop" })
      yield* driver.drive(env.ticket("run", stopped))
      yield* engine.interruptUnsafe(Parent, stopped)
      yield* driver.drive(env.ticket("settle", stopped))
      const result = Option.getOrThrow(yield* Parent.poll(stopped))
      expect(
        result._tag === "Complete" &&
          Exit.isFailure(result.exit) &&
          Cause.hasInterruptsOnly(result.exit.cause),
      ).toBe(true)
      yield* driver.drive(env.ticket("out", stopped))
      expect(env.run(survivor).cancel?.S).toBe("none")
      expect(env.run(survivor).pins?.N).toBe("0")
      expect(env.rows("DueWork").map(hint)).toContainEqual(env.ticket("run", survivor))
    }).pipe(Effect.provide(live, { local: true }))
  },
)

it.effect(
  "inherits a child's suspension without treating it as the parent's own failed park",
  () => {
    const env = memory({ ...config, routes: { Parent: route, Child: route } })
    const FailedChild = Workflow.make("Child", {
      payload: { id: Schema.String },
      success: Schema.String,
      error: Schema.String,
      idempotencyKey: ({ id }) => id,
    }).annotate(Workflow.SuspendOnFailure, true)
    let repaired = false
    const live = Layer.merge(
      FailedChild.toLayer(() =>
        Effect.suspend(() => (repaired ? Effect.succeed("fixed") : Effect.fail("broken"))),
      ),
      Parent.toLayer(({ id }) => FailedChild.execute({ id }).pipe(Effect.orDie)),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Parent.execute({ id: "inherited" }, { discard: true })
      const child = yield* FailedChild.executionId({ id: "inherited" })
      yield* driver.drive(env.ticket("run", id))
      yield* driver.drive(env.ticket("run", child))
      expect(env.run(child).failedPark?.BOOL).toBe(true)
      yield* Parent.resume(id)
      yield* driver.drive(env.ticket("run", id))
      expect(env.run(id)).toMatchObject({ state: { S: "parked" }, failedPark: { BOOL: false } })
      const auto = DurableDeferred.make("automatic")
      yield* DurableDeferred.done(auto, {
        token: DurableDeferred.tokenFromExecutionId(auto, { workflow: Parent, executionId: id }),
        exit: Exit.void,
      })
      expect(env.run(id).state?.S).toBe("ready")
      repaired = true
      yield* FailedChild.resume(child)
      yield* driver.drive(env.ticket("run", child))
      yield* driver.drive(env.ticket("in", child))
      yield* driver.drive(env.ticket("run", id))
      expect(yield* Parent.execute({ id: "inherited" })).toBe("fixed")
    }).pipe(Effect.provide(live, { local: true }))
  },
)

it.effect("exports bounded pin, delivery backlog, conflict retry, and replay metrics", () => {
  const env = memory({ ...config, routes: { Parent: route, Child: route } })
  const live = Layer.merge(
    Child.toLayer(({ id }) => Effect.succeed(id)),
    Parent.toLayer(({ id }) =>
      Activity.make({ name: "cached", execute: Effect.void }).pipe(
        Effect.andThen(Child.execute({ id })),
      ),
    ),
  ).pipe(Layer.provideMerge(env.backend))
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const parent = yield* Parent.execute({ id: "metric" }, { discard: true })
    yield* driver.drive(env.ticket("run", parent))
    const child = yield* Child.executionId({ id: "metric" })
    const conflict = yield* Deferred.make<void>()
    env.faults.beforeTransaction = (request) => {
      if (!request.TransactItems?.some(({ Put }) => Put?.Item?.state?.S === "terminal"))
        return Effect.void
      env.faults.beforeTransaction = undefined
      return Deferred.succeed(conflict, undefined).pipe(
        Effect.andThen(
          Effect.fail(
            new DynamoError({
              operation: "TransactWriteItems",
              cause: new TransactionCanceledException({
                message: "Conditional conflict",
                $metadata: {},
                CancellationReasons: request.TransactItems.map(({ Delete }) => ({
                  Code: Delete?.Key?.pk?.S?.includes("Wf1DueWork")
                    ? "ConditionalCheckFailed"
                    : "None",
                })),
              }),
            }),
          ),
        ),
      )
    }
    const finishing = yield* driver.drive(env.ticket("run", child)).pipe(Effect.forkScoped)
    yield* Deferred.await(conflict)
    yield* TestClock.adjust(100)
    expect(yield* Fiber.join(finishing)).toBe("advanced")
    while (!env.run(child).inDone?.BOOL) yield* driver.drive(env.ticket("in", child))
    yield* driver.drive(env.ticket("run", parent))
    while (!env.run(parent).outDone?.BOOL) yield* driver.drive(env.ticket("out", parent))
    const metrics = yield* Metric.snapshot
    expect(metrics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "effect_dynamodb.workflow.open_pins",
          attributes: { transition: "acquire" },
          state: expect.objectContaining({ sum: 1 }),
        }),
        expect.objectContaining({
          id: "effect_dynamodb.workflow.open_pins",
          attributes: { transition: "release" },
          state: expect.objectContaining({ sum: 0 }),
        }),
        expect.objectContaining({
          id: "effect_dynamodb.workflow.delivery_backlog",
          attributes: { transition: "enqueue" },
          state: expect.objectContaining({ sum: 4 }),
        }),
        expect.objectContaining({
          id: "effect_dynamodb.workflow.delivery_backlog",
          attributes: { transition: "complete" },
          state: expect.objectContaining({ sum: 2 }),
        }),
        expect.objectContaining({
          id: "effect_dynamodb.workflow.events",
          attributes: { operation: "Finish", outcome: "conflict-retry" },
          state: expect.objectContaining({ count: 1 }),
        }),
        expect.objectContaining({
          id: "effect_dynamodb.workflow.events",
          attributes: { operation: "Activity", outcome: "replay" },
          state: expect.objectContaining({ count: 1 }),
        }),
      ]),
    )
  }).pipe(
    Effect.scoped,
    Effect.provide(live, { local: true }),
    Effect.provideService(Metric.MetricRegistry, new Map()),
  )
})
