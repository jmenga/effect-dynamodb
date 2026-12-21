/** Independent s1 wire check. Only the test uses Node's crypto implementation. */
import { createCipheriv, hkdfSync } from "node:crypto"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Option, Redacted } from "effect"
import * as CursorSealing from "../src/CursorSealing.js"
import * as CursorSeal from "../src/internal/CursorSeal.js"

const bytes = Uint8Array.from({ length: 32 }, (_, i) => i)
const keys = { k1: Redacted.make(bytes) }
const sealing = CursorSealing.layer({ keys, seal: "k1" })
const legacy = btoa('{"pk":{"S":"café"}}')
const v2 = `v2.${Buffer.from('{"v":2,"k":{"pk":{"S":"日本"}}}').toString("base64url")}`

describe("s1 (#309)", () => {
  it.effect("matches the pinned answer and an independent HKDF and AES-GCM implementation", () =>
    Effect.gen(function* () {
      const salt = Uint8Array.from({ length: 16 }, (_, i) => i + 16)
      const header = "s1.k1."
      const key = hkdfSync("sha256", bytes, salt, "effect-dynamodb/cursor/v1", 32)
      const cipher = createCipheriv("aes-256-gcm", Buffer.from(key), Buffer.alloc(12))
      cipher.setAAD(Buffer.from(header))
      const plain = Buffer.concat([Buffer.from([0]), Buffer.from(legacy, "base64")])
      const body = Buffer.concat([salt, cipher.update(plain), cipher.final(), cipher.getAuthTag()])
      const expected =
        "s1.k1.EBESExQVFhcYGRobHB0eH8InRsKS-DB15S_jWpfhPmzDyVMP1FRPYC-TVku_Ne2WwqJkhQ"
      expect(header + body.toString("base64url")).toBe(expected)

      const { sealer } = yield* CursorSeal.Setting
      expect(sealer!.material).toMatchObject({ extractable: false, usages: ["deriveKey"] })
      expect(yield* Effect.tryPromise(() => CursorSeal.sealWith(salt, sealer!, legacy))).toBe(
        expected,
      )
      expect(yield* CursorSeal.open(expected, "Device", "query.startFrom")).toBe(legacy)
    }).pipe(Effect.provide(sealing, { local: true })),
  )

  for (const [text, size] of [
    [legacy, atob(legacy).length],
    [v2, Buffer.from(v2.slice(3), "base64url").length],
    ["\uFEFFfuture.日本", Buffer.byteLength("\uFEFFfuture.日本")],
    ["YQ", 2], // base64 that would re-encode with padding
    ["v2.YQ==", 7], // base64url that would re-encode without it
  ] as const) {
    it.effect(`opens the exact text ${text}`, () =>
      Effect.gen(function* () {
        const page = { cursor: Option.some(text) }
        const first = Option.getOrThrow((yield* CursorSeal.sealPage(page)).cursor)
        const again = Option.getOrThrow((yield* CursorSeal.sealPage(page)).cursor)
        expect(first).toMatch(/^s1\.k1\.[A-Za-z0-9_-]+$/)
        expect(first).toHaveLength(6 + Math.ceil((4 * (size + 33)) / 3))
        expect(first).not.toBe(again)
        for (const cursor of [first, again]) {
          expect(yield* CursorSeal.open(cursor, "Device", "query.startFrom")).toBe(text)
        }
      }).pipe(Effect.provide(sealing, { local: true })),
    )
  }

  it.effect("refuses alternate base64url spellings of the same bytes", () =>
    Effect.gen(function* () {
      // One byte after the form byte, leaving unused bits in the final character.
      const page = yield* CursorSeal.sealPage({ cursor: Option.some("YQ==") })
      const text = Option.getOrThrow(page.cursor)
      const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
      const edited = text.slice(0, -1) + alphabet[alphabet.indexOf(text.at(-1)!) + 1]
      expect(Buffer.from(edited.slice(6), "base64url")).toEqual(
        Buffer.from(text.slice(6), "base64url"),
      )
      const refused = yield* Effect.flip(CursorSeal.open(edited, "Device", "query.startFrom"))
      expect(refused.cause).toMatch(/EDD-9094.*altered/)
    }).pipe(Effect.provide(sealing, { local: true })),
  )

  it.effect("returns the same page with no key, open-only, or no cursor", () =>
    Effect.gen(function* () {
      const page = { cursor: Option.some(legacy) }
      const last = { cursor: Option.none<string>() }
      expect(yield* CursorSeal.sealPage(page)).toBe(page)
      expect(
        yield* CursorSeal.sealPage(page).pipe(
          Effect.provide(CursorSealing.layer({ keys }), { local: true }),
        ),
      ).toBe(page)
      expect(yield* CursorSeal.sealPage(last).pipe(Effect.provide(sealing, { local: true }))).toBe(
        last,
      )
    }),
  )
})
