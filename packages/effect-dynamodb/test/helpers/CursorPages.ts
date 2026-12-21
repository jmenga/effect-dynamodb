/** One table for #309, shared by the published-byte, sealing and connected tests. */
import { Effect, Layer, Option, Schema } from "effect"
import { Aggregate, DynamoClient, DynamoSchema, Entity, Query, Table } from "../../src/index.js"
import { indexesOf } from "./DynamoExpressions.js"
import { makeRecordingTable } from "./RecordingTable.js"

export const account = { accountId: "a-1" }
export const schema = DynamoSchema.make({ name: "paging", version: 1, escapeKeys: true })
const membership = {
  name: "gsi1",
  collection: "activity",
  pk: { field: "gsi1pk", composite: ["accountId"] },
} as const

export const Devices = Entity.make({
  model: Schema.Struct({
    deviceId: Schema.String,
    accountId: Schema.String,
    fleet: Schema.String,
    x: Schema.Number,
    y: Schema.Number,
  }),
  entityType: "Device",
  primaryKey: { pk: { field: "pk", composite: ["deviceId"] }, sk: { field: "sk", composite: [] } },
  indexes: {
    byAccount: { ...membership, sk: { field: "gsi1sk", composite: ["deviceId"] } },
    byFleet: {
      name: "gsi2",
      pk: { field: "gsi2pk", composite: ["accountId"] },
      sk: { field: "gsi2sk", composite: ["fleet", "x"] },
    },
    byPoint: {
      name: "gsi3",
      pk: { field: "gsi3pk", composite: ["accountId"] },
      sk: {
        field: "gsi3sk",
        zorder: [
          { field: "x", min: 0, max: 15 },
          { field: "y", min: 0, max: 15 },
        ],
      },
    },
    byShard: {
      name: "gsi4",
      pk: { field: "gsi4pk", composite: ["accountId"] },
      sk: { field: "gsi4sk", composite: ["x"] },
      shards: 3,
    },
  },
})

const Notices = Entity.make({
  model: Schema.Struct({ noticeId: Schema.String, accountId: Schema.String }),
  entityType: "Notice",
  primaryKey: { pk: { field: "pk", composite: ["noticeId"] }, sk: { field: "sk", composite: [] } },
  indexes: { byAccount: { ...membership, sk: { field: "gsi1sk", composite: ["noticeId"] } } },
})

const Reading = Schema.Struct({ deviceId: Schema.String, seq: Schema.Number })
const Readings = Entity.make({
  model: Reading,
  entityType: "Reading",
  primaryKey: { pk: { field: "pk", composite: ["deviceId"] }, sk: { field: "sk", composite: [] } },
  timeSeries: { orderBy: "seq", appendInput: Reading },
})

const Notes = Entity.make({
  model: Schema.Struct({ accountId: Schema.String, noteId: Schema.String }),
  entityType: "Note",
  primaryKey: {
    pk: { field: "pk", composite: ["accountId"] },
    sk: { field: "sk", composite: ["noteId"] },
  },
  versioned: { retain: true },
  softDelete: true,
})

export const entities = { Devices, Notices, Readings, Notes }
export const MainTable = Table.make({ schema, entities })

class Fleet extends Schema.Class<Fleet>("Fleet")({
  id: Schema.String,
  accountId: Schema.String,
  name: Schema.String,
}) {}

const fleets = (sharded: boolean) =>
  Aggregate.make(Fleet, {
    table: MainTable,
    schema,
    pk: { field: "pk", composite: ["id"] },
    collection: { name: sharded ? "shardedFleet" : "fleet" },
    list: {
      index: "gsi5",
      name: sharded ? "shardedList" : "fleetList",
      pk: { field: "gsi5pk", composite: ["accountId"] },
      sk: { field: "gsi5sk", composite: ["name"] },
      ...(sharded ? { cardinality: 3 } : {}),
    },
    root: { entityType: sharded ? "ShardedFleet" : "Fleet" },
    edges: {},
  })

export const aggregates = { Fleets: fleets(false), ShardedFleets: fleets(true) }
export const gateway = { entities, aggregates, tables: { MainTable } }
export const bind = DynamoClient.make(gateway)
export type Client = Effect.Success<typeof bind>

export const recording = () => {
  const table = makeRecordingTable({
    indexes: indexesOf(Table.definition({ ...MainTable, aggregates })),
  })
  return { table, layer: Layer.merge(table.layer, MainTable.layer({ name: "paging" })) }
}

