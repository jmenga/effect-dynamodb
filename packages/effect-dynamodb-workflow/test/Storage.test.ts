import { it } from "@effect/vitest"
import {
  Cause,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Logger,
  Option,
  Schedule,
  Schema,
} from "effect"
import { PersistedQueue } from "effect/persistence"
import { TestClock } from "effect/testing"
import { Activity, DurableClock, DurableDeferred, Workflow, WorkflowEngine } from "effect/workflow"
import {
  BlobStore,
  ConsumedCapacity,
  DynamoClient,
  DynamoError,
  DynamoValidationError,
  ValidationError,
} from "effect-dynamodb"
import { expect } from "vitest"
import { DynamoWorkflow, WorkflowDriver } from "../src/index.js"
import {
  conflictAttempts,
  conflictBackoff,
  conflictBackoffUpperMs,
  isSizeRefusal,
} from "../src/internal/Storage.js"
import { cancelledRead } from "./helpers/ConnectedClient.js"
import { config, entity, memory, route } from "./helpers/Memory.js"

const Task = Workflow.make("Task", {
  payload: { id: Schema.String },
  success: Schema.String,
  idempotencyKey: ({ id }) => id,
})
const rejected = (message: string) =>
  new DynamoValidationError({
    operation: "TransactWriteItems",
    cause: Object.assign(new Error(message), { name: "ValidationException" }),
  })
const sizeError = rejected("Item size has exceeded the maximum allowed size")

it("recognizes only the ORM's confirmed payload-size diagnosis", () => {
  const prefix =
    "transactWrite: DynamoDB rejected the write because an item exceeds its limit of 409600 bytes (400 KB) for one item — "
  const message = `${prefix}the item of put (Wf1RunResult), at a key, 410000 bytes by DynamoDB's item-size rules. Nothing was written.`
  const diagnose = (message: string, cause: unknown = sizeError, entityType = "Wf1RunResult") =>
    new ValidationError({
      operation: "transactWrite",
      entityType,
      cause: new Error(message, { cause }),
    })
  expect(isSizeRefusal(diagnose(message), "RunResult")).toBe(true)
  expect(isSizeRefusal(diagnose(message, sizeError, "Wf1Invocation"), "RunResult")).toBe(false)
  expect(
    isSizeRefusal(diagnose(message.replace("the item of", "most likely the item of")), "RunResult"),
  ).toBe(false)
  expect(isSizeRefusal(diagnose(message, new Error("timeout")), "RunResult")).toBe(false)
  expect(
    isSizeRefusal(diagnose("transactWrite: the transaction exceeds its 4 MB limit"), "RunResult"),
  ).toBe(false)
  expect(isSizeRefusal(rejected("ValidationException"), "RunResult")).toBe(false)
})

it.effect("blocks only a confirmed oversized owner result, then resumes explicitly", () => {
  const env = memory({ ...config, routes: { Task: route } })
  let large = true
  const live = Task.toLayer(() => Effect.sync(() => (large ? "x".repeat(420_000) : "small"))).pipe(
    Layer.provideMerge(env.backend),
  )
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const id = yield* Task.execute({ id: "size" }, { discard: true })
    env.faults.beforeWrite = (items) =>
      items.some((item) => entity(item) === "Wf1RunResult" && item.kind?.S === "complete")
        ? Effect.fail(sizeError)
        : Effect.void
    expect(yield* driver.drive(env.ticket("run", id)).pipe(Effect.flip)).toMatchObject({
      _tag: "WorkflowPayloadTooLarge",
      operation: "Finish",
      entity: "RunResult",
      field: "data",
    })
    const parked = Option.getOrThrow(yield* Task.poll(id))
    expect(parked).toMatchObject({ _tag: "Suspended", failed: true })
    expect(env.run(id).failedPark?.BOOL).toBe(true)
    expect(env.rows("DueWork")).toHaveLength(0)
    const callback = DurableDeferred.make("unrelated")
    yield* DurableDeferred.done(callback, {
      token: DurableDeferred.tokenFromExecutionId(callback, { workflow: Task, executionId: id }),
      exit: Exit.void,
    })
    expect(env.run(id).state?.S).toBe("parked")
    env.faults.beforeWrite = undefined
    large = false
    yield* Task.resume(id)
    expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
    expect(yield* Task.execute({ id: "size" })).toBe("small")
  }).pipe(Effect.provide(live, { local: true }))
})

