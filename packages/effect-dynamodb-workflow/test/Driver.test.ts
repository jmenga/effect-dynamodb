import { it } from "@effect/vitest"
import {
  Clock,
  Deferred,
  Duration,
  Effect,
  Fiber,
  Layer,
  Logger,
  Metric,
  Option,
  Schema,
} from "effect"
import { TestClock } from "effect/testing"
import { Workflow } from "effect/workflow"
import { DynamoError } from "effect-dynamodb"
import { expect } from "vitest"
import { keyText } from "../../effect-dynamodb/test/helpers/RecordingTable.js"
import { runWorker } from "../examples/guide-workflow.js"
import { DispatchError, WorkflowDeadline, WorkflowDriver } from "../src/index.js"
import { config, hint, memory, route } from "./helpers/Memory.js"

const Task = Workflow.make("Task", {
  payload: { id: Schema.String },
  success: Schema.String,
  idempotencyKey: ({ id }) => id,
})

it.effect("the guide worker exits when the recurring driver reports WorkerHealth", () => {
  const env = memory({ ...config, routes: {} })
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const unhealthy = new WorkflowDeadline({ operation: "WorkerHealth", handoffKnown: false })
    const worker = yield* runWorker.pipe(
      Effect.provideService(WorkflowDriver, { ...driver, run: () => Effect.fail(unhealthy) }),
      Effect.flip,
      Effect.timeoutOption("500 millis"),
      Effect.forkScoped,
    )
    yield* TestClock.adjust("500 millis")
    expect(yield* Fiber.join(worker)).toEqual(Option.some(unhealthy))
  }).pipe(Effect.provide(env.backend, { local: true }))
})

it.effect("reports a partial recurring sweep with a metric and a sanitized target", () => {
  const env = memory({ ...config, routes: { Task: route } })
  const live = Task.toLayer(({ id }) => Effect.succeed(id)).pipe(Layer.provideMerge(env.backend))
  const logs: ReturnType<typeof Logger.formatStructured.log>[] = []
  return Effect.gen(function* () {
    const id = yield* Task.execute({ id: "private-execution" }, { discard: true })
    const row = env.rows("DueWork")[0]!
    const secret = "private DynamoDB error"
    env.faults.beforeSnapshot = (input) =>
      input.TransactItems?.some(({ Get }) => Get?.Key?.pk?.S === row.pk?.S)
        ? Effect.fail(new DynamoError({ operation: "TransactGetItems", cause: new Error(secret) }))
        : Effect.void
    const sleeping = yield* Deferred.make<void>()
    const clock = yield* Clock.Clock
    const intervalMs = 321
    const driver = yield* WorkflowDriver
    yield* driver.run({ intervalMs, maxPages: 8 }).pipe(
      Effect.provideService(Clock.Clock, {
        ...clock,
        sleep: (duration) =>
          Duration.toMillis(duration) === intervalMs
            ? Deferred.succeed(sleeping, undefined).pipe(Effect.andThen(clock.sleep(duration)))
            : clock.sleep(duration),
      }),
      Effect.forkScoped,
    )
    yield* Deferred.await(sleeping)
    expect(yield* Metric.snapshot).toContainEqual(
      expect.objectContaining({
        id: "effect_dynamodb.workflow.events",
        attributes: { operation: "Run", outcome: "partial-sweep" },
        state: expect.objectContaining({ count: 1 }),
      }),
    )
    expect(logs).toContainEqual(
      expect.objectContaining({
        message: "Workflow sweep target failed",
        annotations: {
          "workflow.target": expect.stringMatching(/^[a-f0-9]{64}$/),
          "workflow.error": "WorkflowStorageError",
        },
      }),
    )
    for (const value of [id, row.workId!.S!, secret])
      expect(JSON.stringify(logs)).not.toContain(value)
  }).pipe(
    Effect.scoped,
    Effect.provide(
      [
        live,
        Logger.layer([
          Logger.make((options) => {
            logs.push(Logger.formatStructured.log(options))
          }),
        ]),
      ],
      { local: true },
    ),
    Effect.provideService(Metric.MetricRegistry, new Map()),
  )
})

