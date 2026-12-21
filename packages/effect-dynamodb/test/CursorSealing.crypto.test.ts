/** Startup validation, configuration and faults after a successful startup (#309). */
import { describe, expect, it } from "@effect/vitest"
import {
  Cause,
  Config,
  ConfigProvider,
  Effect,
  Exit,
  Layer,
  Option,
  Redacted,
  Result,
  Schema,
} from "effect"
import { afterEach, vi } from "vitest"
import { CursorSealing, DynamoClient } from "../src/index.js"
import * as CursorSeal from "../src/internal/CursorSeal.js"
import { account, bind, gateway, pages, populate, recording } from "./helpers/CursorPages.js"

const bytes = new Uint8Array(32).fill(0xfb)
const base64 = Buffer.from(bytes).toString("base64")
const url = Buffer.from(bytes).toString("base64url")
const keys = { first: Redacted.make(base64), second: Redacted.make(url) }
const sealing = CursorSealing.layer({ keys, seal: "first" })
const read = <E>(layer: Layer.Layer<never, E>) =>
  CursorSealing.status.pipe(Effect.provide(layer, { local: true }))

const defect = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(effect)
    if (Exit.isSuccess(exit)) return expect.fail("expected a defect, but the operation succeeded")
    const error = Result.getOrThrow(Cause.findDefect(exit.cause))
    expect(error).toBeInstanceOf(Error)
    return error as Error
  })

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("the sealing layer", () => {
  it.effect(
    "reads Redacted text or bytes, imports each once and checks even opening-only keys",
    () =>
      Effect.gen(function* () {
        const imports = vi.spyOn(globalThis.crypto.subtle, "importKey")
        const encrypt = vi.spyOn(globalThis.crypto.subtle, "encrypt")
        const decrypt = vi.spyOn(globalThis.crypto.subtle, "decrypt")
        const layer = CursorSealing.layer({ keys: { ...keys, third: Redacted.make(bytes) } })
        expect(yield* read(layer)).toEqual({
          sealsWith: Option.none(),
          opens: ["first", "second", "third"],
          acceptsUnsealed: true,
        })
        expect(imports).toHaveBeenCalledTimes(3)
        for (const args of imports.mock.calls)
          expect(args).toEqual(["raw", bytes, "HKDF", false, ["deriveKey"]])
        expect(encrypt).toHaveBeenCalledTimes(3)
        expect(decrypt).toHaveBeenCalledTimes(3)
      }),
  )

  it.effect("reads a configuration per key or one record, preserving the rollout defaults", () =>
    Effect.gen(function* () {
      const provider = ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          KEY: base64,
          KEYS: { old: base64, next: url },
          SEAL: "next",
          ACCEPT: "true",
        }),
      )
      const individual = CursorSealing.layerConfig({
        keys: { next: Config.Redacted("KEY") },
        seal: Config.String("SEAL"),
      }).pipe(Layer.provide(provider))
      expect(yield* read(individual)).toEqual({
        sealsWith: Option.some("next"),
        opens: ["next"],
        acceptsUnsealed: false,
      })
      const record = Config.Record(Schema.String, Schema.RedactedFromValue(Schema.String), "KEYS")
      const whole = CursorSealing.layerConfig({
        keys: record,
        seal: Config.String("SEAL"),
        acceptUnsealed: Config.Boolean("ACCEPT"),
      })
      expect(yield* read(whole.pipe(Layer.provide(provider)))).toEqual({
        sealsWith: Option.some("next"),
        opens: ["old", "next"],
        acceptsUnsealed: true,
      })
      const strict = ConfigProvider.layer(
        ConfigProvider.fromUnknown({ KEYS: { next: url }, SEAL: "next", ACCEPT: "false" }),
      )
      expect(yield* read(whole.pipe(Layer.provide(strict)))).toEqual({
        sealsWith: Option.some("next"),
        opens: ["next"],
        acceptsUnsealed: false,
      })
      expect(
        yield* read(CursorSealing.layerConfig({ keys: record }).pipe(Layer.provide(provider))),
      ).toEqual({
        sealsWith: Option.none(),
        opens: ["old", "next"],
        acceptsUnsealed: true,
      })
    }),
  )

  it.effect("keeps a missing Config value typed and a bad value a startup defect", () =>
    Effect.gen(function* () {
      const configured = (values: Record<string, string>) =>
        CursorSealing.layerConfig({
          keys: { k: Config.Redacted("KEY") },
          seal: Config.String("SEAL"),
        }).pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(values))))
      for (const missing of [{ KEY: base64 }, { SEAL: "k" }]) {
        const error = yield* Effect.flip(read(configured(missing)))
        expect(error._tag).toBe("ConfigError")
      }
      for (const bad of [
        { KEY: "bad", SEAL: "k" },
        { KEY: base64, SEAL: "absent" },
      ]) {
        const error = yield* defect(read(configured(bad)))
        expect(error.message).toContain("[EDD-9197]")
        expect(error.message).not.toContain(bad.KEY)
      }
    }),
  )

  it.effect("treats every allowed ID as data and accepts both padding conventions", () =>
    Effect.gen(function* () {
      const ids = ["__proto__", "constructor", "Z-9_".repeat(8)]
      const inputs = [base64.slice(0, -1), `${url}=`, url]
      const ring = Object.fromEntries(
        ids.map((id, index) => [id, Config.succeed(Redacted.make(inputs[index]!))]),
      )
      const { layer } = recording()
      yield* Effect.gen(function* () {
        yield* populate(yield* bind)
        for (const id of ids) {
          const configured = CursorSealing.layerConfig({ keys: ring, seal: Config.succeed(id) })
          const db = yield* bind.pipe(Effect.provide(configured, { local: true }))
          const page = pages(db)
          const cursor = Option.getOrThrow((yield* page.legacy()).cursor)
          expect(cursor.startsWith(`s1.${id}.`)).toBe(true)
          expect((yield* page.legacy(cursor)).items[0]!.deviceId).toBe("d-02")
        }
      }).pipe(Effect.provide(layer, { local: true }))
    }),
  )

  for (const [why, options, problem] of [
    ["no keys", { keys: {} }, "at least one key"],
    ["empty id", { keys: { "": keys.first } }, '""'],
    ["unusable id", { keys: { "a.b": keys.first } }, "a.b"],
    ["long id", { keys: { ["a".repeat(33)]: keys.first } }, "a".repeat(33)],
    ["unknown seal", { keys, seal: "absent" }, "absent"],
    ["non-string seal", { keys, seal: bytes }, "seal key id"],
    ["non-boolean window", { keys, seal: "first", acceptUnsealed: "false" }, "acceptUnsealed"],
    ["non-boolean compression", { keys, seal: "first", compress: "false" }, "compress"],
    ["incompatible window", { keys, acceptUnsealed: false }, "acceptUnsealed"],
    ["short bytes", { keys: { k: Redacted.make(new Uint8Array(31)) } }, '"k"'],
    ["long bytes", { keys: { k: Redacted.make(new Uint8Array(33)) } }, '"k"'],
    ["short base64", { keys: { k: Redacted.make(btoa("a")) } }, '"k"'],
    ["bad encoding", { keys: { k: Redacted.make("!".repeat(43)) } }, '"k"'],
    ["mixed alphabets", { keys: { k: Redacted.make(base64.replace("+", "-")) } }, '"k"'],
    ["a bare string", { keys: { k: base64 } }, '"k"'],
  ] as const) {
    it.effect(`refuses ${why} at construction without disclosing key bytes`, () =>
      Effect.gen(function* () {
        const error = yield* defect(read(CursorSealing.layer(options as CursorSealing.Options)))
        expect(error.message).toContain("[EDD-9197]")
        expect(error.message).toContain(problem)
        for (const secret of [base64, url, "!".repeat(43)]) {
          expect(JSON.stringify(error)).not.toContain(secret)
        }
      }),
    )
  }

  it.effect("reports a wiped key as invalid without retaining the exception", () =>
    Effect.gen(function* () {
      const key = Redacted.make(base64)
      Redacted.wipeUnsafe(key)
      const error = yield* defect(read(CursorSealing.layer({ keys: { k: key } })))
      expect(error.message).toMatch(/EDD-9197.*Key "k" must be a Redacted value/)
      expect(error.cause).toBeUndefined()
    }),
  )

  it.effect("dies without crypto.subtle, while no setting and disabled need no Web Crypto", () =>
    Effect.gen(function* () {
      vi.stubGlobal("crypto", {})
      const failure = yield* defect(read(sealing))
      expect(failure.message).toMatch(/EDD-9197.*crypto\.subtle/)
      const { layer } = recording()
      yield* Effect.gen(function* () {
        const db = yield* bind
        expect((yield* pages(db).legacy()).cursor).toEqual(Option.none())
        expect(yield* read(CursorSealing.disabled)).toEqual(yield* CursorSealing.status)
      }).pipe(Effect.provide(layer, { local: true }))
    }),
  )

  for (const method of [
    "importKey",
    "deriveKey",
    "encrypt",
    "decrypt",
    "wrong plaintext",
    "getRandomValues",
  ] as const) {
    it.effect(`startup checks ${method} and names only the key id`, () =>
      Effect.gen(function* () {
        const fault = new Error(base64)
        if (method === "wrong plaintext") {
          vi.spyOn(globalThis.crypto.subtle, "decrypt").mockResolvedValue(
            new Uint8Array([1, 65]).buffer,
          )
        } else if (method === "getRandomValues") {
          vi.spyOn(globalThis.crypto, method).mockImplementation(() => {
            throw fault
          })
        } else {
          vi.spyOn(globalThis.crypto.subtle, method).mockRejectedValue(fault)
        }
        const error = yield* defect(read(sealing))
        expect(error.message).toMatch(/EDD-9197.*first/)
        expect(JSON.stringify(error)).not.toContain(base64)
        expect(error.cause).toBeUndefined()
      }),
    )
  }
})