it.effect(
  "keeps storage and activity codec failures out of suspended or terminal business results",
  () => {
    const env = memory({ ...config, routes: { Task: route } })
    const Failures = Task.annotate(Workflow.SuspendOnFailure, true)
    const live = Failures.toLayer(({ id }) =>
      Activity.make({
        name: "persist",
        success: Schema.String,
        execute: Effect.succeed(id === "codec" ? (7 as unknown as string) : "valid"),
      }),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const transient = yield* Task.execute({ id: "transport" }, { discard: true })
      env.faults.beforeWrite = (items) =>
        items.some((item) => entity(item) === "Wf1ActivityExit")
          ? Effect.fail(
              new DynamoError({ operation: "TransactWriteItems", cause: new Error("lost") }),
            )
          : Effect.void
      expect(yield* driver.drive(env.ticket("run", transient)).pipe(Effect.flip)).toMatchObject({
        _tag: "WorkflowStorageError",
        operation: "RecordActivity",
        uncertain: true,
      })
      env.faults.beforeWrite = undefined
      const invalid = yield* Task.execute({ id: "codec" }, { discard: true })
      expect(yield* driver.drive(env.ticket("run", invalid)).pipe(Effect.flip)).toMatchObject({
        _tag: "WorkflowWireError",
        entity: "ActivityExit",
      })
      expect(env.rows("ActivityExit")).toHaveLength(0)
      expect(env.rows("RunResult")).toHaveLength(0)
      expect(yield* Task.poll(transient)).toEqual(Option.none())
      expect(yield* Task.poll(invalid)).toEqual(Option.none())
    }).pipe(Effect.provide(live, { local: true }))
  },
)

it.effect(
  "collects through offloaded rows without hydrating them and isolates hydration failures",
  () => {
    const routes = { ...config, retentionMs: 0, routes: { Task: route } }
    const env = memory(routes)
    const store = DynamoWorkflow.makeStore({ shards: 1, slices: 1, external: { threshold: 16 } })
    let unreadable = false
    let readsDuringCollection = 0
    const blobs = BlobStore.memory({
      failures: ({ action }) => {
        if (action === "get" && unreadable) {
          readsDuringCollection++
          return { _tag: "Fail", reason: "Unavailable" }
        }
      },
    })
    const services = Layer.mergeAll(
      Layer.succeed(DynamoClient, env.client),
      store.table.layer({ name: "workflow" }),
      BlobStore.layer(blobs),
    )
    const live = Task.toLayer(() =>
      Effect.gen(function* () {
        const engine = yield* WorkflowEngine.WorkflowEngine
        const instance = yield* WorkflowEngine.WorkflowInstance
        yield* engine.scheduleClock(Task, {
          executionId: instance.executionId,
          clock: DurableClock.make({ name: "unfired", duration: 5000 }),
        })
        yield* engine.scheduleClock(Task, {
          executionId: instance.executionId,
          clock: DurableClock.make({ name: "infinite", duration: Infinity }),
        })
        return yield* Activity.make({
          name: "blob",
          success: Schema.String,
          execute: Effect.succeed("payload".repeat(64)),
        })
      }),
    ).pipe(Layer.provideMerge(store.layer(routes).pipe(Layer.provide(services))))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Task.execute({ id: "blob" }, { discard: true })
      const callback = DurableDeferred.make("blob-callback", { success: Schema.String })
      const token = DurableDeferred.tokenFromExecutionId(callback, {
        workflow: Task,
        executionId: id,
      })
      yield* DurableDeferred.done(callback, { token, exit: Exit.succeed("first".repeat(64)) })
      env.faults.afterWrite = (items) => items.some((item) => entity(item) === "Wf1RunResult")
      expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
      expect(blobs.inspect().versions.length).toBeGreaterThanOrEqual(2)
      expect(yield* Task.execute({ id: "blob" })).toBe("payload".repeat(64))
      unreadable = true
      yield* DurableDeferred.done(callback, { token, exit: Exit.succeed("duplicate") })
      expect(readsDuringCollection).toBe(0)
      const result = yield* Effect.exit(Task.poll(id))
      expect(Exit.isFailure(result) && result.cause.reasons[0]).toMatchObject({
        _tag: "Die",
        defect: { _tag: "WorkflowStorageError" },
      })
      expect(readsDuringCollection).toBeGreaterThan(0)
      readsDuringCollection = 0
      yield* driver.drive(env.ticket("in", id))
      yield* driver.drive(env.ticket("out", id))
      expect(yield* driver.forget({ workflowName: "Task", executionId: id })).toBe("marked")
      for (let i = 0; i < 15; i++) {
        if (!env.rows("DueWork").some((item) => item.kind?.S === "collect")) break
        yield* driver.drive(env.ticket("collect", id))
      }
      expect(env.rows("DueWork")).toHaveLength(0)
      expect(env.rows("Invocation")).toHaveLength(0)
      expect(env.rows("ActivityExit")).toHaveLength(0)
      expect(env.rows("DeferredExit")).toHaveLength(0)
      expect(env.rows("ClockEntry")).toHaveLength(0)
      expect(readsDuringCollection).toBe(0)
      expect(blobs.inspect().versions.length).toBeGreaterThanOrEqual(2)
    }).pipe(Effect.provide(live, { local: true }))
  },
)

