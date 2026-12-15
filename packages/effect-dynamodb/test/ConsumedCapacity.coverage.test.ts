/**
 * Consumed-capacity coverage matrix (#174, design §11.2 item 12).
 *
 * Every library operation in the design's coverage table (§9.1) is driven
 * once against an in-memory client that answers every data-plane command with
 * `ConsumedCapacity`. Each must report under its own name — and no request may
 * escape into an implicit `DynamoClient.<Command>` root, which is what an
 * operation added without an entry point would produce.
 *
 * The operations run against an in-memory store, so some fail (an `Entity.get`
 * of a missing row, a `drain` of a projection without an outbox): a failed
 * operation still reports, and only the report's name is asserted here.
 */

import { describe, expect, it } from "@effect/vitest"
import * as DynamoModel from "@effect-dynamodb/schema/DynamoModel.js"
import * as DynamoSchema from "@effect-dynamodb/schema/DynamoSchema.js"
import { Embedder } from "@effect-dynamodb/schema/Embedder.js"
import { Duration, Effect, Layer, Schema, Stream } from "effect"
import { beforeEach } from "vitest"
import * as Aggregate from "../src/Aggregate.js"
import * as Batch from "../src/Batch.js"
import * as BlobGc from "../src/BlobGc.js"
import { BlobStore } from "../src/BlobStore.js"
import * as Collection from "../src/Collection.js"
import * as ConsumedCapacity from "../src/ConsumedCapacity.js"
import { CheckpointStore } from "../src/change-feed/index.js"
import { DynamoClient, type DynamoClientService } from "../src/DynamoClient.js"
import * as Entity from "../src/Entity.js"
import * as EventStore from "../src/EventStore.js"
import * as Query from "../src/Query.js"
import * as Table from "../src/Table.js"
import * as Transaction from "../src/Transaction.js"
import {
  clientLayer,
  collectReports,
  serviceOf,
  withConsumedCapacity,
} from "./helpers/CapacityMock.js"
import { indexesOf } from "./helpers/DynamoExpressions.js"
import {
  InMemoryClient,
  rejection,
  resetStore,
  store as rows,
  tableIndexes,
} from "./helpers/InMemoryTables.js"
import { mockDynamoClient } from "./helpers/MockDynamoClient.js"

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const AppSchema = DynamoSchema.make({ name: "shop", version: 1 })

class Order extends Schema.Class<Order>("Order")({
  orderId: Schema.String,
  customerId: Schema.String,
  total: Schema.Number,
}) {}

const Orders = Entity.make({
  model: Order,
  entityType: "Order",
  primaryKey: {
    pk: { field: "pk", composite: ["orderId"] },
    sk: { field: "sk", composite: [] },
  },
  indexes: {
    byCustomer: {
      name: "gsi1",
      collection: "CustomerActivity",
      pk: { field: "gsi1pk", composite: ["customerId"] },
      sk: { field: "gsi1sk", composite: ["orderId"] },
    },
    // A composite sort key: `.within()` on `orderId` skip-scans `total` (#171).
    byCustomerTotal: {
      name: "gsi3",
      pk: { field: "gsi3pk", composite: ["customerId"] },
      sk: { field: "gsi3sk", composite: ["total", "orderId"] },
    },
  },
})

class Invoice extends Schema.Class<Invoice>("Invoice")({
  invoiceId: Schema.String,
  customerId: Schema.String,
}) {}

const Invoices = Entity.make({
  model: Invoice,
  entityType: "Invoice",
  primaryKey: {
    pk: { field: "pk", composite: ["invoiceId"] },
    sk: { field: "sk", composite: [] },
  },
  indexes: {
    byCustomer: {
      name: "gsi1",
      collection: "CustomerActivity",
      pk: { field: "gsi1pk", composite: ["customerId"] },
      sk: { field: "gsi1sk", composite: ["invoiceId"] },
    },
  },
})

class Profile extends Schema.Class<Profile>("Profile")({
  profileId: Schema.String,
  name: Schema.String,
}) {}

const Profiles = Entity.make({
  model: Profile,
  entityType: "Profile",
  primaryKey: {
    pk: { field: "pk", composite: ["profileId"] },
    sk: { field: "sk", composite: [] },
  },
  versioned: { retain: true },
  softDelete: true,
})

class Customer extends Schema.Class<Customer>("Customer")({
  customerId: Schema.String,
  email: Schema.String,
}) {}

/**
 * Unique email: purge deletes its live row and sentinel in a guarded transaction (#132). No
 * index, timestamps or version: an update that sets nothing writes nothing.
 */
const Customers = Entity.make({
  model: Customer,
  entityType: "Customer",
  primaryKey: {
    pk: { field: "pk", composite: ["customerId"] },
    sk: { field: "sk", composite: [] },
  },
  unique: { email: ["email"] },
})

class Reading extends Schema.Class<Reading>("Reading")({
  sensorId: Schema.String,
  seq: Schema.Number,
  value: Schema.Number,
}) {}

const Readings = Entity.make({
  model: Reading,
  entityType: "Reading",
  primaryKey: {
    pk: { field: "pk", composite: ["sensorId"] },
    sk: { field: "sk", composite: [] },
  },
  timeSeries: {
    orderBy: "seq",
    appendInput: Schema.Struct({
      sensorId: Schema.String,
      seq: Schema.Number,
      value: Schema.Number,
    }),
  },
})

