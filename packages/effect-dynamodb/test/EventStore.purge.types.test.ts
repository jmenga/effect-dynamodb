import { expect, it } from "@effect/vitest"
import type { UncoveredForeignVersions } from "@effect-dynamodb/schema"
import * as DynamoModel from "@effect-dynamodb/schema/DynamoModel.js"
import * as DynamoSchema from "@effect-dynamodb/schema/DynamoSchema.js"
import type {
  BlobStoreError,
  TransactionCancelled,
  ValidationError,
  VersionConflict,
} from "@effect-dynamodb/schema/Errors.js"
import { Effect, Layer, Schema } from "effect"
import { expectTypeOf } from "vitest"
import { type BlobRef, BlobStore } from "../src/BlobStore.js"
import type { DynamoClient, DynamoClientError } from "../src/DynamoClient.js"
import * as EventStore from "../src/EventStore.js"
import * as Table from "../src/Table.js"
import { InMemoryClient, resetStore } from "./helpers/InMemoryTables.js"

class Added extends Schema.TaggedClass<Added>()("Added", { n: Schema.Number }) {}
const table = Table.make({
  schema: DynamoSchema.make({ name: "purge", version: 1, escapeKeys: true }),
  entities: {},
})
const base = { table, events: [Added], streamId: { composite: ["id"] } } as const
const packed = DynamoModel.Packed({ format: "json", external: { threshold: 1024 } })
const Plain = EventStore.makeStream({ ...base, streamName: "Plain" })
const Data = EventStore.makeStream({ ...base, streamName: "Data", storedAs: { data: packed } })
const State = EventStore.makeStream({
  ...base,
  streamName: "State",
  snapshot: { schema: Schema.Struct({ n: Schema.Number }), storedAs: packed },
})
type Failure = DynamoClientError | TransactionCancelled | VersionConflict | ValidationError
const id = { id: "a" }

it.effect("purge preserves the stream id, error and service types on both handles", () =>
  Effect.gen(function* () {
    resetStore()
    const options: EventStore.PurgeOptions = {
      maxRows: 1,
      expectedVersion: 0,
      deleteForeign: { fromTables: ["source", "earlier"] as const },
      onForeign: "fail",
    }
    expectTypeOf(options.onForeign).toEqualTypeOf<"report" | "fail" | undefined>()
    expectTypeOf(options.deleteForeign).toEqualTypeOf<
      { readonly fromTables: ReadonlyArray<string> } | undefined
    >()
    const inline = Plain.purge(id, options)
    expectTypeOf<Effect.Error<typeof inline>>().toEqualTypeOf<Failure>()
    expectTypeOf<Effect.Services<typeof inline>>().toEqualTypeOf<DynamoClient | Table.TableConfig>()
    expectTypeOf<Effect.Success<typeof inline>>().toEqualTypeOf<EventStore.PurgeReport>()
    const report = yield* inline
    expectTypeOf(report.foreign).toEqualTypeOf<ReadonlyArray<BlobRef>>()
    expectTypeOf<UncoveredForeignVersions["refs"]>().toEqualTypeOf<ReadonlyArray<BlobRef>>()
    expect(report.complete).toBe(true)

    const data = Data.purge(id, { onForeign: "fail" })
    const state = State.purge(id, { onForeign: "report" })
    expectTypeOf<Effect.Error<typeof data>>().toEqualTypeOf<Failure | BlobStoreError>()
    expectTypeOf<Effect.Error<typeof state>>().toEqualTypeOf<Failure | BlobStoreError>()
    yield* data
    yield* state
    const bound = (yield* EventStore.bind(Plain)).purge(id, { onForeign: undefined })
    const external = (yield* EventStore.bind(Data)).purge(id, options)
    expectTypeOf<Effect.Services<typeof bound>>().toEqualTypeOf<never>()
    expectTypeOf<Effect.Services<typeof external>>().toEqualTypeOf<never>()
    expectTypeOf<Effect.Error<typeof bound>>().toEqualTypeOf<Failure>()
    expectTypeOf<Effect.Error<typeof external>>().toEqualTypeOf<Failure | BlobStoreError>()
    yield* bound
    yield* external
  }).pipe(
    Effect.provide(
      Layer.mergeAll(InMemoryClient, table.layer({ name: "types" }), BlobStore.layerMemory()),
      { local: true },
    ),
  ),
)

it("rejects unknown options, boolean deleteForeign, invalid sources and misspelled ids", () => {
  // @ts-expect-error maxRows counts sentinels as well as events
  const events: EventStore.PurgeOptions = { maxEvents: 2 }
  // @ts-expect-error foreign is a report field
  const copied: EventStore.PurgeOptions = { foreign: "delete" }
  // @ts-expect-error onForeign accepts only "report" or "fail"
  const skipped: EventStore.PurgeOptions = { onForeign: "skip" }
  // @ts-expect-error deleting foreign versions requires named source tables
  const invalid: EventStore.PurgeOptions = { deleteForeign: true }
  // @ts-expect-error omit deleteForeign to keep all foreign versions
  const keep: EventStore.PurgeOptions = { deleteForeign: false }
  // @ts-expect-error fromTables is required
  const missing: EventStore.PurgeOptions = { deleteForeign: {} }
  // @ts-expect-error each source table name must be a string
  const wrongName: EventStore.PurgeOptions = { deleteForeign: { fromTables: [1] } }
  // @ts-expect-error the id is the same one append accepts
  const badId: Parameters<typeof Plain.purge>[0] = { other: "x" }
  expectTypeOf(events).toEqualTypeOf<EventStore.PurgeOptions>()
  expectTypeOf(copied).toEqualTypeOf<EventStore.PurgeOptions>()
  expectTypeOf(skipped).toEqualTypeOf<EventStore.PurgeOptions>()
  expectTypeOf(invalid).toEqualTypeOf<EventStore.PurgeOptions>()
  expectTypeOf(keep).toEqualTypeOf<EventStore.PurgeOptions>()
  expectTypeOf(missing).toEqualTypeOf<EventStore.PurgeOptions>()
  expectTypeOf(wrongName).toEqualTypeOf<EventStore.PurgeOptions>()
  expectTypeOf(badId).toEqualTypeOf<{ readonly id: string }>()
})