describe("compression checks and runtime faults (#309 OD3)", () => {
  const compressing = CursorSealing.layer({ keys, seal: "first", compress: true })
  const page = { cursor: Option.some(btoa("device".repeat(100))) }

  for (const stream of ["CompressionStream", "DecompressionStream"] as const) {
    it.effect(`requires ${stream} at startup only with compress enabled`, () =>
      Effect.gen(function* () {
        vi.stubGlobal(stream, undefined)
        yield* read(sealing)
        for (const layer of [compressing, CursorSealing.layer({ keys, compress: true })]) {
          const error = yield* defect(read(layer))
          expect(error.message).toMatch(/EDD-9197.*deflate and inflate/)
          expect(error.cause).toBeUndefined()
        }
      }),
    )
  }

  it.effect("checks deflate cancellation at startup only with compress enabled", () =>
    Effect.gen(function* () {
      vi.spyOn(globalThis.ReadableStreamDefaultReader.prototype, "cancel").mockRejectedValue(
        new Error("cancel unsupported"),
      )
      const error = yield* defect(read(compressing))
      expect(error.message).toMatch(/EDD-9197.*deflate and inflate/)
      expect(error.cause).toBeUndefined()
      expect((yield* read(sealing)).sealsWith).toEqual(Option.some("first"))
    }),
  )

  it.effect("checks that the streams actually return the fixed text", () =>
    Effect.gen(function* () {
      vi.stubGlobal(
        "DecompressionStream",
        class extends TransformStream {
          constructor() {
            super({ transform: (_, output) => output.enqueue(new Uint8Array([65])) })
          }
        },
      )
      const error = yield* defect(read(compressing))
      expect(error.message).toMatch(/EDD-9197.*deflate and inflate/)
    }),
  )

  it.effect("dies with the deflate failure instead of returning the page", () =>
    Effect.gen(function* () {
      const fault = new Error("compression stream unavailable")
      vi.stubGlobal(
        "CompressionStream",
        class {
          constructor() {
            throw fault
          }
        },
      )
      const error = yield* defect(CursorSeal.sealPage(page))
      expect(error.message).toMatch(/EDD-9197.*deflate/)
      expect(error.cause).toBe(fault)
    }).pipe(Effect.provide(compressing, { local: true })),
  )

  it.effect(
    "a reader without DecompressionStream dies only when it opens a compressed cursor",
    () =>
      Effect.gen(function* () {
        const sealed = yield* CursorSeal.sealPage(page).pipe(
          Effect.provide(compressing, { local: true }),
        )
        vi.stubGlobal("DecompressionStream", undefined)
        const error = yield* defect(
          CursorSeal.open(Option.getOrThrow(sealed.cursor), "Device", "query.startFrom").pipe(
            Effect.provide(sealing, { local: true }),
          ),
        )
        expect(error.message).toMatch(/EDD-9197.*inflate/)
        expect(error.cause).toBeInstanceOf(TypeError)
      }),
  )

  it.effect("an inflate failure after authentication is a defect even on an open-only reader", () =>
    Effect.gen(function* () {
      const sealed = yield* CursorSeal.sealPage(page).pipe(
        Effect.provide(compressing, { local: true }),
      )
      const fault = new Error("decompression stream unavailable")
      vi.stubGlobal(
        "DecompressionStream",
        class extends TransformStream {
          constructor() {
            super({ transform: (_, output) => output.error(fault) })
          }
        },
      )
      const open = CursorSeal.open(Option.getOrThrow(sealed.cursor), "Device", "query.startFrom")
      const error = yield* defect(open)
      expect(error.message).toMatch(/EDD-9197.*inflate/)
      expect(error.cause).toBe(fault)
    }).pipe(Effect.provide(CursorSealing.layer({ keys }), { local: true })),
  )
})

