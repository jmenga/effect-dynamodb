import type { AttributeValue, TransactWriteItem } from "@aws-sdk/client-dynamodb"
import { it } from "@effect/vitest"
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Option, Schema, Scope } from "effect"
import { TestClock } from "effect/testing"
import { Activity, DurableDeferred, Workflow, WorkflowEngine } from "effect/workflow"
import { DynamoValidationError } from "effect-dynamodb"
import { expect } from "vitest"
import { WorkflowDriver } from "../src/index.js"
import { config, entity, memory, route } from "./helpers/Memory.js"

const Payload = { id: Schema.String }
const Plan = Workflow.make("Plan", { payload: Payload, idempotencyKey: ({ id }) => id })
const Link = Workflow.make("Link", { payload: Payload, idempotencyKey: ({ id }) => id })
const waiting = DurableDeferred.make("hold")
const key = (workflowName: string, executionId: string) => ({ workflowName, executionId })
const columns = (op: { readonly ExpressionAttributeNames?: Record<string, string> | undefined }) =>
  Object.values(op.ExpressionAttributeNames ?? {})

function actions(env: ReturnType<typeof memory>) {
  return env.table
    .take()
    .filter(({ command }) => command === "TransactWriteItems")
    .map(({ input }) => input.TransactItems as readonly TransactWriteItem[])
}

function writesOnlyOnce(transactions: readonly (readonly TransactWriteItem[])[]) {
  const keyOf = (item: Record<string, AttributeValue>) => JSON.stringify([item.pk?.S, item.sk?.S])
  for (const tx of transactions) {
    const keys = tx.map(({ Put, Delete, Update, ConditionCheck }) =>
      keyOf((Put?.Item ?? Delete?.Key ?? Update?.Key ?? ConditionCheck?.Key)!),
    )
    expect(new Set(keys).size).toBe(tx.length)
    for (const { Put, Update } of tx) {
      if (Update) expect(columns(Update)).not.toContain("pk")
      if (Put?.Item?.kind?.S && entity(Put.Item) === "Wf1DueWork") {
        expect(Object.keys(Put.Item)).not.toEqual(expect.arrayContaining(["payload"]))
        expect(Put.Item.exit).toBeUndefined()
        expect(Put.Item.element).toBeUndefined()
        expect(Put.Item.data).toBeUndefined()
      }
    }
  }
}

