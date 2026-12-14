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
import { DynamoClient, Table } from "effect-dynamodb"
import {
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

class ExampleTimeout extends Data.TaggedError("ExampleTimeout") {}

const provision = Effect.fnUntraced(function* (tableName: string) {
  const db = yield* DynamoClient
  yield* db.createTable({
    TableName: tableName,
    BillingMode: "PAY_PER_REQUEST",
    ...Table.definition(store.table),
    StreamSpecification: { StreamEnabled: true, StreamViewType: "NEW_AND_OLD_IMAGES" },
  })
  return db
})

async function walkthrough() {
  const tableName = `workflow-guide-${crypto.randomUUID()}`
  const endpoint = await Effect.runPromise(
    Config.String("DYNAMODB_ENDPOINT").pipe(Config.withDefault("http://localhost:8000")),
  )
  const database = localClient(endpoint)
  const local = live(tableName, database)
  type Services = Layer.Success<typeof local>
  const withRuntime = <A, E>(effect: Effect.Effect<A, E, Services>) => {
    const worker = ManagedRuntime.make(local)
    return worker.runPromise(effect).finally(() => worker.dispose())
  }

  const provisioning = ManagedRuntime.make(database)
  try {
    const db = await provisioning.runPromise(provision(tableName))
    try {
      const orderId = "order-123"
      const { executionId, token } = await withRuntime(tracedSubmit(orderId, "report.csv"))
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
    } finally {
      await Effect.runPromise(db.deleteTable({ TableName: tableName }))
    }
  } finally {
    await provisioning.dispose()
  }
}

if (argv[1] && pathToFileURL(argv[1]).href === import.meta.url) await walkthrough()

// Run runWorker at the process entry point and let a process supervisor restart it on failure.
export { runWorker }
