/** Page boundaries, deployment modes, binding and refusal behavior (#309). */
import { describe, expect, it } from "@effect/vitest"
import {
  Cause,
  Effect,
  Exit,
  Layer,
  Logger,
  Option,
  Redacted,
  Result,
  Schema,
  Stream,
} from "effect"
import { TestClock } from "effect/testing"
import { afterEach, vi } from "vitest"
import {
  ConsumedCapacity,
  CursorSealing,
  DynamoClient,
  EventStore,
  Query,
  ValidationError,
} from "../src/index.js"
import * as Cursor from "../src/internal/Cursor.js"
import * as CursorSeal from "../src/internal/CursorSeal.js"
import { collectReports, recordingTracer, withConsumedCapacity } from "./helpers/CapacityMock.js"
import {
  account,
  aggregates,
  bind,
  type Client,
  Devices,
  devices,
  gateway,
  MainTable,
  pages,
  plainCounts,
  populate,
  populateNotes,
  recording,
} from "./helpers/CursorPages.js"
import { mockDynamoClientLayer } from "./helpers/MockDynamoClient.js"

const bytes = new Uint8Array(32).fill(0xef)
const a = Redacted.make(bytes)
const b = Redacted.make(new Uint8Array(32).fill(0x17))
const keys = { older: a, newer: b }
const m1 = CursorSealing.layer({ keys })
const m2 = CursorSealing.layer({ keys, seal: "older", acceptUnsealed: true })
const m3 = CursorSealing.layer({ keys, seal: "older" })
const rotated = CursorSealing.layer({ keys, seal: "newer" })
const retired = CursorSealing.layer({ keys: { newer: b }, seal: "newer" })
const none = CursorSealing.disabled
const mandatory = DynamoClient.make({ ...gateway, requireSealedCursors: true })
const cursorOf = (page: { readonly cursor: Option.Option<string> }) =>
  Option.getOrThrow(page.cursor)
const open = (cursor: string) => CursorSeal.open(cursor, "Device", "query.startFrom")
const noKeys = "it is sealed, and this client holds no cursor keys."
const missing = "it was sealed with a key this client doesn't hold."
const altered = "it was altered, or sealed with other key bytes."
const unsealed = "it isn't sealed, and this client accepts only sealed cursors."
const expectedCause = (reason: string, list: boolean) =>
  `[EDD-9094] ${list ? 'Aggregate "Fleet": the' : "The"} cursor can't be opened: ${reason}`

const refusal = (effect: Effect.Effect<unknown, unknown>, reason: string, list = false) =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(effect)
    expect(error).toBeInstanceOf(ValidationError)
    expect(error).toMatchObject({
      operation: list ? "list" : "query.startFrom",
      cause: expectedCause(reason, list),
    })
    return error
  })

const under = (setting: Layer.Layer<never>) => Effect.provide(setting, { local: true })
const pageUnder = (
  setting: Layer.Layer<never>,
  page: Effect.Effect<{ readonly cursor: Option.Option<string> }, unknown>,
) => page.pipe(under(setting))
const bound = (setting: Layer.Layer<never>) => bind.pipe(under(setting))
const ids = (items: ReadonlyArray<{ readonly deviceId: string }>) => items.map((d) => d.deviceId)

afterEach(() => vi.restoreAllMocks())