it.effect(
  "rotates bounded sharded slices across cold sweeps and discovers a lagged ticket after wrap",
  () => {
    const sent: string[] = []
    const options = {
      ...config,
      routes: { Task: route },
      dispatcher: {
        notify: (hint: { readonly workId: string }) =>
          Effect.sync(() => {
            sent.push(hint.workId)
          }).pipe(
            Effect.andThen(
              Effect.fail(new DispatchError({ transport: "test", cause: "unavailable" })),
            ),
          ),
      },
    }
    const env = memory(options, { shards: 3, slices: 2 })
    const live = Task.toLayer(({ id }) => Effect.succeed(id)).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const ids = yield* Effect.forEach(["a", "b", "c", "d", "e", "f"], (id) =>
        TestClock.adjust(1).pipe(Effect.andThen(Task.execute({ id }, { discard: true }))),
      ).pipe(Effect.provide(live, { local: true }))
      expect(sent).toHaveLength(ids.length)
      const lagged = env.ticket("run", ids[0])
      env.faults.hidden.add(lagged.workId)
      const turns = new Set<string>()
      const sweep = Effect.gen(function* () {
        yield* TestClock.adjust(1)
        const driver = yield* WorkflowDriver
        const summary = yield* driver.sweep({ maxPages: 1, maxClaims: 1, pageSize: 1 })
        expect(summary.pages).toBe(1)
        expect(summary.examined).toBeLessThanOrEqual(1)
        const turn = env.rows("SweepTurn")[0]!
        turns.add(`${turn.nextLane?.S}:${turn.nextSlice?.N}`)
      }).pipe(Effect.provide(live, { local: true }))
      for (let i = 0; i < 60 && ids.slice(1).some((id) => env.run(id).state?.S !== "terminal"); i++)
        yield* sweep
      expect(ids.slice(1).map((id) => env.run(id).state?.S)).toEqual(Array(5).fill("terminal"))
      expect(env.run(ids[0]!).state?.S).toBe("ready")
      expect(turns.size).toBe(14)
      env.faults.hidden.clear()
      for (let i = 0; i < 40 && env.run(ids[0]!).state?.S !== "terminal"; i++) yield* sweep
      expect(env.run(ids[0]!).state?.S).toBe("terminal")
      expect(
        env.table.requests
          .filter((request) => request.command === "Query")
          .every(({ input }) => input.IndexName === "workflowDue" || input.ConsistentRead === true),
      ).toBe(true)
    })
  },
)

it.effect("bounds work by reserve and scopes the worker loop so it stops on interruption", () => {
  const env = memory({ ...config, routes: { Task: route } })
  const live = Task.toLayer(({ id }) => Effect.succeed(id)).pipe(Layer.provideMerge(env.backend))
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const id = yield* Task.execute({ id: "budget" }, { discard: true })
    const ticket = env.ticket("run", id)
    const before = env.table.requests.length
    expect(yield* driver.drive(ticket, { remainingMillis: () => config.handoffReserveMs })).toBe(
      "yielded",
    )
    expect((yield* driver.sweep({ remainingMillis: () => 1 })).pages).toBe(0)
    expect(env.table.requests).toHaveLength(before)
    const ran = yield* Deferred.make<void>()
    env.table.hooks.onRequest = (request) => {
      if (request.command === "Query") Deferred.doneUnsafe(ran, Effect.void)
    }
    const worker = yield* driver.run({ intervalMs: 10 }).pipe(Effect.forkScoped)
    yield* Deferred.await(ran)
    yield* Fiber.interrupt(worker)
    const stopped = env.table.requests.length
    yield* TestClock.adjust(10_000)
    expect(env.table.requests).toHaveLength(stopped)
    expect(yield* driver.drive({ ...ticket, workId: "invalid" }).pipe(Effect.flip)).toMatchObject({
      _tag: "WorkflowInputError",
      field: "workId",
    })
    expect(
      Option.isSome(yield* Task.poll(id)) ||
        env
          .rows("DueWork")
          .map(hint)
          .some(({ workId }) => workId === ticket.workId),
    ).toBe(true)
  }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
})

