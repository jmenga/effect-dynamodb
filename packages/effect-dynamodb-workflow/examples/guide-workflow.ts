/**
 * From the workspace root, after building core:
 * DYNAMODB_ENDPOINT=http://localhost:8000 npx tsx packages/effect-dynamodb-workflow/examples/guide-workflow.ts
 */
import { argv } from "node:process"
import { pathToFileURL } from "node:url"
import { Cause, Clock, Config, ConfigProvider, Console, Data, Effect, Exit, Layer, ManagedRuntime, Metric, Option, Schedule, Schema } from "effect"
import { FetchHttpClient } from "effect/http"
import { OtlpSerialization, OtlpTracer } from "effect/observability"
import { Activity, DurableClock, DurableDeferred, DurableQueue, Workflow } from "effect/workflow"
import { DynamoClient, DynamoSchema, Entity, EventStore, Expression, Table, Transaction, TransactionCancelled } from "effect-dynamodb"
import {
  ActivationHook,
  type Deadline,
  DynamoWorkflow,
  Lambda,
  type SqsEvent,
  type StreamsEvent,
  WorkflowDeadline,
  WorkflowDriver,
} from "../src/index.js"

// #region bindings
const store = DynamoWorkflow.makeStore()
const localClient = (endpoint: string) =>
  DynamoClient.layer({
    endpoint,
    region: "us-east-1",
    credentials: { accessKeyId: "local", secretAccessKey: "local" },
  })
const client = Layer.unwrap(
  Config.option(Config.String("DYNAMODB_ENDPOINT")).pipe(
    Effect.map((endpoint) =>
      Option.isSome(endpoint) ? localClient(endpoint.value) : DynamoClient.layerConfig({
        region: Config.String("AWS_REGION").pipe(Config.withDefault("us-east-1")),
      }),
    ),
  ),
)
const backend = (tableName: string, database = client) =>
  store.layer({
    routes: { Import: { current: "2", supported: ["1", "2"] } },
    leaseMs: 45_000,
    renewMs: 10_000,
    skewMs: 2_000,
  }).pipe(Layer.provide(Layer.merge(database, store.table.layer({ name: tableName }))))
// #endregion

// #region workflow
const Import = Workflow.make("Import", {
  payload: { orderId: Schema.String, key: Schema.String, submittedAt: Schema.Number },
  success: Schema.String,
  error: Schema.String,
  idempotencyKey: ({ orderId }) => orderId,
})
const Approval = DurableDeferred.make("approved", { success: Schema.Boolean })
const Index = DurableQueue.make({
  name: "Index",
  payload: { key: Schema.String },
  success: Schema.String,
  idempotencyKey: ({ key }) => key,
})
// #endregion

// The guide's external service stand-in is idempotent in this process. A real
// service must persist the key and result outside the workflow worker.
const applied = new Map<string, string>()
const importFile = (key: string, requestKey: string) =>
  Effect.sync(() => {
    const result = applied.get(requestKey) ?? `imported:${key}`
    applied.set(requestKey, result)
    return result
  })
const indexFile = ({ key }: { readonly key: string }) => Effect.succeed(`indexed:${key}`)

// #region trace-completion
const completionTime = Metric.histogram("import.completion_ms", {
  boundaries: [100, 500, 1_000, 5_000, 30_000, 120_000, 600_000],
})

const recordCompletion = (submittedAt: number, exit: Exit.Exit<unknown, unknown>) =>
  Activity.make({
    name: "record-completion",
    execute: Effect.gen(function* () {
      const elapsed = Math.max(0, (yield* Clock.currentTimeMillis) - submittedAt)
      const outcome = Exit.match(exit, {
        onSuccess: (value) => (value === "rejected" ? "rejected" : "succeeded"),
        onFailure: (cause) => (Cause.hasInterruptsOnly(cause) ? "interrupted" : "failed"),
      })
      yield* Effect.annotateCurrentSpan({
        "app.completion_ms": elapsed,
        "app.outcome": outcome,
      })
      yield* Metric.update(Metric.withAttributes(completionTime, { outcome }), elapsed)
    }).pipe(Effect.withSpan("Import completion"), Effect.uninterruptible),
  })