describe("a client that must seal (#309 OD1)", () => {
  for (const [mode, setting] of [
    ["no setting", Layer.empty],
    ["disabled", none],
    ["open only", m1],
  ] as const) {
    it.effect(`dies at bind under ${mode} only when required`, () => {
      const { table, layer } = recording()
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(mandatory)
        if (Exit.isSuccess(exit)) return expect.fail("the client bound without a sealing key")
        const error = Result.getOrThrow(Cause.findDefect(exit.cause))
        expect(String(error)).toContain("[EDD-9198]")
        expect(String(error)).not.toContain("older")
        expect(String(error)).not.toContain("newer")
        const implicit = yield* bind
        const explicit = yield* DynamoClient.make({ ...gateway, requireSealedCursors: false })
        expect(table.take()).toEqual([])
        yield* populate(implicit)
        for (const db of [implicit, explicit]) {
          expect(atob(cursorOf(yield* pages(db).legacy()))).toContain("d-01")
        }
      }).pipe(Effect.provide(Layer.merge(layer, setting), { local: true }))
    })
  }

  it.effect("detects a sealing layer consumed inside the raw client layer", () =>
    Effect.gen(function* () {
      const raw = DynamoClient.layer({ region: "us-east-1" }).pipe(Layer.provide(m3))
      const layer = Layer.merge(raw, MainTable.layer({ name: "paging" }))
      const exit = yield* Effect.exit(mandatory.pipe(Effect.provide(layer, { local: true })))
      if (Exit.isSuccess(exit)) return expect.fail("the consumed setting must not reach make")
      expect(String(Result.getOrThrow(Cause.findDefect(exit.cause)))).toContain("[EDD-9198]")
    }),
  )

  it.effect("requires a sealer in either sealing mode, retaining it even under disabled", () => {
    const { layer } = recording()
    return Effect.gen(function* () {
      yield* populate(yield* bind)
      for (const setting of [m2, m3]) {
        const db = yield* mandatory.pipe(under(setting))
        const page = pages(db)
        for (const fetch of [page.legacy, page.collection, page.list]) {
          const cursor = cursorOf(yield* pageUnder(none, fetch()))
          expect(cursor).toMatch(/^s1\.older\./)
          yield* pageUnder(none, fetch(cursor))
        }
      }
    }).pipe(Effect.provide(layer, { local: true }))
  })
})

describe("read first, then seal, then rotate", () => {
  it.effect("each deployment opens every listed key and seals only with the selected key", () => {
    const { table, layer } = recording()
    return Effect.gen(function* () {
      const plain = yield* bind
      yield* populate(plain)
      const reader = yield* bound(m1)
      const window = yield* bound(m2)
      const strict = yield* bound(m3)
      const switched = yield* bound(rotated)
      const dropped = yield* bound(retired)
      for (const name of ["legacy", "binary", "shards", "list", "unicodeList"] as const) {
        const isList = name === "list" || name === "unicodeList"
        const fetch = (db: Client, cursor?: string) => pages(db)[name](cursor)
        const old = cursorOf(yield* fetch(plain))
        expect(cursorOf(yield* fetch(reader))).toBe(old)
        const sealed = cursorOf(yield* fetch(window))
        expect(sealed).toMatch(/^s1\.older\./)
        yield* fetch(reader, old)
        yield* fetch(reader, sealed)
        yield* fetch(window, old)
        yield* fetch(strict, sealed)
        const newer = cursorOf(yield* fetch(switched))
        expect(newer).toMatch(/^s1\.newer\./)
        yield* fetch(switched, sealed)
        yield* fetch(strict, newer)
        yield* fetch(dropped, newer)
        table.take()
        yield* refusal(fetch(plain, sealed), noKeys, isList)
        yield* refusal(fetch(strict, old), unsealed, isList)
        yield* refusal(fetch(dropped, sealed), missing, isList)
        expect(table.take()).toEqual([])
      }
    }).pipe(Effect.provide(layer, { local: true }))
  })

  for (const [mode, setting] of [
    ["M0", Layer.empty],
    ["M1", m1],
    ["M2", m2],
    ["M3", m3],
  ] as const) {
    it.effect(`${mode} keeps empty startFrom and list behavior`, () => {
      const { table, layer } = recording()
      return Effect.gen(function* () {
        const db = yield* bind
        yield* populate(db)
        const q = db.entities.Devices.byAccount(account).limit(2)
        const first = yield* q.startFrom("").fetch()
        expect(ids(first.items)).toEqual(["d-00", "d-01"])
        const next = yield* q.startFrom(cursorOf(first)).startFrom("").fetch()
        expect(ids(next.items)).toEqual(["d-02", "d-03"])
        table.take()
        const error = yield* Effect.flip(pages(db).list(""))
        expect(error).toMatchObject({
          _tag: "ValidationError",
          operation: "list",
          cause:
            '[EDD-9094] Aggregate "Fleet": the cursor is not one a list returned. ' +
            "A cursor is opaque: pass back the text of a previous `list` result's `cursor`, unchanged, to the same list. Nothing was sent.",
        })
        expect(table.take()).toEqual([])
      }).pipe(Effect.provide(Layer.merge(layer, setting), { local: true }))
    })
  }
})