it.effect("backs off idle recurring sweeps to the configured ceiling and resets on work", () => {
  const env = memory({ ...config, routes: { Task: route } })
  const live = Task.toLayer(({ id }) => Effect.succeed(id)).pipe(Layer.provideMerge(env.backend))
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const options = { intervalMs: 10, maxIdleIntervalMs: 40, maxPages: 7 }
    yield* driver.run(options).pipe(Effect.forkScoped)
    const idleDelay = yield* TestClock.testClockWith((clock) =>
      Effect.succeed(
        Effect.gen(function* () {
          while (true) {
            const { timestamp, sleeps } = clock.stateUnsafe()
            const delay = (sleeps[0]?.[0] ?? Infinity) - timestamp
            if (sleeps.length === 1 && delay <= 40) return delay
            yield* Effect.sleep(1)
          }
        }).pipe(Effect.timeout(2000), TestClock.withLive),
      ),
    )
    for (const expected of [10, 20, 40, 40]) {
      expect(yield* idleDelay).toBe(expected)
      yield* TestClock.adjust(expected)
    }
    expect(yield* idleDelay).toBe(40)
    const id = yield* Task.execute({ id: "reset-idle" }, { discard: true })
    yield* TestClock.adjust(40)
    expect(yield* idleDelay).toBe(10)
    expect(env.run(id).state?.S).toBe("terminal")
  }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
})

it.effect(
  "persists a page before driving it and resumes its buffer on the next cold rotation",
  () => {
    const env = memory({ ...config, routes: { Task: route } })
    const live = Task.toLayer(({ id }) => Effect.succeed(id)).pipe(Layer.provideMerge(env.backend))
    const visit = (remainingMillis: () => number) =>
      Effect.gen(function* () {
        const driver = yield* WorkflowDriver
        return yield* driver.sweep({ maxPages: 1, maxClaims: 1, pageSize: 1, remainingMillis })
      }).pipe(Effect.provide(live, { local: true }))
    return Effect.gen(function* () {
      const id = yield* Task.execute({ id: "buffered" }, { discard: true }).pipe(
        Effect.provide(live, { local: true }),
      )
      let remaining = 30000
      env.table.hooks.onRequest = ({ command, input }) => {
        if (command !== "TransactWriteItems") return
        const puts: readonly {
          Put?: { Item?: Record<string, { S?: string; L?: readonly unknown[] }> }
        }[] = input.TransactItems
        if (
          puts.some(
            ({ Put }) => Put?.Item?.lane?.S?.startsWith("run.") && Put.Item.buffer?.L?.length,
          )
        ) {
          remaining = 1
        }
      }
      for (let i = 0; i < 7 && remaining > 1; i++) {
        const stats = yield* visit(() => remaining)
        expect(stats.examined).toBe(0)
      }
      const buffered = env.rows("SweepCursor").find((item) => item.lane?.S?.startsWith("run."))
      expect(buffered?.offset?.N).toBe("0")
      expect(buffered?.buffer?.L).toHaveLength(1)
      expect(env.run(id).state?.S).toBe("ready")
      env.table.hooks.onRequest = undefined
      const runQueries = () =>
        env.table.requests.filter(
          ({ command, input }) =>
            command === "Query" &&
            Object.values(input.ExpressionAttributeValues ?? {}).some(
              (value) =>
                typeof value === "object" &&
                value !== null &&
                "S" in value &&
                typeof value.S === "string" &&
                value.S.includes("lane_run."),
            ),
        ).length
      const initial = runQueries()
      expect(initial).toBeGreaterThan(0)
      for (let i = 0; i < 7 && env.run(id).state?.S !== "terminal"; i++) yield* visit(() => 30000)
      expect(env.run(id).state?.S).toBe("terminal")
      expect(runQueries()).toBe(initial)
    })
  },
)

