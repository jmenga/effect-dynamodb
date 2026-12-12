/**
 * Cursor codecs (DESIGN §10 "Cursor codecs"): the application's choice of what
 * a page cursor is. `plain` (the default) hands out the library's own text,
 * byte for byte; `bound` adds a digest of the query and scope; `sealed`
 * encrypts and authenticates it. A refused cursor fails the terminal with
 * `[EDD-9094]` and a `cursorProblem`, before anything is sent.
 */

import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit, Layer, Option, Redacted } from "effect"
import * as CursorCodec from "../src/CursorCodec.js"
import * as Cursor from "../src/internal/Cursor.js"
import * as CursorSealing from "../src/internal/CursorSealing.js"
import type * as Query from "../src/Query.js"
import { type ListingItem, makeListings, STORE } from "./helpers/ListingsFixture.js"
import type { Partition } from "./helpers/PartitionMock.js"

const fixture = makeListings()

/** Three listings per status, prices 10 / 40 / 70: in index order, every `active` row comes first. */
const items: Array<ListingItem> = ["active", "pending", "sold"].flatMap((status, s) =>
  [10, 40, 70].map((price, p) => ({ storeId: STORE, listingId: `l-${s}-${p}`, status, price })),
)

const ids = (rows: ReadonlyArray<{ readonly listingId: string }>) =>
  rows.map((row) => row.listingId)

const KEY_A = new Uint8Array(32).fill(1)
const KEY_B = new Uint8Array(32).fill(2)

const sealedA = CursorCodec.sealed({ keys: [{ id: "a", key: Redacted.make(KEY_A) }] })

const binding = (query: string, scope?: string): CursorCodec.CursorBinding => ({
  query,
  scope,
})

const envelope = (position: string, context?: string): CursorCodec.CursorEnvelope => ({
  position,
  context,
})

/** Run `f` against the listings partition, under `codec` when one is given. */
const run = <X>(
  f: (byStore: (pins: object) => any, partition: Partition) => Effect.Effect<X, unknown, any>,
  codec?: CursorCodec.CursorCodecService,
): Effect.Effect<X, unknown> => {
  const { partition, layer } = fixture.serve(items, [], { evaluateFilter: true })
  const layers = codec === undefined ? layer : Layer.merge(layer, CursorCodec.layer(codec))
  return Effect.gen(function* () {
    const listings = yield* fixture.listings
    return yield* f((pins) => listings.byStore(pins), partition)
  }).pipe(Effect.provide(layers)) as Effect.Effect<X, unknown>
}

/** The cursor refusal a terminal fails with, after asserting nothing was sent. */
const refusedBefore = (
  partition: Partition,
  effect: Effect.Effect<unknown, unknown>,
): Effect.Effect<{ readonly problem: unknown; readonly cause: string }, unknown> =>
  Effect.gen(function* () {
    partition.clear()
    const error: any = yield* Effect.flip(effect)
    expect(error._tag).toBe("ValidationError")
    expect(partition.inputs).toHaveLength(0)
    return { problem: error.cursorProblem, cause: String(error.cause) }
  })

const withSealed = <X>(
  f: (byStore: (pins: object) => any, partition: Partition) => Effect.Effect<X, unknown, any>,
) => Effect.flatMap(sealedA, (codec) => run(f, codec))