describe("the cursor a page hands back", () => {
  it.effect(
    "the filtered empty page advances over the four hidden rows, and over-read resumes after the last row returned",
    () => {
      const { table, layer } = recording()
      return Effect.gen(function* () {
        const db = yield* bind
        yield* populate(db)
        const page = pages(db)
        const first = yield* page.empty()
        expect(first.items).toEqual([])
        const sealed = cursorOf(first)
        expect(sealed).toMatch(/^s1\.older\./)
        expect(() => atob(sealed)).toThrow()
        const hidden = JSON.parse(atob(yield* open(sealed)))
        expect(hidden.pk.S).toContain("d-03")
        table.take()
        const second = yield* page.empty(sealed)
        expect(table.take()[0]!.input.ExclusiveStartKey).toEqual(hidden)
        expect(ids(second.items)).toEqual(["d-06", "d-07"])
        const rest = yield* db.entities.Devices.byAccount(account)
          .filter({ fleet: "f-1" })
          .startFrom(cursorOf(second))
          .collect()
        expect(ids([...second.items, ...rest])).toEqual(ids(devices.slice(6)))

        const overread = yield* page.overread()
        expect(ids(overread.items)).toEqual(["d-00", "d-01"])
        expect(atob(yield* open(cursorOf(overread)))).toContain("d-01")
        expect(ids((yield* page.overread(cursorOf(overread))).items)).toEqual(["d-02", "d-03"])
      }).pipe(Effect.provide(Layer.merge(layer, m3), { local: true }))
    },
  )

  it.effect("seals the bound entity helpers and soft-deleted item pages", () => {
    const { layer } = recording()
    return Effect.gen(function* () {
      const db = yield* bound(m3)
      yield* populate(db)
      const d = db.entities.Devices
      const query = Devices.query.byAccount(account)
      const first = yield* d.fetch(query, Query.limit(2))
      const cursor = cursorOf(first)
      expect(cursor).toMatch(/^s1\.older\./)
      const next = yield* d.fetch(query, Query.startFrom(cursor), Query.limit(2))
      expect(ids(next.items)).toEqual(["d-02", "d-03"])
      const scan = yield* d.scanFetch(Query.limit(2))
      const position = cursorOf(scan)
      expect(position).toMatch(/^s1\.older\./)
      const rest = yield* d.scanFetch(Query.startFrom(position))
      expect(ids([...scan.items, ...rest.items]).sort()).toEqual(ids(devices))

      const notes = db.entities.Notes
      for (const noteId of ["a", "b"]) {
        const key = { ...account, noteId }
        yield* notes.put(key)
        yield* notes.delete(key)
        yield* TestClock.adjust("1 second")
      }
      const deleted = notes.deleted.list({ ...account, noteId: "a" })
      const page = yield* deleted.limit(1).fetch()
      const start = cursorOf(page)
      expect(start).toMatch(/^s1\.older\./)
      const remaining = yield* deleted.startFrom(start).collect()
      expect([...page.items, ...remaining].map((row) => row.noteId).sort()).toEqual(["a", "b"])
    }).pipe(Effect.provide(layer, { local: true }))
  })

  it.effect("every terminal resumes a sharded cursor, including count's predicate path", () => {
    const { layer } = recording()
    return Effect.gen(function* () {
      const db = yield* bind
      yield* populate(db)
      const index = db.entities.Devices.byShard(account)
      const cursor = cursorOf(yield* index.limit(2).fetch())
      const q = index.startFrom(cursor)
      const rest = ids(devices.slice(2))
      expect(ids(yield* q.collect())).toEqual(rest)
      expect(ids(yield* Stream.runCollect(q.paginate()))).toEqual(rest)
      expect(yield* q.count()).toBe(rest.length)
      const filtered = q.filterBy((d) => d.x % 2 === 0)
      const even = ids(devices.slice(2).filter((d) => d.x % 2 === 0))
      expect(ids(yield* filtered.collect())).toEqual(even)
      expect(ids(yield* Stream.runCollect(filtered.paginate()))).toEqual(even)
      const decrypt = vi.spyOn(globalThis.crypto.subtle, "decrypt")
      expect(yield* filtered.count()).toBe(even.length)
      expect(decrypt).toHaveBeenCalledTimes(2)
    }).pipe(Effect.provide(Layer.merge(layer, m3), { local: true }))
  })

  it.effect("a planned count resumes at the sealed position", () => {
    const { layer } = recording()
    return Effect.gen(function* () {
      const db = yield* bind
      yield* populate(db)
      const planned = db.entities.Devices.byFleet(account).within({ x: { gte: 1 } })
      const page = yield* planned.limit(2).fetch()
      expect(page.items).toHaveLength(2)
      expect(yield* planned.startFrom(cursorOf(page)).count()).toBe(9)
    }).pipe(Effect.provide(Layer.merge(layer, m3), { local: true }))
  })

  for (const [kind, make, total] of plainCounts) {
    it.effect(`a plain ${kind} counts from the cursor in every sealing mode`, () => {
      const { table, layer } = recording()
      return Effect.gen(function* () {
        const plain = yield* bind
        const strict = yield* bound(m3)
        yield* populate(plain)
        yield* populateNotes(plain)
        const original = cursorOf(yield* make(plain).limit(2).fetch())
        const sealed = cursorOf(yield* make(strict).limit(2).fetch())
        expect(original.startsWith("s1.")).toBe(false)
        expect(sealed).toMatch(/^s1\.older\./)
        table.take()
        const count = (db: Client, cursor: string) =>
          Effect.gen(function* () {
            const query = make(db)
            expect(yield* query.count()).toBe(total)
            const full = table.take()
            expect(full).toHaveLength(1)
            expect(full[0]!.input.ExclusiveStartKey).toBeUndefined()

            const resumed = query.startFrom(cursor)
            const remaining = yield* resumed.collect()
            expect(remaining).toHaveLength(total - 2)
            const key = table.take()[0]!.input.ExclusiveStartKey
            expect(key).toBeDefined()
            expect(yield* resumed.filterBy(() => true).count()).toBe(remaining.length)
            table.take()

            // #309 fixes plain count() ignoring startFrom in 1.52.0. The first
            // request now differs from a full count only by ExclusiveStartKey.
            expect(yield* resumed.count()).toBe(remaining.length)
            const requests = table.take()
            expect(requests).toEqual([
              { command: full[0]!.command, input: { ...full[0]!.input, ExclusiveStartKey: key } },
            ])
            if (cursor.startsWith("s1.")) {
              yield* refusal(query.startFrom(`${cursor}!`).count(), altered)
              expect(table.take()).toEqual([])
            }
            return { full, requests }
          })
        const expected = yield* count(plain, original)
        const disabled = yield* bound(none)
        expect(yield* count(disabled, original)).toEqual(expected)
        expect(yield* count(strict, sealed)).toEqual(expected)
        for (const mode of [m1, m2]) {
          const reader = yield* bound(mode)
          expect(yield* count(reader, original)).toEqual(expected)
          expect(yield* count(reader, sealed)).toEqual(expected)
        }
        yield* refusal(make(strict).startFrom(original).count(), unsealed)
        yield* refusal(make(disabled).startFrom(sealed).count(), noKeys)
        expect(table.take()).toEqual([])
      }).pipe(Effect.provide(layer, { local: true }))
    })
  }

  it.effect("opens before the existing plan, shard checksum and list checks", () => {
    const { table, layer } = recording()
    return Effect.gen(function* () {
      const db = yield* bind
      yield* populate(db)
      const page = pages(db)
      const skip = cursorOf(yield* page.skip())
      const jump = cursorOf(yield* page.jump())
      const sharded = cursorOf(yield* page.shards())
      expect(Cursor.decode(yield* open(skip))?.s).toBe("skip-scan")
      expect(Cursor.decode(yield* open(jump))?.s).toBe("jump")
      const positions = Cursor.decode(yield* open(sharded))!
      expect(positions.z).toHaveLength(3)
      expect(positions.c).toBeTruthy()
      const changed = Cursor.encodeV2({ ...positions, c: "changed" })
      const mismatch = cursorOf(yield* CursorSeal.sealPage({ cursor: Option.some(changed) }))
      table.take()
      expect(yield* Effect.flip(page.shards(mismatch))).toMatchObject({
        cause: expect.stringContaining("positions were altered"),
      })
      expect(yield* Effect.flip(page.legacy(skip))).toMatchObject({
        cause: expect.stringContaining("with .within()"),
      })
      expect(yield* Effect.flip(page.list(jump))).toMatchObject({
        cause: expect.stringContaining("not one a list returned"),
      })
      const decrypt = vi.spyOn(globalThis.crypto.subtle, "decrypt")
      const refused = yield* Effect.flip(
        db.aggregates.ShardedFleets.list(account, { cursor: sharded }),
      )
      expect(refused).toMatchObject({
        operation: "list",
        cause: expect.stringContaining("[EDD-9051]"),
      })
      expect(decrypt).not.toHaveBeenCalled()
      expect(table.take()).toEqual([])
    }).pipe(Effect.provide(Layer.merge(layer, m3), { local: true }))
  })
})

