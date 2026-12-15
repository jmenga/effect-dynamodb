import type { TransactWriteItemsCommandOutput } from "@aws-sdk/client-dynamodb"
import { describe, expect, it } from "@effect/vitest"
import { Compression } from "@effect-dynamodb/schema/Compression.js"
import * as DynamoModel from "@effect-dynamodb/schema/DynamoModel.js"
import * as DynamoSchema from "@effect-dynamodb/schema/DynamoSchema.js"
import { DynamoError } from "@effect-dynamodb/schema/Errors.js"
import { Cause, Effect, Exit, Layer, Schema } from "effect"
import { beforeEach, vi } from "vitest"
import { BlobStore } from "../src/BlobStore.js"
import * as ConsumedCapacity from "../src/ConsumedCapacity.js"
import * as ZlibCompression from "../src/compression/zlib.js"
import * as Entity from "../src/Entity.js"
import * as EventStore from "../src/EventStore.js"
import * as Offload from "../src/Offload.js"
import * as Table from "../src/Table.js"
import * as Transaction from "../src/Transaction.js"
import { collectReports } from "./helpers/CapacityMock.js"
import {
  calls,
  InMemoryClient,
  rejection,
  resetCalls,
  resetStore,
  sent,
  store,
} from "./helpers/InMemoryTables.js"
import { mockDynamoClientLayer, mockOutput } from "./helpers/MockDynamoClient.js"

class Note extends Schema.Class<Note>("Note")({ id: Schema.String, text: Schema.String }) {}

const primaryKey = {
  pk: { field: "pk", composite: ["id"] },
  sk: { field: "sk", composite: [] },
} as const
const external = DynamoModel.Packed({ format: "json", external: { threshold: 1 } })
const Notes = Entity.make({ model: Note, entityType: "Note", primaryKey })
const Drafts = Entity.make({ model: Note, entityType: "Draft", primaryKey, versioned: true })
const Files = Entity.make({
  model: DynamoModel.configure(Schema.Struct({ id: Schema.String, body: Note }), {
    body: { storedAs: external },
  }),
  entityType: "File",
  primaryKey,
})
const Main = Table.make({
  schema: DynamoSchema.make({ name: "notes", version: 1, escapeKeys: true }),
  entities: { Notes, Drafts, Files },
})

class Edited extends Schema.TaggedClass<Edited>()("Edited", { text: Schema.String }) {}

const stream = { table: Main, events: [Edited], streamId: { composite: ["id"] } } as const
const Edits = EventStore.makeStream({ ...stream, streamName: "Edits" })
const Packed = EventStore.makeStream({
  ...stream,
  streamName: "Packed",
  storedAs: { data: DynamoModel.Packed({ format: "json" }) },
})
const Inline = EventStore.makeStream({
  ...stream,
  streamName: "Inline",
  snapshot: { schema: Schema.Struct({ text: Schema.String }), mode: "inline" },
})
const Large = EventStore.makeStream({
  ...stream,
  streamName: "Large",
  storedAs: { data: external },
})
const Compressed = EventStore.makeStream({
  ...stream,
  streamName: "Compressed",
  storedAs: { data: DynamoModel.Packed({ format: "json", compression: { codec: "gzip" } }) },
})

const id = { id: "one" }
const note = { ...id, text: "first" }
const edit = new Edited({ text: "first" })
const table = Main.layer({ name: "notes" })
const TestLayer = Layer.merge(table, InMemoryClient)

beforeEach(() => resetStore())

