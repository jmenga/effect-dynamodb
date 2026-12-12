import { it } from "@effect/vitest"
import { Duration, Effect, Layer, Schema, Stream } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { PersistedQueue } from "effect/persistence"
import { TestClock } from "effect/testing"
import { DurableQueue, Workflow } from "effect/workflow"
import { BlobStore, DynamoClient, DynamoError } from "effect-dynamodb"
import { expect } from "vitest"
import { redactedWorkflowTracing } from "../examples/guide-workflow.js"
import { DynamoWorkflow, Lambda, WorkflowDriver } from "../src/index.js"
import { config, hint, memory, route } from "./helpers/Memory.js"
import { replayEvidence, replayHydration, replayRoutes } from "./helpers/ReplayHydration.js"

it.effect("replays an offloaded invocation after a defective blob reader is repaired", () => {
  const workflow = Workflow.make("Hydrate", {
    payload: { id: Schema.String, value: Schema.String },
    success: Schema.String,
    idempotencyKey: (payload) => payload.id,
  })
  const options = { ...config, routes: { Hydrate: route } }
  const env = memory(options)
  const store = DynamoWorkflow.makeStore({ shards: 1, slices: 1, external: { threshold: 128 } })
  const blobs = BlobStore.memory()
  let broken = false
  let reads = 0
  let calls = 0
  const services = Layer.mergeAll(
    Layer.succeed(DynamoClient, env.client),
    store.table.layer({ name: "workflow" }),
    BlobStore.layer({
      ...blobs,
      get: (...args) => {
        reads++
        return broken ? Stream.die("private blob diagnostic") : blobs.get(...args)
      },
    }),
  )
  const live = workflow
    .toLayer(({ value }) =>
      Effect.sync(() => {
        calls++
        return value
      }),
    )
    .pipe(Layer.provideMerge(store.layer(options).pipe(Layer.provide(services))))
  return Effect.gen(function* () {
    const value = "x".repeat(2048)
    const id = yield* workflow.execute({ id: "one", value }, { discard: true })
    const driver = yield* WorkflowDriver
    const initial = env.ticket("run", id)
    broken = true
    const failed = yield* driver.drive(initial).pipe(Effect.result)
    expect(failed).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "WorkflowStorageError",
        operation: "Replay",
        cause: { _tag: "StorageDefect" },
      },
    })
    expect(JSON.stringify(failed)).not.toContain("private blob diagnostic")
    expect(reads).toBe(1)
    expect(calls).toBe(0)
    expect(env.run(id).state?.S).toBe("running")
    expect(env.rows("RunResult")).toHaveLength(0)
    const recovery = env.ticket("run", id)
    expect(recovery.generation).not.toBe(initial.generation)

    broken = false
    yield* TestClock.adjust(config.leaseMs + config.skewMs)
    expect(yield* driver.drive(recovery)).toBe("advanced")
    expect(calls).toBe(1)
    expect(yield* workflow.poll(id)).toMatchObject({
      _tag: "Some",
      value: { _tag: "Complete", exit: { _tag: "Success", value } },
    })
  }).pipe(Effect.provide(live, { local: true }))
})

