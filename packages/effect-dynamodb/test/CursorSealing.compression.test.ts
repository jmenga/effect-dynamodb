/** Form 0x03 and its boundary with the existing cursor codecs (#309 OD3). */
import { describe, expect, it } from "@effect/vitest"
import { Config, ConfigProvider, Effect, Layer, Option, Redacted } from "effect"
import { afterEach, vi } from "vitest"
import { CursorSealing, type Query } from "../src/index.js"
import * as Cursor from "../src/internal/Cursor.js"
import * as CursorSeal from "../src/internal/CursorSeal.js"
import { account, bind, MainTable } from "./helpers/CursorPages.js"
import { mockDynamoClientLayer } from "./helpers/MockDynamoClient.js"
import { type Device, makeDevices, prng, randomDevices, TENANT } from "./helpers/ShardedDevices.js"

const key = btoa("k".repeat(32))
const keys = { k1: Redacted.make(key) }
const compressing = CursorSealing.layer({ keys, seal: "k1", compress: true })
const strict = CursorSealing.layer({ keys, seal: "k1" })
const openOnly = CursorSealing.layer({ keys })
const window = CursorSealing.layer({ keys, seal: "k1", acceptUnsealed: true })
const seal = (text: string) =>
  Effect.map(CursorSeal.sealPage({ cursor: Option.some(text) }), (page) =>
    Option.getOrThrow(page.cursor),
  )
const open = (text: string) => CursorSeal.open(text, "Device", "query.startFrom")

/** Observe the actual input to AES-GCM without changing the bytes sealed. */
const observePlaintext = () => {
  const encrypt = vi.spyOn(globalThis.crypto.subtle, "encrypt")
  return () => {
    const bytes = encrypt.mock.lastCall?.[2]
    if (!(bytes instanceof Uint8Array)) return expect.fail("expected a cursor seal")
    return bytes
  }
}

const encoder = new TextEncoder()
const legacy = btoa(JSON.stringify({ pk: { S: "café".repeat(80) } }))
const v2 = Cursor.encodeV2({ v: 2, k: { pk: { S: "日本".repeat(80) } } })
const verbatim = "\uFEFFfuture.日本".repeat(80)
const forms = [
  [0, legacy, Cursor.fromBase64(legacy)],
  [1, verbatim, encoder.encode(verbatim)],
  [2, v2, Cursor.fromBase64(v2.slice(3), true)],
] as const

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("the compressed plaintext", () => {
  for (const [form, text, body] of forms) {
    it.effect(`wraps form ${form} in zlib and opens its exact text in every reading mode`, () =>
      Effect.gen(function* () {
        const plaintext = observePlaintext()
        const sealed = yield* seal(text)
        const frame = plaintext()
        expect(frame[0]).toBe(3)
        expect(frame.length).toBeLessThan(1 + body.length)
        // Read the wire independently, including the original form byte.
        const inner = yield* Effect.tryPromise(() =>
          new Response(
            new Blob([frame.slice(1)])
              .stream()
              .pipeThrough(new globalThis.DecompressionStream("deflate")),
          ).arrayBuffer(),
        )
        expect(new Uint8Array(inner)).toEqual(Uint8Array.of(form, ...body))
        expect(yield* open(sealed)).toBe(text)
        for (const reader of [openOnly, window, strict]) {
          expect(yield* open(sealed).pipe(Effect.provide(reader, { local: true }))).toBe(text)
        }
      }).pipe(Effect.provide(compressing, { local: true })),
    )
  }

  it.effect("keeps the original form when deflate grows it or the outer byte makes a tie", () =>
    Effect.gen(function* () {
      const plaintext = observePlaintext()
      const tiny = yield* seal("!")
      expect(plaintext()).toEqual(Uint8Array.of(1, 33))
      expect(yield* open(tiny)).toBe("!")

      // Force a tie across runtimes whose deflate implementations differ.
      vi.stubGlobal(
        "CompressionStream",
        class extends TransformStream {
          constructor() {
            super({ transform: (input, output) => output.enqueue(input.subarray(1)) })
          }
        },
      )
      const tied = yield* seal(legacy)
      expect(plaintext()).toEqual(Uint8Array.of(0, ...Cursor.fromBase64(legacy)))
      expect(yield* open(tied)).toBe(legacy)
    }).pipe(Effect.provide(compressing, { local: true })),
  )

  it.effect("omitted and false need neither stream and seal the original bytes of every form", () =>
    Effect.gen(function* () {
      vi.stubGlobal("CompressionStream", undefined)
      vi.stubGlobal("DecompressionStream", undefined)
      const plaintext = observePlaintext()
      for (const setting of [strict, CursorSealing.layer({ keys, seal: "k1", compress: false })]) {
        for (const [form, text, body] of forms) {
          const sealed = yield* seal(text).pipe(Effect.provide(setting, { local: true }))
          expect(plaintext()).toEqual(Uint8Array.of(form, ...body))
          expect(yield* open(sealed).pipe(Effect.provide(setting, { local: true }))).toBe(text)
        }
      }
    }),
  )

  it.effect("layerConfig reads a Config<boolean> and defaults to off when omitted", () =>
    Effect.gen(function* () {
      const plaintext = observePlaintext()
      const options = { keys: { k1: Config.Redacted("KEY") }, seal: Config.String("SEAL") }
      for (const value of [undefined, "true", "false"]) {
        const provider = ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            KEY: key,
            SEAL: "k1",
            COMPRESS: value,
          }),
        )
        const layer = CursorSealing.layerConfig(
          value === undefined ? options : { ...options, compress: Config.Boolean("COMPRESS") },
        ).pipe(Layer.provide(provider))
        const sealed = yield* seal(legacy).pipe(Effect.provide(layer, { local: true }))
        expect(plaintext()[0]).toBe(value === "true" ? 3 : 0)
        expect(yield* open(sealed).pipe(Effect.provide(openOnly, { local: true }))).toBe(legacy)
      }
    }),
  )
})