// #endregion

// #region handler
const runImport = ({ orderId, key, submittedAt }: typeof Import.payloadSchema.Type) =>
  Effect.gen(function* () {
    yield* Workflow.addFinalizer((exit) => recordCompletion(submittedAt, exit))
    const approved = yield* DurableDeferred.await(Approval)
    if (!approved) return "rejected"

    const result = yield* Activity.make({
      name: "import-file",
      success: Schema.String,
      error: Schema.String,
      execute: Effect.gen(function* () {
        const requestKey = yield* Activity.idempotencyKey("import-file")
        return yield* importFile(key, requestKey)
      }),
    }).pipe(Activity.retry({ times: 2, schedule: Schedule.spaced("1 second") }))

    yield* DurableClock.sleep({ name: "before-index", duration: "20 millis" })
    const indexed = yield* DurableQueue.process(Index, { key })
    return `${result} (${indexed})`
  }).pipe(Effect.annotateSpans("app.order_id", orderId))

const handlers = Layer.merge(
  Import.toLayer(runImport).pipe(DynamoWorkflow.forRevision("1")),
  Import.toLayer(runImport).pipe(DynamoWorkflow.forRevision("2")),
)
const live = (tableName: string, database = client) =>
  Layer.merge(handlers, DynamoWorkflow.queueConsumer(Index, indexFile)).pipe(
    Layer.provideMerge(backend(tableName, database)),
  )
// #endregion

// #region admission
const submit = (orderId: string, key: string) =>
  Effect.gen(function* () {
    const submittedAt = yield* Clock.currentTimeMillis
    const executionId = yield* Import.execute({ orderId, key, submittedAt }, { discard: true })
    const token = DurableDeferred.tokenFromExecutionId(Approval, {
      workflow: Import,
      executionId,
    })
    return { executionId, token }
  })

const approve = (token: DurableDeferred.Token) =>
  DurableDeferred.succeed(Approval, { token, value: true })
// #endregion

// #region lambda
const makeRuntime = () =>
  ManagedRuntime.make(
    Layer.unwrap(
      Config.NonEmptyString("WORKFLOW_TABLE_NAME").pipe(Effect.map((name) => live(name))),
    ).pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv()))),
  )
let runtime: ReturnType<typeof makeRuntime> | undefined

async function runLambda<A, E>(effect: Effect.Effect<A, E, WorkflowDriver>) {
  runtime ??= makeRuntime()
  const current = runtime
  try {
    return await current.runPromise(effect)
  } catch (error) {
    if (
      runtime === current &&
      error instanceof WorkflowDeadline &&
      error.operation === "WorkerHealth"
    ) {
      runtime = undefined
      await current.dispose()
    }
    throw error
  }
}

export const scheduled = (event: unknown, context: Deadline) =>
  runLambda(Lambda.scheduled(event, context))
export const streams = (event: StreamsEvent, context: Deadline) =>
  runLambda(Lambda.streams(event, context))
export const sqs = (event: SqsEvent, context: Deadline) =>
  runLambda(Lambda.sqs(event, context))
// #endregion

// #region worker
class WorkerExited extends Data.TaggedError("WorkerExited") {}

const runWorker = Effect.scoped(
  Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    yield* Effect.raceFirst(driver.run(), DurableQueue.makeWorker(Index, indexFile)).pipe(
      Effect.andThen(Effect.fail(new WorkerExited())),
    )
  }),
)
// #endregion

// #region redrive
const indexQueueName = "DurableQueue/Index"

const inspectFailedIndexItem = (itemId: string) =>
  Effect.gen(function* () {
    const db = yield* DynamoClient.make({
      entities: { QueueItem: store.table.entities.QueueItem },
      tables: { WorkflowTable: store.table },
    })
    const row = yield* db.entities.QueueItem.get({ queueName: indexQueueName, itemId }).pipe(
      Effect.catchTag("ItemNotFound", () => Effect.succeed(undefined)),
    )
    if (row?.state !== "failed") return Option.none()
    return Option.some({ attempts: row.attempts, failureKind: row.lastFailureKind })
  })