it.effect("drains tied deadlines across physical shards using the ORM cursor", () => {
  const env = memory({ ...config, routes: { Task: route } }, { shards: 4, slices: 1 })
  const live = Task.toLayer(({ id }) => Effect.succeed(id)).pipe(Layer.provideMerge(env.backend))
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    yield* Effect.forEach(
      Array.from({ length: 16 }, (_, index) => index),
      (index) => Task.execute({ id: `tied-${index}` }, { discard: true }),
      { discard: true },
    )
    const rows = env.rows("DueWork")
    const shardLeaders = new Map<string, (typeof rows)[number]>()
    for (const row of rows) shardLeaders.set(row.duePk!.S!, row)
    expect(shardLeaders.size).toBeGreaterThan(1)
    const visible = new Set(shardLeaders.values())
    for (const row of rows) if (!visible.has(row)) env.faults.hidden.add(row.workId!.S!)
    expect(new Set([...visible].map((row) => row.due?.N)).size).toBe(1)
    const ids = [...visible].map((row) => row.target!.L![1]!.S!)
    for (let i = 0; i < 35 && ids.some((id) => env.run(id).state?.S !== "terminal"); i++) {
      yield* TestClock.adjust(1)
      const stats = yield* driver.sweep({ maxPages: 1, maxClaims: 1, pageSize: 1 })
      expect(stats.examined).toBeLessThanOrEqual(1)
    }
    expect(ids.every((id) => env.run(id).state?.S === "terminal")).toBe(true)
    expect(env.rows("Execution").filter((row) => row.state?.S === "ready")).toHaveLength(
      rows.length - ids.length,
    )
  }).pipe(Effect.provide(live, { local: true }))
})

it.effect("resets a rejected durable cursor and revisits the lane on wrap", () => {
  const env = memory({ ...config, routes: { Task: route } }, { shards: 2, slices: 1 })
  const live = Task.toLayer(({ id }) => Effect.succeed(id)).pipe(Layer.provideMerge(env.backend))
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const pass = () => driver.sweep({ maxPages: 1, maxClaims: 1, pageSize: 1 })
    const first = yield* Task.execute({ id: "earlier" }, { discard: true })
    yield* TestClock.adjust(1)
    const id = yield* Task.execute({ id: "reset" }, { discard: true })
    for (let i = 0; i < 7; i++) yield* pass()
    expect(env.run(first).state?.S).toBe("terminal")
    expect(env.run(id).state?.S).toBe("ready")
    const cursor = env.rows("SweepCursor").find((row) => row.lane?.S?.startsWith("run."))!
    expect(cursor.position?.S).toBeTruthy()
    const key = keyText(cursor.pk!.S!, cursor.sk!.S!)
    env.table.items.set(key, { ...cursor, cutoff: { N: "0" }, position: { S: "!invalid!" } })
    for (let i = 0; i < 7; i++) {
      const stats = yield* pass()
      expect(stats.errors).toBe(0)
    }
    expect(env.table.items.get(key)?.position).toBeUndefined()
    expect(env.run(id).state?.S).toBe("ready")
    for (let i = 0; i < 7; i++) yield* pass()
    expect(env.run(id).state?.S).toBe("terminal")
  }).pipe(Effect.provide(live, { local: true }))
})