class Product extends Schema.Class<Product>("Product")({
  productId: Schema.String,
  tenantId: Schema.String,
  description: Schema.String,
}) {}

const Products = Entity.make({
  model: Product,
  entityType: "Product",
  primaryKey: {
    pk: { field: "pk", composite: ["tenantId", "productId"] },
    sk: { field: "sk", composite: [] },
  },
  vectorIndexes: {
    byDescription: {
      name: "vec1",
      dimensions: 2,
      distance: "cosine",
      source: { fields: ["description"] },
      partition: ["tenantId"],
    },
  },
})

const LedgerSummary = Schema.Struct({
  ledgerId: Schema.String,
  balance: Schema.Number,
  version: Schema.Number,
})

const LedgerTotal = Schema.Struct({
  ledgerId: Schema.String,
  balance: Schema.Number,
  checkpoints: Schema.Record(Schema.String, Schema.Number),
  revision: Schema.Number,
})

const LedgerTotals = Entity.make({
  model: LedgerTotal,
  entityType: "LedgerTotal",
  primaryKey: {
    pk: { field: "pk", composite: ["ledgerId"] },
    sk: { field: "sk", composite: [] },
  },
})

const LedgerSummaries = Entity.make({
  model: LedgerSummary,
  entityType: "LedgerSummary",
  primaryKey: {
    pk: { field: "pk", composite: ["ledgerId"] },
    sk: { field: "sk", composite: [] },
  },
})

class Parcel extends Schema.Class<Parcel>("Parcel")({
  parcelId: Schema.String,
  depotId: Schema.String,
  weight: Schema.Number,
  volume: Schema.Number,
}) {}

/** A Z-order sort key: a box of parcels by weight and volume is a few address ranges (#171). */
const Parcels = Entity.make({
  model: Parcel,
  entityType: "Parcel",
  primaryKey: {
    pk: { field: "pk", composite: ["parcelId"] },
    sk: { field: "sk", composite: [] },
  },
  indexes: {
    byDepot: {
      name: "gsi4",
      pk: { field: "gsi4pk", composite: ["depotId"] },
      sk: {
        field: "gsi4sk",
        zorder: [
          { field: "weight", min: 0, max: 7 },
          { field: "volume", min: 0, max: 7 },
        ],
      },
    },
  },
})

/** Offloaded storage (#179): GC reads the table to decide what it may free. */
const offloaded = DynamoModel.Packed({ format: "json", external: { threshold: 16 } })

class Attachment extends Schema.Class<Attachment>("Attachment")({
  attachmentId: Schema.String,
  body: Schema.Struct({ text: Schema.String }),
}) {}

/** Offloading requires `escapeKeys` (#179), so its members live on a table of their own. */
const BlobSchema = DynamoSchema.make({ name: "shop", version: 1, escapeKeys: true })

const Attachments = Entity.make({
  model: DynamoModel.configure(Attachment, { body: { storedAs: offloaded } }),
  entityType: "Attachment",
  primaryKey: {
    pk: { field: "pk", composite: ["attachmentId"] },
    sk: { field: "sk", composite: [] },
  },
})

const MainTable = Table.make({
  schema: AppSchema,
  entities: {
    Orders,
    Invoices,
    Profiles,
    Customers,
    Readings,
    Products,
    Parcels,
    LedgerSummaries,
    LedgerTotals,
  },
})

const BlobTable = Table.make({ schema: BlobSchema, entities: { Attachments } })

class Deposited extends Schema.Class<Deposited>("Deposited")({ amount: Schema.Number }) {}

const Ledgers = EventStore.makeStream({
  table: MainTable,
  streamName: "Ledger",
  events: [Deposited],
  streamId: { composite: ["ledgerId"] },
  snapshot: { schema: Schema.Struct({ balance: Schema.Number }) },
  indexes: {
    byAmount: {
      index: "lsi1",
      sk: "lsi1sk",
      key: (event: Deposited, version: number) => `${event.amount}#${version}`,
    },
  },
})

class Posted extends Schema.Class<Posted>("Posted")({ text: Schema.String }) {}

/** A stream whose event data offloads: its partition is one GC family set (#179). */
const Bulletins = EventStore.makeStream({
  table: BlobTable,
  streamName: "Bulletin",
  events: [Posted],
  streamId: { composite: ["bulletinId"] },
  storedAs: { data: offloaded },
})

const ledgerDecider: EventStore.Decider<{ readonly balance: number }, number, Deposited, never> = {
  initialState: { balance: 0 },
  decide: (amount) => Effect.succeed([new Deposited({ amount })]),
  evolve: (state, event) => ({ balance: state.balance + event.amount }),
}

const LedgerProjection = EventStore.projection({
  stream: Ledgers,
  readModel: LedgerSummaries,
  key: (id) => ({ ledgerId: id.ledgerId }),
  initial: (id) => ({ ledgerId: id.ledgerId, balance: 0, version: 0 }),
  evolve: (state, event) =>
    Effect.succeed({ ...state, balance: state.balance + event.data.amount }),
  checkpoint: "version",
})