const redriveFailedIndexItem = (itemId: string) =>
  WorkflowDriver.use((driver) => driver.redrive(indexQueueName, itemId))
// #endregion

// #region trace-activations
const tracedSweep = (context: Deadline) =>
  Lambda.scheduled({}, context, { maxPages: 40, maxClaims: 32 }).pipe(
    Effect.withSpan("Scheduled workflow sweep"),
  )
// #endregion

// #region trace-order-calls
const tracedSubmit = (orderId: string, key: string) =>
  submit(orderId, key).pipe(
    Effect.withSpan("Import request"),
    Effect.annotateSpans("app.order_id", orderId),
  )
const tracedApprove = (orderId: string, token: DurableDeferred.Token) =>
  approve(token).pipe(
    Effect.withSpan("Approval callback"),
    Effect.annotateSpans("app.order_id", orderId),
  )
export const tracedResume = (orderId: string, executionId: string) =>
  Import.resume(executionId).pipe(
    Effect.withSpan("Operator resume", { sampled: true }),
    Effect.annotateSpans("app.order_id", orderId),
  )
// #endregion

// #region trace-order-sampling
const traceTransport = Layer.merge(OtlpSerialization.layerJson, FetchHttpClient.layer)

export const admissionTracing = (url: string) =>
  OtlpTracer.layer({
    url,
    resource: { serviceName: "import-api" },
    sampler: { ratio: 0.1 },
  }).pipe(Layer.provide(traceTransport))

export const driverTracing = (url: string) =>
  OtlpTracer.layer({
    url,
    resource: { serviceName: "import-worker" },
  }).pipe(Layer.provide(traceTransport))
// #endregion

// #region trace-redaction
const redactedTraceJson = Layer.effect(
  OtlpSerialization.OtlpSerialization,
  OtlpSerialization.OtlpSerialization.use((json) =>
    Effect.succeed({
      ...json,
      traces: (data) =>
        json.traces({
          resourceSpans: data.resourceSpans.map((resource) => ({
            ...resource,
            scopeSpans: resource.scopeSpans.map((scope) => ({
              ...scope,
              spans: scope.spans.map((span) => ({
                ...span,
                attributes: span.attributes.filter(({ key }) => key !== "executionId"),
              })),
            })),
          })),
        }),
    }),
  ),
).pipe(Layer.provide(OtlpSerialization.layerJson))

export const redactedWorkflowTracing = (url: string, serviceName: string) =>
  OtlpTracer.layer({ url, resource: { serviceName } }).pipe(Layer.provide(redactedTraceJson))
// #endregion

// #region activation-policy
// The engine keeps the no-progress counts, so this policy sends no request of its own.
// Deaths get the higher threshold: a storage failure in the body also ends an activation as one.
const stalled = (activation: ActivationHook.Activation) =>
  activation.stalls.deaths >= 10 || activation.stalls.idleYields >= 5

export const stallGuard = ActivationHook.layer((activation) =>
  Effect.succeed(
    stalled(activation) ? ActivationHook.Park({ reason: "stalled" }) : ActivationHook.Continue(),
  ),
)
// #endregion

// #region activation-tables
class Hold extends Schema.Class<Hold>("Hold")({
  workflowName: Schema.String,
  note: Schema.String,
}) {}
class Displaced extends Schema.Class<Displaced>("Displaced")({
  executionId: Schema.String,
  epoch: Schema.Number,
  owner: Schema.String,
  disposition: Schema.String,
}) {}
const Holds = Entity.make({
  model: Hold,
  entityType: "Hold",
  primaryKey: {
    pk: { field: "pk", composite: ["workflowName"] },
    sk: { field: "sk", composite: [] },
  },
})
const Displacements = Entity.make({
  model: Displaced,
  entityType: "Displaced",
  primaryKey: {
    pk: { field: "pk", composite: ["executionId"] },
    sk: { field: "sk", composite: ["epoch"] },
  },
})
const Reports = Entity.make({
  entityType: "Report",
  model: Schema.Struct({ executionId: Schema.String, rows: Schema.Number }),
  primaryKey: {
    pk: { field: "pk", composite: ["executionId"] },
    sk: { field: "sk", composite: [] },
  },
})
const AppTable = Table.make({
  schema: DynamoSchema.make({ name: "imports", version: 1 }),
  entities: { Holds, Displacements, Reports },
})
// #endregion

