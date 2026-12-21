/** @internal The page boundary and s1 format of docs/designs/sealed-cursors.md. */
import { ValidationError } from "@effect-dynamodb/schema/Errors.js"
import { Context, Data, Effect, Option, Redacted } from "effect"
import type { KeyInput, Options } from "../CursorSealing.js"
import { fromBase64, toBase64, toBase64Url } from "./CursorWire.js"

type Sealer = { readonly id: string; readonly material: CryptoKey; readonly compress: boolean }
type Settings = {
  readonly keys: ReadonlyMap<string, CryptoKey>
  readonly sealer: Sealer | undefined
  readonly acceptsUnsealed: boolean
}

export const off: Settings = { keys: new Map(), sealer: undefined, acceptsUnsealed: true }
export const Setting = Context.Reference<Settings>("effect-dynamodb/CursorSealing/Setting", {
  defaultValue: () => off,
})

class CursorSealingError extends Data.TaggedError("CursorSealingError")<{
  readonly message: string
  readonly cause?: unknown
}> {}

const configurationError = (reason: string) =>
  new CursorSealingError({ message: `[EDD-9197] CursorSealing: ${reason}` })

const runtimeFailure = (cause: unknown) =>
  cause instanceof CursorSealingError
    ? cause
    : new CursorSealingError({
        message:
          "[EDD-9197] Web Crypto rejected a cursor seal (or open) after the layer's start-up check passed.",
        cause,
      })

/** Check the very context the bound operations will use. */
export const requireSealing = <R>(context: Context.Context<R>): Effect.Effect<void> =>
  Context.get(context, Setting).sealer !== undefined
    ? Effect.void
    : Effect.die(
        new CursorSealingError({
          message:
            "[EDD-9198] DynamoClient.make requires sealed cursors, but no sealing key reached the bind. " +
            "Merge CursorSealing.layer with a seal key beside DynamoClient.layer. Providing it into " +
            "DynamoClient.layer, disabling it or providing only opening keys leaves sealing off.",
        }),
      )

const encoder = new TextEncoder()
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
const info = encoder.encode("effect-dynamodb/cursor/v1")
const saltLength = 16
const idPattern = /^[A-Za-z0-9_-]{1,32}$/

/** Avoid base64-inside-base64, but only if rebuilding gives back the exact cursor text. */
const compact = (text: string): Uint8Array<ArrayBuffer> => {
  const v2 = text.startsWith("v2.")
  const body = v2 ? text.slice(3) : text
  try {
    const bytes = fromBase64(body, v2)
    if ((v2 ? toBase64Url(bytes) : toBase64(bytes)) === body) {
      return prefixed(v2 ? 2 : 0, bytes)
    }
  } catch {
    // A future text format can always travel verbatim.
  }
  return prefixed(1, encoder.encode(text))
}

const prefixed = (form: number, bytes: Uint8Array) => {
  const result = new Uint8Array(1 + bytes.length)
  result[0] = form
  result.set(bytes, 1)
  return result
}

const maxInflated = 1024 * 1024

/** Stop reading at the first oversized chunk, before copying it or buffering the rest. */
const transform = async (
  operation: "deflate" | "inflate",
  input: Uint8Array<ArrayBuffer>,
  limit: number,
): Promise<Uint8Array<ArrayBuffer> | undefined> => {
  try {
    const codec =
      operation === "deflate"
        ? new globalThis.CompressionStream("deflate")
        : new globalThis.DecompressionStream("deflate")
    const source = new ReadableStream<Uint8Array<ArrayBuffer>>({
      start(controller) {
        controller.enqueue(input)
        controller.close()
      },
    })
    const reader = source.pipeThrough(codec).getReader()
    const chunks: Array<Uint8Array> = []
    let size = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.length
      if (size > limit) {
        await reader.cancel()
        return undefined
      }
      chunks.push(value)
    }
    const bytes = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.length
    }
    return bytes
  } catch (cause) {
    throw new CursorSealingError({
      message: `[EDD-9197] Cursor ${operation} failed at run time.`,
      cause,
    })
  }
}

/** Never emit a compressed cursor that exceeds the reader's output limit. */
const compress = async (plaintext: Uint8Array<ArrayBuffer>) => {
  if (plaintext.length > maxInflated) return plaintext
  // Save at least one byte after adding the outer form byte.
  const compressed = await transform("deflate", plaintext, plaintext.length - 2)
  return compressed === undefined ? plaintext : prefixed(3, compressed)
}

/** Rebuild one original form only. A nested compressed form is invalid. */
const expand = (bytes: Uint8Array): string | undefined => {
  const body = bytes.subarray(1)
  switch (bytes[0]) {
    case 0:
      return toBase64(body)
    case 1:
      return decoder.decode(body)
    case 2:
      return `v2.${toBase64Url(body)}`
    default:
      return undefined
  }
}