const LedgerMultiProjection = EventStore.multiProjection({
  readModel: LedgerTotals,
  initial: (key: { readonly ledgerId: string }) => ({
    ledgerId: key.ledgerId,
    balance: 0,
    checkpoints: {},
    revision: 0,
  }),
  checkpoints: { field: "checkpoints" },
  revision: "revision" as const,
  sources: (
    source: EventStore.SourceBuilder<{ readonly ledgerId: string }, typeof LedgerTotal.Type>,
  ) => ({
    ledger: source(Ledgers, {
      key: (id) => ({ ledgerId: id.ledgerId }),
      evolve: (state, event) =>
        Effect.succeed({ ...state, balance: state.balance + event.data.amount }),
    }),
  }),
})

class Line extends Schema.Class<Line>("Line")({ lineId: Schema.String, sku: Schema.String }) {}

class PurchaseOrder extends Schema.Class<PurchaseOrder>("PurchaseOrder")({
  purchaseOrderId: Schema.String,
  note: Schema.String,
  lines: Schema.Array(Line),
}) {}

class Listing extends Schema.Class<Listing>("CapacityListing")({
  listingId: Schema.String,
  // A literal: its key text holds no `#`, so it is skip-scanned with `escapeKeys` off.
  region: Schema.Literals(["eu", "us"]),
  day: Schema.String,
}) {}

/** An aggregate with a list (#305): a call with `within` plans its reads. */
const Listings = Aggregate.make(Listing, {
  table: MainTable,
  schema: AppSchema,
  pk: { field: "pk", composite: ["listingId"] },
  collection: { name: "listing" },
  list: {
    index: "gsiList",
    name: "listings",
    pk: { field: "gsiListPk", composite: [] },
    sk: { field: "gsiListSk", composite: ["region", "day"] },
  },
  root: { entityType: "ListingItem" },
  edges: {},
})

const PurchaseOrders = Aggregate.make(PurchaseOrder, {
  table: MainTable,
  schema: AppSchema,
  pk: { field: "pk", composite: ["purchaseOrderId"] },
  collection: { index: "lsi1", name: "purchaseOrder", sk: { field: "lsi1sk", composite: [] } },
  root: { entityType: "PurchaseOrderItem" },
  edges: {
    lines: Aggregate.many({
      entityType: "PurchaseOrderLine",
      sk: { composite: ["lineId"] },
    }),
  },
})

/**
 * Two sub-aggregate groups and the root's, `versioned` (so fenced): an update changing them all is
 * one transaction, and `delete` deletes the root first (#168).
 */
const ShipmentLine = Schema.Struct({ lineId: Schema.String, sku: Schema.String })
const ShipmentPartModel = Schema.Struct({ label: Schema.String, lines: Schema.Array(ShipmentLine) })
const ShipmentPart = Aggregate.make(ShipmentPartModel, {
  root: { entityType: "ShipmentPart" },
  edges: { lines: Aggregate.many({ entityType: "ShipmentLine", sk: { composite: ["lineId"] } }) },
} as any)
const Shipments = Aggregate.make(
  Schema.Struct({
    shipmentId: Schema.String,
    note: Schema.String,
    part1: ShipmentPartModel,
    part2: ShipmentPartModel,
  }),
  {
    table: MainTable,
    schema: AppSchema,
    pk: { field: "pk", composite: ["shipmentId"] },
    collection: { index: "lsi1", name: "shipment", sk: { field: "lsi1sk", composite: [] } },
    root: { entityType: "ShipmentItem" },
    versioned: true,
    edges: {
      part1: (ShipmentPart as any).with({ discriminator: { part: 1 } }),
      part2: (ShipmentPart as any).with({ discriminator: { part: 2 } }),
    },
  } as any,
) as any
const seedShipment = () =>
  Shipments.create({
    shipmentId: "s-1",
    note: "n",
    part1: { label: "a", lines: [{ lineId: "l-1", sku: "A" }] },
    part2: { label: "b", lines: [{ lineId: "l-2", sku: "B" }] },
  }) as Effect.Effect<unknown, unknown, any>
const relabelShipment = () =>
  Shipments.update({ shipmentId: "s-1" }, ({ state }: any) => ({
    ...state,
    note: "m",
    part1: { ...state.part1, label: "a2" },
    part2: { ...state.part2, label: "b2" },
  })) as Effect.Effect<unknown, unknown, any>

const feed = { streamArn: "arn:aws:dynamodb:local:stream/1", consumer: "ledger-reader" }

// ---------------------------------------------------------------------------
// The client: the in-memory tables, plus empty answers for the rest
// ---------------------------------------------------------------------------

const universal = (): DynamoClientService =>
  withConsumedCapacity({
    ...mockDynamoClient({
      scan: () => Effect.succeed({ Items: [], Count: 0 } as never),
      batchGetItem: () => Effect.succeed({ Responses: {}, UnprocessedKeys: {} } as never),
      batchWriteItem: () => Effect.succeed({ UnprocessedItems: {} } as never),
      transactGetItems: () => Effect.succeed({ Responses: [] } as never),
      searchVectors: () => Effect.succeed({ Items: [] } as never),
    }),
    ...serviceOf(InMemoryClient),
  }).service

const FixedEmbedder = Layer.succeed(Embedder, {
  dimensions: 2,
  embed: () => Effect.succeed([1, 0]),
})

const baseLayer = () =>
  Layer.mergeAll(clientLayer(universal()), MainTable.layer({ name: "shop-table" }), FixedEmbedder)

