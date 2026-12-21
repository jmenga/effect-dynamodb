/** @internal Key and position representations shared by the planners, page codec and rekey. */
import type { AttributeValue } from "@aws-sdk/client-dynamodb"
import type { PlanMode } from "../Query.js"

/** A key value as a cursor carries it: `B` as base64. */
export type WireValue =
  | { readonly S: string }
  | { readonly N: string }
  | { readonly B: string /* base64 */ }

/**
 * A cursor v2 envelope. At most one of `k` / `a` / `d` is present; none of
 * them (planned queries only) is `Start`: the beginning of tuple `t`, or of
 * the plan when `t` is absent.
 */
export interface CursorV2 {
  readonly v: 2
  /** The plan's fingerprint; absent without a planner. */
  readonly f?: string
  /** The plan in force (one vocabulary with `explain`). */
  readonly s?: PlanMode
  /** The skip tuple in progress. */
  readonly t?: WireValue
  /** At: resume with `ExclusiveStartKey = k`, inside the range holding it. */
  readonly k?: Record<string, WireValue>
  /** Through: every in-plan row up to `a` (in scan direction) inside `t` is done. */
  readonly a?: WireValue
  /** TupleDone: tuple `t` is finished. */
  readonly d?: 1
  /**
   * A sharded index's query (#183): each partition's position, in the query's
   * partition order. `0` not started, `1` done, or the key to resume after,
   * without the index partition key: it is recomposed, so a cursor can't name
   * another partition.
   */
  readonly z?: ReadonlyArray<ShardPosition>
  /** A checksum over `z`: catches a corrupted or hand-edited cursor. */
  readonly c?: string
}

/** One partition's position in a {@link CursorV2}'s `z`. */
export type ShardPosition = 0 | 1 | Record<string, WireValue>

/** Standard base64 of `bytes` (no `Buffer`: the library is runtime-agnostic). */
export const toBase64 = (bytes: Uint8Array): string => {
  let binary = ""
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(binary)
}

/** The bytes of standard (or, `url`, base64url) text; throws on text that is neither. */
export const fromBase64 = (text: string, url = false): Uint8Array<ArrayBuffer> => {
  const standard = url ? text.replace(/-/g, "+").replace(/_/g, "/") : text
  const padded = url ? standard.padEnd(Math.ceil(standard.length / 4) * 4, "=") : standard
  const binary = atob(padded)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

export const toBase64Url = (bytes: Uint8Array): string =>
  toBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")

/** A key attribute as a cursor carries it; `undefined` for a type no key has. */
export const toWire = (value: AttributeValue): WireValue | undefined => {
  if (value.S !== undefined) return { S: value.S }
  if (value.N !== undefined) return { N: value.N }
  if (value.B !== undefined) return { B: toBase64(value.B) }
  return undefined
}

/** A wire value back as an attribute value. */
export const fromWire = (value: WireValue): AttributeValue =>
  "S" in value ? { S: value.S } : "N" in value ? { N: value.N } : { B: fromBase64(value.B) }

/** A key value (`S` text or `B` bytes) as a wire value. */
export const keyValueToWire = (value: string | Uint8Array): WireValue =>
  typeof value === "string" ? { S: value } : { B: toBase64(value) }

/** A wire value as a key value; `undefined` for an `N`, which no planned sort key holds. */
export const wireToKeyValue = (value: WireValue): string | Uint8Array | undefined =>
  "S" in value ? value.S : "B" in value ? fromBase64(value.B) : undefined

/** A key's attributes as a cursor carries them; `undefined` when one has no wire form. */
export const keyToWire = (
  key: Record<string, AttributeValue>,
): Record<string, WireValue> | undefined => {
  const out: Record<string, WireValue> = {}
  for (const [name, value] of Object.entries(key)) {
    const wire = toWire(value)
    if (wire === undefined) return undefined
    out[name] = wire
  }
  return out
}

/** A cursor's key back as an `ExclusiveStartKey`. */
export const keyFromWire = (key: Record<string, WireValue>): Record<string, AttributeValue> => {
  const out: Record<string, AttributeValue> = {}
  for (const [name, value] of Object.entries(key)) out[name] = fromWire(value)
  return out
}

export const isRecord = (u: unknown): u is Record<string, unknown> =>
  typeof u === "object" && u !== null && !Array.isArray(u)

export const isWireValue = (u: unknown): u is WireValue => {
  if (!isRecord(u)) return false
  const keys = Object.keys(u)
  if (keys.length !== 1) return false
  const [tag] = keys
  if (tag === "S" || tag === "N") return typeof u[tag] === "string"
  if (tag === "B") {
    if (typeof u.B !== "string") return false
    try {
      fromBase64(u.B)
      return true
    } catch {
      return false
    }
  }
  return false
}

/** A key as a cursor carries it: every value a valid {@link WireValue}. */
export const isWireKey = (u: unknown): u is Record<string, WireValue> =>
  isRecord(u) && Object.keys(u).length > 0 && Object.values(u).every(isWireValue)