it.effect(
  "attributes public transaction requests to workflow operations and honors disabled reporting",
  () => {
    const reports: ConsumedCapacity.OperationReport[] = []
    const env = memory({ ...config, routes: { Task: route } })
    const live = Task.toLayer(() => Effect.succeed("done")).pipe(Layer.provideMerge(env.backend))
    const observe = ConsumedCapacity.layer({
      level: "indexes",
      onOperation: (report) =>
        Effect.sync(() => {
          reports.push(report)
        }),
    })
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Task.execute({ id: "capacity" }, { discard: true })
      yield* driver.drive(env.ticket("run", id))
      const report = reports.find(({ operation }) => operation === "Workflow.StartJoin")
      expect(report?.requestsByCommand.TransactWriteItems).toBe(1)
      expect(
        report?.nested.some(({ operation }) => operation === "Transaction.transactWrite"),
      ).toBe(true)
      expect(reports.some(({ operation }) => operation === "Workflow.Claim")).toBe(true)
      expect(reports.some(({ operation }) => operation === "Workflow.Finish")).toBe(true)
      expect(
        env.table.requests.some(({ input }) => input.ReturnConsumedCapacity === "INDEXES"),
      ).toBe(true)
      const count = reports.length
      yield* Task.poll(id).pipe(Effect.provide(ConsumedCapacity.disabled, { local: true }))
      expect(reports).toHaveLength(count)
    }).pipe(Effect.provide(live, { local: true }), Effect.provide(observe, { local: true }))
  },
)

it.effect(
  "charges both claim reads and the hard-stop planning read to their workflow operations",
  () => {
    const reports: ConsumedCapacity.OperationReport[] = []
    const observe = ConsumedCapacity.layer({
      onOperation: (report) => Effect.sync(() => void reports.push(report)),
    })
    const env = memory({ ...config, routes: { Task: route } })
    const deferred = DurableDeferred.make("capacity", { success: Schema.String })
    const live = Task.toLayer(() => DurableDeferred.await(deferred)).pipe(
      Layer.provideMerge(env.backend),
    )
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Task.execute({ id: "claim-and-settle-capacity" }, { discard: true })
      expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
      yield* WorkflowEngine.WorkflowEngine.use((engine) => engine.interruptUnsafe(Task, id))
      expect(yield* driver.drive(env.ticket("settle", id))).toBe("advanced")
      const transactionalReads = (operation: string) =>
        reports.find((report) => report.operation === operation)?.requestsByCommand
          .TransactGetItems ?? 0
      expect({
        claim: transactionalReads("Workflow.Claim"),
        settle: transactionalReads("Workflow.SettleHardStop"),
      }).toEqual({ claim: 2, settle: 1 })
    }).pipe(Effect.provide(live, { local: true }), Effect.provide(observe, { local: true }))
  },
)