const bindAll = Effect.gen(function* () {
  const db = yield* DynamoClient.make({
    entities: { Orders, Invoices, Profiles, Customers, Readings, Products, Parcels },
    tables: { MainTable },
  })
  const orders = yield* Entity.bind(Orders)
  const ledgers = yield* EventStore.bind(Ledgers)
  const projection = yield* EventStore.bindProjection(LedgerProjection)
  const purchaseOrders = yield* Aggregate.bind(PurchaseOrders)
  return { db, orders, ledgers, projection, purchaseOrders }
})

type Bound = Effect.Success<typeof bindAll>

type Case = readonly [
  operation: string,
  run: (bound: Bound) => Effect.Effect<unknown, unknown, any>,
  setup?: (bound: Bound) => Effect.Effect<unknown, unknown, any>,
]

const drainStream = <A, E, R>(stream: Stream.Stream<A, E, R>) => Stream.runDrain(stream)

const seedOrder = ({ db }: Bound) =>
  db.entities.Orders.put({ orderId: "o-1", customerId: "c-1", total: 1 }).asEffect()
/** A parcel in every weight × volume cell of depot d-1. */
const seedParcels = ({ db }: Bound) =>
  Effect.forEach(
    Array.from({ length: 64 }, (_, n) => n),
    (n) =>
      db.entities.Parcels.put({
        parcelId: `p-${n}`,
        depotId: "d-1",
        weight: n >> 3,
        volume: n & 7,
      }).asEffect(),
  )
/** Weight 1–4, volume 2–3: three address ranges, read concurrently by `collect`. */
const parcelBox = ({ db }: Bound) =>
  db.entities.Parcels.byDepot({ depotId: "d-1" })
    .within({ weight: { between: [1, 4] }, volume: { between: [2, 3] } })
    .zorder({ strategy: "precise", concurrency: 4 })
const seedCustomer = ({ db }: Bound) =>
  db.entities.Customers.put({ customerId: "cu-1", email: "a@x.io" }).asEffect()
/** Every conditional write refused for the duration of `effect`: each attempt loses its race. */
const losingEveryRace = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      rejection.all = true
    }),
    () => effect,
    () =>
      Effect.sync(() => {
        rejection.all = false
      }),
  )
const seedProfile = ({ db }: Bound) =>
  Effect.gen(function* () {
    yield* db.entities.Profiles.put({ profileId: "p-1", name: "Ada" })
    yield* db.entities.Profiles.update({ profileId: "p-1" }).set({ name: "Grace" })
  })
const seedLedger = () =>
  Effect.gen(function* () {
    yield* Ledgers.append({ ledgerId: "l-1" }, [new Deposited({ amount: 5 })], 0)
  })

/** The stream's events, read with reporting off (setup, not the operation under test). */
const ledgerEvents = Ledgers.read({ ledgerId: "l-1" }).pipe(
  Effect.provide(ConsumedCapacity.disabled),
)

const ordersQuery = () => Orders.query.byCustomer({ customerId: "c-1" })

/** The blob store of the GC cases, fresh per test. */
let blobs = BlobStore.memory()
const withBlobs = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.suspend(() =>
    Effect.provide(
      effect,
      Layer.merge(BlobStore.layer(blobs), BlobTable.layer({ name: "blob-table" })),
    ),
  )
const collector = () =>
  BlobGc.make({
    entities: { Attachments },
    streams: { Bulletins },
    // Every candidate confirm-read: the reaper's reads report under its name.
    reaper: { gracePeriod: 0, confirm: "always" },
  })
const attachmentRow = () => [...rows.values()].find((row) => row.__edd_e__?.S === "Attachment")!
/** The record of an update that superseded the first body: the reaper confirm-reads the item. */
let superseded: Array<BlobGc.StreamRecordLike> = []
const seedAttachment = () =>
  withBlobs(
    Effect.gen(function* () {
      yield* Attachments.put({ attachmentId: "a-1", body: { text: "first ".repeat(8) } })
      const before = attachmentRow()
      yield* Attachments.update({ attachmentId: "a-1" }).pipe(
        Entity.set({ body: { text: "second ".repeat(8) } }),
      )
      const after = attachmentRow()
      superseded = [
        {
          eventName: "MODIFY",
          eventSourceARN: "arn:aws:dynamodb:us-east-1:000000000000:table/blob-table/stream/1",
          dynamodb: {
            Keys: { pk: after.pk!, sk: after.sk! },
            OldImage: before,
            NewImage: after,
            StreamViewType: "NEW_AND_OLD_IMAGES",
            ApproximateCreationDateTime: 0,
          },
        },
      ]
    }),
  )
const seedBulletin = () =>
  withBlobs(Bulletins.append({ bulletinId: "b-1" }, [new Posted({ text: "news ".repeat(8) })], 0))

type Checkpoints = Effect.Success<ReturnType<typeof CheckpointStore.makeDynamoDB>>
const lease = Duration.seconds(30)

/** Each checkpoint method, on a store built against the table's client. */
const checkpointCases = (
  methods: ReadonlyArray<
    readonly [string, (store: Checkpoints) => Effect.Effect<unknown, unknown>]
  >,
): ReadonlyArray<Case> =>
  methods.map(([name, run]) => [
    name,
    () =>
      Effect.flatMap(CheckpointStore.makeDynamoDB({ tableName: "checkpoints" }), (store) =>
        run(store),
      ),
  ])