const refusedBeforeRead = (text: string) =>
  Effect.gen(function* () {
    const query = vi.fn(() => Effect.die("unexpected query"))
    const layer = Layer.merge(mockDynamoClientLayer({ query }), MainTable.layer({ name: "paging" }))
    const db = yield* bind.pipe(Effect.provide(layer, { local: true }))
    const error = yield* Effect.flip(db.entities.Devices.byAccount(account).startFrom(text).fetch())
    expect(error).toMatchObject({
      _tag: "ValidationError",
      operation: "query.startFrom",
      cause:
        "[EDD-9094] The cursor can't be opened: it was altered, or sealed with other key bytes.",
    })
    expect(query).not.toHaveBeenCalled()
  })

/** Supply an inner form the writer won't produce, with a real tag and real zlib stream. */
const sealInner = (inner: Uint8Array<ArrayBuffer>) =>
  Effect.gen(function* () {
    const compressed = yield* Effect.tryPromise(() =>
      new Response(
        new Blob([inner]).stream().pipeThrough(new globalThis.CompressionStream("deflate")),
      ).arrayBuffer(),
    )
    const frame = Uint8Array.of(3, ...new Uint8Array(compressed))
    const subtle = globalThis.crypto.subtle
    const encrypt = subtle.encrypt.bind(subtle)
    vi.spyOn(subtle, "encrypt").mockImplementationOnce((params, key) => encrypt(params, key, frame))
    return yield* seal(legacy)
  })