describe("CursorCodec.plain (the default)", () => {
  it.effect("without a codec, a page's cursor is the legacy text, byte for byte", () =>
    run((byStore) =>
      Effect.gen(function* () {
        const page: Query.Page<ListingItem> = yield* byStore({ storeId: STORE }).limit(2).fetch()
        const text = Option.getOrThrow(page.cursor)
        expect(text).toBe(btoa(JSON.stringify(JSON.parse(atob(text)))))
      }),
    ),
  )

  it.effect("the plain codec in context hands out the same bytes as no codec", () =>
    Effect.gen(function* () {
      const none = yield* run((byStore) => byStore({ storeId: STORE }).limit(2).fetch())
      const plain = yield* run(
        (byStore) => byStore({ storeId: STORE }).limit(2).fetch(),
        CursorCodec.plain,
      )
      expect((plain as any).cursor).toEqual((none as any).cursor)
    }),
  )

  it.effect("the disclosure: a filtered page's plain cursor names a row it didn't return", () =>
    run((byStore) =>
      Effect.gen(function* () {
        // Every `active` row comes first, and the filter drops them all.
        const page: Query.Page<ListingItem> = yield* byStore({ storeId: STORE })
          .filter({ status: "sold" })
          .pageSize(3)
          .maxPages(1)
          .fetch()
        expect(page.items).toEqual([])
        const key = JSON.parse(atob(Option.getOrThrow(page.cursor)))
        expect(key.pk.S).toContain("l-0-2")
      }),
    ),
  )

  it.effect("cursorContext under the plain codec is refused before anything is sent", () =>
    run((byStore, partition) =>
      Effect.gen(function* () {
        const { problem, cause } = yield* refusedBefore(
          partition,
          byStore({ storeId: STORE }).cursorContext("since=1").limit(2).fetch(),
        )
        expect(problem).toBe("contextUnsupported")
        expect(cause).toContain("[EDD-9194]")
      }),
    ),
  )
})

describe("the library's own cursor refusals carry a cursorProblem", () => {
  it.effect("text that was never a cursor is malformed", () =>
    run((byStore, partition) =>
      Effect.map(
        refusedBefore(partition, byStore({ storeId: STORE }).startFrom("not a cursor").fetch()),
        ({ problem, cause }) => {
          expect(problem).toBe("malformed")
          expect(cause).toContain("[EDD-9094]")
        },
      ),
    ),
  )

  it.effect("a .within() cursor of other bounds is otherQuery, under any codec", () =>
    withSealed((byStore, partition) =>
      Effect.gen(function* () {
        const page: Query.Page<ListingItem> = yield* byStore({ storeId: STORE })
          .within({ price: { gte: 20, lte: 50 } })
          .limit(1)
          .fetch()
        const { problem } = yield* refusedBefore(
          partition,
          byStore({ storeId: STORE })
            .within({ price: { gte: 0, lte: 90 } })
            .startFrom(Option.getOrThrow(page.cursor))
            .fetch(),
        )
        expect(problem).toBe("otherQuery")
      }),
    ),
  )
})

describe("CursorCodec.bound", () => {
  const codec = CursorCodec.bound()

  it.effect("round-trips a position and context under its binding", () =>
    Effect.gen(function* () {
      const text = yield* codec.encode(envelope("pos", "ctx"), binding("q1", "tenant-1"))
      expect(text.startsWith("b1.")).toBe(true)
      const opened = yield* codec.decode(text, binding("q1", "tenant-1"))
      expect(opened).toEqual(envelope("pos", "ctx"))
    }),
  )

  it.effect("refuses a cursor of another query", () =>
    Effect.gen(function* () {
      const text = yield* codec.encode(envelope("pos"), binding("q1"))
      const error = yield* Effect.flip(codec.decode(text, binding("q2")))
      expect(error.problem).toBe("otherQuery")
    }),
  )

  it.effect("refuses a cursor of another scope, or of no scope", () =>
    Effect.gen(function* () {
      const text = yield* codec.encode(envelope("pos"), binding("q1", "tenant-1"))
      expect((yield* Effect.flip(codec.decode(text, binding("q1", "tenant-2")))).problem).toBe(
        "otherScope",
      )
      expect((yield* Effect.flip(codec.decode(text, binding("q1")))).problem).toBe("otherScope")
    }),
  )

  it.effect("refuses a plain cursor by default, and reads it as plain with acceptPlain", () =>
    Effect.gen(function* () {
      const plainText = btoa('{"pk":{"S":"x"}}')
      expect((yield* Effect.flip(codec.decode(plainText, binding("q1")))).problem).toBe("malformed")
      const lenient = CursorCodec.bound({ acceptPlain: true })
      expect(yield* lenient.decode(plainText, binding("q1"))).toEqual(envelope(plainText))
    }),
  )

  it.effect("refuses text with its prefix that isn't its body", () =>
    Effect.gen(function* () {
      expect((yield* Effect.flip(codec.decode("b1.!!!", binding("q1")))).problem).toBe("malformed")
      const notBody = `b1.${Cursor.toBase64Url(new TextEncoder().encode('{"q":1}'))}`
      expect((yield* Effect.flip(codec.decode(notBody, binding("q1")))).problem).toBe("malformed")
    }),
  )
})

