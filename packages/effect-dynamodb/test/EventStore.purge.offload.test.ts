import { describe, expect, it } from "@effect/vitest"
import * as DynamoSchema from "@effect-dynamodb/schema/DynamoSchema.js"
import { Cause, Effect, Exit, Layer } from "effect"
import { TestClock } from "effect/testing"
import { beforeEach } from "vitest"
import { BlobStore } from "../src/BlobStore.js"
import * as EventStore from "../src/EventStore.js"
import * as Table from "../src/Table.js"
import { InMemoryClient, resetStore } from "./helpers/InMemoryTables.js"
import { mockDynamoClientLayer } from "./helpers/MockDynamoClient.js"
import { at, empty, id, Main, pause } from "./helpers/StreamPurge.js"
import { Files, mixed, offloading, offloadSuite } from "./helpers/StreamPurgeOffload.js"

let sequence = 0
beforeEach(resetStore)

describe("stream purge with offloaded data and state", () => {
  offloadSuite(
    (body) => body(`files-${sequence++}`).pipe(Effect.provide(InMemoryClient, { local: true })),
    (prefix) => BlobStore.layerMemory({ prefix }),
  )

  it.effect("deletes named and listed own immutable keys with empty versions", () => {
    const store = BlobStore.memory({ versioning: "keyPerWrite" })
    return Effect.gen(function* () {
      yield* mixed
      // The superseded snapshot is only reachable by listing.
      yield* Files.writeSnapshot(id, { n: 6, text: "large".repeat(100) }, 6)
      const { versions } = store.inspect()
      expect(versions).toHaveLength(6)
      expect(versions.every(({ ref }) => ref.version === "")).toBe(true)
      yield* TestClock.adjust("2 hours")
      expect(yield* Files.purge(id, { deleteForeign: { fromTables: ["source"] } })).toMatchObject({
        ...empty,
        versions: { listed: 1, deleted: 6, retainedYoung: 0 },
        foreign: [],
      })
      expect(store.inspect().versions).toEqual([])
    }).pipe(
      Effect.provide(
        Layer.mergeAll(InMemoryClient, Main.layer({ name: "main" }), BlobStore.layer(store)),
        { local: true },
      ),
    )
  })

  it.effect("does not upload, resolve, list or delete anything before committing the fence", () => {
    const store = BlobStore.memory()
    return Effect.gen(function* () {
      yield* mixed
      const before = store.inspect()
      const held = yield* pause(Files.purge(id), at("fence"))
      expect(store.inspect().calls).toEqual(before.calls)
      expect(yield* held.resume).toMatchObject(empty)
      expect(store.inspect().calls).toMatchObject({ get: 0, put: 5, list: 1, delete: 2 })
      expect(store.inspect().versions).toEqual([])
    }).pipe(
      Effect.provide(
        Layer.mergeAll(InMemoryClient, Main.layer({ name: "main" }), BlobStore.layer(store)),
        { local: true },
      ),
    )
  })

  it.effect("a missing store is EDD-9115 at bind and first use, before any request", () =>
    Effect.gen(function* () {
      const bind = yield* Effect.exit(Effect.asVoid(EventStore.bind(Files)))
      const direct = yield* Effect.exit(Effect.asVoid(Files.purge(id)))
      for (const result of [bind, direct]) {
        expect(
          Exit.isFailure(result) && Cause.hasDies(result.cause) && Cause.pretty(result.cause),
        ).toContain("[EDD-9115]")
      }
    }).pipe(
      Effect.provide(Layer.merge(mockDynamoClientLayer({}), Main.layer({ name: "main" })), {
        local: true,
      }),
    ),
  )

  it.effect("the unescaped negative case is EDD-9146 before any read or store call", () => {
    const table = Table.make({
      schema: DynamoSchema.make({ name: "unescaped", version: 1, escapeKeys: false }),
      entities: {},
    })
    const invalid = EventStore.makeStream({ ...offloading, table })
    const store = BlobStore.memory()
    return Effect.gen(function* () {
      const bound = yield* Effect.exit(EventStore.bind(invalid))
      expect(
        Exit.isFailure(bound) && Cause.hasDies(bound.cause) && Cause.pretty(bound.cause),
      ).toContain("[EDD-9146]")
      const error = yield* invalid.purge(id).pipe(Effect.flip)
      expect(error._tag).toBe("ValidationError")
      if (error._tag === "ValidationError") expect(String(error.cause)).toContain("[EDD-9146]")
      expect(store.inspect().calls).toMatchObject({ list: 0, get: 0, delete: 0 })
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          mockDynamoClientLayer({}),
          table.layer({ name: "negative" }),
          BlobStore.layer(store),
        ),
        { local: true },
      ),
    )
  })
})