// #region activation-hook
const guardedActivation = ActivationHook.layer(
  (activation) =>
    Effect.gen(function* () {
      const db = yield* DynamoClient.make({ entities: { Displacements }, tables: { AppTable } })
      // A consistent read. Only a missing row means no hold, so a throttled read fails the hook.
      const held = yield* Holds.get({ workflowName: activation.workflowName })
        .pipe(Entity.consistentRead())
        .asEffect()
        .pipe(
          Effect.as(true),
          Effect.catchTag("ItemNotFound", () => Effect.succeed(false)),
        )
      // The claim or park commits only while the hold is as read; a change reruns the hook.
      const holdAsRead = Transaction.check(
        Holds.get({ workflowName: activation.workflowName }),
        Expression.condition(held ? { attributeExists: "pk" } : { attributeNotExists: "pk" }),
      )
      // Deaths, and timed yields that wrote no journal entry. Keyed by the predecessor's epoch
      // and created only if absent, so it needs no read.
      const audit = Option.match(activation.predecessor, {
        onNone: () => [],
        onSome: ({ epoch, owner, disposition, journal }) =>
          disposition === "ownerDeath" ||
          (disposition === "timedYield" && journal === activation.journal)
            ? [
                db.entities.Displacements.create({
                  executionId: activation.executionId,
                  epoch,
                  owner,
                  disposition,
                }),
              ]
            : [],
      })
      const writes = [holdAsRead, ...audit]
      if (held) return ActivationHook.Park({ reason: "held", writes })
      if (stalled(activation)) return ActivationHook.Park({ reason: "stalled", writes })
      return ActivationHook.Continue({ writes })
    }),
  { tables: [AppTable] },
)
// #endregion

// #region activation-backend
const guardedBackend = (tableName: string, appTableName: string, database = client) =>
  store.layer({
    routes: { Import: { current: "2", supported: ["1", "2"] } },
    leaseMs: 45_000,
    renewMs: 10_000,
    skewMs: 2_000,
    activation: { timeoutMs: 2_000, minBodyMs: 1_000, retryMs: 30_000 },
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        database,
        store.table.layer({ name: tableName }),
        guardedActivation.pipe(
          Layer.provide(Layer.merge(database, AppTable.layer({ name: appTableName }))),
        ),
      ),
    ),
  )
// #endregion

// #region hook-append
class RunStarted extends Schema.TaggedClass<RunStarted>()("RunStarted", {}) {}
class FileImported extends Schema.TaggedClass<FileImported>()("FileImported", { key: Schema.String }) {}
class ActivationLost extends Schema.TaggedClass<ActivationLost>()("ActivationLost", { epoch: Schema.Number }) {}
class RunClosed extends Schema.TaggedClass<RunClosed>()("RunClosed", { reason: Schema.String }) {}

const ImportRuns = EventStore.makeStream({
  table: AppTable,
  streamName: "ImportRun",
  events: [RunStarted, FileImported, ActivationLost, RunClosed],
  streamId: { composite: ["executionId"] },
})

const recordLosses = Layer.unwrap(
  Effect.gen(function* () {
    const runs = yield* EventStore.bind(ImportRuns)
    return ActivationHook.layer(
      (activation) =>
        Effect.gen(function* () {
          const prior = activation.predecessor
          if (Option.isSome(prior) && prior.value.disposition !== "ownerDeath")
            return ActivationHook.Continue()

          const id = { executionId: activation.executionId }
          const { version, seal } = yield* runs.readLatest(id, { consistentRead: true })
          const reason = "too many lost activations"
          // A pending resume keeps the writes but overrides a park. Leave the stream open then.
          const close = activation.stalls.deaths >= 5 && !activation.resumeRequested
          if (seal !== undefined)
            return close ? ActivationHook.Park({ reason }) : ActivationHook.Continue()

          const event = Option.isNone(prior)
            ? new RunStarted()
            : new ActivationLost({ epoch: prior.value.epoch })
          if (!close)
            return ActivationHook.Continue({ writes: [runs.appendOp(id, [event], version)] })
          return ActivationHook.Park({
            reason,
            writes: [runs.appendOp(id, [event, new RunClosed({ reason })], version, { seal: true })],
          })
        }),
      { tables: [AppTable] },
    )
  }),
)
// #endregion