const cases: ReadonlyArray<Case> = [
  // Entity CRUD — bound and unbound
  ["Entity.get", ({ db }) => db.entities.Orders.get({ orderId: "o-1" }).asEffect(), seedOrder],
  ["Entity.get", () => Orders.get({ orderId: "o-1" }).asEffect(), seedOrder],
  [
    "Entity.put",
    ({ db }) => db.entities.Orders.put({ orderId: "o-1", customerId: "c", total: 1 }).asEffect(),
  ],
  ["Entity.create", () => Orders.create({ orderId: "o-2", customerId: "c", total: 1 }).asEffect()],
  [
    "Entity.insert",
    ({ db }) => db.entities.Orders.insert({ orderId: "o-3", customerId: "c", total: 1 }).asEffect(),
  ],
  ["Entity.insert", () => Orders.insert({ orderId: "o-4", customerId: "c", total: 1 }).asEffect()],
  [
    "Entity.upsert",
    ({ db }) => db.entities.Orders.upsert({ orderId: "o-1", customerId: "c", total: 1 }).asEffect(),
  ],
  [
    "Entity.update",
    ({ db }) => db.entities.Orders.update({ orderId: "o-1" }).set({ total: 2 }).asEffect(),
    seedOrder,
  ],
  [
    "Entity.patch",
    ({ db }) => db.entities.Orders.patch({ orderId: "o-1" }).set({ total: 2 }).asEffect(),
    seedOrder,
  ],
  // An update that sets nothing (#132): its consistent read, or its condition's UpdateItem
  [
    "Entity.update",
    ({ db }) =>
      db.entities.Customers.update({ customerId: "cu-1" }).set({}).returnValues("none").asEffect(),
    seedCustomer,
  ],
  [
    "Entity.update",
    ({ db }) =>
      db.entities.Customers.update({ customerId: "cu-1" })
        .set({})
        .condition({ email: "a@x.io" })
        .asEffect(),
    seedCustomer,
  ],
  [
    "Entity.patch",
    ({ db }) => db.entities.Customers.patch({ customerId: "cu-1" }).set({}).asEffect(),
    seedCustomer,
  ],
  [
    "Entity.delete",
    ({ db }) => db.entities.Orders.delete({ orderId: "o-1" }).asEffect(),
    seedOrder,
  ],
  ["Entity.delete", () => Orders.delete({ orderId: "o-1" }).asEffect(), seedOrder],
  [
    "Entity.deleteIfExists",
    ({ db }) => db.entities.Orders.deleteIfExists({ orderId: "o-1" }).asEffect(),
    seedOrder,
  ],
  // Lifecycle
  [
    "Entity.getVersion",
    ({ db }) => db.entities.Profiles.getVersion({ profileId: "p-1" }, 1),
    seedProfile,
  ],
  [
    "Entity.versions",
    ({ db }) => db.entities.Profiles.versions({ profileId: "p-1" }).collect(),
    seedProfile,
  ],
  ["Entity.restore", ({ db }) => db.entities.Profiles.restore({ profileId: "p-1" }), seedProfile],
  ["Entity.purge", ({ db }) => db.entities.Profiles.purge({ profileId: "p-1" }), seedProfile],
  // A unique entity's guarded purge (#132), and one losing every attempt: its retries too.
  ["Entity.purge", ({ db }) => db.entities.Customers.purge({ customerId: "cu-1" }), seedCustomer],
  [
    "Entity.purge",
    ({ db }) => losingEveryRace(db.entities.Customers.purge({ customerId: "cu-1" })),
    seedCustomer,
  ],
  ["Entity.deleted.get", ({ db }) => db.entities.Profiles.deleted.get({ profileId: "p-1" })],
  [
    "Entity.deleted.list",
    ({ db }) => db.entities.Profiles.deleted.list({ profileId: "p-1" }).collect(),
  ],
  // Time series
  [
    "Entity.append",
    ({ db }) =>
      Effect.gen(function* () {
        yield* db.entities.Readings.append({ sensorId: "s-1", seq: 1, value: 3 })
      }),
  ],
  ["Entity.history", ({ db }) => db.entities.Readings.history({ sensorId: "s-1" }).collect()],
  // Queries — every terminal of the bound builder
  [
    "Entity.query",
    ({ db }) => db.entities.Orders.byCustomer({ customerId: "c-1" }).collect(),
    seedOrder,
  ],
  ["Entity.query", ({ db }) => db.entities.Orders.byCustomer({ customerId: "c-1" }).fetch()],
  ["Entity.query", ({ db }) => db.entities.Orders.byCustomer({ customerId: "c-1" }).count()],
  [
    "Entity.query",
    ({ db }) => drainStream(db.entities.Orders.byCustomer({ customerId: "c-1" }).paginate()),
  ],
  // A skip-scan's probes and tuple reads (#171)
  [
    "Entity.query",
    ({ db }) =>
      db.entities.Orders.byCustomerTotal({ customerId: "c-1" })
        .within({ orderId: { gte: "o-0" } })
        .collect(),
    seedOrder,
  ],
  // A Z-order plan's ranges, drained concurrently by collect (#171)
  ["Entity.query", (bound) => parcelBox(bound).collect(), seedParcels],
  ["Entity.scan", ({ db }) => db.entities.Orders.scan().collect()],
  ["Entity.scan", ({ orders }) => orders.scanFetch()],
  ["Entity.collect", ({ orders }) => orders.collect(ordersQuery())],
  ["Entity.fetch", ({ orders }) => orders.fetch(ordersQuery())],
  ["Entity.paginate", ({ orders }) => drainStream(orders.paginate(ordersQuery()))],
  // Vectors
  [
    "Entity.vectorSearch",
    ({ db }) =>
      db.entities.Products.byDescription("boots").partition({ tenantId: "t-1" }).topK(2).collect(),
  ],
  ["Entity.reembed", ({ db }) => db.entities.Products.reembed()],
  // Query terminals run directly
  ["Query.collect", () => Query.collect(ordersQuery())],
  ["Query.execute", () => Query.execute(ordersQuery())],
  ["Query.count", () => Query.count(ordersQuery())],
  ["Query.paginate", () => Effect.flatMap(Query.paginate(ordersQuery()), drainStream)],
  // Collections
  [
    "Collection.query",
    ({ db }) => db.collections.CustomerActivity!({ customerId: "c-1" }).collect(),
  ],
  [
    "Query.collect",
    () =>
      Query.collect(
        Collection.make("CustomerActivity", { Orders, Invoices }).query({ customerId: "c-1" }),
      ),
  ],
  // Batch + transactions
  ["Batch.get", () => Batch.get([Orders.get({ orderId: "o-1" })])],
  ["Batch.write", () => Batch.write([Orders.put({ orderId: "o-1", customerId: "c", total: 1 })])],
  ["Transaction.transactGet", () => Transaction.transactGet([Orders.get({ orderId: "o-1" })])],
  [
    "Transaction.transactWrite",
    () => Transaction.transactWrite([Orders.put({ orderId: "o-1", customerId: "c", total: 1 })]),
  ],
  // Aggregates
  [
    "Aggregate.create",
    () =>
      PurchaseOrders.create({
        purchaseOrderId: "po-1",
        note: "n",
        lines: [{ lineId: "l-1", sku: "A" }],
      }),
  ],
  ["Aggregate.get", () => PurchaseOrders.get({ purchaseOrderId: "po-1" })],
  [
    "Aggregate.update",
    () => PurchaseOrders.update({ purchaseOrderId: "po-1" }, ({ state }) => state),
  ],
  ["Aggregate.get", ({ purchaseOrders }) => purchaseOrders.get({ purchaseOrderId: "po-1" })],
  ["Aggregate.delete", () => PurchaseOrders.delete({ purchaseOrderId: "po-1" })],
  ["Aggregate.list", () => (PurchaseOrders as any).list({ purchaseOrderId: "po-1" })],
  // A versioned aggregate (#168): a multi-group update, and a fenced delete (its root first).
  ["Aggregate.create", () => seedShipment()],
  ["Aggregate.update", () => relabelShipment(), seedShipment],
  ["Aggregate.delete", () => Shipments.delete({ shipmentId: "s-1" }), seedShipment],
  // Event streams
  [
    "EventStream.append",
    () => Ledgers.append({ ledgerId: "l-1" }, [new Deposited({ amount: 1 })], 0),
  ],
  ["EventStream.read", () => Ledgers.read({ ledgerId: "l-1" }), seedLedger],
  ["EventStream.read", ({ ledgers }) => ledgers.read({ ledgerId: "l-1" }), seedLedger],
  [
    "EventStream.append",
    ({ ledgers }) => ledgers.append({ ledgerId: "l-1" }, [new Deposited({ amount: 1 })], 1),
    seedLedger,
  ],
  ["EventStream.readFrom", () => Ledgers.readFrom({ ledgerId: "l-1" }, 1), seedLedger],
  ["EventStream.currentVersion", () => Ledgers.currentVersion({ ledgerId: "l-1" }), seedLedger],
  ["EventStream.readLatest", () => Ledgers.readLatest({ ledgerId: "l-1" }), seedLedger],
  ["EventStream.readIndex", () => Ledgers.readIndex("byAmount", { ledgerId: "l-1" }), seedLedger],
  ["EventStream.readSnapshot", () => Ledgers.readSnapshot({ ledgerId: "l-1" })],
  [
    "EventStream.writeSnapshot",
    () => Ledgers.writeSnapshot({ ledgerId: "l-1" }, { balance: 5 }, 1),
    seedLedger,
  ],
  ["Query.collect", () => Query.collect(Ledgers.query.events({ ledgerId: "l-1" }))],
  [
    "EventStore.commandHandler",
    () => EventStore.commandHandler(ledgerDecider, Ledgers)({ ledgerId: "l-1" }, 5),
  ],
  [
    "EventStore.commandHandler",
    ({ ledgers }) => EventStore.commandHandler(ledgerDecider, ledgers)({ ledgerId: "l-1" }, 5),
  ],
  // Projections
  [
    "Projection.applyBatch",
    () => Effect.flatMap(ledgerEvents, (events) => LedgerProjection.applyBatch(events)),
    seedLedger,
  ],
  [
    "Projection.apply",
    () => Effect.flatMap(ledgerEvents, (events) => LedgerProjection.apply(events[0]!)),
    seedLedger,
  ],
  ["Projection.catchUp", () => LedgerProjection.catchUp({ ledgerId: "l-1" }), seedLedger],
  ["Projection.catchUp", ({ projection }) => projection.catchUp({ ledgerId: "l-1" }), seedLedger],
  ["Projection.rebuild", () => LedgerProjection.rebuild({ ledgerId: "l-1" }), seedLedger],
  ["Projection.processBatch", () => LedgerProjection.processBatch([], { source: "lambda" })],
  [
    "Projection.drain",
    () => (LedgerProjection as any).drain({ ledgerId: "l-1" }, () => Effect.void),
  ],
  ["Projection.drainPending", () => (LedgerProjection as any).drainPending(() => Effect.void)],
  [
    "MultiProjection.applyBatch",
    () =>
      Effect.flatMap(ledgerEvents, (events) =>
        LedgerMultiProjection.applyBatch(
          events.map((event) => ({ stream: "ledger" as const, event })),
        ),
      ),
    seedLedger,
  ],
  ["MultiProjection.catchUp", () => LedgerMultiProjection.catchUp({ ledgerId: "l-1" }), seedLedger],
  ["MultiProjection.rebuild", () => LedgerMultiProjection.rebuild({ ledgerId: "l-1" }), seedLedger],
  [
    "MultiProjection.processBatch",
    () => LedgerMultiProjection.processBatch([], { source: "lambda" }),
  ],
  [
    "EventStore.processBatch",
    () =>
      EventStore.processBatch([], {
        projections: { ledger: LedgerProjection },
        source: "lambda",
      } as any),
  ],
  // Offloaded storage: GC (#179)
  [
    "BlobGc.reap",
    () => withBlobs(Effect.flatMap(collector(), (gc) => gc.reap(superseded))),
    seedAttachment,
  ],
  [
    "BlobGc.sweep",
    () =>
      withBlobs(
        Effect.flatMap(collector(), (gc) => gc.sweep("Attachments", { attachmentId: "a-1" })),
      ),
    seedAttachment,
  ],
  [
    "BlobGc.sweepPartition",
    () =>
      withBlobs(
        Effect.flatMap(collector(), (gc) => gc.sweepPartition("Bulletins", { bulletinId: "b-1" })),
      ),
    seedBulletin,
  ],
  [
    "BlobGc.sweepStore",
    () => withBlobs(Effect.flatMap(collector(), (gc) => Stream.runDrain(gc.sweepStore()))),
    seedAttachment,
  ],
  // Change-feed checkpoints
  ...checkpointCases([
    ["CheckpointStore.load", (store) => store.load(feed)],
    ["CheckpointStore.commit", (store) => store.commit(feed, "shard-1", { _tag: "Finished" })],
    ["CheckpointStore.acquireLease", (store) => store.acquireLease(feed, "a", lease)],
    ["CheckpointStore.renewLease", (store) => store.renewLease(feed, "a", lease)],
    ["CheckpointStore.releaseLease", (store) => store.releaseLease(feed, "a")],
  ]),
]

