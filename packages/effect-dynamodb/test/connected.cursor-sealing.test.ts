/** #309 over DynamoDB Local. Every client below reads the same physical table. */
import { it } from "@effect/vitest"
import { Config, Effect, Layer, Option, Redacted } from "effect"
import { afterAll, beforeAll, expect } from "vitest"
import { ConsumedCapacity, CursorSealing, DynamoClient } from "../src/index.js"
import { collectReports } from "./helpers/CapacityMock.js"
import {
  account,
  bind,
  devices,
  MainTable,
  pages,
  plainCounts,
  populate,
  populateNotes,
} from "./helpers/CursorPages.js"

const endpoint = Effect.runSync(
  Config.String("DYNAMODB_ENDPOINT").pipe(Config.withDefault("http://localhost:8000")),
)
const name = `cursor-sealing-${Date.now()}`
const layer = Layer.merge(
  DynamoClient.layer({
    region: "us-east-1",
    endpoint,
    credentials: { accessKeyId: "local", secretAccessKey: "local" },
  }),
  MainTable.layer({ name }),
)
const provide = Effect.provide(layer, { local: true })
const keys = {
  first: Redacted.make(new Uint8Array(32).fill(1)),
  second: Redacted.make(new Uint8Array(32).fill(2)),
}
const client = (seal: keyof typeof keys) =>
  bind.pipe(Effect.provide(CursorSealing.layer({ keys, seal }), { local: true }))

beforeAll(() =>
  Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* bind
      yield* db.tables.MainTable.create()
      yield* populate(db)
      yield* populateNotes(db)
    }).pipe(provide),
  ),
)

afterAll(() =>
  Effect.runPromise(
    DynamoClient.use((client) => client.deleteTable({ TableName: name })).pipe(
      Effect.catchTag("ResourceNotFoundError", () => Effect.void),
      provide,
    ),
  ),
)

const walk = <P extends { readonly cursor: Option.Option<string> }, E>(
  fetch: (cursor?: string) => Effect.Effect<P, E>,
) =>
  Effect.gen(function* () {
    const results = [yield* fetch()]
    let cursor = results[0]!.cursor
    while (Option.isSome(cursor)) {
      expect(cursor.value).toMatch(/^s1\.first\.[A-Za-z0-9_-]+$/)
      expect(results.length).toBeLessThan(25)
      const page = yield* fetch(cursor.value)
      results.push(page)
      cursor = page.cursor
    }
    expect(results.length).toBeGreaterThan(1)
    return results
  })

const ids = (rows: ReadonlyArray<{ readonly deviceId: string }>) =>
  rows.map((row) => row.deviceId).sort()

for (const kind of ["legacy", "scan", "binary", "skip", "jump", "shards"] as const) {
  it.effect(`walks every matching device once through sealed ${kind} pages`, () =>
    Effect.gen(function* () {
      const page = pages(yield* client("first"))
      const results = yield* walk(page[kind])
      const matching = kind === "skip" || kind === "jump" ? devices.slice(1) : devices
      expect(ids(results.flatMap((p) => p.items))).toEqual(ids(matching))
    }).pipe(provide),
  )
}

for (const [kind, make, total] of plainCounts) {
  it.effect(`counts the remaining rows of a plain ${kind} from unsealed and sealed cursors`, () =>
    Effect.gen(function* () {
      for (const [db, sealed] of [
        [yield* bind, false],
        [yield* client("first"), true],
      ] as const) {
        const query = make(db).pageSize(2)
        const first = yield* query.limit(2).fetch()
        if (sealed) expect(Option.getOrThrow(first.cursor)).toMatch(/^s1\.first\./)
        const resumed = query.startFrom(Option.getOrThrow(first.cursor))
        const remaining = yield* resumed.collect()
        expect(remaining).toHaveLength(total - 2)
        expect(yield* resumed.count()).toBe(remaining.length)
        expect(yield* query.count()).toBe(total)
      }
    }).pipe(provide),
  )
}

it.effect("counts the remaining rows of a collection from unsealed and sealed cursors", () =>
  Effect.gen(function* () {
    for (const [db, sealed] of [
      [yield* bind, false],
      [yield* client("first"), true],
    ] as const) {
      const query = db.collections.activity!(account).pageSize(2)
      const first = yield* query.limit(2).fetch()
      if (sealed) expect(Option.getOrThrow(first.cursor)).toMatch(/^s1\.first\./)
      const resumed = query.startFrom(Option.getOrThrow(first.cursor))
      const remaining = yield* resumed.collect()
      const rows = remaining.Devices.length + remaining.Notices.length
      expect(rows).toBe(devices.length + 1 - 2)
      expect(yield* resumed.count()).toBe(rows)
      expect(yield* query.count()).toBe(devices.length + 1)
    }
  }).pipe(provide),
)