// #region fenced-activity
const retryConflict = Effect.retry({
  while: (error: unknown) =>
    error instanceof TransactionCancelled &&
    error.reasons.some((reason) => reason.code === "TransactionConflict"),
  schedule: Schedule.exponential("20 millis").pipe(Schedule.jittered),
  times: 4,
})

const saveReport = (executionId: string, rows: number) =>
  Activity.make({
    name: "save-report",
    execute: Effect.gen(function* () {
      const fence = yield* DynamoWorkflow.activationFence
      yield* Transaction.transactWrite([fence, Reports.put({ executionId, rows })])
    }).pipe(retryConflict, Effect.orDie),
  })
// #endregion

// #region fenced-command
type ImportEvent = RunStarted | FileImported | ActivationLost | RunClosed
const importRun: EventStore.Decider<boolean, { key: string }, ImportEvent> = {
  initialState: false,
  decide: ({ key }, recorded) => Effect.succeed(recorded ? [] : [new FileImported({ key })]),
  evolve: (recorded, event) => recorded || event._tag === "FileImported",
}
const handle = EventStore.commandHandler(importRun, ImportRuns, { retry: 3 })

const recordFile = (executionId: string, key: string) =>
  handle({ executionId }, { key }, {
    additionalItems: () => Effect.map(DynamoWorkflow.activationFence, (fence) => [fence]),
  }).pipe(retryConflict)

const Publish = Workflow.make("Publish", {
  payload: { key: Schema.String, rows: Schema.Number },
  idempotencyKey: ({ key }) => key,
})

const publishHandler = Publish.toLayer(({ key, rows }) =>
  Effect.gen(function* () {
    const { executionId } = Option.getOrThrow(yield* DynamoWorkflow.currentActivation)
    yield* saveReport(executionId, rows)
    yield* recordFile(executionId, key).pipe(Effect.orDie)
  }),
)
// #endregion

const publication = (tableName: string, appTableName: string, database = client) => {
  const app = Layer.merge(database, AppTable.layer({ name: appTableName }))
  const engine = store.layer({
    routes: { Publish: { current: "1", supported: ["1"] } },
    activation: {},
  }).pipe(
    Layer.provide(recordLosses.pipe(Layer.provide(app))),
    Layer.provide(Layer.merge(database, store.table.layer({ name: tableName }))),
  )
  return publishHandler.pipe(Layer.provideMerge(Layer.merge(engine, app)))
}

class ExampleTimeout extends Data.TaggedError("ExampleTimeout") {}
class ExamplePublicationFailed extends Data.TaggedError("ExamplePublicationFailed") {}
class ExampleHoldIgnored extends Data.TaggedError("ExampleHoldIgnored") {}

const provision = Effect.fnUntraced(function* (tableName: string, appTableName: string) {
  const db = yield* DynamoClient
  yield* db.createTable({
    TableName: tableName,
    BillingMode: "PAY_PER_REQUEST",
    ...Table.definition(store.table),
    StreamSpecification: { StreamEnabled: true, StreamViewType: "NEW_AND_OLD_IMAGES" },
  })
  yield* db.createTable({
    TableName: appTableName,
    BillingMode: "PAY_PER_REQUEST",
    ...Table.definition(AppTable),
  })
  return db
})

