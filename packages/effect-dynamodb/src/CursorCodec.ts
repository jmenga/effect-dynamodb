/**
 * CursorCodec — how a page cursor leaves the library and comes back.
 *
 * A query's `.fetch()` and an aggregate's `list` hand back a cursor: by
 * default, the library's own text, which is DynamoDB's `LastEvaluatedKey` in
 * base64 JSON. That key is the last row DynamoDB EXAMINED, not the last one
 * returned, so under a filter it can name a row the caller was never given;
 * and nothing ties it to the query that made it.
 *
 * A codec is the application's choice of what a cursor is:
 *
 * - {@link plain} (the default, when no codec is in context): the library's
 *   own text, byte for byte what every earlier release returned.
 * - {@link bound}: the same position, plus a digest of the query that made it
 *   and of the scope in force. A cursor offered to another query or scope is
 *   refused before anything is sent. **The position is still readable**: this
 *   catches mistakes, not disclosure.
 * - {@link sealed}: the cursor is encrypted and authenticated (AES-256-GCM,
 *   keys from the application). It is opaque, and any change to it is refused
 *   before anything is sent. **The only codec that closes the disclosure.**
 *
 * A refused cursor fails the terminal with a `ValidationError` carrying
 * `[EDD-9094]` and a {@link CursorProblem} in `cursorProblem`, nothing sent.
 *
 * The codec is read from context with `Effect.serviceOption`, so it adds no
 * requirement: provide it with {@link layer} (or {@link layerSealed}) beside
 * the client. A client bound while one is in context keeps it.
 *
 * @since 1.49.0
 */

import type { CursorProblem } from "@effect-dynamodb/schema/Errors.js"
import { sha256 } from "@effect-dynamodb/schema/internal/Sha256.js"
import { Config, Context, Data, Effect, Layer, Option, Redacted } from "effect"
import { dual } from "effect/Function"
import { fromBase64, toBase64Url } from "./internal/Cursor.js"

// ---------------------------------------------------------------------------
// Contract
// ---------------------------------------------------------------------------

/** What a codec encodes: the library's own cursor text and the application's context. */
export interface CursorEnvelope {
  /** The library's own cursor text: what {@link plain} hands out unchanged. */
  readonly position: string
  /** Text the application asked to carry with the cursor (`.cursorContext()`), if any. */
  readonly context: string | undefined
}

/** What a cursor is bound to. */
export interface CursorBinding {
  /** A digest of the query that made the cursor: its table, index, partition and key range. */
  readonly query: string
  /** The scope in force (`.cursorScope()`, else {@link withScope}), if any. */
  readonly scope: string | undefined
}

/** Why a cursor was refused: see the type's documentation in the errors module. */
export type { CursorProblem }

/** A codec's refusal of a cursor. The library reports it as a `ValidationError` (`[EDD-9094]`). */
export class CursorRefused extends Data.TaggedError("CursorRefused")<{
  readonly problem: CursorProblem
  readonly detail: string
}> {}

/** A cursor codec. Build one with {@link plain}, {@link bound} or {@link sealed}, or write your own. */
export interface CursorCodecService {
  /** A name for messages. */
  readonly name: string
  /** Whether {@link CursorEnvelope.context} survives a round trip. {@link plain}'s doesn't. */
  readonly carriesContext: boolean
  /** The cursor text for `envelope`, made by the query `binding` names. */
  readonly encode: (envelope: CursorEnvelope, binding: CursorBinding) => Effect.Effect<string>
  /** The envelope `text` holds, refused unless it was made under `binding`. */
  readonly decode: (
    text: string,
    binding: CursorBinding,
  ) => Effect.Effect<CursorEnvelope, CursorRefused>
  /**
   * The context `text` carries, checked as far as the codec can without the
   * query (a sealed cursor is authenticated, and its scope checked).
   */
  readonly contextOf: (
    text: string,
    scope: string | undefined,
  ) => Effect.Effect<Option.Option<string>, CursorRefused>
}