describe("the position a bound or sealed cursor stores", () => {
  // What a GSI query's plain cursor holds: the table key and one index key pair.
  const gsiKey = {
    pk: { S: "$app#v1#device#deviceid_d-0123456789abcdef" },
    sk: { S: "$app#v1#device" },
    gsi1pk: { S: "$app#v1#device#accountid_acct-000123" },
    gsi1sk: { S: "$app#v1#device#seenat_2026-12-11t18:04:05.123z#deviceid_d-0123456789abcdef" },
  }
  const legacy = btoa(JSON.stringify(gsiKey))
  const v2 = Cursor.encodeV2({ v: 2, k: { pk: { S: "日本" }, sk: { B: "AAE=" } } })
  const bodyOf = (text: string): Record<string, unknown> =>
    JSON.parse(new TextDecoder().decode(Cursor.fromBase64(text.slice("b1.".length), true)))

  const positions: ReadonlyArray<readonly [string, string]> = [
    ["a legacy key cursor", legacy],
    ["a v2 cursor", v2],
    ["text that is neither", "not-base64 at all"],
    ["base64 of text that is not JSON", btoa("plain words")],
    ["base64 that would re-encode differently", `${btoa('{"a":1}').replace(/=+$/, "")}`],
  ]

  for (const [name, position] of positions) {
    it.effect(`${name} comes back byte for byte, bound and sealed`, () =>
      Effect.gen(function* () {
        const sealed = yield* sealedA
        for (const codec of [CursorCodec.bound(), sealed]) {
          const text = yield* codec.encode(envelope(position), binding("q1", "t"))
          expect((yield* codec.decode(text, binding("q1", "t"))).position).toBe(position)
        }
      }),
    )
  }

  it.effect("a legacy position is stored as its JSON, with no base64 inside", () =>
    Effect.gen(function* () {
      const text = yield* CursorCodec.bound().encode(envelope(legacy), binding("q1"))
      const body = bodyOf(text)
      expect(body.p).toBeUndefined()
      expect(body.l).toEqual(gsiKey)
    }),
  )

  it.effect("a v2 position is stored as its JSON", () =>
    Effect.gen(function* () {
      const text = yield* CursorCodec.bound().encode(envelope(v2), binding("q1"))
      expect(bodyOf(text).v).toEqual({ v: 2, k: { pk: { S: "日本" }, sk: { B: "AAE=" } } })
    }),
  )

  it.effect("a sealed GSI cursor stays within 1.4 times its plain length", () =>
    Effect.gen(function* () {
      const sealed = yield* sealedA
      const text = yield* sealed.encode(envelope(legacy), binding("q1", "tenant-1"))
      expect(text.length).toBeLessThanOrEqual(Math.ceil(legacy.length * 1.4))
    }),
  )
})