it.effect("refuses the prerelease FNV slice layout without rewriting it", () => {
  const env = memory({ ...config, routes: {} })
  return Effect.gen(function* () {
    yield* Effect.provide(WorkflowDriver, env.backend, { local: true })
    const stored = env.rows("Layout")[0]!
    const old = { ...stored, sliceHash: { S: "fnv1a32" } }
    env.table.seed("workflow", old)
    const result = yield* Effect.provide(WorkflowDriver, env.backend, { local: true }).pipe(
      Effect.result,
    )
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "WorkflowConfigError", setting: "layout" },
    })
    expect(env.rows("Layout")).toEqual([old])
  })
})

it.effect(
  "pins the physical layout and rejects a mismatched cold worker without rewriting it",
  () => {
    const options = { ...config, routes: {} }
    const env = memory(options)
    return Effect.gen(function* () {
      yield* Effect.provide(WorkflowDriver, env.backend, { local: true })
      const stored = env.rows("Layout")[0]!
      expect(stored.shards?.N).toBe("1")
      expect(stored.slices?.N).toBe("1")
      const incompatible = DynamoWorkflow.makeStore({ shards: 2, slices: 1, external: false })
      const dependencies = Layer.merge(
        Layer.succeed(DynamoClient, env.client),
        incompatible.table.layer({ name: "workflow" }),
      )
      const competing = incompatible.layer(options).pipe(Layer.provide(dependencies))
      expect(
        yield* Effect.provide(WorkflowDriver, competing, { local: true }).pipe(Effect.flip),
      ).toMatchObject({
        _tag: "WorkflowConfigError",
        setting: "layout",
      })
      expect(env.rows("Layout")).toEqual([stored])
      expect(() => DynamoWorkflow.makeStore({ shards: 17 })).toThrow(
        expect.objectContaining({ _tag: "WorkflowConfigError" }),
      )
      expect(() => DynamoWorkflow.makeStore({ external: { threshold: 0 } })).not.toThrow()
    })
  },
)

for (const suspend of [false, true]) {
  for (const capture of [false, true]) {
    it.effect(
      `isolates storage and hydration faults in the body and finalizers with suspend=${suspend}, capture=${capture}`,
      () => {
        const routes = { ...config, routes: { Task: route } }
        const env = memory(routes)
        const store = DynamoWorkflow.makeStore({
          shards: 1,
          slices: 1,
          external: { threshold: 128 },
        })
        const secret = "private-payload-marker"
        let unreadable = false
        let reached = 0
        const logs: unknown[] = []
        const blobs = BlobStore.memory({
          failures: ({ action }) =>
            action === "get" && unreadable ? { _tag: "Fail", reason: "Unavailable" } : undefined,
        })
        const services = Layer.mergeAll(
          Layer.succeed(DynamoClient, env.client),
          store.table.layer({ name: "workflow" }),
          BlobStore.layer(blobs),
        )
        const callback = DurableDeferred.make("external-value", { success: Schema.String })
        const abandoned = DurableDeferred.make("callback-on-fault")
        const send = (id: string) =>
          DurableDeferred.done(abandoned, {
            token: DurableDeferred.tokenFromExecutionId(abandoned, {
              workflow: Task,
              executionId: id,
            }),
            exit: Exit.void,
          })
        const live = Task.annotate(Workflow.SuspendOnFailure, suspend)
          .annotate(Workflow.CaptureDefects, capture)
          .toLayer(({ id }, executionId) => {
            const body = id.startsWith("blob")
              ? DurableDeferred.await(callback).pipe(Effect.asVoid)
              : send(executionId)
            return Effect.gen(function* () {
              if (id.endsWith("finalizer")) {
                yield* Workflow.addFinalizer(() => body)
              } else {
                yield* body
              }
              return "domain"
            })
          })
          .pipe(Layer.provideMerge(store.layer(routes).pipe(Layer.provide(services))))
        return Effect.gen(function* () {
          const driver = yield* WorkflowDriver
          for (const mode of ["blob-body", "blob-finalizer", "storage-body", "storage-finalizer"]) {
            const id = yield* Task.execute({ id: mode }, { discard: true })
            if (mode.startsWith("blob")) {
              yield* DurableDeferred.done(callback, {
                token: DurableDeferred.tokenFromExecutionId(callback, {
                  workflow: Task,
                  executionId: id,
                }),
                exit: Exit.succeed(secret.repeat(64)),
              })
              unreadable = true
            } else {
              env.faults.beforeWrite = (items) => {
                if (!items.some((item) => entity(item) === "Wf1DeferredExit")) return Effect.void
                reached++
                return Effect.fail(
                  new DynamoError({ operation: "TransactWriteItems", cause: secret }),
                )
              }
            }
            expect(yield* Effect.flip(driver.drive(env.ticket("run", id)))).toMatchObject({
              _tag: "WorkflowStorageError",
            })
            unreadable = false
            env.faults.beforeWrite = undefined
            expect(env.run(id).state?.S).toBe("running")
            expect(yield* Task.poll(id)).toEqual(Option.none())
          }
          expect(reached).toBe(2)
          expect(env.rows("RunResult")).toHaveLength(0)
          expect(env.rows("DeferredExit")).toHaveLength(2)
          expect(JSON.stringify(logs)).not.toContain(secret)
        }).pipe(
          Effect.provide(live, { local: true }),
          Effect.provide(
            Logger.layer([
              Logger.make((options) => {
                logs.push(options.message)
              }),
            ]),
            { local: true },
          ),
        )
      },
    )
  }
}

