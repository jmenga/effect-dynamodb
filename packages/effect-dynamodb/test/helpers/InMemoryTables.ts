/**
 * An in-memory DynamoDB for projection and time-series unit tests: GetItem, PutItem, UpdateItem,
 * DeleteItem, Query and TransactWriteItems, over any number of tables, answered as DynamoDB Local
 * answers them (`DynamoExpressions`): expressions read and evaluated, requests checked, a
 * transaction's items taken in order. A request DynamoDB refuses fails with DynamoDB Local's
 * `ValidationException`, as the library's client reports it (`DynamoValidationError`); a failed
 * condition with `ConditionalCheckFailedException`; a request this doesn't read is a defect naming
 * it, found before anything is written. A transaction is checked whole, then written whole, and
 * a `BatchWriteItem` applies its puts and deletes (nothing unprocessed).
 * `connected.helper-conformance.test.ts` compares the answers with DynamoDB Local's; what it
 * doesn't model is listed at the top of `DynamoExpressions.ts`.
 *
 * Each table's keys are `pk` / `sk` (`S`) unless `tableKeys` says otherwise; a Query of a
 * secondary index needs the index's keys in `tableIndexes`.
 */

import type {
  AttributeValue,
  GetItemCommandInput,
  TransactWriteItemsCommandInput,
} from "@aws-sdk/client-dynamodb"
import { DynamoError } from "@effect-dynamodb/schema/Errors.js"
import { Effect } from "effect"
import { classifyError, type DynamoClientService } from "../../src/DynamoClient.js"
import {
  answering,
  batchWrite,
  deleteItem,
  getItem,
  type IndexSchema,
  type KeySchema,
  putItem,
  query,
  type Tables,
  transactGet,
  transactWrite,
  UnreadableRequest,
  updateItem,
  type WriteOutcome,
} from "./DynamoExpressions.js"
import { mockDynamoClientLayer } from "./MockDynamoClient.js"

export { holds, sameValue } from "./DynamoExpressions.js"

export type Item = Record<string, AttributeValue>

/** Every stored item, keyed `<table>|<pk>|<sk>` ({@link keyOf}). */
export const store = new Map<string, Item>()
export const calls = {
  query: 0,
  getItem: 0,
  putItem: 0,
  transactGetItems: 0,
  transactWriteItems: 0,
  updateItem: 0,
  deleteItem: 0,
  executeStatement: 0,
  executeTransaction: 0,
  batchWriteItem: 0,
}
/** Every query's expression values, for asserting the range read. */
export const queried: Array<Record<string, AttributeValue>> = []
/** Every `GetItem` and `TransactWriteItems` input, for asserting request shapes. */
export const sent = {
  getItem: [] as Array<GetItemCommandInput>,
  transactWriteItems: [] as Array<TransactWriteItemsCommandInput>,
}
/**
 * Hooks run once after the next `getItem` (or `query`) — a concurrent writer
 * between a read and the write it informs. The read's result is the one taken
 * before the hooks ran. The effect hooks run library operations (another
 * fiber's writes, a GC pass) against the same tables.
 */
export const hooks = {
  afterGet: [] as Array<(table: string) => void>,
  afterGetEffect: [] as Array<(table: string) => Effect.Effect<void>>,
  afterQueryEffect: [] as Array<(table: string) => Effect.Effect<void>>,
}
/** Fail every conditional write, as if another writer always won. */
export const rejection = { all: false, next: 0 }
/**
 * Cancel the next `next` transactions for a `TransactionConflict` — another
 * transaction in flight on the item, as real DynamoDB reports it and DynamoDB
 * Local never does — writing nothing.
 */
export const contention = { next: 0 }

export const resetStore = () => {
  store.clear()
  resetCalls()
  hooks.afterGet = []
  hooks.afterGetEffect = []
  hooks.afterQueryEffect = []
  rejection.all = false
  rejection.next = 0
  contention.next = 0
}

export const resetCalls = () => {
  queried.length = 0
  sent.getItem.length = 0
  sent.transactWriteItems.length = 0
  for (const k of Object.keys(calls) as Array<keyof typeof calls>) calls[k] = 0
}

/** Key attribute names per table (default `pk` / `sk`). */
export const tableKeys = new Map<string, KeySchema>()
/**
 * Secondary indexes, per table: their keys, kind and projection, for queries of an index and the
 * index key checks on writes. A table with none here declares none.
 */
export const tableIndexes = new Map<string, Readonly<Record<string, IndexSchema>>>()
/** A table's key attributes; a request naming no table is refused before they are read. */
const keysOf = (table: string | undefined): KeySchema =>
  (table === undefined ? undefined : tableKeys.get(table)) ?? { pk: "pk", sk: "sk" }