describe("CursorCodec.sealed", () => {
  it.effect("round-trips, and the text shows nothing of the position or context", () =>
    Effect.gen(function* () {
      const codec = yield* sealedA
      const text = yield* codec.encode(envelope("device-123", "since=1"), binding("q1"))
      expect(text.startsWith("s1.a.")).toBe(true)
      const body = Cursor.fromBase64(text.slice("s1.a.".length), true)
      const latin1 = String.fromCharCode(...body)
      expect(latin1).not.toContain("device-123")
      expect(latin1).not.toContain("since")
      expect(yield* codec.decode(text, binding("q1"))).toEqual(envelope("device-123", "since=1"))
    }),
  )

  it.effect("seals the same position differently each time (a fresh nonce)", () =>
    Effect.gen(function* () {
      const codec = yield* sealedA
      const one = yield* codec.encode(envelope("pos"), binding("q1"))
      const two = yield* codec.encode(envelope("pos"), binding("q1"))
      expect(one).not.toBe(two)
    }),
  )

  it.effect("refuses a changed cursor as forged", () =>
    Effect.gen(function* () {
      const codec = yield* sealedA
      const text = yield* codec.encode(envelope("pos"), binding("q1"))
      const last = text.at(-1) === "A" ? "B" : "A"
      const changed = text.slice(0, -1) + last
      expect((yield* Effect.flip(codec.decode(changed, binding("q1")))).problem).toBe("forged")
    }),
  )

  it.effect("refuses a cursor sealed by another key under the same id as forged", () =>
    Effect.gen(function* () {
      const other = yield* CursorCodec.sealed({ keys: [{ id: "a", key: Redacted.make(KEY_B) }] })
      const text = yield* other.encode(envelope("pos"), binding("q1"))
      const codec = yield* sealedA
      expect((yield* Effect.flip(codec.decode(text, binding("q1")))).problem).toBe("forged")
    }),
  )

  it.effect("refuses a cursor sealed under a key id it doesn't hold", () =>
    Effect.gen(function* () {
      const other = yield* CursorCodec.sealed({ keys: [{ id: "b", key: Redacted.make(KEY_B) }] })
      const text = yield* other.encode(envelope("pos"), binding("q1"))
      const codec = yield* sealedA
      expect((yield* Effect.flip(codec.decode(text, binding("q1")))).problem).toBe("unknownKey")
    }),
  )

  it.effect("rotation: the new key seals, the old key still opens what it sealed", () =>
    Effect.gen(function* () {
      const old = yield* sealedA
      const oldCursor = yield* old.encode(envelope("pos"), binding("q1"))
      const rotated = yield* CursorCodec.sealed({
        keys: [
          { id: "b", key: Redacted.make(KEY_B) },
          { id: "a", key: Redacted.make(KEY_A) },
        ],
      })
      expect(yield* rotated.decode(oldCursor, binding("q1"))).toEqual(envelope("pos"))
      const newCursor = yield* rotated.encode(envelope("pos"), binding("q1"))
      expect(newCursor.startsWith("s1.b.")).toBe(true)
    }),
  )

  it.effect("takes a key as standard base64 text", () =>
    Effect.gen(function* () {
      const fromText = yield* CursorCodec.sealed({
        keys: [{ id: "a", key: Redacted.make(Cursor.toBase64(KEY_A)) }],
      })
      const text = yield* fromText.encode(envelope("pos"), binding("q1"))
      expect(yield* (yield* sealedA).decode(text, binding("q1"))).toEqual(envelope("pos"))
    }),
  )

  it.effect("refuses another query's and another scope's cursor", () =>
    Effect.gen(function* () {
      const codec = yield* sealedA
      const text = yield* codec.encode(envelope("pos"), binding("q1", "tenant-1"))
      expect((yield* Effect.flip(codec.decode(text, binding("q2", "tenant-1")))).problem).toBe(
        "otherQuery",
      )
      expect((yield* Effect.flip(codec.decode(text, binding("q1", "tenant-2")))).problem).toBe(
        "otherScope",
      )
    }),
  )

  it.effect("refuses a plain cursor: sealed has no plain fallback", () =>
    Effect.gen(function* () {
      const codec = yield* sealedA
      const plainText = btoa('{"pk":{"S":"x"},"sk":{"S":"y"}}')
      expect((yield* Effect.flip(codec.decode(plainText, binding("q1")))).problem).toBe("malformed")
    }),
  )

  it.effect("refuses a truncated cursor and text that isn't base64url", () =>
    Effect.gen(function* () {
      const codec = yield* sealedA
      expect((yield* Effect.flip(codec.decode("s1.a.AAAA", binding("q1")))).problem).toBe("forged")
      expect((yield* Effect.flip(codec.decode("s1.a.@@", binding("q1")))).problem).toBe("malformed")
      expect((yield* Effect.flip(codec.decode("s1.nokeyid", binding("q1")))).problem).toBe(
        "malformed",
      )
    }),
  )

  const defect = (options: CursorCodec.SealedOptions) =>
    Effect.map(Effect.exit(CursorCodec.sealed(options)), (exit) => {
      expect(Exit.isFailure(exit)).toBe(true)
      return String(Exit.isFailure(exit) ? exit.cause : "")
    })

  it.effect("a key that isn't 32 bytes is an [EDD-9193] defect", () =>
    Effect.map(defect({ keys: [{ id: "a", key: Redacted.make(new Uint8Array(16)) }] }), (cause) =>
      expect(cause).toContain("[EDD-9193]"),
    ),
  )

  it.effect("a bad or repeated key id is an [EDD-9193] defect", () =>
    Effect.gen(function* () {
      expect(yield* defect({ keys: [{ id: "a.b", key: Redacted.make(KEY_A) }] })).toContain(
        "[EDD-9193]",
      )
      expect(
        yield* defect({
          keys: [
            { id: "a", key: Redacted.make(KEY_A) },
            { id: "a", key: Redacted.make(KEY_B) },
          ],
        }),
      ).toContain("[EDD-9193]")
    }),
  )
})

