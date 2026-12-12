/**
 * @internal Where the library's own cursor text meets the application's
 * {@link CursorCodec}: opened when a terminal starts, before anything is sent,
 * and closed when a page is handed back. Every path that hands out or takes a
 * cursor goes through here (a query's terminals, `Aggregate.list`).
 */

import { ValidationError } from "@effect-dynamodb/schema/Errors.js"
import { Effect, Option } from "effect"
import {
  type CursorBinding,
  CursorCodec,
  type CursorCodecService,
  type CursorProblem,
  CursorScope,
  digest,
  plain,
} from "../CursorCodec.js"

/** What a cursor of one query is bound to, before the scope is resolved. */
export interface CursorUse {
  /** The canonical description of the query that makes and reads the cursor. */
  readonly query: unknown
  /** The query's own `.cursorScope()`, which wins over the ambient {@link CursorScope}. */
  readonly scope: string | undefined
  /** The query's `.cursorContext()`. */
  readonly context: string | undefined
  /** For a refusal's `ValidationError`. */
  readonly entityType: string
  readonly operation: string
}

/**
 * @internal A canonical JSON text of `value`, so equal queries digest equally
 * and different ones never do: object keys sorted, `undefined` members left
 * out, bytes (a Z-order key's `B` values) and bigints tagged so neither reads
 * as another value's text.
 *
 * What a query binds is composed key text by then (`string`, `Uint8Array`),
 * plus names, numbers and booleans. Anything else is a bug in the caller, and
 * it throws: flattened (a `Date` or a `Map` has no own entries and would read
 * as `{}`, `NaN` as `null`), two key ranges would digest the same and a moved
 * bound would pass as the same query.
 */
export const canonical = (value: unknown): string => {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return JSON.stringify(value)
  }
  if (typeof value === "number") {
    if (Number.isFinite(value)) return JSON.stringify(value)
    return unmodelled(value)
  }
  if (typeof value === "bigint") return JSON.stringify({ $bigint: value.toString() })
  if (value instanceof Uint8Array) return JSON.stringify({ $bytes: Array.from(value) })
  if (Array.isArray(value)) return `[${value.map((member) => canonical(member)).join(",")}]`
  if (isPlainRecord(value)) {
    const entries = Object.entries(value)
      .filter(([, member]) => member !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, member]) => `${JSON.stringify(key)}:${canonical(member)}`)
    return `{${entries.join(",")}}`
  }
  return unmodelled(value)
}

const isPlainRecord = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== "object" || value === null) return false
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

const unmodelled = (value: unknown): never => {
  throw new Error(
    `A cursor binding holds a value its digest doesn't model (${describe(value)}). ` +
      "This is a bug in effect-dynamodb: please report it.",
  )
}

const describe = (value: unknown): string =>
  typeof value === "object" && value !== null
    ? (Object.getPrototypeOf(value)?.constructor?.name ?? "object")
    : typeof value === "number"
      ? String(value)
      : typeof value

const codecInForce: Effect.Effect<CursorCodecService> = Effect.map(
  Effect.serviceOption(CursorCodec),
  (codec) => Option.getOrElse(codec, () => plain),
)

const bindingOf = (use: CursorUse): Effect.Effect<CursorBinding> =>
  Effect.gen(function* () {
    const ambient = yield* CursorScope
    return {
      query: digest("effect-dynamodb/cursor-query", canonical(use.query)),
      scope: use.scope ?? ambient,
    }
  })

const refusal = (use: CursorUse, problem: CursorProblem, detail: string): ValidationError =>
  new ValidationError({
    entityType: use.entityType,
    operation: use.operation,
    cursorProblem: problem,
    cause:
      `[EDD-9094] The cursor was refused (${problem}): ${detail}. A cursor is opaque: pass back ` +
      "the text of a previous page's cursor, unchanged, to the same query. Nothing was sent.",
  })

/**
 * The library's cursor text inside `text` (`undefined` when there's none),
 * refused as a `ValidationError` when the codec won't open it for this query.
 * Also refuses a `.cursorContext()` the codec in force can't carry, so that
 * too is found before anything is sent.
 */
export const open = (
  text: string | undefined,
  use: CursorUse,
): Effect.Effect<string | undefined, ValidationError> =>
  Effect.gen(function* () {
    const codec = yield* codecInForce
    if (use.context !== undefined && !codec.carriesContext) {
      return yield* refusalForContext(use, codec)
    }
    if (text === undefined || codec === plain) return text
    const binding = yield* bindingOf(use)
    const envelope = yield* codec
      .decode(text, binding)
      .pipe(Effect.mapError((refused) => refusal(use, refused.problem, refused.detail)))
    return envelope.position
  })

const refusalForContext = (
  use: CursorUse,
  codec: CursorCodecService,
): Effect.Effect<never, ValidationError> =>
  Effect.fail(
    new ValidationError({
      entityType: use.entityType,
      operation: use.operation,
      cursorProblem: "contextUnsupported",
      cause:
        `[EDD-9194] .cursorContext() needs a codec that carries it, and the "${codec.name}" codec ` +
        "in force doesn't: provide CursorCodec.bound() or CursorCodec.sealed(). Nothing was sent.",
    }),
  )

/** The cursor handed back for the library's `position`, encoded by the codec in force. */
export const close = (
  position: Option.Option<string>,
  use: CursorUse,
): Effect.Effect<Option.Option<string>> =>
  Option.match(position, {
    onNone: () => Effect.succeed(Option.none()),
    onSome: (text) =>
      Effect.gen(function* () {
        const codec = yield* codecInForce
        if (codec === plain) return Option.some(text)
        const binding = yield* bindingOf(use)
        return Option.some(yield* codec.encode({ position: text, context: use.context }, binding))
      }),
  })