const alteredAt = (cursor: string, offset: number) => {
  const header = cursor.slice(0, cursor.lastIndexOf(".") + 1)
  const payload = Buffer.from(cursor.slice(header.length), "base64url")
  const i = offset < 0 ? payload.length + offset : offset
  payload[i] = payload[i]! ^ 1
  return header + payload.toString("base64url")
}

describe("refusals before any request", () => {
  it.effect("reports a cursor that fails to open before a refused key composite", () => {
    const { table, layer } = recording()
    return Effect.gen(function* () {
      const db = yield* bind
      yield* populate(db)
      const devices = db.entities.Devices
      const cursor = cursorOf(yield* devices.byFleet(account).limit(2).fetch())
      const query = devices.byFleet({ ...account, fleet: "f-1", x: Number.NaN })
      table.take()
      for (const q of [query, query.startFrom(cursor)]) {
        expect(yield* Effect.flip(q.fetch())).toMatchObject({
          _tag: "ValidationError",
          cause: { _tag: "KeyValueError", message: expect.stringContaining("[EDD-9096]") },
        })
      }
      yield* refusal(query.startFrom(alteredAt(cursor, -1)).fetch(), altered)
      yield* refusal(query.startFrom(yield* open(cursor)).fetch(), unsealed)
      expect(table.take()).toEqual([])
    }).pipe(Effect.provide(Layer.merge(layer, m3), { local: true }))
  })

  it.effect("rejects edits to the header, salt, ciphertext, tag and encoding", () => {
    const { table, layer } = recording()
    return Effect.gen(function* () {
      const db = yield* bound(CursorSealing.layer({ keys: { ...keys, other: a }, seal: "older" }))
      yield* populate(db)
      const page = pages(db)
      const cursor = cursorOf(yield* page.legacy())
      table.take()
      for (const changed of [
        cursor.replace("s1.", "s2."),
        cursor.replace("older", "newer"),
        cursor.replace("older", "other"), // listed with identical bytes, but the AAD changed
        cursor.replace("older", "bad!"),
        alteredAt(cursor, 0),
        alteredAt(cursor, 16),
        alteredAt(cursor, -1),
        cursor.slice(0, -1),
        cursor.slice(0, 12),
        `${cursor}A`,
        `${cursor}=`,
        `${cursor}\n`,
        cursor.replace(/.$/, "!"),
        "s1.older",
        "s1..",
        "s1.older.",
      ]) {
        yield* refusal(page.legacy(changed), altered)
        yield* refusal(page.list(changed), altered, true)
        expect(table.take(), changed).toEqual([])
      }
      const unknown = cursor.replace("older", "oldef")
      yield* refusal(page.legacy(unknown), missing)
      const wrong = yield* bound(CursorSealing.layer({ keys: { older: b } }))
      yield* refusal(pages(wrong).legacy(cursor), altered)
      yield* refusal(pages(wrong).list(cursor), altered, true)
      expect(table.take()).toEqual([])
    }).pipe(Effect.provide(layer, { local: true }))
  })

  it.effect(
    "all terminals refuse before a legacy versions probe, while explain and asParams ignore the cursor",
    () => {
      const { table, layer } = recording()
      return Effect.gen(function* () {
        const db = yield* bind
        const key = { ...account, noteId: "n-1" }
        // History written before snapshots acquired the item's sort key segment.
        for (const version of [1, 2, 3]) {
          table.seed("paging", {
            pk: { S: "$paging#v1#note#accountid_a-1" },
            sk: { S: `$paging#v1#note#v#000000${version}` },
            accountId: { S: key.accountId },
            noteId: { S: key.noteId },
            version: { N: String(version) },
            __edd_e__: { S: "Note" },
          })
        }
        const q = db.entities.Notes.versions(key)
        const first = yield* q.limit(1).fetch()
        expect(first.items).toHaveLength(1)
        const cursor = cursorOf(first)
        expect(cursor).toMatch(/^s1\.older\./)
        expect(yield* q.startFrom(cursor).collect()).toHaveLength(2)
        expect(table.take()[0]?.input).toMatchObject({ Limit: 1, ProjectionExpression: "#sk" })

        const invalid = alteredAt(cursor, -1)
        const resumed = q.startFrom(invalid)
        expect(yield* resumed.explain()).toEqual(yield* q.explain())
        const raw = Devices.query.byAccount(account)
        expect(yield* Query.asParams(Query.startFrom(raw, invalid))).toEqual(
          yield* Query.asParams(raw),
        )
        yield* refusal(resumed.fetch(), altered)
        yield* refusal(resumed.collect(), altered)
        yield* refusal(Stream.runCollect(resumed.paginate()), altered)
        yield* refusal(resumed.count(), altered)
        expect(table.take()).toEqual([])
      }).pipe(Effect.provide(Layer.merge(layer, m3), { local: true }))
    },
  )

  it.effect(
    "neither the four refusals nor their logs, span attributes or events disclose cursor or key material",
    () => {
      const { table, layer } = recording()
      const log: Array<unknown> = []
      const logger = Logger.make(({ message, cause }) => {
        log.push({ message, cause })
      })
      const trace = recordingTracer()
      const capture = Layer.mergeAll(
        layer,
        trace.layer,
        Logger.layer([logger]),
        ConsumedCapacity.layer(),
      )
      return Effect.gen(function* () {
        const db = yield* bound(m3)
        yield* populate(db)
        const sealed = cursorOf(yield* pages(db).legacy())
        const text = yield* open(sealed).pipe(under(m1))
        const changed = alteredAt(sealed, -1)
        const mismatched = yield* bound(retired)
        const disabled = yield* bound(none)
        trace.spans.length = 0
        table.take()
        const errors: Array<unknown> = []
        for (const [client, cursor, reason] of [
          [disabled, sealed, noKeys],
          [mismatched, sealed, missing],
          [db, changed, altered],
          [db, text, unsealed],
        ] as const) {
          const page = pages(client)
          const query = yield* refusal(page.legacy(cursor), reason)
          const list = yield* refusal(page.list(cursor), reason, true)
          errors.push(query, list)
          yield* Effect.logError(query, list)
        }
        // A genuine opening followed by an existing placement refusal must be safe too.
        const misplaced = yield* Effect.flip(pages(db).shards(sealed))
        expect(misplaced).toMatchObject({
          operation: "query.startFrom",
          cause: expect.stringContaining("EDD-9094"),
        })
        errors.push(misplaced)
        yield* Effect.logError(misplaced)
        expect(table.take()).toEqual([])
        expect(log.length).toBeGreaterThanOrEqual(5)
        expect(trace.named().length).toBeGreaterThanOrEqual(9)
        const spans = trace.spans.map((s) => ({
          name: s.name,
          attributes: [...s.attributes],
          events: s.events,
        }))
        const output = JSON.stringify({ log, spans, errors }, (_, value) =>
          typeof value === "bigint" ? String(value) : value,
        )
        for (const secret of [
          sealed,
          changed,
          text,
          atob(text),
          "d-01",
          "older",
          ...(["base64", "base64url", "hex"] as const).map((form) =>
            Buffer.from(bytes).toString(form),
          ),
        ])
          expect(output).not.toContain(secret)
      }).pipe(Effect.provide(capture, { local: true }))
    },
  )
})