// A fresh 128-bit salt derives a single-use encryption key. The all-zero IV
// is safe only because each derived key encrypts exactly one cursor.
const derive = (key: CryptoKey, salt: Uint8Array<ArrayBuffer>, usage: "encrypt" | "decrypt") =>
  globalThis.crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt, info },
    key,
    { name: "AES-GCM", length: 256 },
    false,
    [usage],
  )

const parameters = (header: string) => ({
  name: "AES-GCM",
  iv: new Uint8Array(12),
  tagLength: 128,
  additionalData: encoder.encode(header),
})

/** Fixed salt only in the independent known-answer test. */
export const sealWith = async (salt: Uint8Array<ArrayBuffer>, key: Sealer, text: string) => {
  const header = `s1.${key.id}.`
  const derived = await derive(key.material, salt, "encrypt")
  const plaintext = compact(text)
  const encrypted = await globalThis.crypto.subtle.encrypt(
    parameters(header),
    derived,
    key.compress ? await compress(plaintext) : plaintext,
  )
  const body = new Uint8Array(saltLength + encrypted.byteLength)
  body.set(salt)
  body.set(new Uint8Array(encrypted), saltLength)
  return header + toBase64Url(body)
}

const seal = (key: Sealer, text: string) =>
  sealWith(globalThis.crypto.getRandomValues(new Uint8Array(saltLength)), key, text)

const openWith = async (
  key: CryptoKey,
  header: string,
  body: string,
): Promise<string | undefined> => {
  let bytes: Uint8Array<ArrayBuffer>
  try {
    bytes = fromBase64(body, true)
    // atob also accepts padding, whitespace and non-zero unused bits. Only
    // accept the single spelling we emit, including the final character.
    if (bytes.length < saltLength + 1 + 16 || toBase64Url(bytes) !== body) return undefined
  } catch {
    return undefined
  }
  // Any 16 bytes work as salt. A derivation failure is a runtime fault,
  // while a failed authentication is a cursor refusal. Discard that error.
  const derived = await derive(key, bytes.subarray(0, saltLength), "decrypt")
  let plaintext: Uint8Array<ArrayBuffer>
  try {
    plaintext = new Uint8Array(
      await globalThis.crypto.subtle.decrypt(
        parameters(header),
        derived,
        bytes.subarray(saltLength),
      ),
    )
  } catch {
    return undefined
  }
  // Only authenticated bytes reach the inflater. Its runtime failures must
  // escape the refusal handlers, even on a reader that never compresses.
  if (plaintext[0] === 3) {
    const inflated = await transform("inflate", plaintext.subarray(1), maxInflated)
    if (inflated === undefined) return undefined
    plaintext = inflated
  }
  try {
    return expand(plaintext)
  } catch {
    return undefined
  }
}

const keyBytes = (input: KeyInput): Uint8Array<ArrayBuffer> | undefined => {
  if (!Redacted.isRedacted(input)) return undefined
  const value = Redacted.value<string | Uint8Array>(input)
  if (value instanceof Uint8Array) return value.length === 32 ? new Uint8Array(value) : undefined
  if (typeof value !== "string" || !/^[a-zA-Z0-9+/_-]{43}=?$/.test(value)) return undefined
  const bytes = fromBase64(value, true)
  const unpadded = value.slice(0, 43)
  return unpadded === toBase64Url(bytes) || unpadded === toBase64(bytes).slice(0, 43)
    ? bytes
    : undefined
}

/** A successful import alone doesn't test HKDF, AES-GCM or randomness. */
const checkedKey = (id: string, input: KeyInput) =>
  Effect.gen(function* () {
    const invalid = () =>
      configurationError(
        `Key "${id}" must be a Redacted value of 32 bytes or their base64 or base64url text.`,
      )
    const bytes = yield* Effect.try({ try: () => keyBytes(input), catch: () => invalid() }).pipe(
      Effect.orDie,
    )
    if (bytes === undefined) return yield* Effect.die(invalid())
    const material = yield* Effect.tryPromise({
      try: () => globalThis.crypto.subtle.importKey("raw", bytes, "HKDF", false, ["deriveKey"]),
      catch: () => configurationError(`Web Crypto could not import key "${id}" for HKDF.`),
    }).pipe(Effect.orDie)
    const failed = () =>
      configurationError(`Key "${id}" failed the Web Crypto start-up seal and open.`)
    const check = "cursor sealing self-test"
    const opened = yield* Effect.tryPromise({
      try: async () => {
        const text = await seal({ id, material, compress: false }, check)
        const header = `s1.${id}.`
        return openWith(material, header, text.slice(header.length))
      },
      catch: () => failed(),
    }).pipe(Effect.orDie)
    if (opened !== check) return yield* Effect.die(failed())
    return material
  })

