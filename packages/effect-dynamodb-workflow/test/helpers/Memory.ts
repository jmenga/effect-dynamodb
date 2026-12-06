import type { AttributeValue } from "@aws-sdk/client-dynamodb"
import { Effect, Layer } from "effect"
import { DynamoClient, type DynamoClientError, DynamoError, Table } from "effect-dynamodb"
import { indexesOf } from "../../../effect-dynamodb/test/helpers/DynamoExpressions.js"
import { makeRecordingTable } from "../../../effect-dynamodb/test/helpers/RecordingTable.js"
import { DynamoWorkflow, type Hint, type Options } from "../../src/index.js"

type Item = Record<string, AttributeValue>

export const entity = (item: Item | undefined) => item?.__edd_e__?.S
export const route = { current: "1", supported: ["1"] }
export const config = {
  skewMs: 0,
  leaseMs: 1000,
  renewMs: 100,
  watchMs: 25,
  activationSliceMs: 800,
  handoffReserveMs: 100,
}

export function memory(options: Options, layout: DynamoWorkflow.Layout = { shards: 1, slices: 1 }) {
  const store = DynamoWorkflow.makeStore(layout)
  const table = makeRecordingTable({ indexes: indexesOf(Table.definition(store.table)) })
  const faults = {
    beforeWrite: undefined as
      | undefined
      | ((items: readonly Item[]) => Effect.Effect<void, DynamoClientError>),
    beforeTransaction: undefined as
      | undefined
      | ((
          input: Parameters<DynamoClient["Service"]["transactWriteItems"]>[0],
        ) => Effect.Effect<void, DynamoClientError>),
    beforeSnapshot: undefined as
      | undefined
      | ((
          input: Parameters<DynamoClient["Service"]["transactGetItems"]>[0],
        ) => Effect.Effect<void, DynamoClientError>),
    afterSnapshot: undefined as
      | undefined
      | ((
          input: Parameters<DynamoClient["Service"]["transactGetItems"]>[0],
        ) => Effect.Effect<void, DynamoClientError>),
    afterWrite: undefined as undefined | ((items: readonly Item[]) => boolean),
    hidden: new Set<string>(),
  }
  table.hooks.visibleOnIndex = (_index, item) => !faults.hidden.has(item.workId?.S ?? "")
  const client = DynamoClient.of({
    ...table.client,
    transactGetItems: (input) =>
      Effect.gen(function* () {
        if (faults.beforeSnapshot) yield* faults.beforeSnapshot(input)
        const result = yield* table.client.transactGetItems(input)
        if (faults.afterSnapshot) yield* faults.afterSnapshot(input)
        return result
      }),
    transactWriteItems: (input) =>
      Effect.gen(function* () {
        const written = (input.TransactItems ?? []).flatMap(({ Put }) =>
          Put?.Item ? [Put.Item] : [],
        )
        if (faults.beforeTransaction) yield* faults.beforeTransaction(input)
        if (faults.beforeWrite) yield* faults.beforeWrite(written)
        const answer = yield* table.client.transactWriteItems(input)
        if (!faults.afterWrite?.(written)) return answer
        faults.afterWrite = undefined
        return yield* new DynamoError({
          operation: "TransactWriteItems",
          cause: new Error("Dropped reply"),
        })
      }),
  })
  const layer = Layer.merge(
    Layer.succeed(DynamoClient, client),
    store.table.layer({ name: "workflow" }),
  )
  const backend = store.layer(options).pipe(Layer.provide(layer))
  const rows = (name: string) =>
    [...table.items.values()].filter((item) => entity(item) === `Wf1${name}`)
  const ticket = (kind: string, executionId?: string): Hint => {
    const row = rows("DueWork").find(
      (r) =>
        r.kind?.S === kind && (executionId === undefined || r.target?.L?.[1]?.S === executionId),
    )
    if (!row) throw new Error(`Missing ${kind} ticket`)
    return hint(row)
  }
  const run = (id: string) => rows("Execution").find((row) => row.executionId?.S === id)!
  return { store, backend, client, layer, table, rows, ticket, faults, run }
}

export function hint(row: Item): Hint {
  return { v: 1, workId: row.workId!.S!, generation: row.generation!.S! }
}