describe("where the setting is read", () => {
  it.effect(
    "keeps a captured setting and otherwise uses the fiber, including unbound operations",
    () => {
      const { layer } = recording()
      return Effect.gen(function* () {
        const plain = yield* bind
        yield* populate(plain)
        const pinned = yield* bound(none)
        const sealed = yield* bound(m3)
        const off = { sealsWith: Option.none(), opens: [], acceptsUnsealed: true }
        const on = {
          sealsWith: Option.some("older"),
          opens: Object.keys(keys),
          acceptsUnsealed: false,
        }
        expect(yield* CursorSealing.status).toEqual(off)
        expect(yield* CursorSealing.status.pipe(under(m3))).toEqual(on)
        expect(
          yield* pinned.aggregates.Fleets.provide(CursorSealing.status).pipe(under(m3)),
        ).toEqual(off)
        expect(yield* sealed.aggregates.Fleets.provide(CursorSealing.status)).toEqual(on)
        expect(
          yield* plain.aggregates.Fleets.provide(CursorSealing.status).pipe(under(m3)),
        ).toEqual(on)
        for (const name of ["legacy", "collection", "list"] as const) {
          const original = cursorOf(yield* pages(plain)[name]())
          expect(cursorOf(yield* pageUnder(m3, pages(pinned)[name]()))).toBe(original)
          expect(cursorOf(yield* pages(sealed)[name]())).toMatch(/^s1\.older\./)
          expect(cursorOf(yield* pageUnder(m3, pages(plain)[name]()))).toMatch(/^s1\.older\./)
        }
        const raw = Devices.query.byAccount(account).pipe(Query.limit(2))
        const first = yield* Query.execute(raw).pipe(under(m3))
        const cursor = cursorOf(first)
        expect(cursor).toMatch(/^s1\.older\./)
        const second = yield* raw.pipe(Query.startFrom(cursor), Query.execute, under(m1))
        expect(ids(second.items)).toEqual(["d-02", "d-03"])
        const list = yield* aggregates.Fleets.list(account, { limit: 1 }).pipe(under(m3))
        expect(cursorOf(list)).toMatch(/^s1\.older\./)
        expect(
          (yield* aggregates.Fleets.list(account, { cursor: cursorOf(list) }).pipe(under(m1))).data,
        ).toHaveLength(2)
      }).pipe(Effect.provide(layer, { local: true }))
    },
  )

  it.effect(
    "bound accessor, collection and Entity.paginate streams keep keys, pin off or inherit at consumption",
    () => {
      const { layer, table } = recording()
      return Effect.gen(function* () {
        const ambient = yield* bind
        const sealed = yield* bound(m3)
        const pinned = yield* bound(none)
        yield* populate(sealed)
        const cursor = cursorOf(yield* pages(sealed).legacy())
        const grouped = cursorOf(yield* pages(sealed).collection())
        const streams = (db: Client): Array<Stream.Stream<unknown, unknown>> => [
          db.entities.Devices.byAccount(account).startFrom(cursor).paginate(),
          db.collections.activity!(account).startFrom(grouped).paginate(),
          db.entities.Devices.paginate(Devices.query.byAccount(account), Query.startFrom(cursor)),
        ]
        const consume = (db: Client) =>
          Effect.forEach(streams(db), (stream) => Stream.runCollect(stream))
        const resumed = yield* consume(sealed)
        expect(resumed.map((items) => items.length)).toEqual([10, 11, 10])
        expect(yield* consume(ambient).pipe(under(m3))).toEqual(resumed)
        table.take()
        for (const stream of streams(pinned)) {
          yield* refusal(Stream.runCollect(stream).pipe(under(m3)), noKeys)
        }
        expect(table.take()).toEqual([])
      }).pipe(Effect.provide(layer, { local: true }))
    },
  )

  it.effect("unbound Query.paginate pins the setting where its effect runs", () => {
    const { layer, table } = recording()
    return Effect.gen(function* () {
      const db = yield* bound(m3)
      yield* populate(db)
      const cursor = cursorOf(yield* pages(db).legacy())
      const build = Devices.query.byAccount(account).pipe(Query.startFrom(cursor), Query.paginate)
      const enabled = yield* build.pipe(under(m3))
      const disabled = yield* build.pipe(under(none))
      const absent = yield* build
      expect(ids((yield* Stream.runCollect(enabled)).flat())).toEqual(ids(devices.slice(2)))
      table.take()
      yield* refusal(Stream.runCollect(disabled).pipe(under(m3)), noKeys)
      yield* refusal(Stream.runCollect(absent).pipe(under(m3)), noKeys)
      expect(table.take()).toEqual([])
    }).pipe(Effect.provide(layer, { local: true }))
  })

  it.effect("adds no requests, operation scopes or capacity", () => {
    const { table } = recording()
    const { service, sent } = withConsumedCapacity(table.client)
    const { reports, onOperation } = collectReports()
    const layer = Layer.mergeAll(
      mockDynamoClientLayer(service),
      MainTable.layer({ name: "paging" }),
      ConsumedCapacity.layer({ onOperation }),
    )
    return Effect.gen(function* () {
      const plain = yield* bind
      const sealed = yield* bound(m3)
      yield* populate(plain)
      const read = (client: Client) =>
        Effect.gen(function* () {
          reports.length = 0
          sent.length = 0
          const page = pages(client)
          for (const fetch of [page.legacy, page.list, page.skip, page.shards, page.collection]) {
            yield* fetch(cursorOf(yield* fetch()))
          }
          return { requests: sent.splice(0), totals: reports.splice(0) }
        })
      const before = yield* read(plain)
      expect(before.totals).toHaveLength(10)
      expect(before.totals[0]?.capacityUnits).toBeGreaterThan(0)
      expect(yield* read(sealed)).toEqual(before)
      yield* refusal(pages(sealed).legacy("bad"), unsealed)
      expect(sent).toEqual([])
      expect(reports).toMatchObject([{ requests: 0, capacityUnits: 0 }])
    }).pipe(Effect.provide(layer, { local: true }))
  })
})