const indexesOf = (table: string | undefined): Readonly<Record<string, IndexSchema>> =>
  (table === undefined ? undefined : tableIndexes.get(table)) ?? {}

const escapePart = (text: string) => text.replace(/[\\|]/g, (c) => `\\${c}`)

/**
 * The store key of a table's item (or key): `<table>|<pk>|<sk>`, with a `\` or `|` inside any part
 * escaped (`\\`, `\|`), so one text names one table's key; parts of neither character read as
 * written. Every key a request names is a non-empty `S` of the table's key attributes
 * (`checkKey`); an item a test stores must hold them too.
 */
export const keyOf = (table: string, item: Item) => {
  const k = keysOf(table)
  const parts = [item[k.pk]?.S, item[k.sk]?.S]
  if (parts.some((part) => part === undefined)) {
    throw new UnreadableRequest(
      `InMemoryTables: ${JSON.stringify([item[k.pk], item[k.sk]])} is not a key of ${table}, whose keys are text`,
    )
  }
  return [table, ...parts].map((part) => escapePart(part!)).join("|")
}

/** What a PartiQL `INSERT` writes: names from its text, values from its parameters. */
export const insertedBy = (statement: {
  readonly Statement?: string | undefined
  readonly Parameters?: ReadonlyArray<AttributeValue> | undefined
}) => {
  const text = statement.Statement ?? ""
  const table = /^INSERT INTO "([^"]+)" VALUE \{/.exec(text)?.[1] ?? ""
  const names = [...text.matchAll(/'((?:[^']|'')*)': \?/g)].map((match) =>
    (match[1] ?? "").replaceAll("''", "'"),
  )
  const item = Object.fromEntries(
    names.map((name, i) => [name, statement.Parameters?.[i] as AttributeValue]),
  )
  return { table, item, key: keyOf(table, item) }
}

/** The rows `table` holds: those whose store key starts with its name. */
/** A table's items; a request naming no table reads none, and is refused before it reads them. */
const rowsOf = (table: string | undefined) => {
  if (table === undefined) return []
  const prefix = `${escapePart(table)}|`
  return [...store.entries()].filter(([key]) => key.startsWith(prefix)).map(([, item]) => item)
}

const tables: Tables = {
  schema: keysOf,
  indexes: indexesOf,
  read: (table, key) => store.get(keyOf(table, key)),
}

/** Run the effect hooks queued in `queue` once, emptying it first. */
const runEffectHooks = (
  queue: "afterGetEffect" | "afterQueryEffect",
  table: string | undefined,
): Effect.Effect<void> =>
  Effect.suspend(() => {
    const run = hooks[queue]
    hooks[queue] = []
    return Effect.forEach(run, (hook) => hook(table ?? ""), { discard: true })
  })

/** A refusal as the library's client reports it. */
const failure = (operation: string) => (error: Error) =>
  Effect.fail(classifyError(operation)(error))

/** Rejections asked for by `rejection`: the next conditional write fails, or all of them do. */
const failCondition = () => {
  if (rejection.all) return true
  if (rejection.next > 0) {
    rejection.next--
    return true
  }
  return false
}

const write = (
  operation: string,
  table: string,
  key: Item,
  outcome: WriteOutcome,
): Effect.Effect<{ readonly Attributes?: Item }, unknown> => {
  if (outcome._tag === "ConditionFailed") {
    return Effect.fail(classifyError(operation)(outcome.error))
  }
  if (outcome.item === undefined) store.delete(keyOf(table, key))
  else store.set(keyOf(table, key), outcome.item)
  return Effect.succeed(outcome.output)
}