/** The issue's twelve devices. The index reads all six f-2 rows before the first f-1 row. */
export const devices = Array.from({ length: 12 }, (_, x) => ({
  ...account,
  deviceId: `d-${String(x).padStart(2, "0")}`,
  fleet: x < 6 ? "f-2" : "f-1",
  x,
  y: 12 - x,
}))

export const populate = (db: Client) =>
  Effect.gen(function* () {
    for (const item of devices) yield* db.entities.Devices.put(item)
    yield* db.entities.Notices.put({ ...account, noticeId: "n1" })
    for (const seq of [1, 2, 3]) yield* db.entities.Readings.append({ deviceId: "d-00", seq })
    for (const name of ["Alpha", "B日本", "Charlie"]) {
      yield* db.aggregates.Fleets.create({ ...account, id: name[0]!, name })
    }
  })

/** Each retained note also writes a snapshot, which a primary query or scan must drop. */
export const populateNotes = (db: Client) =>
  Effect.gen(function* () {
    for (const noteId of ["a", "b", "c"]) yield* db.entities.Notes.put({ ...account, noteId })
  })

/** Plain counts use Select: COUNT even under a filter, but read projected rows for history. */
export const plainCounts = [
  ["query", (db: Client) => db.entities.Devices.byAccount(account), 12],
  ["query with a binary key", (db: Client) => db.entities.Devices.byPoint(account), 12],
  ["scan", (db: Client) => db.entities.Devices.scan(), 12],
  [
    "filtered query",
    (db: Client) => db.entities.Devices.byAccount(account).filter({ fleet: "f-2" }),
    6,
  ],
  ["filtered scan", (db: Client) => db.entities.Devices.scan().filter({ fleet: "f-2" }), 6],
  ["query with history", (db: Client) => db.entities.Notes.primary(account), 3],
  ["scan with history", (db: Client) => db.entities.Notes.scan(), 3],
] as const

/** E1–E5, including both forms of a key and a page with no accepted row. */
export const pages = (db: Client) => {
  const d = db.entities.Devices
  const index = d.byAccount(account)
  const list = (limit: number, cursor?: string) =>
    db.aggregates.Fleets.list(account, { limit, ...(cursor === undefined ? {} : { cursor }) })
  return {
    legacy: (cursor = "") => index.limit(2).startFrom(cursor).fetch(),
    binary: (cursor = "") => d.byPoint(account).limit(2).startFrom(cursor).fetch(),
    empty: (cursor = "") =>
      index.filter({ fleet: "f-1" }).pageSize(4).maxPages(1).startFrom(cursor).fetch(),
    overread: (cursor = "") =>
      index.filter({ fleet: "f-2" }).limit(2).pageSize(6).startFrom(cursor).fetch(),
    scan: (cursor = "") => d.scan().limit(2).startFrom(cursor).fetch(),
    collection: (cursor = "") =>
      db.collections.activity!(account).limit(2).startFrom(cursor).fetch(),
    history: (cursor = "") =>
      db.entities.Readings.history({ deviceId: "d-00" }).limit(1).startFrom(cursor).fetch(),
    skip: (cursor = "") =>
      d
        .byFleet(account)
        .within({ x: { gte: 1 } })
        .limit(2)
        .startFrom(cursor)
        .fetch(),
    jump: (cursor = "") =>
      d
        .byPoint(account)
        .within({ x: { gte: 1 } })
        .zorder({ strategy: "jump" })
        .limit(2)
        .startFrom(cursor)
        .fetch(),
    shards: (cursor = "") => d.byShard(account).limit(3).concurrency(1).startFrom(cursor).fetch(),
    list: (cursor?: string) => list(1, cursor),
    unicodeList: (cursor?: string) => list(2, cursor),
  }
}

/** Read one page, resume with exactly what came back and capture both requests and cursor text. */
export const capture = (db: Client, take: ReturnType<typeof recording>["table"]["take"]) =>
  Effect.gen(function* () {
    const cases = []
    for (const [name, fetch] of Object.entries(pages(db))) {
      const first = yield* fetch()
      const cursor = Option.getOrThrow(first.cursor)
      const sent = take()
      yield* fetch(cursor)
      cases.push({ name, cursor, sent, resumed: take() })
    }
    const q = Devices.query.byAccount(account)
    const refusals = []
    for (const cursor of ["%%%", "v2.!", btoa("{}")]) {
      const query = yield* Effect.flip(db.entities.Devices.fetch(q, Query.startFrom(cursor)))
      const list = yield* Effect.flip(db.aggregates.Fleets.list(account, { cursor }))
      refusals.push({ cursor, query, list, sent: take() })
    }
    return { cases, refusals }
  })