/** The cursor codec in force. Absent: {@link plain}. */
export class CursorCodec extends Context.Service<CursorCodec, CursorCodecService>()(
  "@effect-dynamodb/CursorCodec",
) {}

/**
 * The scope cursors are made and read under, when a query doesn't set its own
 * with `.cursorScope()`: a tenant, a fleet, a user. Set it once per request
 * with {@link withScope}. A client never keeps the scope it was bound under.
 */
export const CursorScope: Context.Reference<string | undefined> = Context.Reference<
  string | undefined
>("@effect-dynamodb/CursorScope", { defaultValue: () => undefined })

/**
 * Run `effect` with `scope` as the {@link CursorScope}: every cursor it makes
 * or reads without a `.cursorScope()` of its own is bound to it.
 */
export const withScope: {
  (scope: string): <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  <A, E, R>(effect: Effect.Effect<A, E, R>, scope: string): Effect.Effect<A, E, R>
} = dual(
  2,
  <A, E, R>(effect: Effect.Effect<A, E, R>, scope: string): Effect.Effect<A, E, R> =>
    Effect.provideService(effect, CursorScope, scope),
)

/** A layer providing `codec`. */
export const layer = (codec: CursorCodecService): Layer.Layer<CursorCodec> =>
  Layer.succeed(CursorCodec, codec)

// ---------------------------------------------------------------------------
// Shared encoding
// ---------------------------------------------------------------------------

const encoder = new TextEncoder()
const decoder = new TextDecoder("utf-8", { fatal: true })

/** Bytes of a digest kept in a cursor: 128 bits, ample to tell queries apart, and short. */
const DIGEST_BYTES = 16

const hex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")

/** @internal A short hex digest of `text`, under a label so digests of different things never meet. */
export const digest = (label: string, text: string): string =>
  hex(sha256(encoder.encode(`${label}\u0000${text}`)).subarray(0, DIGEST_BYTES))

const scopeDigest = (scope: string | undefined): string | undefined =>
  scope === undefined ? undefined : digest("effect-dynamodb/cursor-scope", scope)

/**
 * The library's position as a body stores it. Its own cursors are base64 of
 * JSON (legacy `btoa`, or `v2.` + base64url), and that JSON inside the body's
 * JSON would be base64 inside base64, about a third longer each time. So a
 * position is stored as its JSON value (`l` legacy, `v` v2) whenever encoding
 * that value again gives back the very same text, and as the text itself
 * (`p`) otherwise: what comes back out is always the position that went in.
 */
type StoredPosition = { readonly p: string } | { readonly l: unknown } | { readonly v: unknown }

const V2_PREFIX = "v2."

/** The JSON value of `text` under `decode`, if encoding it again with `encode` gives `text` back. */
const exactJson = (
  text: string,
  decode: (text: string) => string,
  encode: (json: string) => string,
): { readonly value: unknown } | undefined => {
  try {
    const value: unknown = JSON.parse(decode(text))
    return encode(JSON.stringify(value)) === text ? { value } : undefined
  } catch {
    return undefined
  }
}

const encodeV2Json = (json: string): string => V2_PREFIX + toBase64Url(encoder.encode(json))

const storedPosition = (position: string): StoredPosition => {
  if (position.startsWith(V2_PREFIX)) {
    const v2 = exactJson(
      position,
      (text) => decoder.decode(fromBase64(text.slice(V2_PREFIX.length), true)),
      encodeV2Json,
    )
    return v2 === undefined ? { p: position } : { v: v2.value }
  }
  const legacy = exactJson(position, atob, btoa)
  return legacy === undefined ? { p: position } : { l: legacy.value }
}

const positionOf = (stored: StoredPosition): string =>
  "p" in stored
    ? stored.p
    : "l" in stored
      ? btoa(JSON.stringify(stored.l))
      : encodeV2Json(JSON.stringify(stored.v))