it.effect(
  "wraps behind an opaque cursor and retries a failed candidate after a lost buffer reply",
  () => {
    const env = memory({ ...config, routes: { Task: route } })
    const live = Task.toLayer(({ id }) => Effect.succeed(id)).pipe(Layer.provideMerge(env.backend))
    const cold = WorkflowDriver.use((driver) =>
      driver.sweep({ maxPages: 1, maxClaims: 1, pageSize: 1 }),
    ).pipe(Effect.provide(live, { local: true }))
    return Effect.gen(function* () {
      const [oldest, failing, newest] = yield* Effect.forEach(["behind", "fail", "ahead"], (id) =>
        TestClock.adjust(5).pipe(Effect.andThen(Task.execute({ id }, { discard: true }))),
      ).pipe(Effect.provide(live, { local: true }))
      const hidden = env.ticket("run", oldest)
      env.faults.hidden.add(hidden.workId)
      env.faults.beforeWrite = (items) =>
        items.some((item) => item.executionId?.S === failing && item.state?.S === "running")
          ? Effect.fail(new DynamoError({ operation: "TransactWriteItems", cause: "blocked" }))
          : Effect.void
      env.faults.afterWrite = (items) =>
        items.some((item) => !!item.lane?.S?.startsWith("run.") && item.buffer?.L?.length === 1)
      let errors = 0
      for (let i = 0; i < 7; i++) errors += (yield* cold).errors
      expect(errors).toBe(1)
      expect(env.faults.afterWrite).toBeUndefined()
      expect(env.run(failing!).state?.S).toBe("ready")
      const cursor = env.rows("SweepCursor").find((item) => item.lane?.S?.startsWith("run."))
      expect(cursor?.position?.S).toBeTruthy()
      env.faults.hidden.clear()
      env.faults.beforeWrite = undefined
      for (let i = 0; i < 7; i++) yield* cold
      expect(env.run(newest!).state?.S).toBe("terminal")
      expect(env.run(oldest!).state?.S).toBe("ready")
      expect(env.run(failing!).state?.S).toBe("ready")
      for (let i = 0; i < 21 && env.run(failing!).state?.S !== "terminal"; i++) yield* cold
      expect(env.run(oldest!).state?.S).toBe("terminal")
      expect(env.run(failing!).state?.S).toBe("terminal")
    })
  },
)

it.effect("skips a malformed indexed ticket and advances its durable cursor on cold calls", () => {
  const env = memory({ ...config, routes: { Task: route } })
  const live = Task.toLayer(({ id }) => Effect.succeed(id)).pipe(Layer.provideMerge(env.backend))
  const logs: ReturnType<typeof Logger.formatStructured.log>[] = []
  return Effect.gen(function* () {
    const poison = yield* Task.execute({ id: "poison" }, { discard: true }).pipe(
      Effect.provide(live, { local: true }),
    )
    yield* TestClock.adjust(10)
    const valid = yield* Task.execute({ id: "valid" }, { discard: true }).pipe(
      Effect.provide(live, { local: true }),
    )
    const row = env
      .rows("DueWork")
      .find((row) => row.workId?.S === env.ticket("run", poison).workId)!
    env.table.items.set(keyText(row.pk!.S!, row.sk!.S!), { ...row, target: { S: "malformed" } })
    let errors = 0
    for (let pass = 0; pass < 16 && env.run(valid).state?.S !== "terminal"; pass++) {
      const stats = yield* WorkflowDriver.use((driver) =>
        driver.sweep({ maxPages: 1, maxClaims: 1, pageSize: 1, concurrency: 1 }),
      ).pipe(Effect.provide(live, { local: true }), Effect.result)
      if (stats._tag === "Success") errors += stats.success.errors
    }
    expect(env.run(valid).state?.S).toBe("terminal")
    expect(env.run(poison).state?.S).toBe("ready")
    expect(env.table.items.get(keyText(row.pk!.S!, row.sk!.S!))?.target).toEqual({ S: "malformed" })
    expect(errors).toBeGreaterThan(0)
    expect(yield* Metric.snapshot).toContainEqual(
      expect.objectContaining({
        id: "effect_dynamodb.workflow.events",
        attributes: { operation: "SweepTarget", outcome: "poison" },
        state: expect.objectContaining({ count: 1 }),
      }),
    )
    expect(logs).toContainEqual(
      expect.objectContaining({
        message: "Malformed workflow due ticket",
        annotations: { "workflow.target": expect.stringMatching(/^[a-f0-9]{64}$/) },
      }),
    )
    expect(JSON.stringify(logs)).not.toContain(poison)
    expect(JSON.stringify(logs)).not.toContain(row.workId!.S!)
  }).pipe(
    Effect.provide(
      Logger.layer([
        Logger.make((options) => {
          logs.push(Logger.formatStructured.log(options))
        }),
      ]),
    ),
    Effect.provideService(Metric.MetricRegistry, new Map()),
  )
})