for (const [laterItems, emptyTail] of [
  [1, false],
  [3, false],
  [2, true],
] as const) {
  const name = emptyTail
    ? "wraps over an emptied tail and reaches a newly offered item"
    : `takes a due retry while items keep arriving behind ${laterItems} newer items`
  it.effect(name, () => {
    const workflow = Workflow.make("RetryQueue", {
      payload: { id: Schema.String },
      idempotencyKey: (payload) => payload.id,
    })
    const queue = DurableQueue.make({
      name: "Retries",
      payload: { id: Schema.String },
      idempotencyKey: (payload) => payload.id,
    })
    const env = memory({ ...config, routes: { RetryQueue: route } })
    const calls: string[] = []
    const live = Layer.merge(
      workflow.toLayer((payload) => DurableQueue.process(queue, payload)),
      DynamoWorkflow.queueConsumer(queue, ({ id }) =>
        Effect.sync(() => {
          calls.push(id)
        }),
      ),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const store = yield* PersistedQueue.PersistedQueueStore
      const driver = yield* WorkflowDriver
      const offer = (id: string) =>
        Effect.gen(function* () {
          const executionId = yield* workflow.execute({ id }, { discard: true })
          yield* driver.drive(env.ticket("run", executionId))
        })
      yield* offer("retry-first")
      yield* store
        .take({
          name: "DurableQueue/Retries",
          maxAttempts: 5,
          retryDelay: () => Effect.succeed(Duration.millis(10)),
        })
        .pipe(Effect.andThen(Effect.fail("retry")), Effect.scoped, Effect.ignore)
      const retry = env.ticket("queue")
      for (let i = 0; i < laterItems; i++) yield* offer(`later-${i}`)
      const newer = env
        .rows("DueWork")
        .find((row) => row.kind?.S === "queue" && row.workId?.S !== retry.workId)!
      expect(yield* driver.drive(hint(newer))).toBe("advanced")
      expect(calls).toEqual(["later-0"])

      if (emptyTail) {
        yield* store
          .take({
            name: "DurableQueue/Retries",
            maxAttempts: 5,
            retryDelay: () => Effect.succeed(Duration.zero),
          })
          .pipe(Effect.scoped)
        yield* offer("later-2")
        const newest = env
          .rows("DueWork")
          .find((row) => row.kind?.S === "queue" && row.workId?.S !== retry.workId)!
        expect(yield* driver.drive(hint(newest))).toBe("advanced")
        expect(calls).toEqual(["later-0", "later-2"])
        return
      }

      yield* TestClock.adjust(20)
      for (let i = laterItems; i < 2 * laterItems; i++) {
        yield* offer(`later-${i}`)
        expect(yield* driver.drive(retry)).toBe("advanced")
      }
      expect(calls).toEqual([
        ...Array.from({ length: laterItems }, (_, i) => `later-${i}`),
        "retry-first",
      ])
    }).pipe(Effect.provide(live, { local: true }))
  })
}

for (const [target, entity] of [
  ["run", "Execution"],
  ["queue", "QueueItem"],
] as const) {
  it.effect(`returns the batch record when ${target} claim planning consumes the reserve`, () => {
    const options = { ...config, routes: { Planner: route } }
    const env = memory(options)
    let active = false
    let remaining = 5000
    const requests: string[] = []
    const client = DynamoClient.of({
      ...env.client,
      getItem: (input) =>
        env.client.getItem(input).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              if (active && input.Key?.pk?.S?.includes(`Wf1${entity}`)) {
                requests.push("plan")
                remaining = config.handoffReserveMs - 1
              }
            }),
          ),
        ),
      transactWriteItems: (input) =>
        Effect.suspend(() => {
          if (
            active &&
            input.TransactItems?.some(({ Put }) => Put?.Item?.__edd_e__?.S === `Wf1${entity}`)
          ) {
            requests.push("write")
          }
          return env.client.transactWriteItems(input)
        }),
    })
    const services = Layer.merge(
      Layer.succeed(DynamoClient, client),
      env.store.table.layer({ name: "workflow" }),
    )
    const workflow = Workflow.make("Planner", {
      payload: { id: Schema.String },
      idempotencyKey: (payload) => payload.id,
    })
    const queue = DurableQueue.make({
      name: "PlannerQueue",
      payload: { id: Schema.String },
      idempotencyKey: (payload) => payload.id,
    })
    let calls = 0
    const live = Layer.merge(
      workflow.toLayer((payload) =>
        target === "queue"
          ? DurableQueue.process(queue, payload)
          : Effect.sync(() => {
              calls++
            }),
      ),
      DynamoWorkflow.queueConsumer(queue, () =>
        Effect.sync(() => {
          calls++
        }),
      ),
    ).pipe(Layer.provideMerge(env.store.layer(options).pipe(Layer.provide(services))))
    return Effect.gen(function* () {
      const id = yield* workflow.execute({ id: "one" }, { discard: true })
      if (target === "queue") {
        yield* WorkflowDriver.use((driver) => driver.drive(env.ticket("run", id)))
      }
      const first = env.ticket(target)
      active = true
      const response = yield* Lambda.sqs(
        { Records: [{ body: JSON.stringify(first), messageId: "first" }] },
        { getRemainingTimeInMillis: () => remaining },
      )
      expect(requests).toEqual(["plan"])
      expect(response).toEqual({ batchItemFailures: [{ itemIdentifier: "first" }] })
      expect(env.ticket(target)).toEqual(first)
      expect(env.rows(entity)[0]?.state?.S).toBe(target === "run" ? "ready" : "pending")
      expect(calls).toBe(0)

      active = false
      remaining = 5000
      let sent = 0
      env.faults.beforeWrite = (rows) =>
        Effect.suspend(() => {
          if (!rows.some((row) => row.__edd_e__?.S === `Wf1${entity}`)) return Effect.void
          sent++
          remaining = config.handoffReserveMs - 1
          return Effect.fail(
            new DynamoError({ operation: "TransactWriteItems", cause: "dropped response" }),
          )
        })
      const failed = yield* WorkflowDriver.use((driver) =>
        driver.drive(first, { remainingMillis: () => remaining }),
      ).pipe(Effect.result)
      expect(sent).toBe(1)
      expect(failed).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "WorkflowStorageError", uncertain: true },
      })
      expect(calls).toBe(0)
    }).pipe(Effect.provide(live, { local: true }))
  })
}