it.effect("walks a grouped collection, time series and both aggregate list key forms", () =>
  Effect.gen(function* () {
    const page = pages(yield* client("first"))
    const grouped = yield* walk(page.collection)
    expect(ids(grouped.flatMap((p) => p.items.Devices))).toEqual(ids(devices))
    expect(grouped.flatMap((p) => p.items.Notices).map((n) => n.noticeId)).toEqual(["n1"])
    const history = yield* walk(page.history)
    expect(
      history
        .flatMap((p) => p.items)
        .map((r) => r.seq)
        .sort(),
    ).toEqual([1, 2, 3])
    for (const list of [page.list, page.unicodeList]) {
      const results = yield* walk(list)
      expect(results.flatMap((p) => p.data).map((v) => v.name)).toEqual([
        "Alpha",
        "B日本",
        "Charlie",
      ])
    }
  }).pipe(provide),
)

it.effect("an open-only client resumes compressed query, sharded and aggregate cursors", () =>
  Effect.gen(function* () {
    const plain = pages(yield* bind)
    const reader = pages(
      yield* bind.pipe(Effect.provide(CursorSealing.layer({ keys }), { local: true })),
    )
    const ordinary = pages(yield* client("first"))
    const writer = pages(
      yield* bind.pipe(
        Effect.provide(CursorSealing.layer({ keys, seal: "first", compress: true }), {
          local: true,
        }),
      ),
    )
    for (const kind of ["empty", "shards", "list", "unicodeList"] as const) {
      const raw = Option.getOrThrow((yield* plain[kind]()).cursor)
      const sealed = Option.getOrThrow((yield* ordinary[kind]()).cursor)
      const compressed = Option.getOrThrow((yield* writer[kind]()).cursor)
      expect(compressed).toMatch(/^s1\.first\./)
      expect(compressed.length, kind).toBeLessThan(sealed.length)
      expect(yield* reader[kind](compressed), kind).toEqual(yield* plain[kind](raw))
    }
  }).pipe(provide),
)

it.effect(
  "continues past the empty page at the request cap and the last returned over-read row",
  () =>
    Effect.gen(function* () {
      const page = pages(yield* client("first"))
      const filtered = yield* walk(page.empty)
      expect(filtered[0]!.items).toEqual([])
      expect(ids(filtered[1]!.items)).toEqual(["d-06", "d-07"])
      expect(ids(filtered.flatMap((p) => p.items))).toEqual(ids(devices.slice(6)))
      const overread = yield* walk(page.overread)
      expect(ids(overread.flatMap((p) => p.items))).toEqual(ids(devices.slice(0, 6)))
    }).pipe(provide),
)

it.effect(
  "rotates between clients and refuses a sealed cursor without keys or after tampering locally",
  () => {
    const { reports, onOperation } = collectReports()
    return Effect.gen(function* () {
      const plain = pages(yield* bind)
      const first = pages(yield* client("first"))
      const second = pages(yield* client("second"))
      const old = Option.getOrThrow((yield* first.legacy()).cursor)
      const resumed = yield* second.legacy(old)
      expect(ids(resumed.items)).toEqual(["d-02", "d-03"])
      const fresh = Option.getOrThrow(resumed.cursor)
      expect(fresh).toMatch(/^s1\.second\./)
      expect(ids((yield* first.legacy(fresh)).items)).toEqual(["d-04", "d-05"])
      expect(reports.some((r) => r.requests > 0)).toBe(true)
      reports.length = 0
      const tampered = old.slice(0, 14) + (old[14] === "a" ? "b" : "a") + old.slice(15)
      for (const [read, reason] of [
        [() => plain.legacy(old), "it is sealed, and this client holds no cursor keys"],
        [() => second.legacy(tampered), "it was altered"],
      ] as const) {
        expect(yield* Effect.flip(read())).toMatchObject({
          _tag: "ValidationError",
          operation: "query.startFrom",
          cause: expect.stringContaining(`[EDD-9094] The cursor can't be opened: ${reason}`),
        })
      }
      expect(reports).toMatchObject([{ requests: 0 }, { requests: 0 }])
    }).pipe(
      Effect.provide(Layer.merge(layer, ConsumedCapacity.layer({ onOperation })), { local: true }),
    )
  },
)