it.effect(
  "redacts the execution and reversible work ID in serialized storage errors and spans",
  () => {
    const env = memory({ ...config, routes: { Task: route } })
    const live = Task.toLayer(({ id }) => Effect.succeed(id)).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const id = yield* Task.execute({ id: "sensitive" }, { discard: true })
      const ticket = env.ticket("run", id)
      const attributes: unknown[] = []
      env.faults.beforeSnapshot = () =>
        Effect.gen(function* () {
          const span = yield* Effect.currentSpan
          attributes.push(Object.fromEntries(span.attributes))
          return yield* new DynamoError({ operation: "read", cause: { id, workId: ticket.workId } })
        }).pipe(Effect.catchTag("NoSuchElementError", () => Effect.die("missing workflow span")))
      const failure = yield* WorkflowDriver.use((driver) => driver.drive(ticket)).pipe(Effect.flip)
      expect(failure).toMatchObject({ target: expect.stringMatching(/^[a-f0-9]{64}$/) })
      expect(attributes).toContainEqual(
        expect.objectContaining({ "workflow.target": expect.stringMatching(/^[a-f0-9]{64}$/) }),
      )
      const serialized = JSON.stringify([failure, attributes])
      expect(serialized).not.toContain(id)
      expect(serialized).not.toContain(ticket.workId)
    }).pipe(Effect.provide(live, { local: true }))
  },
)

it.effect("enforces each encoded payload limit before an offload upload", () => {
  const env = memory({ ...config, routes: {} })
  const store = DynamoWorkflow.makeStore({ external: { threshold: 1_024 } })
  const blobs = BlobStore.memory()
  const options = {
    ...config,
    routes: { Limited: route },
    payloadLimits: {
      invocation: 1_000,
      result: 1_000,
      activity: 1_000,
      deferred: 1_000,
      queue: 1_000,
    },
  }
  const Limited = Workflow.make("Limited", {
    payload: { id: Schema.String, value: Schema.String },
    success: Schema.String,
    idempotencyKey: ({ id }) => id,
  })
  const big = "é".repeat(550)
  const callback = DurableDeferred.make("limited", { success: Schema.String })
  const services = Layer.mergeAll(
    Layer.succeed(DynamoClient, env.client),
    store.table.layer({ name: "workflow" }),
    Layer.succeed(BlobStore, blobs),
  )
  const live = Limited.toLayer(({ id }) =>
    id === "activity"
      ? Activity.make({ name: "large", success: Schema.String, execute: Effect.succeed(big) })
      : Effect.succeed(big),
  ).pipe(Layer.provideMerge(store.layer(options).pipe(Layer.provide(services))))
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const refused = (entity: string) => ({ _tag: "WorkflowPayloadTooLarge", entity })
    const invocation = yield* Limited.execute(
      { id: "invocation", value: big },
      { discard: true },
    ).pipe(Effect.exit)
    expect(Exit.isFailure(invocation) && invocation.cause.reasons[0]).toMatchObject({
      defect: refused("Invocation"),
    })
    for (const [id, entity] of [
      ["result", "RunResult"],
      ["activity", "ActivityExit"],
    ]) {
      const executionId = yield* Limited.execute({ id: id!, value: "" }, { discard: true })
      expect(yield* driver.drive(env.ticket("run", executionId)).pipe(Effect.flip)).toMatchObject(
        refused(entity!),
      )
      expect(env.run(executionId).state?.S).toBe("parked")
    }
    const token = DurableDeferred.tokenFromExecutionId(callback, {
      workflow: Limited,
      executionId: "not-admitted",
    })
    const completion = yield* DurableDeferred.succeed(callback, { token, value: big }).pipe(
      Effect.exit,
    )
    expect(Exit.isFailure(completion) && completion.cause.reasons[0]).toMatchObject({
      defect: refused("DeferredExit"),
    })
    const queued = yield* PersistedQueue.PersistedQueueStore.use((store) =>
      store.offer({ name: "limits", id: "queue", element: big, isCustomId: true }),
    ).pipe(Effect.flip)
    expect(queued.cause).toMatchObject(refused("QueueValue"))
    expect(env.rows("Execution")).toHaveLength(2)
    expect(env.rows("ActivityExit")).toHaveLength(0)
    expect(env.rows("DeferredExit")).toHaveLength(0)
    expect(env.rows("QueueValue")).toHaveLength(0)
    expect(blobs.inspect().versions).toHaveLength(0)
  }).pipe(Effect.provide(live, { local: true }))
})