it.live("redacts the durable execution ID from public execute and poll exports", () => {
  const workflow = Workflow.make("PublicPoll", {
    payload: { id: Schema.String },
    idempotencyKey: (payload) => payload.id,
  })
  const env = memory({ ...config, routes: { PublicPoll: route } })
  const live = workflow.toLayer(() => Effect.void).pipe(Layer.provideMerge(env.backend))
  const exports: string[] = []
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      if (request.body._tag === "Uint8Array")
        exports.push(new TextDecoder().decode(request.body.body))
      return HttpClientResponse.fromWeb(request, new Response(null, { status: 200 }))
    }),
  )
  const tracing = redactedWorkflowTracing(
    "http://collector.invalid/v1/traces",
    "workflow-test",
  ).pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, client)))
  return Effect.gen(function* () {
    const id = yield* Effect.gen(function* () {
      const id = yield* workflow.execute({ id: "sample" }, { discard: true })
      yield* workflow.poll(id)
      return id
    }).pipe(Effect.provide(Layer.provideMerge(live, tracing), { local: true }))
    const exported = exports.join("\n")
    expect(exported).toContain('"name":"PublicPoll.execute"')
    expect(exported).toContain('"name":"PublicPoll.poll"')
    expect(exported).toContain('"key":"workflow.target"')
    expect(exported).not.toContain('"key":"executionId"')
    expect(exported).not.toContain(id)
  })
})

for (const evidence of replayEvidence) {
  it.effect(`recovers ${evidence} replay after a blob hydration defect`, () => {
    const options = { ...config, routes: replayRoutes }
    const env = memory(options)
    const store = DynamoWorkflow.makeStore({ shards: 1, slices: 1, external: { threshold: 128 } })
    const blobs = BlobStore.memory()
    let broken = false
    const backend = store.layer(options).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(DynamoClient, env.client),
          store.table.layer({ name: "workflow" }),
          BlobStore.layer({
            ...blobs,
            get: (ref, options) =>
              broken ? Stream.die("private blob diagnostic") : blobs.get(ref, options),
          }),
        ),
      ),
    )
    return replayHydration(evidence, backend, {
      run: (_, id) => Effect.sync(() => env.ticket("run", id)),
      rows: (name) => Effect.sync(() => env.rows(name)),
      expire: () => TestClock.adjust(config.leaseMs),
      breakReader: (value) => {
        broken = value
      },
    })
  })
}
