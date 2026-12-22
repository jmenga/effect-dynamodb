/**
 * The same stream and forced interleavings on InMemoryClient and DynamoDB
 * Local. Each test gets an empty table. Only the purge's client is gated.
 */
import type { AttributeValue, TransactWriteItemsCommandInput } from "@aws-sdk/client-dynamodb"
import { expect, it } from "@effect/vitest"
import * as DynamoSchema from "@effect-dynamodb/schema/DynamoSchema.js"
import { DynamoError } from "@effect-dynamodb/schema/Errors.js"
import { Clock, Deferred, Effect, Fiber, Option, Schema } from "effect"
import { TestClock } from "effect/testing"
import { DynamoClient, type DynamoClientService } from "../../src/DynamoClient.js"
import * as Entity from "../../src/Entity.js"
import * as EventStore from "../../src/EventStore.js"
import { itemBytes } from "../../src/internal/ItemSize.js"
import { fromAttributeMap } from "../../src/Marshaller.js"
import * as Query from "../../src/Query.js"
import * as Table from "../../src/Table.js"
import { type Around, gatedClient } from "./GatedClient.js"
import { awsTransactionCanceled, DDB_ITEM_SIZE_UPDATE } from "./MockDynamoClient.js"

export type OnTable = (
  body: (name: string) => Effect.Effect<void, unknown, DynamoClient>,
) => Effect.Effect<void, unknown>

const schema = DynamoSchema.make({ name: "purge", version: 1, escapeKeys: true })
const Proofs = Entity.make({
  model: Schema.Struct({ id: Schema.String, head: Schema.Number }),
  entityType: "Proof",
  primaryKey: { pk: { field: "pk", composite: ["id"] }, sk: { field: "sk", composite: [] } },
})
export const Main = Table.make({ schema, entities: { Proofs } })
class Added extends Schema.TaggedClass<Added>()("Added", {
  n: Schema.Number,
  text: Schema.String,
}) {}
export const event = (n: number, text = "") => new Added({ n, text })
export const state = Schema.Struct({ n: Schema.Number, text: Schema.String })
export const base = {
  table: Main,
  streamName: "Totals",
  events: [Added],
  streamId: { composite: ["id"] },
} as const
export const Inline = EventStore.makeStream({
  ...base,
  snapshot: { schema: state, mode: "inline" },
})
export const Plain = EventStore.makeStream(base)
export const id = { id: "One #1" }
export const pk = "$purge#v1#totals#one%20%231"
export const sk = (n: number) => `$purge#v1#totals.event_1#${String(n).padStart(10, "0")}`
export const snap = "$purge#v1#totals.snapshot"
export const command = "$purge#v1#totals.command#"
export const empty = { complete: true, recreated: false }
const recreated = { complete: true, recreated: true }
export const consistent = { consistentRead: true } as const

export const withGate = <A, E, R>(effect: Effect.Effect<A, E, R>, around: Around) =>
  Effect.flatMap(DynamoClient, (client) =>
    Effect.provideService(effect, DynamoClient, gatedClient(client, around)),
  )

type Phase = "fence" | "piece" | "closing" | "strays"
export const phase = (input: TransactWriteItemsCommandInput): Phase => {
  const tx = input.TransactItems!
  if (tx.some((op) => op.Update)) return "fence"
  if (tx.some((op) => op.Delete?.ConditionExpression?.startsWith("#sealed"))) return "closing"
  return tx.some((op) => op.ConditionCheck?.ConditionExpression?.includes("#sealed"))
    ? "piece"
    : "strays"
}
type Match = (op: keyof DynamoClientService, input: any) => boolean
export const at =
  (which: Phase, nth = 1): Match =>
  (op, input) =>
    op === "transactWriteItems" && phase(input) === which && --nth === 0

/** Pause immediately before a request or after it landed, holding its reply. */
export const pause = <A, E, R>(
  work: Effect.Effect<A, E, R>,
  matches: Match,
  when: "before" | "after" = "before",
) =>
  Effect.gen(function* () {
    const hit = yield* Deferred.make<boolean>()
    const go = yield* Deferred.make<void>()
    const hold = Effect.andThen(Deferred.succeed(hit, true), Deferred.await(go))
    const fiber = yield* withGate(work, (op, input, send) => {
      if (!matches(op, input)) return send
      return when === "before" ? Effect.andThen(hold, send) : Effect.tap(send, () => hold)
    }).pipe(
      Effect.onExit(() => Deferred.succeed(hit, false)),
      Effect.forkChild,
    )
    if (!(yield* Deferred.await(hit))) {
      yield* Fiber.join(fiber)
      return yield* Effect.die("The purge completed without reaching the requested gate")
    }
    return {
      resume: Effect.andThen(Deferred.succeed(go, undefined), Fiber.join(fiber)),
      interrupt: Fiber.interrupt(fiber),
    }
  })

export const stored = (table: string, key: string, partition = pk) =>
  Effect.gen(function* () {
    const client = yield* DynamoClient
    const result = yield* client.getItem({
      TableName: table,
      Key: { pk: { S: partition }, sk: { S: key } },
      ConsistentRead: true,
    })
    return result.Item
  })

export const partition = (table: string, partitionKey = pk) =>
  Effect.gen(function* () {
    const client = yield* DynamoClient
    const rows: Array<Record<string, AttributeValue>> = []
    let cursor: Record<string, AttributeValue> | undefined
    do {
      const page = yield* client.query({
        TableName: table,
        ConsistentRead: true,
        KeyConditionExpression: "#pk = :pk",
        ExpressionAttributeNames: { "#pk": "pk" },
        ExpressionAttributeValues: { ":pk": { S: partitionKey } },
        ...(cursor === undefined ? {} : { ExclusiveStartKey: cursor }),
      })
      rows.push(...(page.Items ?? []))
      cursor = page.LastEvaluatedKey
    } while (cursor)
    return rows
  })