describe("cursor codecs on a query", () => {
  it.effect("a sealed cursor resumes exactly where the plain one does", () =>
    Effect.gen(function* () {
      const plainPages = yield* run((byStore) =>
        Effect.gen(function* () {
          const first: Query.Page<ListingItem> = yield* byStore({ storeId: STORE }).limit(4).fetch()
          const second: Query.Page<ListingItem> = yield* byStore({ storeId: STORE })
            .limit(4)
            .startFrom(Option.getOrThrow(first.cursor))
            .fetch()
          return [ids(first.items), ids(second.items)]
        }),
      )
      const sealedPages = yield* withSealed((byStore) =>
        Effect.gen(function* () {
          const first: Query.Page<ListingItem> = yield* byStore({ storeId: STORE }).limit(4).fetch()
          expect(Option.getOrThrow(first.cursor).startsWith("s1.a.")).toBe(true)
          const second: Query.Page<ListingItem> = yield* byStore({ storeId: STORE })
            .limit(4)
            .startFrom(Option.getOrThrow(first.cursor))
            .fetch()
          return [ids(first.items), ids(second.items)]
        }),
      )
      expect(sealedPages).toEqual(plainPages)
    }),
  )

  it.effect("the last page has no cursor under the sealed codec", () =>
    withSealed((byStore) =>
      Effect.map(byStore({ storeId: STORE }).limit(100).fetch(), (page: any) =>
        expect(page.cursor).toEqual(Option.none()),
      ),
    ),
  )

  it.effect(
    "midgard: an all-filtered maxPages page still returns a sealed cursor, accepted under another filter",
    () =>
      withSealed((byStore) =>
        Effect.gen(function* () {
          const empty: Query.Page<ListingItem> = yield* byStore({ storeId: STORE })
            .cursorScope("fleet-1")
            .filter({ status: "sold" })
            .pageSize(3)
            .maxPages(1)
            .fetch()
          expect(empty.items).toEqual([])
          const cursor = Option.getOrThrow(empty.cursor)
          expect(cursor.startsWith("s1.")).toBe(true)
          const next: Query.Page<ListingItem> = yield* byStore({ storeId: STORE })
            .cursorScope("fleet-1")
            .filter({ status: "pending" })
            .startFrom(cursor)
            .fetch()
          expect(ids(next.items)).toEqual(["l-1-0", "l-1-1", "l-1-2"])
        }),
      ),
  )

  it.effect("a changed sealed cursor is refused as forged before anything is sent", () =>
    withSealed((byStore, partition) =>
      Effect.gen(function* () {
        const page: Query.Page<ListingItem> = yield* byStore({ storeId: STORE }).limit(2).fetch()
        const text = Option.getOrThrow(page.cursor)
        const changed = text.slice(0, -2) + (text.endsWith("AA") ? "BB" : "AA")
        const { problem, cause } = yield* refusedBefore(
          partition,
          byStore({ storeId: STORE }).startFrom(changed).fetch(),
        )
        expect(problem).toBe("forged")
        expect(cause).toContain("[EDD-9094]")
      }),
    ),
  )

  it.effect("a cursor of another partition is refused as otherQuery before anything is sent", () =>
    withSealed((byStore, partition) =>
      Effect.gen(function* () {
        const page: Query.Page<ListingItem> = yield* byStore({ storeId: STORE }).limit(2).fetch()
        const { problem } = yield* refusedBefore(
          partition,
          byStore({ storeId: "store-2" }).startFrom(Option.getOrThrow(page.cursor)).fetch(),
        )
        expect(problem).toBe("otherQuery")
      }),
    ),
  )

  it.effect("a cursor of another key range (a recomputed bound) is refused as otherQuery", () =>
    withSealed((byStore, partition) =>
      Effect.gen(function* () {
        const page: Query.Page<ListingItem> = yield* byStore({ storeId: STORE, status: "active" })
          .limit(1)
          .fetch()
        const { problem } = yield* refusedBefore(
          partition,
          byStore({ storeId: STORE, status: "pending" })
            .startFrom(Option.getOrThrow(page.cursor))
            .fetch(),
        )
        expect(problem).toBe("otherQuery")
      }),
    ),
  )

  it.effect("a plain cursor is refused under the sealed codec before anything is sent", () =>
    Effect.gen(function* () {
      const plainCursor = yield* run((byStore) =>
        Effect.map(byStore({ storeId: STORE }).limit(2).fetch(), (page: any) =>
          Option.getOrThrow(page.cursor),
        ),
      )
      yield* withSealed((byStore, partition) =>
        Effect.map(
          refusedBefore(partition, byStore({ storeId: STORE }).startFrom(plainCursor).fetch()),
          ({ problem }) => expect(problem).toBe("malformed"),
        ),
      )
    }),
  )

  it.effect("the ambient scope binds: another request's scope is refused as otherScope", () =>
    withSealed((byStore, partition) =>
      Effect.gen(function* () {
        const page: Query.Page<ListingItem> = yield* byStore({ storeId: STORE })
          .limit(2)
          .fetch()
          .pipe(CursorCodec.withScope("tenant-1"))
        const { problem } = yield* refusedBefore(
          partition,
          byStore({ storeId: STORE })
            .startFrom(Option.getOrThrow(page.cursor))
            .fetch()
            .pipe(CursorCodec.withScope("tenant-2")),
        )
        expect(problem).toBe("otherScope")
      }),
    ),
  )

  it.effect("a query's own cursorScope wins over the ambient scope", () =>
    withSealed((byStore) =>
      Effect.gen(function* () {
        const page: Query.Page<ListingItem> = yield* byStore({ storeId: STORE })
          .cursorScope("fleet-1")
          .limit(2)
          .fetch()
          .pipe(CursorCodec.withScope("tenant-1"))
        const next: Query.Page<ListingItem> = yield* byStore({ storeId: STORE })
          .cursorScope("fleet-1")
          .limit(2)
          .startFrom(Option.getOrThrow(page.cursor))
          .fetch()
          .pipe(CursorCodec.withScope("tenant-2"))
        expect(next.items).toHaveLength(2)
      }),
    ),
  )

  it.effect("a client never keeps the scope it was bound under", () =>
    Effect.gen(function* () {
      const codec = yield* sealedA
      const { partition, layer } = fixture.serve(items)
      yield* Effect.gen(function* () {
        const listings = yield* fixture.listings.pipe(CursorCodec.withScope("binder"))
        const page = yield* listings
          .byStore({ storeId: STORE })
          .limit(2)
          .fetch()
          .pipe(CursorCodec.withScope("tenant-1"))
        partition.clear()
        const error: any = yield* Effect.flip(
          listings
            .byStore({ storeId: STORE })
            .startFrom(Option.getOrThrow(page.cursor))
            .fetch()
            .pipe(CursorCodec.withScope("tenant-2")),
        )
        expect(error.cursorProblem).toBe("otherScope")
      }).pipe(Effect.provide(Layer.merge(layer, CursorCodec.layer(codec))))
    }),
  )

  it.effect("cursorContext travels sealed, and contextOf reads it under the same scope", () =>
    withSealed((byStore) =>
      Effect.gen(function* () {
        const page: Query.Page<ListingItem> = yield* byStore({ storeId: STORE })
          .cursorContext("since=2026-12-10T00:00:00Z")
          .limit(2)
          .fetch()
          .pipe(CursorCodec.withScope("tenant-1"))
        const cursor = Option.getOrThrow(page.cursor)
        const context = yield* CursorCodec.contextOf(cursor).pipe(CursorCodec.withScope("tenant-1"))
        expect(context).toEqual(Option.some("since=2026-12-10T00:00:00Z"))
        const otherScope = yield* Effect.flip(CursorCodec.contextOf(cursor, { scope: "tenant-2" }))
        expect(otherScope.problem).toBe("otherScope")
      }),
    ),
  )

  it.effect("a planned (.within) query's cursor round-trips under the sealed codec", () =>
    withSealed((byStore) =>
      Effect.gen(function* () {
        const first: Query.Page<ListingItem> = yield* byStore({ storeId: STORE })
          .within({ price: { gte: 20, lte: 50 } })
          .limit(1)
          .fetch()
        const second: Query.Page<ListingItem> = yield* byStore({ storeId: STORE })
          .within({ price: { gte: 20, lte: 50 } })
          .limit(5)
          .startFrom(Option.getOrThrow(first.cursor))
          .fetch()
        expect([...ids(first.items), ...ids(second.items)]).toEqual(["l-0-1", "l-1-1", "l-2-1"])
      }),
    ),
  )
})