it.effect("pins exact admission, Park, Wake, Finish, delivery, Forget and Collect requests", () => {
  const env = memory({ ...config, retentionMs: 0, routes: { Plan: route } })
  const live = Plan.toLayer(() => DurableDeferred.await(waiting)).pipe(
    Layer.provideMerge(env.backend),
  )
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const engine = yield* WorkflowEngine.WorkflowEngine
    env.table.take()
    const id = yield* Plan.execute({ id: "plan" }, { discard: true })
    const [admit] = actions(env)
    expect(admit?.map(({ Put }) => entity(Put?.Item))).toEqual([
      "Wf1Execution",
      "Wf1Invocation",
      "Wf1DueWork",
    ])
    expect(
      admit?.every(({ Put }) => Put?.ConditionExpression?.includes("attribute_not_exists")),
    ).toBe(true)
    const old = env.ticket("run", id)
    yield* driver.drive(old)
    const parked = actions(env)
    expect(parked).toHaveLength(2)
    expect(parked[0]?.map(({ Put }) => entity(Put?.Item))).toEqual(["Wf1Execution", "Wf1DueWork"])
    expect(parked[0]?.[0]?.Put?.Item?.epoch?.N).toBe("1")
    expect(columns(parked[0]?.[0]?.Put ?? {})).toEqual(
      expect.arrayContaining(["revision", "state"]),
    )
    expect(columns(parked[0]?.[1]?.Put ?? {})).toEqual(
      expect.arrayContaining(["due", "kind", "generation"]),
    )
    expect(parked[1]?.map(({ Put }) => entity(Put?.Item))).toEqual([
      "Wf1Execution",
      "Wf1RunResult",
      undefined,
    ])
    expect(columns(parked[1]?.[0]?.Put ?? {})).toEqual(
      expect.arrayContaining(["revision", "owner", "epoch", "leaseUntil"]),
    )
    expect(columns(parked[1]?.[2]?.Delete ?? {})).toEqual(
      expect.arrayContaining(["generation", "kind"]),
    )
    expect(yield* driver.drive(old)).toBe("stale")
    const token = DurableDeferred.tokenFromExecutionId(waiting, { workflow: Plan, executionId: id })
    yield* DurableDeferred.done(waiting, { token, exit: Exit.void })
    const [wake] = actions(env)
    expect(wake?.map(({ Put }) => entity(Put?.Item))).toEqual([
      "Wf1DeferredExit",
      "Wf1Execution",
      undefined,
      "Wf1DueWork",
    ])
    expect(wake?.[2]?.Delete?.Key).toEqual({
      pk: parked[1]?.[1]?.Put?.Item?.pk,
      sk: parked[1]?.[1]?.Put?.Item?.sk,
    })
    yield* driver.drive(env.ticket("run", id))
    const [claim, finish] = actions(env)
    expect(finish?.map(({ Put }) => Put?.Item?.kind?.S ?? entity(Put?.Item))).toEqual([
      "Wf1Execution",
      "complete",
      undefined,
      "in",
      "out",
      "forget",
    ])
    expect(finish?.[2]?.Delete?.Key).toEqual({
      pk: claim?.[1]?.Put?.Item?.pk,
      sk: claim?.[1]?.Put?.Item?.sk,
    })
    expect(yield* Plan.poll(id)).toMatchObject({ value: { _tag: "Complete" } })
    yield* engine.interruptUnsafe(Plan, id)
    expect(actions(env)).toEqual([])
    yield* driver.drive(env.ticket("in", id))
    yield* driver.drive(env.ticket("out", id))
    const delivered = actions(env)
    expect(delivered.map((tx) => tx[0]?.Put?.Item?.inDone?.BOOL)).toEqual([true, true])
    expect(delivered.map((tx) => tx[0]?.Put?.Item?.outDone?.BOOL)).toEqual([false, true])
    expect(yield* driver.forget(key("Plan", id))).toBe("marked")
    const [forget] = actions(env)
    expect(
      forget?.map(
        ({ Put, Delete }) => Put?.Item?.kind?.S ?? entity(Put?.Item) ?? (Delete && "delete"),
      ),
    ).toEqual(["Wf1Execution", "delete", "delete", "collect"])
    expect(columns(forget?.[0]?.Put ?? {})).toEqual(
      expect.arrayContaining(["revision", "state", "pins", "forgetAt", "inDone", "outDone"]),
    )
    yield* driver.drive(env.ticket("collect", id))
    const [collect] = actions(env)
    expect(collect?.some(({ Delete }) => Delete?.Key?.pk?.S === admit?.[1]?.Put?.Item?.pk?.S)).toBe(
      true,
    )
    expect(
      collect?.some(({ ConditionCheck }) => columns(ConditionCheck ?? {}).includes("state")),
    ).toBe(true)
    expect(yield* Plan.poll(id)).toEqual(Option.none())
    expect(env.run(id).epoch).toBeUndefined()
    writesOnlyOnce([admit!, ...parked, wake!, claim!, finish!, ...delivered, forget!, collect!])
  }).pipe(Effect.provide(live, { local: true }))
})