export const seed = (count: number, sentinels = 1, target = id) =>
  Effect.gen(function* () {
    let version = 0
    const requests = Math.max(Math.ceil(count / 90), sentinels)
    for (let i = 0; i < requests; i++) {
      const size = Math.ceil((count - version) / (requests - i))
      const events = Array.from({ length: size }, (_, j) => event(version + j + 1))
      const last = i === requests - 1
      yield* Inline.append(target, events, version, {
        ...(last && size > 0 ? { snapshot: { n: count, text: "latest" } } : {}),
        ...(i < sentinels ? { idempotency: { commandId: `write #${i}` } } : {}),
      })
      version += size
    }
  })

export const cleared = (target = id) =>
  Effect.gen(function* () {
    expect(yield* Inline.read(target, consistent)).toEqual([])
    expect(yield* Inline.readFrom(target, 0, consistent)).toEqual([])
    expect(yield* Inline.currentVersion(target, consistent)).toBe(0)
    expect(yield* Inline.readSnapshot(target)).toEqual(Option.none())
    for (const verifySnapshot of [true, false]) {
      const latest = yield* Inline.readLatest(target, { ...consistent, verifySnapshot })
      expect(latest).toMatchObject({ snapshot: Option.none(), events: [], version: 0 })
      expect(latest.seal).toBeUndefined()
    }
  })

export const failTransaction = (...codes: Array<string | undefined>) =>
  Effect.fail(
    new DynamoError({
      operation: "TransactWriteItems",
      cause: awsTransactionCanceled(
        codes.map((Code) => (Code === undefined ? undefined : { Code })),
      ),
    }),
  )

const rejected = (version: number) => ({
  _tag: "StreamSealed",
  streamName: "Totals",
  sealedVersion: version,
})

// The snapshot lags at v2. The unverified load sees that version until
// the first piece deletes v2, then falls back to the verified load.
const lagging = Effect.gen(function* () {
  yield* Inline.append(id, [event(1), event(2)], 0, {
    idempotency: { commandId: "first" },
    snapshot: { n: 2, text: "" },
  })
  yield* Inline.append(
    id,
    Array.from({ length: 90 }, (_, i) => event(i + 3)),
    2,
  )
  yield* Inline.append(
    id,
    Array.from({ length: 11 }, (_, i) => event(i + 93)),
    92,
  )
})

const sealedHandler = (expected: number, verified: boolean | "plain", replay?: boolean) =>
  Effect.gen(function* () {
    let folds = 0
    let decisions = 0
    const decider: EventStore.Decider<typeof state.Type, number, Added, never> = {
      initialState: { n: 0, text: "" },
      decide: (n) => {
        decisions++
        return Effect.succeed([event(n)])
      },
      evolve: (s, e) => {
        folds++
        if (s.n + 1 !== e.n) throw new Error("missing event")
        return { n: e.n, text: "" }
      },
    }
    const handle =
      verified === "plain"
        ? EventStore.commandHandler(decider, Plain)
        : EventStore.commandHandler(decider, Inline, {
            verifySnapshot: verified,
            checkStateUse: true,
          })
    expect(yield* handle(id, 1).pipe(Effect.flip)).toMatchObject(rejected(expected))
    if (replay !== undefined) {
      const redelivery = EventStore.commandHandler(decider, Plain, { idempotency: {} })
      const result = yield* redelivery(id, 1, { commandId: "first" }).pipe(Effect.flip)
      expect(result._tag).toBe(replay ? "DuplicateCommand" : "StreamSealed")
    }
    expect([folds, decisions]).toEqual([0, 0])
  })

/** Exercise actual append requests against every state of the fence, including a gap. */
const writers = (piece: number) =>
  Effect.gen(function* () {
    const head = 103
    for (const v of [0, 1, 2, 3, 51, 101, 102, 103]) {
      const error = yield* Plain.append(id, [event(v + 1)], v).pipe(Effect.flip)
      expect(error, `default at ${v}`).toMatchObject(
        v >= head - 1 ? rejected(head) : { _tag: "VersionConflict", expectedVersion: v },
      )
      const proof = yield* Inline.append(id, [event(v + 1)], v, {
        snapshot: { n: v + 1, text: "" },
        headProof: "snapshot",
      }).pipe(Effect.flip)
      expect(proof, `snapshot at ${v}`).toMatchObject(rejected(v === head - 1 ? head : 2))
    }
    const nested = yield* Plain.append({ id: "other" }, [event(1)], 0, {
      additionalItems: [Plain.appendOp(id, [event(104)], head)],
    }).pipe(Effect.flip)
    expect(nested).toMatchObject({ ...rejected(head), streamId: id.id })
    expect(yield* Plain.currentVersion({ id: "other" }, consistent)).toBe(0)
    const replay = yield* Plain.append(id, [event(104)], head, {
      idempotency: { commandId: "first" },
    }).pipe(Effect.flip)
    expect(replay._tag).toBe(piece === 3 ? "StreamSealed" : "DuplicateCommand")
    yield* sealedHandler(head, "plain", piece !== 3)
    yield* sealedHandler(head, true)
    yield* sealedHandler(piece === 0 ? 2 : head, false)
    const events = yield* Inline.read(id, consistent)
    expect(events.map((e) => e.version)).toEqual([
      1,
      ...Array.from({ length: [101, 2, 0, 0][piece]! }, (_, i) => (piece === 0 ? 2 : 101) + i),
      head,
    ])
    expect(events[0]?.sealed).toBeUndefined()
    expect(events.at(-1)?.sealed).toBe(true)
    expect((yield* Inline.readLatest(id, consistent)).seal?.version).toBe(head)
    expect(yield* Inline.currentVersion(id, consistent)).toBe(head)
  })

