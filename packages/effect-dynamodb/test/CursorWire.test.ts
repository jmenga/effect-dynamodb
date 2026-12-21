import { describe, expect, it } from "@effect/vitest"
import * as Wire from "../src/internal/CursorWire.js"

describe("the key form shared by cursors, planners and rekey", () => {
  it("preserves S, N and binary keys exactly", () => {
    const key = { pk: { S: "日本" }, sk: { N: "123.450" }, point: { B: Uint8Array.of(255, 224) } }
    const wire = Wire.keyToWire(key)!
    expect(wire).toEqual({ pk: key.pk, sk: key.sk, point: { B: "/+A=" } })
    expect(Wire.isWireKey(wire)).toBe(true)
    expect(Wire.keyFromWire(wire)).toEqual(key)
    expect(Wire.keyToWire({ pk: { NULL: true } })).toBeUndefined()
    for (const bad of [{}, { sk: { S: 1 } }, { sk: { S: "1", N: "1" } }, { pk: { B: "!" } }]) {
      expect(Wire.isWireKey(bad)).toBe(false)
    }
  })

  it("handles base64url without padding across chunk boundaries", () => {
    const bytes = new Uint8Array(0x10001).fill(255)
    const text = Wire.toBase64Url(bytes)
    expect(text).toMatch(/^_+8$/)
    expect(Wire.fromBase64(text, true)).toEqual(bytes)
  })
})