/** Check the two streams once per layer, independently of the per-key crypto checks. */
const checkCompression = Effect.tryPromise({
  try: async () => {
    const check = "cursor compression self-test"
    const compressed = await transform("deflate", encoder.encode(check), Infinity)
    const opened = compressed && (await transform("inflate", compressed, maxInflated))
    // A seal that doesn't shrink cancels the reader as soon as it exceeds the limit.
    const stopped = await transform("deflate", encoder.encode(check), 0)
    return opened !== undefined && decoder.decode(opened) === check && stopped === undefined
  },
  catch: () => configurationError("The start-up deflate and inflate failed."),
}).pipe(Effect.orDie)

export const make = (options: Options): Effect.Effect<Settings> =>
  Effect.gen(function* () {
    if (!globalThis.crypto?.subtle) {
      return yield* Effect.die(
        configurationError("Web Crypto (globalThis.crypto.subtle) is required."),
      )
    }
    const entries = Object.entries(options?.keys ?? {})
    if (entries.length === 0)
      return yield* Effect.die(configurationError("Provide at least one key."))
    const keys = new Map<string, CryptoKey>()
    for (const [id, input] of entries) {
      if (!idPattern.test(id)) {
        return yield* Effect.die(
          configurationError(`Key id ${JSON.stringify(id)} must match [A-Za-z0-9_-]{1,32}.`),
        )
      }
      keys.set(id, yield* checkedKey(id, input))
    }
    const id = options.seal
    if (id !== undefined && typeof id !== "string") {
      return yield* Effect.die(configurationError("The seal key id must be a string."))
    }
    if (id !== undefined && !keys.has(id)) {
      return yield* Effect.die(configurationError(`The seal key "${id}" is missing from keys.`))
    }
    if (options.acceptUnsealed !== undefined && typeof options.acceptUnsealed !== "boolean") {
      return yield* Effect.die(configurationError("acceptUnsealed must be a boolean."))
    }
    if (id === undefined && options.acceptUnsealed === false) {
      return yield* Effect.die(configurationError("acceptUnsealed: false requires a seal key."))
    }
    if (options.compress !== undefined && typeof options.compress !== "boolean") {
      return yield* Effect.die(configurationError("compress must be a boolean."))
    }
    if (options.compress && !(yield* checkCompression)) {
      return yield* Effect.die(
        configurationError("The start-up deflate and inflate changed the text."),
      )
    }
    return {
      keys,
      sealer:
        id === undefined
          ? undefined
          : { id, material: keys.get(id)!, compress: options.compress ?? false },
      acceptsUnsealed: options.acceptUnsealed ?? id === undefined,
    }
  })

/** Preserve the page itself when there is no cursor or no sealing key. */
export const sealPage = <P extends { readonly cursor: Option.Option<string> }>(
  page: P,
): Effect.Effect<P> =>
  Effect.gen(function* () {
    if (Option.isNone(page.cursor)) return page
    const { sealer } = yield* Setting
    if (sealer === undefined) return page
    const text = page.cursor.value
    const sealed = yield* Effect.tryPromise({
      try: () => seal(sealer, text),
      catch: (cause) => runtimeFailure(cause),
    }).pipe(Effect.orDie)
    return { ...page, cursor: Option.some(sealed) }
  })

/** Open before the terminal can send anything, including a history probe. */
export const open = (
  text: string,
  entityType: string,
  operation: "query.startFrom" | "list",
): Effect.Effect<string, ValidationError> =>
  Effect.gen(function* () {
    // An empty list cursor gets the existing list refusal. Query.startFrom("") is a no-op.
    if (text === "") return text
    const { keys, acceptsUnsealed } = yield* Setting
    const refuse = (reason: string) =>
      new ValidationError({
        entityType,
        operation,
        cause: `[EDD-9094] ${operation === "list" ? `Aggregate "${entityType}": the` : "The"} cursor can't be opened: ${reason}.`,
      })
    const altered = () => refuse("it was altered, or sealed with other key bytes")
    if (typeof text !== "string" || !text.startsWith("s1.")) {
      if (keys.size > 0 && typeof text === "string" && /^s\d+\./.test(text)) return yield* altered()
      if (acceptsUnsealed) return text
      return yield* refuse("it isn't sealed, and this client accepts only sealed cursors")
    }
    if (keys.size === 0) return yield* refuse("it is sealed, and this client holds no cursor keys")
    const end = text.indexOf(".", 3)
    if (end < 0) return yield* altered()
    const id = text.slice(3, end)
    if (!idPattern.test(id)) return yield* altered()
    const key = keys.get(id)
    if (key === undefined) return yield* refuse("it was sealed with a key this client doesn't hold")
    const opened = yield* Effect.tryPromise({
      try: () => openWith(key, text.slice(0, end + 1), text.slice(end + 1)),
      catch: (cause) => runtimeFailure(cause),
    }).pipe(Effect.orDie)
    if (opened === undefined) return yield* altered()
    return opened
  })

/** EventStore's internal head reads discard the page cursor. */
export const withoutSealing = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.provideService(effect, Setting, off)