it.effect(
  "EventStore head reads discard their cursors without sealing, unlike a caller's query",
  () => {
    class Added extends Schema.TaggedClass<Added>()("Added", { n: Schema.Number }) {}
    const stream = EventStore.makeStream({
      table: MainTable,
      streamName: "Counter",
      streamId: { composite: ["id"] },
      events: [Added],
      snapshot: { schema: Schema.Struct({ n: Schema.Number }), mode: "inline" },
    })
    const noChange: EventStore.Decider<{ n: number }, string, Added> = {
      initialState: { n: 0 },
      decide: () => Effect.succeed([]),
      evolve: (state, added) => ({ n: state.n + added.n }),
    }
    const { layer, table } = recording()
    return Effect.gen(function* () {
      const id = { id: "counter" }
      const events = yield* EventStore.bind(stream)
      yield* events.append(id, [new Added({ n: 1 })], 0, { snapshot: { n: 1 } })
      // Two events above a stale inline snapshot ensure both Limit: 1 probes get a cursor.
      yield* events.append(id, [new Added({ n: 2 }), new Added({ n: 3 })], 1)
      const encrypt = vi.spyOn(globalThis.crypto.subtle, "encrypt")
      table.take()
      expect(yield* events.currentVersion(id)).toBe(3)
      expect(table.take().map((r) => r.input.Limit)).toEqual([1])
      const handle = EventStore.commandHandler(noChange, events, { verifySnapshot: false })
      const error = yield* Effect.flip(handle(id, "noop", { expectedVersion: 1 }))
      expect(error).toMatchObject({ _tag: "VersionConflict", actualVersion: 3 })
      const [get, probe] = table.take()
      expect(get?.command).toBe("GetItem")
      expect(probe?.input).toMatchObject({
        Limit: 1,
        ScanIndexForward: false,
        KeyConditionExpression: expect.stringContaining("BETWEEN"),
      })
      expect(encrypt).not.toHaveBeenCalled()
      const visible = yield* stream.query
        .events(id)
        .pipe(Query.reverse, Query.limit(1), Query.execute)
      expect(cursorOf(visible)).toMatch(/^s1\.older\./)
      expect(encrypt).toHaveBeenCalledOnce()
    }).pipe(Effect.provide(Layer.merge(layer, m3), { local: true }))
  },
)