export const suite = (onTable: OnTable, connected: boolean) => {
  const run = (
    body: (name: string) => Effect.Effect<void, unknown, DynamoClient | Table.TableConfig>,
  ) => onTable((name) => body(name).pipe(Effect.provide(Main.layer({ name }), { local: true })))

  for (const escapeKeys of [true, false]) {
    it.effect(
      `purges 250 events, snapshot and 12 commands without a store, escapeKeys ${escapeKeys}`,
      () =>
        onTable((name) => {
          const table = Table.make({
            schema: DynamoSchema.make({ name: "purge", version: 1, escapeKeys }),
            entities: {},
          })
          // Supply the definition's own TableConfig for both key settings.
          const stream = EventStore.makeStream({
            ...base,
            table,
            snapshot: { schema: state, mode: "inline" },
          })
          return Effect.gen(function* () {
            const bound = yield* EventStore.bind(stream)
            for (let i = 0; i < 12; i++) {
              const start = Math.floor((i * 250) / 12)
              const end = Math.floor(((i + 1) * 250) / 12)
              yield* bound.append(
                id,
                Array.from({ length: end - start }, (_, j) => event(start + j + 1)),
                start,
                {
                  snapshot: { n: end, text: "" },
                  idempotency: { commandId: `sentinel#${i}` },
                },
              )
            }
            expect(yield* bound.purge(id)).toEqual({
              ...empty,
              rows: { events: 250, snapshots: 1, commands: 12 },
              versions: { listed: 0, deleted: 0, retainedYoung: 0 },
              foreign: [],
            })
            expect(yield* partition(name, escapeKeys ? pk : "$purge#v1#totals#one #1")).toEqual([])
            expect(yield* bound.read(id, consistent)).toEqual([])
            expect(yield* bound.readFrom(id, 0, consistent)).toEqual([])
            expect(yield* bound.currentVersion(id, consistent)).toBe(0)
            expect(yield* bound.readSnapshot(id)).toEqual(Option.none())
            for (const verifySnapshot of [true, false]) {
              expect(yield* bound.readLatest(id, { ...consistent, verifySnapshot })).toMatchObject({
                snapshot: Option.none(),
                events: [],
                version: 0,
              })
            }
          }).pipe(Effect.provide(table.layer({ name }), { local: true }))
        }),
    )
  }

  it.effect("fills an ascending piece across the query page boundary", () =>
    run((table) =>
      Effect.gen(function* () {
        const text = "a".repeat(175_000)
        yield* Plain.append(
          id,
          Array.from({ length: 10 }, (_, i) => event(i + 1, text)),
          0,
        )
        const sizes: Array<number> = []
        let pages = 0
        const result = yield* withGate(Plain.purge(id), (op, input, send) => {
          if (op === "query" && input.KeyConditionExpression.includes("BETWEEN")) pages++
          if (op === "transactWriteItems" && phase(input) === "piece") {
            sizes.push(input.TransactItems.length - 1)
          }
          return send
        })
        expect(result).toMatchObject({ ...empty, rows: { events: 10 } })
        // Only DynamoDB enforces the 1 MB page limit before projection.
        if (connected) expect(pages).toBeGreaterThan(1)
        expect(sizes).toEqual([8])
        expect(yield* partition(table)).toEqual([])
      }),
    ),
  )

  it.effect("maxRows spends the last slot on the last sentinel and still closes", () =>
    run((table) =>
      Effect.gen(function* () {
        yield* seed(250, 12)
        let events = 0,
          snapshots = 0,
          commands = 0
        for (let pass = 1; pass <= 26; pass++) {
          const report = yield* Inline.purge(id, {
            maxRows: 10,
            expectedVersion: pass === 1 ? 250 : 4,
          })
          expect(report.complete).toBe(pass === 26)
          expect(report.recreated).toBe(false)
          expect(report.rows.events + report.rows.commands).toBe(pass === 26 ? 12 : 10)
          events += report.rows.events
          snapshots += report.rows.snapshots
          commands += report.rows.commands
        }
        expect({ events, snapshots, commands }).toEqual({ events: 250, snapshots: 1, commands: 12 })
        expect(yield* partition(table)).toEqual([])
      }),
    ),
  )

  for (const count of [1, 2, 3]) {
    it.effect(`fences a stream with ${count} event(s), then closes the ends exactly once`, () =>
      run((table) =>
        Effect.gen(function* () {
          yield* seed(count)
          let middles = 0
          const purge = withGate(Inline.purge(id), (op, input, send) => {
            if (op === "query" && input.KeyConditionExpression.includes("BETWEEN")) middles++
            return send
          })
          const held = yield* pause(purge, at("fence"), "after")
          const first = yield* stored(table, sk(1))
          const token = first?.__edd_pt__?.S
          expect(token).toMatch(/^[0-9a-f]{32}$/)
          expect(first?.__edd_sealed__).toEqual({ BOOL: count === 1 })
          for (const key of [sk(count), snap]) {
            expect(yield* stored(table, key)).toMatchObject({
              __edd_sealed__: { BOOL: true },
              __edd_pt__: { S: token },
            })
          }
          if (count > 2) expect(yield* stored(table, sk(2))).not.toHaveProperty("__edd_pt__")
          expect(yield* stored(table, `${command}write #0`)).not.toHaveProperty("__edd_pt__")
          expect(
            yield* Plain.append(id, [event(count + 1)], count).pipe(Effect.flip),
          ).toMatchObject(rejected(count))
          expect(
            yield* Plain.append(id, [event(count)], count - 1).pipe(Effect.flip),
          ).toMatchObject(rejected(count))
          const atZero = yield* Plain.append(id, [event(1)], 0).pipe(Effect.flip)
          expect(atZero._tag).toBe(count === 1 ? "StreamSealed" : "VersionConflict")
          yield* sealedHandler(count, "plain")
          yield* sealedHandler(count, true)
          yield* sealedHandler(count, false)
          expect(yield* held.resume).toMatchObject({
            ...empty,
            rows: { events: count, snapshots: 1, commands: 1 },
          })
          expect(middles).toBe(count < 3 ? 0 : 1)
          expect(yield* partition(table)).toEqual([])
        }),
      ),
    )
  }

  it.effect("keeps the purge token out of reads, projections and decoded stream images", () =>
    run((table) =>
      Effect.gen(function* () {
        const stream = EventStore.makeStream({
          ...base,
          metadata: Schema.Struct({ by: Schema.String }),
          snapshot: { schema: state, mode: "inline" },
        })
        const metadata = { by: "writer" }
        const data = event(1, "sealed")
        const snapshot = { n: 1, text: "current" }
        yield* stream.append(id, [data], 0, { seal: true, metadata, snapshot })
        const before = yield* stream.read(id, consistent)
        const latest = yield* Inline.readLatest(id, consistent)
        expect(before[0]).toMatchObject({ data, metadata, sealed: true })
        const held = yield* pause(Inline.purge(id), at("fence"), "after")
        const row = (yield* stored(table, sk(1)))!
        const token = row.__edd_pt__?.S
        expect(token).toMatch(/^[0-9a-f]{32}$/)
        expect((yield* stored(table, snap))?.__edd_pt__?.S).toBe(token)
        expect(yield* stream.read(id, consistent)).toStrictEqual(before)
        expect(yield* Inline.read(id, consistent)).toStrictEqual(before)
        expect(yield* Inline.readFrom(id, 0, consistent)).toStrictEqual(before)
        expect(yield* Inline.readSnapshot(id)).toStrictEqual(latest.snapshot)
        for (const verifySnapshot of [true, false]) {
          expect(yield* Inline.readLatest(id, { ...consistent, verifySnapshot })).toStrictEqual(
            latest,
          )
        }
        const query = Inline.query.events(id).pipe(Query.consistentRead)
        expect(yield* Query.collect(query)).toStrictEqual(before)
        expect(yield* query.pipe(Query.select(["version", "__edd_pt__"]), Query.collect)).toEqual([
          { version: 1 },
        ])
        // A projection may copy the selected fields before returning them.
        expect(
          yield* Query.collect(
            Query.selectProjected(query, [["version"], ["__edd_pt__"]], (raw) => ({ ...raw })),
          ),
        ).toEqual([{ version: 1 }])
        expect(
          yield* query.pipe(
            Query.selectPaths([["data"], ["metadata"], ["__edd_pt__"]]),
            Query.collect,
          ),
        ).toEqual([{ data: { ...data }, metadata }])
        for (const image of [row, fromAttributeMap(row)]) {
          expect(Option.getOrThrow(yield* Inline.decodeStreamImage(image))).toStrictEqual(before[0])
          expect(
            Option.getOrThrow(yield* Inline.decodeStreamImage(image, { raw: true })),
          ).toStrictEqual({ ...before[0], rawData: { ...data } })
        }
        const evolved: Array<unknown> = []
        const projection = EventStore.projection({
          stream,
          readModel: Proofs,
          key: (key) => ({ id: key.id }),
          initial: (key) => ({ id: key.id, head: 0 }),
          checkpoint: "head",
          evolve: (state, event) => {
            evolved.push(event)
            return Effect.succeed(state)
          },
        })
        yield* projection.processBatch(
          [{ eventName: "INSERT", dynamodb: { SequenceNumber: "1", NewImage: row } }],
          { source: "lambda" },
        )
        expect(evolved).toStrictEqual(before)
        expect(yield* held.resume).toMatchObject(empty)
      }),
    ),
  )

  for (const piece of [0, 1, 2, 3]) {
    it.effect(
      `the fence refuses cooperative writers after ${piece} pieces and a sealed load skips the fold`,
      () =>
        run(() =>
          Effect.gen(function* () {
            yield* lagging
            const held = yield* pause(
              Inline.purge(id),
              piece === 0 ? at("fence") : at("piece", piece),
              "after",
            )
            yield* writers(piece)
            expect(yield* held.resume).toMatchObject(empty)
          }),
        ),
    )
  }

  it.effect("keeps an existing seal on event 1 and binds its pieces to true", () =>
    run((table) =>
      Effect.gen(function* () {
        yield* Plain.append(id, [event(1)], 0, { seal: true })
        yield* Plain.append(id, [event(2), event(3)], 1, { headProof: "none" })
        const held = yield* pause(Plain.purge(id), at("piece"))
        expect((yield* stored(table, sk(1)))?.__edd_sealed__).toEqual({ BOOL: true })
        expect(yield* held.resume).toMatchObject({ ...empty, rows: { events: 3 } })
      }),
    ),
  )

  it.effect(
    "a writer without the check moves the head before closing and the purge re-fences",
    () =>
      run((table) =>
        Effect.gen(function* () {
          yield* seed(3)
          const held = yield* pause(Inline.purge(id, { expectedVersion: 3 }), at("closing"))
          yield* Plain.append(id, [event(4)], 3, { headProof: "none" })
          expect(yield* held.resume).toMatchObject({ ...empty, rows: { events: 4 } })
          expect(yield* partition(table)).toEqual([])
        }),
      ),
  )

  it.effect("a writer with headProof none can leave a gap past closing for the next purge", () =>
    run((table) =>
      Effect.gen(function* () {
        yield* seed(3)
        const held = yield* pause(Inline.purge(id), at("closing"), "after")
        yield* Plain.append(id, [event(4)], 3, { headProof: "none" })
        expect(yield* held.resume).toMatchObject({ complete: false, recreated: false })
        expect(yield* Plain.currentVersion(id, consistent)).toBe(4)
        expect(yield* Inline.purge(id)).toMatchObject({ ...empty, rows: { events: 1 } })
        expect(yield* partition(table)).toEqual([])
      }),
    ),
  )

  it.effect(
    "a record-proof writer landing past the closing leaves a stray event for a later call",
    () =>
      run((table) =>
        Effect.gen(function* () {
          yield* seed(3)
          const held = yield* pause(Inline.purge(id), at("closing"), "after")
          yield* Plain.append(id, [event(4)], 3, {
            headProof: { additionalItem: 0 },
            additionalItems: [Proofs.create({ id: id.id, head: 4 })],
          })
          expect(yield* held.resume).toMatchObject({ complete: false, recreated: false })
          expect(yield* Plain.currentVersion(id, consistent)).toBe(4)
          expect(yield* Plain.purge(id, { expectedVersion: 3 }).pipe(Effect.flip)).toMatchObject({
            _tag: "VersionConflict",
            actualVersion: 4,
          })
          expect(yield* Inline.purge(id)).toMatchObject({ ...empty, rows: { events: 1 } })
          expect(yield* partition(table)).toEqual([])
          expect(yield* Proofs.get(id)).toMatchObject({ head: 4 })
        }),
      ),
  )

  it.effect("a newer writeSnapshot cancels closing and is re-fenced and deleted", () =>
    run((table) =>
      Effect.gen(function* () {
        yield* seed(3)
        let fences = 0
        const purge = withGate(Inline.purge(id), (op, input, send) => {
          if (op === "transactWriteItems" && phase(input) === "fence") fences++
          return send
        })
        const held = yield* pause(purge, at("closing"))
        yield* Inline.writeSnapshot(id, { n: 4, text: "new" }, 4)
        expect(yield* held.resume).toMatchObject({ ...empty, rows: { snapshots: 1 } })
        expect(fences).toBe(2)
        expect(yield* partition(table)).toEqual([])
      }),
    ),
  )

  it.effect("a different row type at the snapshot key survives without blocking closing", () =>
    run((table) =>
      Effect.gen(function* () {
        yield* Plain.append(id, [event(1), event(2)], 0)
        const other = { pk: { S: pk }, sk: { S: snap }, __edd_e__: { S: "other.snapshot" } }
        const client = yield* DynamoClient
        yield* client.putItem({ TableName: table, Item: other })
        expect(yield* Inline.purge(id)).toMatchObject({
          ...empty,
          rows: { events: 2, snapshots: 0, commands: 0 },
        })
        expect(yield* partition(table)).toEqual([other])
      }),
    ),
  )

  it.effect("a first snapshot arriving at closing is fenced and deleted with the ends", () =>
    run((table) =>
      Effect.gen(function* () {
        yield* Plain.append(id, [event(1), event(2)], 0)
        const writes: Array<TransactWriteItemsCommandInput> = []
        const held = yield* pause(
          withGate(Inline.purge(id), (op, input, send) => {
            if (op === "transactWriteItems") writes.push(input)
            return send
          }),
          at("closing"),
        )
        yield* Inline.writeSnapshot(id, { n: 2, text: "late" }, 2)
        expect(yield* held.resume).toMatchObject({ ...empty, rows: { events: 2, snapshots: 1 } })
        expect(writes.map((tx) => phase(tx))).toEqual(["fence", "closing", "fence", "closing"])
        expect(writes[1]!.TransactItems).toContainEqual({
          ConditionCheck: {
            TableName: table,
            Key: { pk: { S: pk }, sk: { S: snap } },
            ConditionExpression: "attribute_not_exists(#pk) OR #type <> :snapshotType",
            ExpressionAttributeNames: { "#pk": "pk", "#type": "__edd_e__" },
            ExpressionAttributeValues: { ":snapshotType": { S: "totals.snapshot" } },
          },
        })
        const token = writes[0]!.TransactItems![0]!.Update!.ExpressionAttributeValues![":token"]
        const closing = writes[3]!.TransactItems!.filter((item) => item.Delete)
        expect(closing.map((item) => item.Delete!.Key!.sk!.S)).toEqual([sk(1), sk(2), snap])
        for (const item of closing) {
          expect(item.Delete!.ExpressionAttributeValues![":token"]).toEqual(token)
        }
        expect(yield* partition(table)).toEqual([])
      }),
    ),
  )

  it.effect("refuses invalid fromTables with EDD-9196 before any request", () =>
    run(() =>
      Effect.gen(function* () {
        const requests: Array<string> = []
        for (const deleteForeign of [
          {},
          { fromTables: null },
          { fromTables: "source" },
          { fromTables: [] },
          { fromTables: ["source", ""] },
          { fromTables: ["source", 1] },
          { fromTables: [null] },
          { fromTables: ["bad\u0000name"] },
        ]) {
          // @ts-expect-error exercise invalid input from untyped callers
          const purge = Inline.purge(id, { deleteForeign })
          const error = yield* withGate(purge, (op, _, send) => {
            requests.push(op)
            return send
          }).pipe(Effect.flip)
          expect(error).toMatchObject({
            _tag: "ValidationError",
            cause: expect.stringContaining("[EDD-9196] deleteForeign.fromTables"),
          })
        }
        expect(requests).toEqual([])
      }),
    ),
  )

  it.effect("refuses invalid onForeign with EDD-9196 before any request", () =>
    run(() =>
      Effect.gen(function* () {
        const requests: Array<string> = []
        for (const onForeign of ["skip", "FAIL", "", true, false, 0, null]) {
          // @ts-expect-error exercise invalid input from untyped callers
          const purge = Inline.purge(id, { onForeign })
          const error = yield* withGate(purge, (op, _, send) => {
            requests.push(op)
            return send
          }).pipe(Effect.flip)
          expect(error).toMatchObject({
            _tag: "ValidationError",
            cause: expect.stringContaining("[EDD-9196] onForeign"),
          })
          if (error._tag === "ValidationError")
            expect(String(error.cause)).toContain(String(onForeign))
        }
        expect(requests).toEqual([])
      }),
    ),
  )

  it.effect("checks expectedVersion before writing, skips empty streams and resumes progress", () =>
    run(() =>
      Effect.gen(function* () {
        expect(yield* Inline.purge(id, { expectedVersion: 7 })).toMatchObject(empty)
        yield* seed(5)
        const requests: Array<string> = []
        const failure = yield* withGate(Inline.purge(id, { expectedVersion: 4 }), (op, _, send) => {
          requests.push(op)
          return send
        }).pipe(Effect.flip)
        expect(failure).toMatchObject({
          _tag: "VersionConflict",
          streamName: "Totals",
          streamId: id.id,
          expectedVersion: 4,
          actualVersion: 5,
        })
        expect(requests).toEqual(["query", "getItem", "query"])
        expect(yield* Inline.purge(id, { maxRows: 1, expectedVersion: 5 })).toMatchObject({
          complete: false,
        })
        yield* Plain.append(id, [event(6)], 5, { headProof: "none" })
        expect(yield* Inline.purge(id, { expectedVersion: 5 })).toMatchObject({
          ...empty,
          rows: { events: 5 },
        })
        yield* Plain.append(id, [event(1)], 0)
        expect(yield* Plain.purge(id, { expectedVersion: 5 }).pipe(Effect.flip)).toMatchObject({
          _tag: "VersionConflict",
          actualVersion: 1,
        })
        yield* Plain.append(id, [event(2), event(3), event(4), event(5)], 1)
        expect(yield* Plain.purge(id, { expectedVersion: 5 })).toMatchObject(empty)
      }),
    ),
  )

  it.effect("a losing opener adopts the winning token without overwriting it", () =>
    run((table) =>
      Effect.gen(function* () {
        yield* seed(4)
        const proposed: Array<string> = []
        const checked: Array<string> = []
        const delayed = yield* pause(
          withGate(Inline.purge(id), (op, input, send) => {
            if (op !== "transactWriteItems") return send
            const items = (input as TransactWriteItemsCommandInput).TransactItems!
            if (phase(input) === "fence")
              proposed.push(items[0]!.Update!.ExpressionAttributeValues![":token"]!.S!)
            if (phase(input) === "piece")
              checked.push(items.at(-1)!.ConditionCheck!.ExpressionAttributeValues![":token"]!.S!)
            return send
          }),
          at("fence"),
        )
        const winner = yield* pause(Inline.purge(id), at("fence"), "after")
        const token = (yield* stored(table, sk(1)))!.__edd_pt__!.S!
        expect(yield* delayed.resume).toMatchObject({ ...empty, rows: { events: 4 } })
        expect(proposed).toHaveLength(1)
        expect(proposed[0]).not.toBe(token)
        expect(checked).toEqual([token, token])
        expect(yield* winner.resume).toMatchObject(empty)
        yield* cleared()
      }),
    ),
  )

  it.effect("two calls adopt one standing fence and both finish with only one closing commit", () =>
    run((table) =>
      Effect.gen(function* () {
        yield* seed(4)
        const opener = yield* pause(Inline.purge(id), at("fence"), "after")
        const token = (yield* stored(table, sk(1)))!.__edd_pt__!.S!
        yield* opener.interrupt
        let attempted = 0
        let committed = 0
        const purge = () =>
          withGate(Inline.purge(id), (op, input, send) => {
            if (op !== "transactWriteItems") return send
            expect(phase(input)).not.toBe("fence")
            if (phase(input) !== "closing") return send
            expect(input.TransactItems[0].Delete.ExpressionAttributeValues[":token"].S).toBe(token)
            attempted++
            return Effect.tap(send, () =>
              Effect.sync(() => {
                committed++
              }),
            )
          })
        const first = yield* pause(purge(), at("closing"))
        expect(yield* purge()).toMatchObject(empty)
        expect(yield* first.resume).toMatchObject(empty)
        expect({ attempted, committed }).toEqual({ attempted: 2, committed: 1 })
        expect(yield* partition(table)).toEqual([])
        yield* cleared()
      }),
    ),
  )

  for (const atHead of [true, false]) {
    it.effect(
      `remembers the first token read on the ${atHead ? "head" : "snapshot"} across reuse`,
      () =>
        run((table) =>
          Effect.gen(function* () {
            yield* seed(3)
            const opener = yield* pause(Inline.purge(id), at("fence"), "after")
            yield* opener.interrupt
            // A head past the fence has no token. The snapshot is then the
            // first row from which the reader learns the purge's identity.
            if (!atHead) yield* Plain.append(id, [event(4)], 3, { headProof: "none" })
            const held = yield* pause(
              Inline.purge(id, { expectedVersion: atHead ? 3 : 4 }),
              (op, input) =>
                atHead
                  ? op === "query" && input.ScanIndexForward === false
                  : op === "getItem" && input.Key.sk.S === snap,
              "after",
            )
            expect(yield* Inline.purge(id)).toMatchObject(empty)
            yield* seed(2)
            const before = yield* partition(table)
            expect(yield* held.resume).toMatchObject(recreated)
            expect(yield* partition(table)).toEqual(before)
          }),
        ),
    )
  }

  it.effect("checks the token before reporting more work at the maxRows boundary", () =>
    run((table) =>
      Effect.gen(function* () {
        yield* seed(4)
        const held = yield* pause(Inline.purge(id, { maxRows: 1 }), at("piece"), "after")
        expect(yield* Inline.purge(id)).toMatchObject(empty)
        yield* seed(4)
        const before = yield* partition(table)
        expect(yield* held.resume).toMatchObject({ ...recreated, rows: { events: 1 } })
        expect(yield* partition(table)).toEqual(before)
      }),
    ),
  )

  for (const stage of ["piece", "closing"] as const) {
    it.effect(`recognizes reuse when the last ${stage} attempt loses its fence`, () =>
      run((table) =>
        Effect.gen(function* () {
          yield* seed(4)
          let attempts = 0
          const held = yield* pause(
            withGate(Inline.purge(id), (op, input, send) =>
              op === "transactWriteItems" && phase(input) === stage && ++attempts < 3
                ? failTransaction("TransactionConflict")
                : send,
            ),
            at(stage, 3),
          )
          expect(yield* Inline.purge(id)).toMatchObject(empty)
          yield* seed(4)
          const before = yield* partition(table)
          expect(yield* held.resume).toMatchObject(recreated)
          expect(attempts).toBe(3)
          expect(yield* partition(table)).toEqual(before)
        }),
      ),
    )
  }

  for (const before of ["commands", "snapshot", "closed", "budget spent"] as const) {
    it.effect(`protects event 1 and its sentinel when the id is reused (${before})`, () =>
      run((table) =>
        Effect.gen(function* () {
          const closed = before === "closed" || before === "budget spent"
          if (closed) yield* seed(3)
          if (before === "snapshot") yield* Inline.writeSnapshot(id, { n: 0, text: "" }, 1)
          if (before === "commands")
            yield* Plain.append(id, [], 0, { idempotency: { commandId: "old" } })
          const held = yield* pause(
            Inline.purge(id, {
              expectedVersion: 3,
              maxRows: before === "budget spent" ? 2 : undefined,
            }),
            at(closed ? "closing" : "strays"),
            closed ? "after" : "before",
          )
          yield* Inline.append(id, [event(77)], 0, {
            snapshot: { n: 77, text: "new" },
            idempotency: { commandId: "new" },
          })
          expect(yield* held.resume).toMatchObject(recreated)
          expect((yield* Inline.read(id, consistent)).map((e) => e.data.n)).toEqual([77])
          expect((yield* stored(table, snap))?.state?.M?.text?.S).toBe("new")
          expect((yield* stored(table, `${command}new`))?.commandId?.S).toBe("new")
        }),
      ),
    )
  }

  it.effect("remembers a fence even when a writer has moved past it and re-fencing loses", () =>
    run((table) =>
      Effect.gen(function* () {
        yield* seed(4)
        expect((yield* Inline.purge(id, { maxRows: 1 })).complete).toBe(false)
        yield* Plain.append(id, [event(5)], 4, { headProof: "none" })
        const held = yield* pause(Plain.purge(id), at("fence"))
        expect(yield* Plain.purge(id)).toMatchObject(empty)
        yield* seed(3)
        const before = yield* partition(table)
        expect(yield* held.resume).toMatchObject(recreated)
        expect(yield* partition(table)).toEqual(before)
      }),
    ),
  )

  for (const changed of ["head", "snapshot"] as const) {
    it.effect(`a delayed extension of the ${changed} cannot stamp a same-head replacement`, () =>
      run((table) =>
        Effect.gen(function* () {
          yield* seed(4)
          expect((yield* Inline.purge(id, { maxRows: 1 })).complete).toBe(false)
          if (changed === "head") yield* Plain.append(id, [event(5)], 4, { headProof: "none" })
          else yield* Inline.writeSnapshot(id, { n: 5, text: "later" }, 5)
          const held = yield* pause(Inline.purge(id), at("fence"))
          expect(yield* Inline.purge(id)).toMatchObject(empty)
          yield* seed(changed === "head" ? 5 : 4)
          const before = yield* partition(table)
          expect(yield* held.resume).toMatchObject(recreated)
          expect(yield* partition(table)).toEqual(before)
        }),
      ),
    )
  }

  for (const count of [4, 6]) {
    it.effect(`a stale piece cannot touch a re-created stream at version ${count}`, () =>
      run((table) =>
        Effect.gen(function* () {
          yield* seed(4)
          const held = yield* pause(Inline.purge(id), at("piece"))
          expect(yield* Inline.purge(id)).toMatchObject(empty)
          yield* seed(count)
          const before = yield* partition(table)
          expect(yield* held.resume).toMatchObject({
            ...recreated,
            rows: { events: 0, commands: 0, snapshots: 0 },
          })
          expect(yield* partition(table)).toEqual(before)
        }),
      ),
    )
  }

  it.effect("resumes after interruption with each request or its reply held", () =>
    run((table) =>
      Effect.gen(function* () {
        yield* seed(5)
        const steps: Array<string> = []
        yield* withGate(Inline.purge(id), (op, input, send) => {
          steps.push(op === "transactWriteItems" ? phase(input) : op)
          return send
        })
        expect(steps.filter((kind) => kind !== "getItem" && kind !== "query")).toEqual([
          "fence",
          "piece",
          "piece",
          "closing",
        ])
        for (const [index, kind] of steps.entries()) {
          if (connected && !["fence", "piece", "closing"].includes(kind)) continue
          for (const when of ["before", "after"] as const) {
            yield* seed(5)
            let current = 0
            const held = yield* pause(Inline.purge(id), () => current++ === index, when)
            yield* held.interrupt
            expect(yield* Inline.purge(id), `${when} request ${index}`).toMatchObject(empty)
            expect(yield* partition(table)).toEqual([])
            yield* cleared()
          }
        }
      }),
    ),
  )

  it.effect("sends the fence once and diagnoses an event too large to mark", () =>
    run((table) =>
      Effect.gen(function* () {
        const initial = (yield* Plain.measureAppend(id, [event(1)], 0)).events[0]!
        yield* Plain.append(id, [event(1, "a".repeat(409_600 - initial))], 0)
        const before = (yield* stored(table, sk(1)))!
        expect(itemBytes(before)).toBe(409_600)
        let attempts = 0
        const error = yield* withGate(Plain.purge(id), (op, input, send) => {
          if (op !== "transactWriteItems") return send
          attempts++
          expect(phase(input)).toBe("fence")
          // InMemoryClient does not enforce the 400 KB limit.
          return connected
            ? send
            : Effect.fail(
                new DynamoError({
                  operation: "TransactWriteItems",
                  cause: awsTransactionCanceled([
                    { Code: "ValidationError", Message: DDB_ITEM_SIZE_UPDATE },
                    { Code: "None" },
                  ]),
                }),
              )
        }).pipe(Effect.flip)
        expect(attempts).toBe(1)
        expect(error._tag).toBe("ValidationError")
        if (error._tag === "ValidationError")
          expect(String(error.cause)).toContain("event at version 1")
        expect(yield* stored(table, sk(1))).toEqual(before)
      }),
    ),
  )

  for (const stage of ["fence", "piece", "closing", "strays"] as const) {
    it.effect(`retries only the throttled ${stage} transaction, after backoff`, () =>
      run(() =>
        Effect.gen(function* () {
          if (stage === "strays") yield* seed(0, 1)
          else yield* seed(4)
          const sends: Array<TransactWriteItemsCommandInput> = []
          const times: Array<number> = []
          const sequence: Array<string> = []
          const started = yield* Deferred.make<void>()
          const purge = withGate(Inline.purge(id), (op, input, send) => {
            if (op !== "transactWriteItems" || phase(input) !== stage) {
              sequence.push(op)
              return send
            }
            sequence.push(stage)
            sends.push(input)
            const throttle = sends.length === 1
            return Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined)
              times.push(yield* Clock.currentTimeMillis)
              if (throttle) return yield* failTransaction(undefined, "ThrottlingError", "None")
              return yield* send
            })
          })
          const fiber = yield* purge.pipe(
            Effect.onExit(() => Deferred.succeed(started, undefined)),
            Effect.forkChild,
          )
          yield* Deferred.await(started)
          yield* TestClock.adjust("10 seconds")
          expect(yield* Fiber.join(fiber)).toMatchObject(empty)
          expect(sequence.slice(sequence.indexOf(stage), sequence.indexOf(stage) + 2)).toEqual([
            stage,
            stage,
          ])
          // The sentinel is a separate piece, after the retried event piece.
          expect(sends).toHaveLength(stage === "piece" ? 3 : 2)
          if (stage === "piece") {
            expect(sends[2]!.TransactItems![0]!.Delete?.Key?.sk?.S).toBe(`${command}write #0`)
          }
          expect(sends[1]).toEqual(sends[0])
          expect(times[1]! - times[0]!).toBeGreaterThan(0)
        }),
      ),
    )
  }

  for (const code of ["ThrottlingError", "ProvisionedThroughputExceeded"]) {
    it.effect(`propagates ${code} after six sends with exponential backoff`, () =>
      run((table) =>
        Effect.gen(function* () {
          yield* seed(4)
          const times: Array<number> = []
          const started = yield* Deferred.make<void>()
          const purge = withGate(Inline.purge(id), (op, input, send) => {
            if (op !== "transactWriteItems") return send
            expect(phase(input)).toBe("fence")
            return Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined)
              times.push(yield* Clock.currentTimeMillis)
              return yield* failTransaction("None", code)
            })
          })
          const fiber = yield* purge.pipe(
            Effect.flip,
            Effect.onExit(() => Deferred.succeed(started, undefined)),
            Effect.forkChild,
          )
          yield* Deferred.await(started)
          yield* TestClock.adjust("1 minute")
          expect(yield* Fiber.join(fiber)).toMatchObject({
            _tag: "TransactionCancelled",
            reasons: [{ code: "None" }, { code }],
          })
          expect(times).toHaveLength(6)
          for (let i = 1; i < times.length; i++) {
            const delay = times[i]! - times[i - 1]!
            const baseDelay = 100 * 2 ** (i - 1)
            expect(delay).toBeGreaterThanOrEqual(baseDelay * 0.75)
            expect(delay).toBeLessThanOrEqual(baseDelay * 1.25)
          }
          expect(yield* partition(table)).toHaveLength(6)
        }),
      ),
    )
  }

  it.effect("a conditional failure outranks throttling, without backoff", () =>
    run(() =>
      Effect.gen(function* () {
        yield* seed(4)
        let attempts = 0
        const report = yield* withGate(Plain.purge(id), (op, _, send) => {
          if (op !== "transactWriteItems") return send
          attempts++
          return failTransaction("ThrottlingError", "ConditionalCheckFailed")
        })
        expect(report.complete).toBe(false)
        expect(attempts).toBe(3)
      }),
    ),
  )

  for (const mode of ["uppercase", "preserve", "schema"] as const) {
    it.effect(`uses the stream's sentinel prefix under ${mode} casing`, () =>
      onTable((name) => {
        const table = Table.make({
          schema: DynamoSchema.make({
            name: "purge",
            version: 1,
            escapeKeys: true,
            casing: mode === "schema" ? "uppercase" : "lowercase",
          }),
          entities: {},
        })
        const stream = EventStore.makeStream({
          ...base,
          table,
          streamName: "MixedCase",
          ...(mode === "schema" ? {} : { casing: mode }),
        })
        return Effect.gen(function* () {
          yield* stream.append(id, [event(1)], 0, { idempotency: { commandId: "Case #ID" } })
          expect(yield* stream.purge(id)).toMatchObject({
            ...empty,
            rows: { events: 1, commands: 1 },
          })
          // Reusing the same command id must now be possible.
          yield* stream.append(id, [event(1)], 0, { idempotency: { commandId: "Case #ID" } })
        }).pipe(Effect.provide(table.layer({ name }), { local: true }))
      }),
    )
  }
}
