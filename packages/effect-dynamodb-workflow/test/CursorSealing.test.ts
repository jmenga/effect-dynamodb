/** The workflow owns these positions. All four progress checks need stable cursor text (#309). */
import { it } from "@effect/vitest"
import { Duration, Effect, Layer, Option, Redacted, Schema } from "effect"
import { PersistedQueue } from "effect/persistence"
import { TestClock } from "effect/testing"
import { Workflow } from "effect/workflow"
import { CursorSealing } from "effect-dynamodb"
import { afterEach, expect, vi } from "vitest"
import { WorkflowDriver } from "../src/index.js"
import { config, memory, route } from "./helpers/Memory.js"
import { historyHandler, populateHistory, protectedCount } from "./helpers/ProtectedQueue.js"

const ambient = CursorSealing.layer({
  keys: { public: Redacted.make(new Uint8Array(32).fill(1)) },
  seal: "public",
})
const inApplication = <A, E>(backend: Layer.Layer<A, E>) =>
  Effect.provide(backend.pipe(Layer.provideMerge(ambient)), { local: true })

// Return a real page twice, once for the first request and once for its own
// LastEvaluatedKey. Only repeat once so a broken progress check won't hang.
const repeatOnce = ({ client }: ReturnType<typeof memory>) => {
  const query = client.query
  let first: Effect.Success<ReturnType<typeof query>> | undefined
  let repeated = false
  const requests = vi.spyOn(client, "query").mockImplementation((input) => {
    if (!repeated && first && input.ExclusiveStartKey) {
      expect(input.ExclusiveStartKey).toEqual(first.LastEvaluatedKey)
      repeated = true
      return Effect.succeed(first)
    }
    return query(input).pipe(
      Effect.tap((page) =>
        Effect.sync(() => {
          if (page.LastEvaluatedKey) first ??= page
        }),
      ),
    )
  })
  return {
    check: () => expect(repeated).toBe(true),
    starts: () => requests.mock.calls.map(([input]) => input.ExclusiveStartKey),
  }
}

afterEach(() => vi.restoreAllMocks())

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

it.effect("delivery resets the ticket on a repeated parent page", () => {
  const env = memory({ ...config, routes: { Parent: route, Child: route } })
  const live = Layer.merge(
    Child.toLayer(({ id }) => Effect.succeed(id)),
    Parent.toLayer(() => Child.execute({ id: "shared" })),
  ).pipe(Layer.provideMerge(env.backend))
  return Effect.gen(function* () {
    expect((yield* CursorSealing.status).sealsWith).toEqual(Option.some("public"))
    const driver = yield* WorkflowDriver
    for (const id of ["one", "two"]) {
      const parent = yield* Parent.execute({ id }, { discard: true })
      yield* driver.drive(env.ticket("run", parent))
    }
    const child = yield* Child.executionId({ id: "shared" })
    yield* driver.drive(env.ticket("run", child))
    const job = () => env.rows("DueWork").find((row) => row.kind?.S === "in")!
    const repeat = repeatOnce(env)
    yield* driver.drive(env.ticket("in", child))
    const first = job()
    expect(JSON.parse(atob(first.cursor!.S!))).toHaveProperty("pk")
    yield* driver.drive(env.ticket("in", child))
    repeat.check()
    expect(job().generation).not.toEqual(first.generation)
    expect(job().cursor).toBeUndefined()
    expect(env.rows("Execution").filter((row) => row.state?.S === "parked")).toHaveLength(1)
  }).pipe(inApplication(live))
})

it.effect("a sweep resets the durable position when its page end repeats", () => {
  const env = memory({ ...config, routes: { Child: route } })
  const live = Child.toLayer(({ id }) => Effect.succeed(id)).pipe(Layer.provideMerge(env.backend))
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const first = yield* Child.execute({ id: "one" }, { discard: true })
    yield* TestClock.adjust(1)
    const second = yield* Child.execute({ id: "two" }, { discard: true })
    const repeat = repeatOnce(env)
    const rotation = () =>
      Effect.gen(function* () {
        for (let i = 0; i < 7; i++) {
          const stats = yield* driver.sweep({ maxPages: 1, maxClaims: 1, pageSize: 1 })
          expect(stats.errors).toBe(0)
        }
      })
    const slot = () => env.rows("SweepCursor").find((row) => row.lane?.S?.startsWith("run."))!
    yield* rotation()
    expect(env.run(first).state?.S).toBe("terminal")
    expect(JSON.parse(atob(slot().position!.S!))).toHaveProperty("duePk")
    yield* rotation()
    repeat.check()
    expect(slot().position).toBeUndefined()
    expect(env.run(second).state?.S).toBe("ready")
    yield* rotation()
    expect(env.run(second).state?.S).toBe("terminal")
  }).pipe(inApplication(live))
})

it.effect("an order walk rejects a page that repeats its in-memory position", () => {
  const env = memory({ ...config, routes: {} })
  return Effect.gen(function* () {
    const queue = yield* PersistedQueue.make({ name: "jobs", schema: Schema.String })
    for (let i = 0; i < 32; i++) yield* queue.offer("later", { id: `job-${i}`, delay: "1 second" })
    yield* queue.offer("now")
    const repeat = repeatOnce(env)
    const error = yield* Effect.flip(queue.take((value) => Effect.succeed(value)))
    repeat.check()
    expect(error.cause).toMatchObject({
      _tag: "WorkflowWireError",
      operation: "QueueOrder",
      entity: "QueueOrder",
    })
    expect(yield* queue.take((value) => Effect.succeed(value))).toBe("now")
  }).pipe(inApplication(env.backend))
})

it.effect("cleanup drops a repeated position, then restarts and resumes its continuation", () => {
  const env = memory({ ...config, routes: { History: route } })
  const live = historyHandler().pipe(Layer.provideMerge(env.backend))
  return Effect.gen(function* () {
    yield* populateHistory((id) => Effect.sync(() => env.ticket("run", id)), TestClock.adjust(1))
    const store = yield* PersistedQueue.PersistedQueueStore
    const cleanup = () => store.cleanup({ timeToLive: Duration.zero, failedTimeToLive: undefined })
    const repeat = repeatOnce(env)
    yield* cleanup()
    const error = yield* Effect.flip(cleanup())
    repeat.check()
    expect(error.cause).toMatchObject({
      _tag: "WorkflowWireError",
      operation: "QueueCleanup",
      entity: "DueWork",
    })
    yield* cleanup()
    expect(env.rows("QueueItem")).toHaveLength(protectedCount + 1)
    yield* cleanup()
    expect(env.rows("QueueItem")).toHaveLength(protectedCount)
    expect(env.rows("QueueItem").every((row) => row.itemId?.S !== "tail")).toBe(true)
    const starts = repeat.starts()
    expect(starts).toEqual([undefined, expect.any(Object), undefined, starts[1]])
  }).pipe(inApplication(live))
})