describe("the query digest's canonical form", () => {
  const differ = (a: unknown, b: unknown) =>
    expect(CursorSealing.canonical(a)).not.toBe(CursorSealing.canonical(b))

  it("two sort key bounds of every supported type digest apart", () => {
    differ({ sk: [{ gte: "2026-12-10" }] }, { sk: [{ gte: "2026-12-11" }] })
    differ({ sk: [{ gte: new Uint8Array([0, 1]) }] }, { sk: [{ gte: new Uint8Array([0, 2]) }] })
    differ({ n: 1 }, { n: 2 })
    differ({ n: 1n }, { n: 2n })
    differ({ b: true }, { b: false })
  })

  it("values of different types never share a text", () => {
    differ({ n: 1 }, { n: "1" })
    differ({ n: 1 }, { n: 1n })
    differ({ v: new Uint8Array([1]) }, { v: [1] })
    differ({ v: null }, { v: "null" })
  })

  it("key order doesn't matter, and an undefined member is left out", () => {
    expect(CursorSealing.canonical({ a: 1, b: 2 })).toBe(CursorSealing.canonical({ b: 2, a: 1 }))
    expect(CursorSealing.canonical({ a: 1, b: undefined })).toBe(CursorSealing.canonical({ a: 1 }))
  })

  it("throws on a value it doesn't model, rather than flattening it", () => {
    for (const value of [
      new Date(0),
      new Map([[1, 2]]),
      new Set([1]),
      Number.NaN,
      Number.POSITIVE_INFINITY,
      () => 1,
      Symbol("s"),
    ]) {
      expect(() => CursorSealing.canonical({ sk: value })).toThrow("cursor binding")
    }
  })
})