const operations: Partial<DynamoClientService> = {
  query: (input) =>
    Effect.suspend(() => {
      calls.query++
      queried.push(input.ExpressionAttributeValues ?? {})
      const table = input.TableName
      const rows = rowsOf(table)
      return answering(
        () =>
          Effect.succeed(
            query(input as never, rows, keysOf(table), indexesOf(table)) as never,
          ).pipe(Effect.tap(() => runEffectHooks("afterQueryEffect", table))),
        failure("Query"),
      )
    }),
  getItem: (input) =>
    Effect.suspend(() => {
      calls.getItem++
      sent.getItem.push(input)
      const table = input.TableName!
      return answering(() => {
        const output = getItem(input as never, (key) => store.get(keyOf(table, key)), keysOf(table))
        const run = hooks.afterGet
        hooks.afterGet = []
        for (const hook of run) hook(table)
        return Effect.succeed(output as never).pipe(
          Effect.tap(() => runEffectHooks("afterGetEffect", table)),
        )
      }, failure("GetItem"))
    }),
  batchWriteItem: (input) =>
    Effect.suspend(() => {
      calls.batchWriteItem++
      return answering(() => {
        // Every request's store key found before any write is made.
        const placed = batchWrite(input as never, tables).map(
          (each) => [keyOf(each.table, each.key), each.item] as const,
        )
        for (const [key, item] of placed) {
          if (item === undefined) store.delete(key)
          else store.set(key, item)
        }
        return Effect.succeed({ UnprocessedItems: {} } as never)
      }, failure("BatchWriteItem"))
    }),
  putItem: (input) =>
    Effect.suspend(() => {
      calls.putItem++
      const table = input.TableName!
      return answering(() => {
        const outcome = putItem(
          input as never,
          (key) => store.get(keyOf(table, key)),
          keysOf(table),
          { failCondition, indexes: indexesOf(table) },
        )
        return write("PutItem", table, input.Item!, outcome) as never
      }, failure("PutItem"))
    }),
  updateItem: (input) =>
    Effect.suspend(() => {
      calls.updateItem++
      const table = input.TableName!
      return answering(() => {
        const outcome = updateItem(
          input as never,
          (key) => store.get(keyOf(table, key)),
          keysOf(table),
          { failCondition, indexes: indexesOf(table) },
        )
        return write("UpdateItem", table, input.Key!, outcome) as never
      }, failure("UpdateItem"))
    }),
  deleteItem: (input) =>
    Effect.suspend(() => {
      calls.deleteItem++
      const table = input.TableName!
      return answering(() => {
        const outcome = deleteItem(
          input as never,
          (key) => store.get(keyOf(table, key)),
          keysOf(table),
          { failCondition },
        )
        return write("DeleteItem", table, input.Key!, outcome) as never
      }, failure("DeleteItem"))
    }),
  executeStatement: (input) =>
    Effect.suspend(() => {
      calls.executeStatement++
      const { item, key } = insertedBy(input)
      if (store.has(key)) {
        return Effect.fail(
          new DynamoError({
            operation: "ExecuteStatement",
            cause: Object.assign(new Error("Duplicate primary key exists in table"), {
              name: "DuplicateItemException",
            }),
          }),
        )
      }
      store.set(key, item)
      return Effect.succeed({} as never)
    }),
  executeTransaction: (input) =>
    Effect.suspend(() => {
      calls.executeTransaction++
      const inserts = (input.TransactStatements ?? []).map((statement) => insertedBy(statement))
      const reasons = inserts.map(({ key }) => ({
        Code: store.has(key) ? "DuplicateItem" : "None",
      }))
      if (reasons.some((reason) => reason.Code !== "None")) {
        return Effect.fail(
          new DynamoError({
            operation: "ExecuteTransaction",
            cause: Object.assign(new Error("Transaction cancelled"), {
              name: "TransactionCanceledException",
              CancellationReasons: reasons,
            }),
          }),
        )
      }
      for (const { item, key } of inserts) store.set(key, item)
      return Effect.succeed({} as never)
    }),
  transactGetItems: (input) =>
    Effect.suspend(() => {
      calls.transactGetItems++
      return answering(
        () => Effect.succeed(transactGet(input as never, tables) as never),
        failure("TransactGetItems"),
      )
    }),
  transactWriteItems: (input) =>
    Effect.suspend(() => {
      calls.transactWriteItems++
      sent.transactWriteItems.push(input)
      const ops = input.TransactItems ?? []
      if (contention.next > 0) {
        contention.next--
        return Effect.fail(
          new DynamoError({
            operation: "TransactWriteItems",
            cause: Object.assign(new Error("Transaction cancelled"), {
              name: "TransactionCanceledException",
              CancellationReasons: ops.map((_, i) => ({
                Code: i === 0 ? "TransactionConflict" : "None",
              })),
            }),
          }),
        )
      }
      return answering(() => {
        const outcome = transactWrite(input as never, tables, { failCondition })
        if (outcome._tag === "Cancelled") {
          return Effect.fail(classifyError("TransactWriteItems")(outcome.error))
        }
        // Every write's store key found before any write is made.
        const placed = outcome.writes.map(
          (each) => [keyOf(each.table, each.key), each.item] as const,
        )
        for (const [key, item] of placed) {
          if (item === undefined) store.delete(key)
          else store.set(key, item)
        }
        return Effect.succeed({} as never)
      }, failure("TransactWriteItems"))
    }),
}

export const InMemoryClient = mockDynamoClientLayer(
  operations,
  "modelled by the in-memory tables (InMemoryClient)",
)
