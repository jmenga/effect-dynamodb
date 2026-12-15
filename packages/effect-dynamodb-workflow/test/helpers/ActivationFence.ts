import { Clock, Deferred, Effect, Fiber, Layer, Schema } from "effect"
import { Workflow, type WorkflowEngine } from "effect/workflow"
import { DynamoClient, DynamoSchema, Entity, EventStore, Table, Transaction } from "effect-dynamodb"
import { expect } from "vitest"
import { type DriverError, DynamoWorkflow, type Hint, WorkflowDriver } from "../../src/index.js"
import { frozenAt } from "./ControlledClock.js"

export const Job = Workflow.make("FencedJob", {
  payload: { id: Schema.String },
  idempotencyKey: ({ id }) => id,
})

export const Reports = Entity.make({
  model: Schema.Struct({ id: Schema.String }),
  entityType: "Report",
  primaryKey: { pk: { field: "pk", composite: ["id"] }, sk: { field: "sk", composite: [] } },
})
export const App = Table.make({
  schema: DynamoSchema.make({ name: "reports", version: 1 }),
  entities: { Reports },
})
export class Saved extends Schema.TaggedClass<Saved>()("Saved", {}) {}
export const Changes = EventStore.makeStream({
  table: App,
  streamName: "Changes",
  events: [Saved],
  streamId: { composite: ["id"] },
})
export const decider: EventStore.Decider<number, string, Saved> = {
  initialState: 0,
  decide: () => Effect.succeed([new Saved()]),
  evolve: (count) => count + 1,
}

export const save = (id: string) =>
  Effect.gen(function* () {
    const fence = yield* DynamoWorkflow.activationFence
    yield* Transaction.transactWrite([fence, Reports.create({ id })])
  })

export const writePaths = Effect.gen(function* () {
  const stream = yield* EventStore.bind(Changes)
  const handle = EventStore.commandHandler(decider, Changes)
  const report = yield* Effect.result(save("report"))
  const append = yield* Effect.result(
    stream.append({ id: "append" }, [new Saved()], 0, {
      additionalItems: [yield* DynamoWorkflow.activationFence],
    }),
  )
  const array = yield* Effect.result(
    handle({ id: "array" }, "save", {
      additionalItems: [yield* DynamoWorkflow.activationFence],
    }),
  )
  const callback = yield* Effect.result(
    handle({ id: "callback" }, "save", {
      additionalItems: () => Effect.map(DynamoWorkflow.activationFence, (fence) => [fence]),
    }),
  )
  return [report, append, array, callback] as const
})

export const readPaths = Effect.gen(function* () {
  const [report] = yield* Transaction.transactGet([Reports.get({ id: "report" })])
  const events = yield* Effect.forEach(["append", "array", "callback"], (id) =>
    Changes.read({ id }, { consistentRead: true }).pipe(Effect.map((rows) => rows.length)),
  )
  return [report?.id, ...events]
})

export function expectRefused(results: Effect.Success<typeof writePaths> | undefined) {
  expect(results).toMatchObject([
    {
      failure: {
        _tag: "TransactionCancelled",
        reasons: [{ code: "ConditionalCheckFailed" }, { code: "None" }],
      },
    },
    ...Array.from({ length: 3 }, () => ({
      failure: { _tag: "AdditionalItemConditionFailed", indices: [0] },
    })),
  ])
}

// Pause the first application transaction at the client. Only the other
// driver's clock advances, so the old body is still running after takeover.
export function takeover<E>(
  client: DynamoClient["Service"],
  appName: string,
  backend: () => Layer.Layer<WorkflowEngine.WorkflowEngine | WorkflowDriver, DriverError>,
  ticket: (id: string) => Effect.Effect<Hint, E>,
  body: Effect.Effect<
    void,
    never,
    | WorkflowEngine.WorkflowInstance
    | WorkflowEngine.WorkflowEngine
    | DynamoClient
    | Table.TableConfig
  >,
  inspect: Effect.Effect<void, E>,
) {
  const sending = Deferred.makeUnsafe<void>()
  const claimed = Deferred.makeUnsafe<void>()
  const release = Deferred.makeUnsafe<void>()
  const held = DynamoClient.of({
    ...client,
    transactWriteItems: (input) =>
      Effect.gen(function* () {
        yield* Deferred.succeed(sending, undefined)
        yield* Deferred.await(claimed)
        return yield* client.transactWriteItems(input)
      }),
  })
  const worker = (first: boolean) =>
    Job.toLayer(() =>
      first
        ? body
        : Deferred.succeed(claimed, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(body),
          ),
    ).pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          backend(),
          App.layer({ name: appName }),
          Layer.succeed(DynamoClient, first ? held : client),
        ),
      ),
    )
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const id = yield* Job.execute({ id: "race" }, { discard: true })
    const old = yield* Effect.forkScoped(driver.drive(yield* ticket(id)))
    yield* Deferred.await(sending)
    const recovery = yield* ticket(id)
    const clock = yield* Clock.Clock
    const future = frozenAt(clock, (yield* Clock.currentTimeMillis) + 60_000)
    const next = yield* Effect.gen(function* () {
      return yield* (yield* WorkflowDriver).drive(recovery)
    }).pipe(
      Effect.provide(worker(false), { local: true }),
      Effect.provideService(Clock.Clock, future),
      Effect.forkScoped,
    )
    expect(yield* Fiber.join(old)).toBe("stale")
    yield* inspect
    yield* Deferred.succeed(release, undefined)
    expect(yield* Fiber.join(next)).toBe("advanced")
  }).pipe(Effect.scoped, Effect.provide(worker(true), { local: true }))
}