for (const phase of ["activity recording", "renewal", "watch", "polling"] as const) {
  it.effect(`retries a transient transactional read during ${phase}`, () => {
    const env = memory({ ...config, routes: { Task: route } })
    const entered = Deferred.makeUnsafe<void>()
    const finish = Deferred.makeUnsafe<void>()
    const injected = Deferred.makeUnsafe<void>()
    let calls = 0
    let reads = 0
    const live = Task.toLayer(() =>
      Activity.make({
        name: "external",
        success: Schema.String,
        execute: Effect.gen(function* () {
          calls++
          yield* Deferred.succeed(entered, undefined)
          if (phase === "renewal" || phase === "watch") yield* Deferred.await(finish)
          return "computed"
        }),
      }),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Task.execute({ id: phase }, { discard: true })
      const ticket = env.ticket("run", id)
      const intercept = () => {
        env.faults.beforeSnapshot = (input) => {
          const keys = input.TransactItems?.map((item) => item.Get?.Key?.pk?.S ?? "") ?? []
          const matches =
            phase === "activity recording"
              ? calls > 0 && keys.some((key) => key.includes("Wf1ActivityExit"))
              : phase === "renewal"
                ? keys.length === 2 && keys.some((key) => key.includes("Wf1DueWork"))
                : phase === "watch"
                  ? keys.length === 1 && keys[0]?.includes("Wf1Execution")
                  : keys.some((key) => key.includes("Wf1RunResult"))
          if (!matches || reads++ !== 0) return Effect.void
          const code = phase === "polling" ? "ProvisionedThroughputExceeded" : "TransactionConflict"
          return Deferred.succeed(injected, undefined).pipe(
            Effect.andThen(Effect.fail(cancelledRead(code, "None"))),
          )
        }
      }
      if (phase === "activity recording") intercept()
      const drive = yield* driver.drive(ticket).pipe(Effect.forkScoped)
      yield* Deferred.await(entered)
      if (phase === "watch" || phase === "renewal") {
        intercept()
        yield* TestClock.adjust(phase === "watch" ? config.watchMs : config.renewMs)
      }
      if (phase !== "polling") {
        yield* Deferred.await(injected)
        yield* TestClock.adjust(25)
        yield* Deferred.succeed(finish, undefined)
      }
      expect(yield* Fiber.join(drive)).toBe("advanced")
      if (phase === "polling") intercept()
      const polling = yield* Task.poll(id).pipe(Effect.forkScoped)
      if (phase === "polling") {
        yield* Deferred.await(injected)
        yield* TestClock.adjust(25)
      }
      const result = Option.getOrThrow(yield* Fiber.join(polling))
      expect(result._tag === "Complete" && result.exit).toEqual(Exit.succeed("computed"))
      expect(reads).toBeGreaterThanOrEqual(2)
      expect(calls).toBe(1)
      expect(env.rows("ActivityExit")).toHaveLength(1)
    }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
  })
}