/** The body {@link bound} and {@link sealed} carry. */
type Body = StoredPosition & {
  /** The query digest. */
  readonly q: string
  /** The scope digest; absent without a scope. */
  readonly s?: string
  /** The application's context; absent without one. */
  readonly x?: string
}

const bodyOf = (envelope: CursorEnvelope, binding: CursorBinding): Body => {
  const scope = scopeDigest(binding.scope)
  return {
    q: binding.query,
    ...(scope === undefined ? {} : { s: scope }),
    ...storedPosition(envelope.position),
    ...(envelope.context === undefined ? {} : { x: envelope.context }),
  }
}

/** Exactly one of `p` (text), `l` and `v` (JSON values) holds the position. */
const holdsOnePosition = (record: Record<string, unknown>): boolean => {
  const held = ["p", "l", "v"].filter((name) => Object.hasOwn(record, name))
  return held.length === 1 && (held[0] !== "p" || typeof record.p === "string")
}

const isBody = (u: unknown): u is Body => {
  if (typeof u !== "object" || u === null || Array.isArray(u)) return false
  const record = u as Record<string, unknown>
  return (
    typeof record.q === "string" &&
    holdsOnePosition(record) &&
    (record.s === undefined || typeof record.s === "string") &&
    (record.x === undefined || typeof record.x === "string")
  )
}