for (const winner of ["pin", "marker"] as const) {
  it.effect(`serializes a late join and Forget when ${winner} commits first`, () => {
    const env = memory({ ...config, retentionMs: 0, routes: { Plan: route, Link: route } })
    const live = Layer.merge(
      Plan.toLayer(() => Effect.void),
      Link.toLayer(({ id }) => Plan.execute({ id })),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Plan.execute({ id: winner }, { discard: true })
      const parent = yield* Link.execute({ id: winner }, { discard: true })
      yield* driver.drive(env.ticket("run", id))
      yield* driver.drive(env.ticket("in", id))
      yield* driver.drive(env.ticket("out", id))
      const planned = yield* Deferred.make<void>()
      const send = yield* Deferred.make<void>()
      env.faults.beforeWrite = (items) => {
        const stalled =
          winner === "pin"
            ? items.some((row) => row.state?.S === "forgotten")
            : items.some((row) => entity(row) === "Wf1ParentOf")
        if (!stalled) return Effect.void
        env.faults.beforeWrite = undefined
        return Deferred.succeed(planned, undefined).pipe(Effect.andThen(Deferred.await(send)))
      }
      if (winner === "pin") {
        const forgetting = yield* driver.forget(key("Plan", id)).pipe(Effect.forkScoped)
        yield* Deferred.await(planned)
        yield* driver.drive(env.ticket("run", parent))
        expect(env.run(id).pins?.N).toBe("1")
        yield* Deferred.succeed(send, undefined)
        yield* TestClock.adjust(100)
        expect(yield* Fiber.join(forgetting)).toBe("ineligible")
        expect(yield* Plan.poll(id)).toMatchObject({ value: { _tag: "Complete" } })
        yield* driver.drive(env.ticket("out", parent))
        expect(yield* driver.forget(key("Plan", id))).toBe("marked")
      } else {
        const joining = yield* driver
          .drive(env.ticket("run", parent))
          .pipe(Effect.result, Effect.forkScoped)
        yield* Deferred.await(planned)
        expect(yield* driver.forget(key("Plan", id))).toBe("marked")
        yield* Deferred.succeed(send, undefined)
        yield* TestClock.adjust(100)
        expect(yield* Fiber.join(joining)).toMatchObject({ failure: { _tag: "WorkflowExpired" } })
      }
      expect(yield* Plan.poll(id)).toEqual(Option.none())
      expect(env.rows("ParentOf")).toHaveLength(0)
      expect(env.rows("ChildOf")).toHaveLength(0)
    }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
  })
}

it.effect("replans a size Block that loses to explicit resume during Finish", () => {
  const env = memory({ ...config, routes: { Plan: route } })
  const Sized = Workflow.make("Plan", {
    payload: Payload,
    success: Schema.String,
    idempotencyKey: ({ id }) => id,
  })
  const planned = Deferred.makeUnsafe<void>()
  const send = Deferred.makeUnsafe<void>()
  let large = true
  const live = Sized.toLayer(() => Effect.sync(() => (large ? "x".repeat(420_000) : "fixed"))).pipe(
    Layer.provideMerge(env.backend),
  )
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const id = yield* Sized.execute({ id: "block-resume" }, { discard: true })
    env.faults.beforeWrite = (items) => {
      if (items.some((item) => entity(item) === "Wf1RunResult" && item.kind?.S === "complete")) {
        return Effect.fail(
          new DynamoValidationError({
            operation: "TransactWriteItems",
            cause: Object.assign(new Error("Item size has exceeded the maximum allowed size"), {
              name: "ValidationException",
            }),
          }),
        )
      }
      if (!items.some((item) => item.failedPark?.BOOL)) return Effect.void
      env.faults.beforeWrite = undefined
      return Deferred.succeed(planned, undefined).pipe(Effect.andThen(Deferred.await(send)))
    }
    const blocking = yield* driver
      .drive(env.ticket("run", id))
      .pipe(Effect.result, Effect.forkScoped)
    yield* Deferred.await(planned)
    yield* Sized.resume(id)
    expect(env.run(id).pending?.S).toBe("explicit")
    yield* Deferred.succeed(send, undefined)
    yield* TestClock.adjust(100)
    expect(yield* Fiber.join(blocking)).toMatchObject({
      failure: { _tag: "WorkflowPayloadTooLarge" },
    })
    expect(env.run(id).state?.S).toBe("ready")
    expect(env.rows("RunResult")).toHaveLength(0)
    large = false
    yield* driver.drive(env.ticket("run", id))
    expect(yield* Sized.execute({ id: "block-resume" })).toBe("fixed")
  }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
})