tableIndexes.set("shop-table", {
  ...indexesOf(Table.definition(MainTable)),
  // The aggregate's collection index (the aggregate isn't registered on this table, so the table's
  // definition doesn't hold it) and the stream's index (`EventStore.indexDefinitions` emits it).
  lsi1: { pk: "pk", sk: "lsi1sk" },
  gsiList: { pk: "gsiListPk", sk: "gsiListSk" },
})
beforeEach(() => {
  resetStore()
  blobs = BlobStore.memory()
})

describe("consumed-capacity coverage", () => {
  for (const [operation, run, setup] of cases) {
    it.effect(`${operation} reports under its own name`, () =>
      Effect.gen(function* () {
        const layer = baseLayer()
        const bound = yield* bindAll.pipe(Effect.provide(layer))
        if (setup !== undefined) yield* setup(bound).pipe(Effect.provide(layer), Effect.orDie)
        const { reports, onOperation } = collectReports()
        yield* run(bound).pipe(
          Effect.exit,
          Effect.provide(ConsumedCapacity.layer({ onOperation })),
          Effect.provide(layer),
        )
        const names = reports.map((report) => report.operation)
        expect(names.filter((name) => name.startsWith("DynamoClient."))).toEqual([])
        expect(names).toEqual([operation])
      }),
    )
  }
})