const parseBody = (bytes: Uint8Array): Body | undefined => {
  try {
    const parsed: unknown = JSON.parse(decoder.decode(bytes))
    return isBody(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

const refused = (problem: CursorProblem, detail: string): CursorRefused =>
  new CursorRefused({ problem, detail })

/** The scope check alone: what {@link CursorCodecService.contextOf} can judge. */
const checkScope = (body: Body, scope: string | undefined): CursorRefused | undefined =>
  body.s === scopeDigest(scope)
    ? undefined
    : refused("otherScope", "the cursor was made under another scope")

/** The envelope `body` holds, if it was made under `binding`. */
const checkBody = (
  body: Body,
  binding: CursorBinding,
): Effect.Effect<CursorEnvelope, CursorRefused> => {
  const scopeProblem = checkScope(body, binding.scope)
  if (scopeProblem !== undefined) return Effect.fail(scopeProblem)
  if (body.q !== binding.query) {
    return Effect.fail(
      refused(
        "otherQuery",
        "the cursor was made by another query (table, index, partition or key range)",
      ),
    )
  }
  return Effect.succeed({ position: positionOf(body), context: body.x })
}

/** The fallback for a cursor without this codec's prefix: refused, or (`acceptPlain`) read as plain. */
const unprefixed = (
  name: string,
  text: string,
  acceptPlain: boolean,
): Effect.Effect<CursorEnvelope, CursorRefused> =>
  acceptPlain
    ? Effect.succeed({ position: text, context: undefined })
    : Effect.fail(refused("malformed", `the cursor is not one the ${name} codec produces`))

// ---------------------------------------------------------------------------
// plain
// ---------------------------------------------------------------------------

/**
 * The library's own cursor text, unchanged: what every release before 1.49
 * returned, and what a query uses when no codec is in context. Not bound to
 * its query, readable, and unable to carry a context.
 */
export const plain: CursorCodecService = {
  name: "plain",
  carriesContext: false,
  encode: (envelope) => Effect.succeed(envelope.position),
  decode: (text) => Effect.succeed({ position: text, context: undefined }),
  contextOf: () => Effect.succeed(Option.none()),
}

// ---------------------------------------------------------------------------
// bound
// ---------------------------------------------------------------------------

const BOUND_PREFIX = "b1."

/** Options of {@link bound}. */
export interface BoundOptions {
  /**
   * Also accept a cursor the {@link plain} codec made, unbound, for the window
   * in which clients still hold cursors from before the switch. Default
   * `false`. While on, a plain cursor is as unchecked as it was before the
   * switch. {@link sealed} has no such option: a plain cursor there would skip
   * its authentication.
   */
  readonly acceptPlain?: boolean | undefined
}

/**
 * The library's position plus a digest of the query and scope that made it:
 * a cursor offered to another query or scope is refused before anything is
 * sent. No secret is involved, so **the position stays readable** and a
 * determined caller can rebuild a cursor: use {@link sealed} for a cursor
 * handed to a client while a filter hides rows from it.
 */
export const bound = (options?: BoundOptions): CursorCodecService => {
  const acceptPlain = options?.acceptPlain === true
  const read = (text: string): Effect.Effect<Body | undefined, CursorRefused> => {
    if (!text.startsWith(BOUND_PREFIX)) return Effect.succeed(undefined)
    let bytes: Uint8Array
    try {
      bytes = fromBase64(text.slice(BOUND_PREFIX.length), true)
    } catch {
      return Effect.fail(refused("malformed", "the cursor is not valid base64url"))
    }
    const body = parseBody(bytes)
    return body === undefined
      ? Effect.fail(refused("malformed", "the cursor's body is not one the bound codec writes"))
      : Effect.succeed(body)
  }
  return {
    name: "bound",
    carriesContext: true,
    encode: (envelope, binding) =>
      Effect.succeed(
        BOUND_PREFIX + toBase64Url(encoder.encode(JSON.stringify(bodyOf(envelope, binding)))),
      ),
    decode: (text, binding) =>
      Effect.flatMap(read(text), (body) =>
        body === undefined ? unprefixed("bound", text, acceptPlain) : checkBody(body, binding),
      ),
    contextOf: (text, scope) =>
      Effect.flatMap(read(text), (body) => {
        if (body === undefined) return Effect.succeed(Option.none())
        const problem = checkScope(body, scope)
        return problem === undefined
          ? Effect.succeed(Option.fromUndefinedOr(body.x))
          : Effect.fail(problem)
      }),
  }
}

// ---------------------------------------------------------------------------
// sealed
// ---------------------------------------------------------------------------

const SEALED_PREFIX = "s1."
/** AES-GCM's recommended nonce: 96 random bits, fresh for every cursor. */
const IV_BYTES = 12
/** AES-256. */
const KEY_BYTES = 32
const KEY_ID = /^[A-Za-z0-9_-]{1,32}$/

/** One key of {@link sealed}: an id carried in the cursor, and 32 bytes of key material. */
export interface SealedKey {
  /** Carried in every cursor sealed with it: 1 to 32 of `A-Z a-z 0-9 _ -`. */
  readonly id: string
  /** 32 bytes, or their standard base64 text (as a secret store usually holds them). */
  readonly key: Redacted.Redacted<Uint8Array | string>
}

/** Options of {@link sealed}. */
export interface SealedOptions {
  /**
   * The first key seals every new cursor; every key opens the cursors sealed
   * with it. To rotate, put the new key first and keep the old one until no
   * client can still hold a cursor it sealed, then drop it.
   */
  readonly keys: readonly [SealedKey, ...ReadonlyArray<SealedKey>]
}

const configurationDefect = (detail: string): Error =>
  new Error(`[EDD-9193] CursorCodec.sealed: ${detail}`)

const keyBytes = (key: SealedKey): Uint8Array => {
  const material: unknown = Redacted.value(key.key)
  if (material instanceof Uint8Array) return material
  if (typeof material === "string") {
    try {
      return fromBase64(material)
    } catch {
      throw configurationDefect(`key "${key.id}" is not standard base64 text.`)
    }
  }
  throw configurationDefect(`key "${key.id}" is neither bytes nor base64 text.`)
}

const subtle = (): SubtleCrypto => {
  const crypto = globalThis.crypto
  if (crypto?.subtle === undefined) {
    throw configurationDefect("this runtime has no Web Crypto (globalThis.crypto.subtle).")
  }
  return crypto.subtle
}

/** The additional data of every seal: the format and the key id, so a cursor can't move between them. */
const additionalData = (keyId: string): Uint8Array =>
  encoder.encode(`effect-dynamodb/cursor/v1\u0000${keyId}`)

/**
 * An encrypted, authenticated cursor (AES-256-GCM through Web Crypto, a fresh
 * random 96-bit nonce per cursor). The text is
 * `s1.<key id>.<base64url(nonce ‖ ciphertext ‖ tag)>`: opaque, and refused
 * before anything is sent when changed (`forged`), sealed under a key it
 * doesn't hold (`unknownKey`), or made by another query or scope.
 *
 * With a random nonce, keep each key under about 2^32 cursors (NIST SP
 * 800-38D), and rotate well before: an API minting a cursor per page reaches
 * that in time.
 *
 * Fails with a defect (`[EDD-9193]`) on a configuration it can't use: no Web
 * Crypto, a key that isn't 32 bytes, a bad or repeated key id.
 */
export const sealed = (options: SealedOptions): Effect.Effect<CursorCodecService> =>
  Effect.gen(function* () {
    const ids = new Set<string>()
    for (const key of options.keys) {
      if (!KEY_ID.test(key.id)) {
        return yield* Effect.die(
          configurationDefect(
            `key id ${JSON.stringify(key.id)} must be 1 to 32 of A-Z a-z 0-9 _ -.`,
          ),
        )
      }
      if (ids.has(key.id)) {
        return yield* Effect.die(configurationDefect(`key id "${key.id}" is given twice.`))
      }
      ids.add(key.id)
    }
    const webCrypto = yield* Effect.try({ try: subtle, catch: (e) => e }).pipe(Effect.orDie)
    const imported = new Map<string, CryptoKey>()
    for (const key of options.keys) {
      const bytes = yield* Effect.try({ try: () => keyBytes(key), catch: (e) => e }).pipe(
        Effect.orDie,
      )
      if (bytes.length !== KEY_BYTES) {
        return yield* Effect.die(
          configurationDefect(
            `key "${key.id}" is ${bytes.length} bytes; AES-256 takes ${KEY_BYTES}.`,
          ),
        )
      }
      const cryptoKey = yield* Effect.tryPromise({
        try: () =>
          webCrypto.importKey("raw", bytes as BufferSource, "AES-GCM", false, [
            "encrypt",
            "decrypt",
          ]),
        catch: (e) => e,
      }).pipe(Effect.orDie)
      imported.set(key.id, cryptoKey)
    }
    const sealingId = options.keys[0].id
    const sealingKey = imported.get(sealingId)
    if (sealingKey === undefined) {
      return yield* Effect.die(configurationDefect("the sealing key was not imported."))
    }

    const seal = (body: Body): Effect.Effect<string> =>
      Effect.gen(function* () {
        const iv = globalThis.crypto.getRandomValues(new Uint8Array(IV_BYTES))
        const ciphertext = yield* Effect.tryPromise({
          try: () =>
            webCrypto.encrypt(
              {
                name: "AES-GCM",
                iv: iv as BufferSource,
                additionalData: additionalData(sealingId) as BufferSource,
              },
              sealingKey,
              encoder.encode(JSON.stringify(body)) as BufferSource,
            ),
          catch: (e) => e,
        }).pipe(Effect.orDie)
        const sealedBytes = new Uint8Array(IV_BYTES + ciphertext.byteLength)
        sealedBytes.set(iv, 0)
        sealedBytes.set(new Uint8Array(ciphertext), IV_BYTES)
        return `${SEALED_PREFIX}${sealingId}.${toBase64Url(sealedBytes)}`
      })

    const open = (text: string): Effect.Effect<Body | undefined, CursorRefused> =>
      Effect.gen(function* () {
        if (!text.startsWith(SEALED_PREFIX)) return undefined
        const rest = text.slice(SEALED_PREFIX.length)
        const dot = rest.indexOf(".")
        if (dot < 0) return yield* refused("malformed", "the cursor has no key id")
        const keyId = rest.slice(0, dot)
        const key = imported.get(keyId)
        if (key === undefined) {
          return yield* refused(
            "unknownKey",
            "the cursor was sealed under a key this codec doesn't hold",
          )
        }
        let bytes: Uint8Array
        try {
          bytes = fromBase64(rest.slice(dot + 1), true)
        } catch {
          return yield* refused("malformed", "the cursor is not valid base64url")
        }
        if (bytes.length <= IV_BYTES) return yield* refused("forged", "the cursor is truncated")
        const plaintext = yield* Effect.tryPromise({
          try: () =>
            webCrypto.decrypt(
              {
                name: "AES-GCM",
                iv: bytes.subarray(0, IV_BYTES) as BufferSource,
                additionalData: additionalData(keyId) as BufferSource,
              },
              key,
              bytes.subarray(IV_BYTES) as BufferSource,
            ),
          catch: () => refused("forged", "the cursor failed authentication"),
        })
        const body = parseBody(new Uint8Array(plaintext))
        // Authenticated but unreadable: only a key holder writing something else could make it.
        return body === undefined
          ? yield* refused("forged", "the cursor's sealed body is not one this codec writes")
          : body
      })

    const codec: CursorCodecService = {
      name: "sealed",
      carriesContext: true,
      encode: (envelope, binding) => seal(bodyOf(envelope, binding)),
      decode: (text, binding) =>
        Effect.flatMap(open(text), (body) =>
          // A cursor without the sealed prefix is refused, never read as plain: anyone can write
          // a plain cursor, so accepting one would skip the binding, the scope and the
          // authentication. Switching to `sealed` restarts clients' paging once instead.
          body === undefined ? unprefixed("sealed", text, false) : checkBody(body, binding),
        ),
      contextOf: (text, scope) =>
        Effect.flatMap(open(text), (body) => {
          if (body === undefined) return Effect.succeed(Option.none())
          const problem = checkScope(body, scope)
          return problem === undefined
            ? Effect.succeed(Option.fromUndefinedOr(body.x))
            : Effect.fail(problem)
        }),
    }
    return codec
  })

/**
 * A layer providing {@link sealed}, from options or from `Config` (keys from
 * the environment or a secret store, e.g. `Config.Redacted`).
 */
export const layerSealed = (
  options: SealedOptions | Config.Config<SealedOptions>,
): Layer.Layer<CursorCodec, Config.ConfigError> =>
  Layer.effect(
    CursorCodec,
    Effect.gen(function* () {
      const resolved = Config.isConfig(options) ? yield* options : options
      return yield* sealed(resolved)
    }),
  )

// ---------------------------------------------------------------------------
// Reading a cursor's context
// ---------------------------------------------------------------------------

/** Options of {@link contextOf}. */
export interface ContextOfOptions {
  /** The scope the cursor must have been made under. Default: the {@link CursorScope} in force. */
  readonly scope?: string | undefined
}

/**
 * The context a cursor carries (`.cursorContext()` on the query that made
 * it), checked by the codec in force as far as it can be without the query:
 * a sealed cursor is authenticated and its scope checked; a bound one's scope
 * is checked, but nothing stops a caller writing it. `None` for a cursor with
 * no context, and also for one the codec doesn't recognise (a plain or mangled
 * cursor), so `None` is not a sign the cursor is valid: still pass the cursor
 * to the query, which checks the rest and refuses one that isn't its own.
 *
 * Use it to carry what a later page must repeat, such as a key range computed
 * from the clock on the first page.
 */
export const contextOf = (
  cursor: string,
  options?: ContextOfOptions,
): Effect.Effect<Option.Option<string>, CursorRefused> =>
  Effect.gen(function* () {
    const codec = Option.getOrElse(yield* Effect.serviceOption(CursorCodec), () => plain)
    const scope = options?.scope ?? (yield* CursorScope)
    return yield* codec.contextOf(cursor, scope)
  })