it.effect("does not retry a transactional read cancellation with a validation reason", () => {
  const env = memory({ ...config, routes: { Task: route } })
  return Effect.gen(function* () {
    let reads = 0
    env.faults.beforeSnapshot = () => {
      reads++
      return Effect.fail(cancelledRead("ValidationError", "TransactionConflict"))
    }
    const result = yield* Task.poll("invalid").pipe(Effect.exit)
    expect(Exit.isFailure(result) && Cause.squash(result.cause)).toMatchObject({
      _tag: "WorkflowStorageError",
      retryable: false,
    })
    expect(reads).toBe(1)
  }).pipe(Effect.provide(env.backend, { local: true }))
})

it.effect("bounds transactional polling retries when conflicts persist", () => {
  const env = memory({ ...config, routes: { Task: route } })
  return Effect.gen(function* () {
    let reads = 0
    const injected = yield* Deferred.make<void>()
    env.faults.beforeSnapshot = () => {
      reads++
      return Deferred.succeed(injected, undefined).pipe(
        Effect.andThen(Effect.fail(cancelledRead("TransactionConflict", "None"))),
      )
    }
    const polling = yield* Task.poll("contended").pipe(Effect.forkScoped)
    yield* Deferred.await(injected)
    yield* TestClock.adjust(500)
    const result = yield* Fiber.await(polling)
    expect(Exit.isFailure(result) && Cause.squash(result.cause)).toMatchObject({
      _tag: "WorkflowStorageError",
      retryable: true,
    })
    expect(reads).toBe(5)
  }).pipe(Effect.scoped, Effect.provide(env.backend, { local: true }))
})

for (const operation of ["Claim", "Handoff"] as const) {
  it.effect(`stops ${operation} snapshot retries at the activation reserve`, () => {
    const env = memory({ ...config, routes: { Task: route } })
    let ran = false
    const live = Task.toLayer(() =>
      Effect.sync(() => {
        ran = true
        return "done"
      }),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Task.execute({ id: "snapshot-budget" }, { discard: true })
      let remaining = config.activationSliceMs
      let reads = 0
      const conflicted = yield* Deferred.make<void>()
      env.faults.beforeSnapshot = (input) => {
        const items = input.TransactItems ?? []
        const due = items.some(({ Get }) => Get?.Key?.pk?.S?.includes("Wf1DueWork"))
        const execution = items.some(({ Get }) => Get?.Key?.pk?.S?.includes("Wf1Execution"))
        if (!due || (operation === "Claim" ? !execution : !ran || items.length !== 1))
          return Effect.void
        reads++
        remaining = config.handoffReserveMs
        return Deferred.succeed(conflicted, undefined).pipe(
          Effect.andThen(Effect.fail(cancelledRead("TransactionConflict", "None"))),
        )
      }
      const drive = yield* driver
        .drive(env.ticket("run", id), {
          remainingMillis: () => remaining,
        })
        .pipe(Effect.result, Effect.forkScoped)
      yield* Deferred.await(conflicted)
      yield* TestClock.adjust(400)
      const result = yield* Fiber.join(drive)
      expect(reads).toBe(1)
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "WorkflowStorageError", operation, retryable: true },
      })
      expect(env.run(id).state?.S).toBe(operation === "Claim" ? "ready" : "running")
    }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
  })
}

it("names the longest wait each conflict retry can take, as the claim's retry budget assumes", () => {
  expect(
    Array.from({ length: conflictAttempts - 1 }, (_, i) => conflictBackoffUpperMs(i + 1)),
  ).toEqual([60, 120, 240, 480, 960, 1000])
})

it.effect("never waits longer before a conflict retry than its named bound", () =>
  Effect.gen(function* () {
    for (let run = 0; run < 100; run++) {
      const step = yield* Schedule.toStep(conflictBackoff)
      for (let retry = 1; retry < conflictAttempts; retry++) {
        const [, delay] = yield* step(0, undefined)
        const ms = Duration.toMillis(delay)
        expect(ms).toBeLessThanOrEqual(conflictBackoffUpperMs(retry))
        // Jitter draws from 0.8 to 1.2 times the wait, so the bound is no looser than that.
        expect(ms).toBeGreaterThanOrEqual(
          Math.min(1000, (conflictBackoffUpperMs(retry) * 0.8) / 1.2) - 1e-9,
        )
      }
    }
  }),
)