async function walkthrough() {
  const tableName = `workflow-guide-${crypto.randomUUID()}`
  const endpoint = await Effect.runPromise(
    Config.String("DYNAMODB_ENDPOINT").pipe(Config.withDefault("http://localhost:8000")),
  )
  const appTableName = `${tableName}-app`
  const database = localClient(endpoint)
  const local = Layer.merge(handlers, DynamoWorkflow.queueConsumer(Index, indexFile)).pipe(
    Layer.provideMerge(guardedBackend(tableName, appTableName, database)),
  )
  const app = Layer.merge(database, AppTable.layer({ name: appTableName }))
  const application = ManagedRuntime.make(app)
  type Services = Layer.Success<typeof local>
  const withRuntime = <A, E>(effect: Effect.Effect<A, E, Services>) => {
    const worker = ManagedRuntime.make(local)
    return worker.runPromise(effect).finally(() => worker.dispose())
  }

  const provisioning = ManagedRuntime.make(database)
  try {
    const db = await provisioning.runPromise(provision(tableName, appTableName))
    try {
      const orderId = "order-123"
      // The hook parks the first activation while the hold is set, until an explicit resume.
      await application.runPromise(Holds.put({ workflowName: "Import", note: "maintenance" }).asEffect())
      const { executionId, token } = await withRuntime(tracedSubmit(orderId, "report.csv"))
      const held = await withRuntime(
        tracedSweep({ getRemainingTimeInMillis: () => 15_000 }).pipe(
          Effect.andThen(Import.poll(executionId)),
        ),
      )
      if (held._tag !== "Some" || held.value._tag !== "Suspended" || held.value.failed !== true) {
        throw new ExampleHoldIgnored()
      }
      await application.runPromise(Holds.delete({ workflowName: "Import" }).asEffect())
      await withRuntime(Import.resume(executionId))
      let approved = false
      for (let pass = 0; pass < 20; pass++) {
        // #region cold-sweep
        const worker = ManagedRuntime.make(local)
        const result = await worker.runPromise(
          tracedSweep({ getRemainingTimeInMillis: () => 15_000 }).pipe(
            Effect.andThen(Import.poll(executionId)),
          ),
        ).finally(() => worker.dispose())
        // #endregion
        if (!approved && result._tag === "Some" && result.value._tag === "Suspended") {
          await withRuntime(tracedApprove(orderId, token))
          approved = true
        }
        if (result._tag === "Some" && result.value._tag === "Complete") {
          const value = await Effect.runPromise(result.value.exit)
          const recorded = await Effect.runPromise(
            Metric.value(Metric.withAttributes(completionTime, { outcome: "succeeded" })),
          )
          if (value !== "imported:report.csv (indexed:report.csv)" || recorded.count !== 1) {
            throw new ExampleTimeout()
          }
          await Effect.runPromise(Console.log(value))
          break
        }
        if (pass === 19) throw new ExampleTimeout()
        await Effect.runPromise(Effect.sleep("150 millis"))
      }
      // Use the stream hook in place of the operator hold for this workflow.
      await Effect.runPromise(Effect.gen(function* () {
        const driver = yield* WorkflowDriver
        const executionId = yield* Publish.execute({ key: "report.csv", rows: 42 }, { discard: true })
        for (let pass = 0; pass < 20; pass++) {
          yield* driver.sweep()
          const result = yield* Publish.poll(executionId)
          if (Option.isSome(result) && result.value._tag === "Complete") {
            yield* result.value.exit
            const report = yield* Reports.get({ executionId }).pipe(Entity.consistentRead()).asEffect()
            const events = yield* ImportRuns.read({ executionId }, { consistentRead: true })
            if (report.rows !== 42 || events.map((e) => e.data._tag).join() !== "RunStarted,FileImported")
              return yield* new ExamplePublicationFailed()
            return
          }
          yield* Effect.sleep("150 millis")
        }
        return yield* new ExampleTimeout()
      }).pipe(Effect.provide(publication(tableName, appTableName, database))))
    } finally {
      await Effect.runPromise(db.deleteTable({ TableName: tableName }))
      await Effect.runPromise(db.deleteTable({ TableName: appTableName }))
    }
  } finally {
    await application.dispose()
    await provisioning.dispose()
  }
}

if (argv[1] && pathToFileURL(argv[1]).href === import.meta.url) await walkthrough()

// Run runWorker at the process entry point and let a process supervisor restart it on failure.
export { AppTable, guardedActivation, Holds, ImportRuns, publication, Publish, recordLosses, Reports, runWorker }