describe("Web Crypto faults after startup", () => {
  for (const method of ["encrypt", "getRandomValues", "deriveKey", "decrypt"] as const) {
    it.effect(`${method} cannot cause a plaintext fallback`, () => {
      const { table, layer } = recording()
      return Effect.gen(function* () {
        const db = yield* DynamoClient.make({ ...gateway, requireSealedCursors: true })
        yield* populate(db)
        const page = pages(db)
        const queryCursor = Option.getOrThrow((yield* page.legacy()).cursor)
        const listCursor = Option.getOrThrow((yield* page.list()).cursor)
        table.take()
        const fault = new Error("Web Crypto unavailable")
        if (method === "getRandomValues") {
          vi.spyOn(globalThis.crypto, method).mockImplementation(() => {
            throw fault
          })
        } else {
          vi.spyOn(globalThis.crypto.subtle, method).mockRejectedValue(fault)
        }
        const dies = <A, E>(operation: Effect.Effect<A, E>) =>
          Effect.gen(function* () {
            const failure = yield* defect(operation)
            expect(failure.message).toBe(
              "[EDD-9197] Web Crypto rejected a cursor seal (or open) after the layer's start-up check passed.",
            )
            expect(failure.cause).toBe(fault)
          })
        if (method === "decrypt") {
          const query = yield* Effect.flip(page.legacy(queryCursor))
          const list = yield* Effect.flip(page.list(listCursor))
          for (const error of [query, list]) {
            expect(error).toMatchObject({
              _tag: "ValidationError",
              cause: expect.stringMatching(/EDD-9094.*altered/),
            })
            expect(JSON.stringify(error)).not.toContain(fault.message)
          }
          expect(table.take()).toEqual([])
          return
        }
        if (method === "deriveKey") {
          yield* dies(page.legacy(queryCursor))
          yield* dies(page.list(listCursor))
          expect(table.take()).toEqual([])
        }
        yield* dies(page.legacy())
        yield* dies(page.list())
        expect(table.take()).toHaveLength(3)
        // An exhausted page has nothing to seal.
        expect(
          (yield* db.entities.Devices.byAccount({ ...account, accountId: "absent" }).fetch())
            .cursor,
        ).toEqual(Option.none())
      }).pipe(Effect.provide(Layer.merge(layer, sealing), { local: true }))
    })
  }
})
