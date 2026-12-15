import { Context, Data, Effect, Layer } from "effect"
import { DynamoClient, Table, Transaction } from "effect-dynamodb"
import { describe } from "vitest"
import type { DynamoWorkflow, Hint, Options } from "../../src/index.js"
import { workId } from "../../src/internal/Protocol.js"
import {
  clientLayer,
  endpoint,
  type Item,
  intercept,
  type Request,
  readConfig,
  requireService,
} from "./ConnectedClient.js"

export const describeConnected = (await requireService(
  "DynamoDB Local",
  readConfig(endpoint),
  "POST",
))
  ? describe
  : describe.skip

export class MissingFixtureRow extends Data.TaggedError("MissingFixtureRow")<{
  readonly key: string
}> {}

export function fixture<B>(store: DynamoWorkflow.Backend<B>, options: Options) {
  return Effect.gen(function* () {
    const name = `wf295-${crypto.randomUUID()}`
    const services = yield* Layer.build(clientLayer)
    const raw = Context.get(services, DynamoClient)
    yield* Effect.acquireRelease(
      raw.createTable({
        TableName: name,
        BillingMode: "PAY_PER_REQUEST",
        ...Table.definition(store.table),
      }),
      () => raw.deleteTable({ TableName: name }).pipe(Effect.orDie),
    )
    const access = Layer.merge(Layer.succeed(DynamoClient, raw), store.table.layer({ name }))
    const db = yield* DynamoClient.make({
      entities: { DueWork: store.table.entities.DueWork },
      tables: { Workflows: store.table },
    }).pipe(Effect.provide(access))
    const faults: {
      hook?: Parameters<typeof intercept>[1] | undefined
      beforeSnapshot?:
        | ((
            input: Parameters<DynamoClient["Service"]["transactGetItems"]>[0],
          ) => Effect.Effect<void, import("effect-dynamodb").DynamoClientError>)
        | undefined
      readonly commits: Request[]
      readonly refused: Request[]
      readonly failures: unknown[]
    } = {
      commits: [],
      refused: [],
      failures: [],
    }
    const client = intercept(
      DynamoClient.of({
        ...raw,
        transactGetItems: (input) =>
          Effect.suspend(() => faults.beforeSnapshot?.(input) ?? Effect.void).pipe(
            Effect.andThen(raw.transactGetItems(input)),
          ),
        transactWriteItems: (input) =>
          raw.transactWriteItems(input).pipe(
            Effect.tapError((error) =>
              Effect.sync(() => {
                faults.refused.push(input)
                faults.failures.push(error.cause)
              }),
            ),
          ),
      }),
      (phase, input) =>
        Effect.gen(function* () {
          if (phase === "after") faults.commits.push(input)
          if (faults.hook) yield* faults.hook(phase, input)
        }),
    )
    const backend = (overrides: Partial<Options> = {}) =>
      store
        .layer({ ...options, ...overrides })
        .pipe(
          Layer.provide(
            Layer.merge(Layer.succeed(DynamoClient, client), store.table.layer({ name })),
          ),
        )
    const rows = (entity: string) =>
      Effect.gen(function* () {
        const items: Item[] = []
        let start: Item | undefined
        do {
          const page = yield* raw.scan({
            TableName: name,
            ConsistentRead: true,
            ...(start && { ExclusiveStartKey: start }),
            FilterExpression: "#entity = :entity",
            ExpressionAttributeNames: { "#entity": "__edd_e__" },
            ExpressionAttributeValues: { ":entity": { S: `Wf1${entity}` } },
          })
          items.push(...(page.Items ?? []))
          start = page.LastEvaluatedKey
        } while (start)
        return items
      })
    const header = (id: string) =>
      rows("Execution").pipe(
        Effect.flatMap((all) => {
          const row = all.find((r) => r.executionId?.S === id)
          return row ? Effect.succeed(row) : Effect.fail(new MissingFixtureRow({ key: id }))
        }),
      )
    const ticket = (id: string) =>
      Transaction.transactGet([db.entities.DueWork.get({ workId: id })]).pipe(
        Effect.provide(access),
        Effect.flatMap(([row]) =>
          row
            ? Effect.succeed({ v: 1, workId: id, generation: row.generation } satisfies Hint)
            : Effect.fail(new MissingFixtureRow({ key: id })),
        ),
      )
    const run = (workflowName: string, executionId: string) =>
      ticket(workId("run", { workflowName, executionId }))
    return { name, raw, backend, faults, rows, header, ticket, run }
  })
}

export function until<A, E, R>(
  read: Effect.Effect<A, E, R>,
  done: (value: A) => boolean,
  timeoutMs = 10_000,
) {
  return Effect.gen(function* () {
    let value = yield* read
    while (!done(value)) {
      yield* Effect.sleep(20)
      value = yield* read
    }
    return value
  }).pipe(Effect.timeout(timeoutMs))
}