describe("authenticated inflation", () => {
  it.effect("refuses an altered tag before constructing the inflater or sending a request", () =>
    Effect.gen(function* () {
      const plaintext = observePlaintext()
      const sealed = yield* seal(legacy)
      expect(plaintext()[0]).toBe(3)
      const header = "s1.k1."
      const bytes = Cursor.fromBase64(sealed.slice(header.length), true)
      bytes[bytes.length - 1] = bytes.at(-1)! ^ 1
      const inflate = vi.fn(globalThis.DecompressionStream)
      vi.stubGlobal("DecompressionStream", inflate)
      yield* refusedBeforeRead(header + Cursor.toBase64Url(bytes))
      expect(inflate).not.toHaveBeenCalled()
    }).pipe(Effect.provide(compressing, { local: true })),
  )

  const cap = 1024 * 1024
  it.effect("includes the inner form in the 1 MiB cap and never emits an unreadable cursor", () =>
    Effect.gen(function* () {
      const plaintext = observePlaintext()
      for (const length of [cap - 1, cap]) {
        const text = "!".repeat(length)
        const sealed = yield* seal(text)
        expect(plaintext()[0]).toBe(length === cap - 1 ? 3 : 1)
        expect(yield* open(sealed)).toBe(text)
      }
    }).pipe(Effect.provide(compressing, { local: true })),
  )

  it.effect("stops an authenticated inflation one byte past the cap with the usual refusal", () =>
    Effect.gen(function* () {
      const oversized = new Uint8Array(cap + 1).fill(33)
      oversized[0] = 1
      const sealed = yield* sealInner(oversized)
      const cancel = vi.spyOn(globalThis.ReadableStreamDefaultReader.prototype, "cancel")
      yield* refusedBeforeRead(sealed)
      expect(cancel).toHaveBeenCalledOnce()
    }).pipe(Effect.provide(strict, { local: true })),
  )

  for (const [why, inner] of [
    ["a nested compressed form", Uint8Array.of(3)],
    ["an unknown form", Uint8Array.of(4)],
    ["invalid UTF-8", Uint8Array.of(1, 0xff)],
  ] as const) {
    it.effect(`refuses ${why} after a single inflation`, () =>
      Effect.gen(function* () {
        const sealed = yield* sealInner(inner)
        yield* refusedBeforeRead(sealed)
      }).pipe(Effect.provide(strict, { local: true })),
    )
  }
})

/** Reproducible measurements for the size table in §6. */
const next = prng(123)
const rows = randomDevices(prng(7), 2000).map((row) => ({
  ...row,
  deviceId: "xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx".replace(/x/g, () =>
    Math.floor(next() * 16).toString(16),
  ),
}))

for (const [shards, limit] of [
  [8, 750],
  [20, 1200],
  [64, 3200],
] as const) {
  it.effect(
    `fits ${shards} sharded positions in fewer than ${limit} characters and resumes identically`,
    () => {
      const fixture = makeDevices({ shards })
      const server = fixture.serve(rows)
      // Each partition examines one filtered-out row, so every position holds a real key.
      const fetch = (cursor = "") =>
        Effect.flatMap(
          fixture.client,
          (devices): Effect.Effect<Query.Page<Device>, unknown> =>
            devices
              .byTenant({ tenantId: TENANT })
              .filter({ status: "missing" })
              .pageSize(1)
              .maxPages(1)
              .concurrency(1)
              .startFrom(cursor)
              .fetch(),
        )
      return Effect.gen(function* () {
        const raw = Option.getOrThrow((yield* fetch()).cursor)
        const positions = Cursor.decode(raw)?.z
        expect(positions?.filter((position) => typeof position === "object")).toHaveLength(shards)
        const plaintext = observePlaintext()
        const page = yield* fetch().pipe(Effect.provide(compressing, { local: true }))
        const sealed = Option.getOrThrow(page.cursor)
        expect(plaintext()[0]).toBe(3)
        expect(sealed.length).toBeLessThan(limit)
        expect(yield* open(sealed).pipe(Effect.provide(openOnly, { local: true }))).toBe(raw)

        server.clear()
        const expected = yield* fetch(raw)
        const requests = server.inputs.slice()
        expect(requests.filter((r) => r.ExclusiveStartKey !== undefined)).toHaveLength(shards)
        server.clear()
        const resumed = yield* fetch(sealed).pipe(Effect.provide(openOnly, { local: true }))
        expect(server.inputs).toEqual(requests)
        expect(resumed).toEqual(expected)
      }).pipe(Effect.provide(server.layer, { local: true }))
    },
  )
}