describe("Transaction.transactWriteAppends (#306)", () => {
  it.effect(
    "sends the same check, events and sealed snapshot as additionalItems, bound or unbound",
    () =>
      Effect.gen(function* () {
        const bound = yield* EventStore.bind(Inline)
        const events = [edit, new Edited({ text: "last" })]
        const options = { seal: true, snapshot: { text: "last" } }
        for (const inner of [Inline, bound]) {
          const op = inner.appendOp(id, events, 1, options)
          resetStore()
          yield* Inline.append(id, [edit], 0, { snapshot: { text: "first" } })
          yield* Edits.append(id, [edit], 0, { additionalItems: [op] })
          const expected = sent.transactWriteItems.at(-1)!.TransactItems!.slice(1)
          expect(expected).toHaveLength(4)
          expect(expected[0]!.ConditionCheck).toBeDefined()
          expect(expected.map((item) => item.Put?.Item?.__edd_sealed__?.BOOL)).toEqual([
            undefined,
            undefined,
            true,
            true,
          ])

          resetStore()
          yield* Inline.append(id, [edit], 0, { snapshot: { text: "first" } })
          resetCalls()
          yield* Transaction.transactWriteAppends([Notes.put(note), op])
          expect(sent.transactWriteItems).toHaveLength(1)
          expect(sent.transactWriteItems[0]!.TransactItems!.slice(1)).toEqual(expected)
        }
      }).pipe(Effect.provide(TestLayer, { local: true })),
  )

  it.effect(
    "keeps every cancellation position when the plain item, nested check or both fail",
    () =>
      Effect.gen(function* () {
        for (const [plain, nested] of [
          [true, true],
          [true, false],
          [false, true],
        ] as const) {
          resetStore()
          if (plain) yield* Notes.put(note)
          if (!nested) yield* Edits.append(id, [edit], 0)
          const before = new Map(store)
          const error = yield* Transaction.transactWriteAppends([
            Notes.create(note),
            Edits.appendOp(id, [edit, edit], 1),
          ]).pipe(Effect.flip)
          expect(error).toMatchObject({
            _tag: "TransactionCancelled",
            reasons: [
              { code: plain ? "ConditionalCheckFailed" : "None" },
              { code: nested ? "ConditionalCheckFailed" : "None" },
              { code: "None" },
              { code: "None" },
            ],
          })
          expect(store).toEqual(before)
        }
      }).pipe(Effect.provide(TestLayer, { local: true })),
  )

  it.effect("does not retry a guarded put's lost race when the nested check also fails", () =>
    Effect.gen(function* () {
      rejection.next = 1
      const error = yield* Transaction.transactWriteAppends([
        Drafts.put(note),
        Edits.appendOp(id, [edit], 1),
      ]).pipe(Effect.flip)
      expect(error).toMatchObject({
        _tag: "TransactionCancelled",
        reasons: [
          { code: "ConditionalCheckFailed" },
          { code: "ConditionalCheckFailed" },
          { code: "None" },
        ],
      })
      expect(calls.transactWriteItems).toBe(1)
      expect(store.size).toBe(0)
    }).pipe(Effect.provide(TestLayer, { local: true })),
  )

  it.effect("rebuilds after a guarded put loses alone and reuses the nested event's upload", () =>
    Effect.gen(function* () {
      const blobs = BlobStore.memory()
      const op = Large.appendOp(id, [edit], 0)
      const build = vi.spyOn(op, "_build")
      rejection.next = 1
      yield* Transaction.transactWriteAppends([Drafts.put(note), op]).pipe(
        Effect.provide(BlobStore.layer(blobs), { local: true }),
      )
      expect(build).toHaveBeenCalledTimes(2)
      expect(calls.getItem).toBe(2)
      expect(sent.transactWriteItems).toHaveLength(2)
      expect(sent.transactWriteItems[1]!.TransactItems![1]).toEqual(
        sent.transactWriteItems[0]!.TransactItems![1],
      )
      expect(blobs.inspect().calls.put).toBe(1)
      expect(blobs.inspect().versions).toHaveLength(1)
      expect(store.size).toBe(2)
    }).pipe(Effect.provide(TestLayer, { local: true })),
  )

  it.effect("diagnoses the expanded count after rejection and names nested appends", () =>
    Effect.gen(function* () {
      const events = Array.from({ length: 100 }, () => edit)
      const error = yield* Transaction.transactWriteAppends([Edits.appendOp(id, events, 1)]).pipe(
        Effect.flip,
      )
      expect(sent.transactWriteItems[0]!.TransactItems).toHaveLength(101)
      expect(Transaction.isTooManyItems(error)).toBe(true)
      expect(String(error.cause)).toContain("1 operation(s) expanded to 101 items")
      expect(String(error.cause)).toContain("checks, events and snapshots of nested appends")
      expect(store.size).toBe(0)
    }).pipe(Effect.provide(TestLayer, { local: true })),
  )

  it.effect("charges the whole request to one Transaction.transactWrite operation", () =>
    Effect.gen(function* () {
      const { reports, onOperation } = collectReports()
      const client = mockDynamoClientLayer({
        transactWriteItems: () =>
          Effect.succeed(
            mockOutput<TransactWriteItemsCommandOutput>({
              ConsumedCapacity: [{ TableName: "notes", CapacityUnits: 6 }],
            }),
          ),
      })
      yield* Transaction.transactWriteAppends([
        Notes.put(note),
        Edits.appendOp(id, [edit, edit], 0),
      ]).pipe(
        Effect.provide(Layer.mergeAll(table, client, ConsumedCapacity.layer({ onOperation })), {
          local: true,
        }),
      )
      expect(reports).toMatchObject([
        {
          operation: "Transaction.transactWrite",
          requests: 1,
          requestsByCommand: { TransactWriteItems: 1 },
          capacityUnits: 6,
          nested: [],
        },
      ])
    }),
  )

  it.effect("deletes an entity upload only when the client marks the failure as not sent", () =>
    Effect.gen(function* () {
      for (const marked of [false, true]) {
        const blobs = BlobStore.memory()
        const reports: Array<Offload.UnsettledUpload> = []
        const observer = Offload.layerObserver({
          onUnsettled: (upload) =>
            Effect.sync(() => {
              reports.push(upload)
            }),
        })
        const failure = new DynamoError({ operation: "TransactWriteItems", cause: "stopped" })
        const client = mockDynamoClientLayer({
          transactWriteItems: () =>
            Effect.fail(marked ? Transaction.markNotSent(failure) : failure),
        })
        const error = yield* Transaction.transactWriteAppends([
          Files.put({ ...id, body: note }),
        ]).pipe(
          Effect.flip,
          Effect.provide(Layer.mergeAll(table, client, BlobStore.layer(blobs), observer), {
            local: true,
          }),
        )
        expect(error).toBe(failure)
        expect(blobs.inspect().calls.put).toBe(1)
        expect(blobs.inspect().versions).toHaveLength(marked ? 0 : 1)
        expect(reports.map((report) => report.reason)).toEqual(marked ? [] : ["inDoubt"])
      }
    }),
  )

  it.effect(
    "keeps the table tag and exposes first-use checks only for unbound streams needing services",
    () =>
      Effect.gen(function* () {
        for (const inner of [Edits, Packed]) {
          const op = inner.appendOp(id, [edit], 0)
          expect(op._tableTag).toBe(Main.Tag)
          expect(op._check).toBeUndefined()
        }
        for (const [op, code] of [
          [Large.appendOp(id, [edit], 0), "EDD-9115"],
          [Compressed.appendOp(id, [edit], 0), "EDD-9078"],
        ] as const) {
          expect(op._tableTag).toBe(Main.Tag)
          const exit = yield* Effect.exit(op._check!)
          expect(Exit.isFailure(exit) && String(Cause.squash(exit.cause))).toContain(code)
        }
        const bound = yield* Effect.all([
          EventStore.bind(Edits),
          EventStore.bind(Large),
          EventStore.bind(Compressed),
        ]).pipe(
          Effect.provide(
            Layer.merge(BlobStore.layerMemory(), Compression.layer([ZlibCompression.gzip()])),
            { local: true },
          ),
        )
        for (const inner of bound) {
          const op = inner.appendOp(id, [edit], 0)
          expect(op._tableTag).toBe(Main.Tag)
          expect(op._check).toBeUndefined()
        }
      }).pipe(Effect.provide(TestLayer, { local: true })),
  )
})