describe("consumed-capacity targets", () => {
  it.effect("a no-op update's read, and a raced purge's retries, report under the op (#132)", () =>
    Effect.gen(function* () {
      const layer = baseLayer()
      const bound = yield* bindAll.pipe(Effect.provide(layer))
      yield* seedOrder(bound).pipe(Effect.provide(layer), Effect.orDie)
      yield* seedCustomer(bound).pipe(Effect.provide(layer), Effect.orDie)
      const { reports, onOperation } = collectReports()
      yield* Effect.gen(function* () {
        yield* bound.db.entities.Customers.update({ customerId: "cu-1" })
          .set({})
          .returnValues("none")
        yield* bound.db.entities.Customers.update({ customerId: "cu-1" })
          .set({})
          .condition({ email: "a@x.io" })
        yield* losingEveryRace(bound.db.entities.Customers.purge({ customerId: "cu-1" })).pipe(
          Effect.ignore,
        )
      }).pipe(Effect.provide(ConsumedCapacity.layer({ onOperation })), Effect.provide(layer))
      expect(
        reports.map((report) => [report.operation, report.requestsByCommand.TransactWriteItems]),
      ).toEqual([
        ["Entity.update", undefined],
        ["Entity.update", undefined],
        ["Entity.purge", 3],
      ])
      expect(reports[0]!.requestsByCommand).toEqual({ GetItem: 1 })
      expect(reports[1]!.requestsByCommand).toEqual({ UpdateItem: 1 })
    }),
  )

  it.effect("an aggregate's multi-group update and fenced delete are one report each (#168)", () =>
    Effect.gen(function* () {
      const layer = baseLayer()
      yield* seedShipment().pipe(Effect.provide(layer), Effect.orDie)
      const { reports, onOperation } = collectReports()
      yield* Effect.andThen(relabelShipment(), Shipments.delete({ shipmentId: "s-1" })).pipe(
        Effect.provide(ConsumedCapacity.layer({ onOperation })),
        Effect.provide(layer),
      )
      expect(reports.map((report) => report.operation)).toEqual([
        "Aggregate.update",
        "Aggregate.delete",
      ])
      // Three groups changed, one transaction; the root first, then one read, then the batch.
      expect(reports[0]!.requestsByCommand).toEqual({ Query: 1, TransactWriteItems: 1 })
      expect(reports[1]!.requestsByCommand).toEqual({ DeleteItem: 1, Query: 1, BatchWriteItem: 1 })
    }),
  )

  it.effect("a skip-scan's probes and reads are one Entity.query report (#171)", () =>
    Effect.gen(function* () {
      const layer = baseLayer()
      const bound = yield* bindAll.pipe(Effect.provide(layer))
      yield* seedOrder(bound).pipe(Effect.provide(layer), Effect.orDie)
      const { reports, onOperation } = collectReports()
      const query = bound.db.entities.Orders.byCustomerTotal({ customerId: "c-1" }).within({
        orderId: { gte: "o-0" },
      })
      const items = yield* query
        .collect()
        .pipe(Effect.provide(ConsumedCapacity.layer({ onOperation })), Effect.provide(layer))
      expect(items.map((order) => order.orderId)).toEqual(["o-1"])
      // A probe finds the one tuple, its read, then a probe that finds none.
      expect(reports.map((report) => [report.operation, report.index])).toEqual([
        ["Entity.query", "byCustomerTotal"],
      ])
      expect(reports[0]!.requestsByCommand).toEqual({ Query: 3 })
    }),
  )

  it.effect(
    "a planned list's probes, reads and assembly are one Aggregate.list report (#305)",
    () =>
      Effect.gen(function* () {
        const layer = baseLayer()
        yield* Effect.forEach(
          [
            ["l-1", "eu", "a"],
            ["l-2", "eu", "c"],
            ["l-3", "us", "c"],
          ] as const,
          ([listingId, region, day]) => Listings.create({ listingId, region, day }),
        ).pipe(Effect.provide(layer), Effect.orDie)
        const { reports, onOperation } = collectReports()
        const run = <A, E>(effect: Effect.Effect<A, E, DynamoClient | Table.TableConfig>) =>
          effect.pipe(
            Effect.provide(ConsumedCapacity.layer({ onOperation })),
            Effect.provide(layer),
          )
        const options = { within: { day: { gte: "b" } } }
        // `explainList` sends nothing, so it reports nothing.
        expect((yield* run(Listings.explainList(undefined, options))).plan).toBe("skip-scan")
        const result = yield* run(Listings.list(undefined, options))
        expect(result.data.map((listing) => listing.listingId)).toEqual(["l-2", "l-3"])
        expect(reports.map((report) => report.operation)).toEqual(["Aggregate.list"])
        // Probe eu, read it, probe us, read it, a probe that finds none; then two assembly reads.
        expect(reports[0]!.requestsByCommand).toEqual({ Query: 7 })
      }),
  )

  it.effect("a Z-order plan's concurrent range reads are one Entity.query report (#171)", () =>
    Effect.gen(function* () {
      const layer = baseLayer()
      const bound = yield* bindAll.pipe(Effect.provide(layer))
      yield* seedParcels(bound).pipe(Effect.provide(layer), Effect.orDie)
      const { reports, onOperation } = collectReports()
      const items = yield* parcelBox(bound)
        .collect()
        .pipe(Effect.provide(ConsumedCapacity.layer({ onOperation })), Effect.provide(layer))
      expect(items.length).toBe(8)
      expect(reports.map((report) => [report.operation, report.index])).toEqual([
        ["Entity.query", "byDepot"],
      ])
      // One read per range — [6, 7], [12, 15], [36, 37] — and no implicit root.
      expect(reports[0]!.requestsByCommand).toEqual({ Query: 3 })
    }),
  )

  it.effect("a stream's queries report under the stream name, as its operations do", () =>
    Effect.gen(function* () {
      const layer = baseLayer()
      yield* seedLedger().pipe(Effect.provide(layer), Effect.orDie)
      const { reports, onOperation } = collectReports()
      yield* Effect.gen(function* () {
        yield* Ledgers.read({ ledgerId: "l-1" })
        yield* Query.collect(Ledgers.query.events({ ledgerId: "l-1" }))
        yield* Query.collect(Ledgers.query.index("byAmount", { ledgerId: "l-1" }))
        yield* Stream.runCollect(yield* Query.paginate(Ledgers.query.events({ ledgerId: "l-1" })))
        yield* Query.count(Ledgers.query.events({ ledgerId: "l-1" }))
      }).pipe(Effect.provide(ConsumedCapacity.layer({ onOperation })), Effect.provide(layer))
      expect(reports.map((report) => [report.operation, report.target])).toEqual([
        ["EventStream.read", "Ledger"],
        ["Query.collect", "Ledger"],
        ["Query.collect", "Ledger"],
        ["Query.paginate", "Ledger"],
        ["Query.count", "Ledger"],
      ])
    }),
  )
})