it.effect("keeps a separate child activation out of the parent's logical retry attempt", () => {
  const env = memory({ ...config, routes: { Plan: route, Link: route } })
  const Child = Activity.make({
    name: "child-attempt",
    execute: Activity.CurrentAttempt.pipe(
      Effect.map((attempt) => {
        expect(attempt).toBe(1)
        return undefined
      }),
    ),
  })
  const Parent = Activity.make({
    name: "inner-join",
    error: Schema.String,
    execute: Effect.gen(function* () {
      if ((yield* Activity.CurrentAttempt) === 1) return yield* Effect.fail("retry")
      yield* Plan.execute({ id: "child" })
    }),
  })
  const live = Layer.merge(
    Plan.toLayer(() => Child),
    Link.toLayer(() => Activity.retry(Parent, { times: 1 }).pipe(Effect.orDie)),
  ).pipe(Layer.provideMerge(env.backend))
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const parent = yield* Link.execute({ id: "attempt" }, { discard: true })
    yield* driver.drive(env.ticket("run", parent))
    const child = yield* Plan.executionId({ id: "child" })
    expect(env.run(parent).state?.S).toBe("parked")
    expect(env.run(child).pins?.N).toBe("1")
    yield* driver.drive(env.ticket("run", child))
    const childObservation = env
      .rows("ActivityExit")
      .find((row) => row.activityName?.S === "child-attempt")
    expect(childObservation?.attempt?.N).toBe("1")
    yield* driver.drive(env.ticket("in", child))
    yield* driver.drive(env.ticket("run", parent))
    expect(env.run(parent).state?.S).toBe("terminal")
    const parentAttempts = env
      .rows("ActivityExit")
      .filter((row) => row.activityName?.S === "inner-join")
    expect(parentAttempts.map((row) => row.attempt?.N)).toEqual(["1", "2"])
  }).pipe(Effect.provide(live, { local: true }))
})

it.effect(
  "keeps abandoned compensation from running and releases activation-local scope resources",
  () => {
    const env = memory({ ...config, routes: { Plan: route } })
    let compensated = 0
    let released = 0
    const live = Plan.toLayer(() =>
      Effect.gen(function* () {
        const instance = yield* WorkflowEngine.WorkflowInstance
        yield* Workflow.withCompensation(Effect.succeed("acquired"), () =>
          Effect.sync(() => {
            compensated++
          }),
        )
        yield* Effect.acquireRelease(Effect.void, () =>
          Effect.sync(() => {
            released++
          }),
        ).pipe(Effect.provideService(Scope.Scope, instance.scope))
        yield* Effect.never
      }),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Plan.execute({ id: "resources" }, { discard: true })
      const running = yield* driver.drive(env.ticket("run", id)).pipe(Effect.forkScoped)
      yield* TestClock.adjust(config.activationSliceMs - config.handoffReserveMs)
      expect(yield* Fiber.join(running)).toBe("yielded")
      expect(released).toBe(1)
      expect(compensated).toBe(0)
      expect(env.rows("RunResult")).toHaveLength(0)
    }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
  },
)

it.effect(
  "interrupts losing terminal observers and resolves remote publication via a strong polling recheck",
  () => {
    const env = memory({ ...config, routes: { Plan: route } })
    const live = Plan.toLayer(() => Effect.void).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const id = yield* Plan.execute({ id: "remote" }, { discard: true })
      const abandoned = yield* Plan.execute({ id: "remote" }).pipe(Effect.forkScoped)
      const waiter = yield* Plan.execute({ id: "remote" }).pipe(Effect.forkScoped)
      yield* Effect.yieldNow
      const stopped = yield* Fiber.interrupt(abandoned).pipe(Effect.andThen(Fiber.await(abandoned)))
      expect(Exit.isFailure(stopped) && Cause.hasInterruptsOnly(stopped.cause)).toBe(true)
      yield* WorkflowDriver.use((driver) => driver.drive(env.ticket("run", id))).pipe(
        Effect.provide(live, { local: true }),
      )
      expect(waiter.pollUnsafe()).toBeUndefined()
      yield* TestClock.adjust(config.watchMs)
      yield* Fiber.join(waiter)
      env.table.take()
      yield* TestClock.adjust(config.watchMs * 5)
      expect(env.table.requests).toHaveLength(0)
    }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
  },
)
