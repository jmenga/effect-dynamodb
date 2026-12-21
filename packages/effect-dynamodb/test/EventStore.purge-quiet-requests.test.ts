/**
 * #308 must add no request, condition or other field to a writer or reader.
 * The fixture was recorded once with this program importing the published
 * effect-dynamodb and @effect-dynamodb/schema 1.52.0. Never regenerate it.
 */
import { readFileSync } from "node:fs"
import { expect, it } from "@effect/vitest"
import { Effect, Layer, Schema } from "effect"
import { TestClock } from "effect/testing"
import { DynamoSchema, Entity, EventStore, Table } from "../src/index.js"
import { makeRecordingTable } from "./helpers/RecordingTable.js"

class Added extends Schema.TaggedClass<Added>()("Added", { n: Schema.Number }) {}
const total = Schema.Struct({ n: Schema.Number })
const Heads = Entity.make({
  entityType: "Head",
  model: Schema.Struct({ id: Schema.String, at: Schema.Number }),
  primaryKey: { pk: { field: "pk", composite: ["id"] }, sk: { field: "sk", composite: [] } },
})
const Main = Table.make({
  schema: DynamoSchema.make({ name: "quiet", version: 1, escapeKeys: true }),
  entities: { Heads },
})
const base = {
  table: Main,
  events: [Added],
  streamId: { composite: ["id"] },
} as const
const Plain = EventStore.makeStream({
  ...base,
  streamName: "Plain",
  indexes: { byN: { index: "lsi1", sk: "lsi1sk", key: (event: Added) => String(event.n) } },
})
const Inline = EventStore.makeStream({
  ...base,
  streamName: "Inline",
  snapshot: { schema: total, mode: "inline" },
})
const After = EventStore.makeStream({
  ...base,
  streamName: "After",
  snapshot: { schema: total, every: 1 },
})
const decider: EventStore.Decider<typeof total.Type, number, Added, never> = {
  initialState: { n: 0 },
  decide: (n) => Effect.succeed([new Added({ n })]),
  evolve: (s, event) => ({ n: s.n + event.n }),
}

const exercise = Effect.gen(function* () {
  yield* TestClock.setTime(Date.UTC(2026, 0, 1))
  const id = { id: "x #1" }
  const added = new Added({ n: 2 })
  yield* Plain.append(id, [added], 0)
  yield* Plain.append(id, [added, added], 1)
  yield* Plain.append(id, [added], 3, { headProof: "none" })
  yield* Plain.append(id, [added], 4, {
    headProof: { additionalItem: 0 },
    additionalItems: [Heads.create({ id: id.id, at: 5 })],
  })
  yield* EventStore.commandHandler(decider, Plain, { headProof: { additionalItem: 0 } })(id, 2, {
    additionalItems: [Heads.put({ id: id.id, at: 6 }).pipe(Heads.condition({ at: 5 }))],
  })
  yield* Inline.append(id, [added], 0, { snapshot: { n: 2 }, headProof: "snapshot" })
  yield* Inline.append(id, [added], 1, {
    snapshot: { n: 4 },
    headProof: "snapshot",
    additionalItems: [Plain.appendOp(id, [added], 6, { seal: true })],
  })
  const handle = EventStore.commandHandler(decider, Inline, {
    headProof: "snapshot",
    verifySnapshot: false,
    idempotency: { ttl: "1 hour" },
  })
  yield* handle(id, 2, { commandId: "again" })
  yield* Inline.append(id, [added], 3, {
    snapshot: { n: 8 },
    seal: true,
    idempotency: { commandId: "last" },
  })
  expect((yield* handle(id, 2, { commandId: "last" }).pipe(Effect.flip))._tag).toBe(
    "DuplicateCommand",
  )
  expect((yield* EventStore.commandHandler(decider, Inline)(id, 1).pipe(Effect.flip))._tag).toBe(
    "StreamSealed",
  )
  expect((yield* EventStore.commandHandler(decider, Plain)(id, 1).pipe(Effect.flip))._tag).toBe(
    "StreamSealed",
  )
  yield* EventStore.commandHandler(decider, After)(id, 2)
  yield* After.append(id, [added], 1)
  yield* After.writeSnapshot(id, { n: 4 }, 2)
  yield* Plain.read(id)
  yield* Plain.readFrom(id, 1, { consistentRead: true })
  yield* Plain.currentVersion(id)
  yield* Inline.readLatest(id)
  yield* Inline.readLatest(id, { verifySnapshot: false })
  yield* After.readSnapshot(id)
  yield* Plain.readIndex("byN", id)
})

it.effect(
  "append, appendOp, commandHandler, snapshots and reads send 1.52.0's exact requests",
  () =>
    Effect.gen(function* () {
      const table = makeRecordingTable({ indexes: { lsi1: { pk: "pk", sk: "lsi1sk" } } })
      yield* exercise.pipe(
        Effect.provide(Layer.merge(table.layer, Main.layer({ name: "quiet" })), { local: true }),
      )
      const actual = JSON.stringify(
        table.requests,
        (key, value) => {
          if (key === "ClientRequestToken") return "<token>"
          if (key === "__edd_wt__") return { S: "<write-token>" }
          return value
        },
        2,
      )
      const fixture = new URL("./fixtures/stream-requests-1.52.0.json", import.meta.url)
      expect(`${actual}\n`).toBe(readFileSync(fixture, "utf8"))
    }),
)
