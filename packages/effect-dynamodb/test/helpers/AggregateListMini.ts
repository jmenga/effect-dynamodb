/**
 * One aggregate list over a model a test declares (#305), on a fresh recording table, beside a twin
 * with no list: shared by the list unit tests that need a model or list of their own.
 */

import * as DynamoSchema from "@effect-dynamodb/schema/DynamoSchema.js"
import { Effect, Layer, Schema } from "effect"
import * as Aggregate from "../../src/Aggregate.js"
import { DynamoClient } from "../../src/DynamoClient.js"
import * as Entity from "../../src/Entity.js"
import * as Table from "../../src/Table.js"
import { indexesOf } from "./DynamoExpressions.js"
import { makeRecordingTable } from "./RecordingTable.js"

export type Escape = "off" | "on"

type Op = (...args: ReadonlyArray<any>) => Effect.Effect<any, any>

/** A {@link mini} aggregate's operations, untyped: the model and list are the test's. */
export type MiniAggregate = {
  readonly create: Op
  readonly get: Op
  readonly update: Op
  readonly delete: Op
  readonly list: Op
  readonly explainList: Op
}

/** The typed client {@link mini} binds, as far as the tests reach into it. */
export type MiniClient = {
  readonly aggregates: { readonly Minis: MiniAggregate; readonly Plain: MiniAggregate }
  readonly tables: {
    readonly MainTable: { readonly rekey: Op; readonly create: Op; readonly delete: Op }
  }
}

class MiniAnchor extends Schema.Class<MiniAnchor>("ListZOrderMiniAnchor")({
  anchorId: Schema.String,
}) {}

/** The definitions {@link mini} and {@link miniOn} bind: the table and its typed client. */
const miniDefinitions = (escape: Escape, model: Schema.Top, list: unknown, extra: object) => {
  const schema = DynamoSchema.make({ name: "lzm", version: 1, escapeKeys: escape === "on" })
  const Anchors = Entity.make({
    model: MiniAnchor,
    entityType: "Anchor",
    primaryKey: {
      pk: { field: "pk", composite: ["anchorId"] },
      sk: { field: "sk", composite: [] },
    },
  })
  const Base = Table.make({ schema, entities: { Anchors } })
  const common = {
    table: Base,
    schema,
    pk: { field: "pk", composite: ["id"] },
    collection: { name: "minis" },
    root: { entityType: "MiniRoot" },
    edges: {},
    ...extra,
  }
  const make = Aggregate.make as any
  const Minis = make(model, { ...common, list })
  const Plain = make(model, common)
  const MainTable = { ...Base, aggregates: { Minis } } as unknown as typeof Base
  const client = DynamoClient.make({
    entities: { Anchors },
    aggregates: { Minis, Plain },
    tables: { MainTable },
  } as never) as unknown as Effect.Effect<MiniClient>
  return { MainTable, client }
}

/**
 * One aggregate over `model` with `list` (and `extra` options), on a fresh recording table, beside
 * `Plain`: the same root type and collection with no list, which writes roots as a release before
 * the list did.
 */
export const mini = (escape: Escape, model: Schema.Top, list: unknown, extra: object = {}) => {
  const { MainTable, client } = miniDefinitions(escape, model, list, extra)
  const table = makeRecordingTable({ indexes: indexesOf(Table.definition(MainTable)) })
  const layer = Layer.merge(table.layer, MainTable.layer({ name: "list-zorder-mini" }))
  return { table, layer, client }
}

/** {@link mini}'s aggregates on another client (DynamoDB Local), in the table `name`. */
export const miniOn = <E, R>(
  escape: Escape,
  model: Schema.Top,
  list: unknown,
  clientLayer: Layer.Layer<DynamoClient, E, R>,
  name: string,
  extra: object = {},
) => {
  const { MainTable, client } = miniDefinitions(escape, model, list, extra)
  return { layer: Layer.merge(clientLayer, MainTable.layer({ name })), client }
}

/** The stored root row of `id` in a {@link mini} table. */
export const miniRoot = (id: string) =>
  Effect.gen(function* () {
    const raw = yield* DynamoClient
    const scanned = yield* raw.scan({ TableName: "list-zorder-mini", ConsistentRead: true })
    return (scanned.Items ?? []).find((row) => row.__edd_e__?.S === "MiniRoot" && row.id?.S === id)!
  })
