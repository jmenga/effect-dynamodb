import { Cause, Effect, Exit, Schema } from "effect"
import { WorkflowWireError } from "../Errors.js"

const slot = Schema.Union([
  Schema.Struct({ _tag: Schema.Literal("Undefined") }),
  Schema.Struct({ _tag: Schema.Literal("Json"), value: Schema.Json }),
])
const reason = Schema.Union([
  Schema.Struct({ _tag: Schema.Literal("Fail"), error: slot }),
  Schema.Struct({ _tag: Schema.Literal("Die"), defect: slot }),
  Schema.Struct({ _tag: Schema.Literal("Interrupt"), fiberId: Schema.optionalKey(Schema.Int) }),
])
const envelope = Schema.Union([
  Schema.Struct({ _tag: Schema.Literal("Success"), value: slot }),
  Schema.Struct({ _tag: Schema.Literal("Failure"), reasons: Schema.Array(reason) }),
])
const strict = { onExcessProperty: "error" } as const
const defect = Schema.Defect()
type Slot = typeof slot.Type
type Reason = typeof reason.Type

export type ValueCodec = {
  readonly encode: (value: unknown) => Effect.Effect<unknown, WorkflowWireError>
  readonly decode: (value: unknown) => Effect.Effect<unknown, WorkflowWireError>
}

export const badWire = (operation: string, entity: string, cause?: unknown) =>
  new WorkflowWireError({
    operation,
    entity,
    ...(cause === undefined
      ? {}
      : {
          // Schema issues can contain the full input or exit. Retain the failure class.
          cause: Schema.isSchemaError(cause)
            ? { _tag: "SchemaError" }
            : typeof cause === "object" &&
                cause !== null &&
                "_tag" in cause &&
                cause._tag === "CodecDefect"
              ? { _tag: "CodecDefect" }
              : { _tag: "WireFailure" },
        }),
  })

export const codecDefects = <A, E, R>(
  operation: string,
  entity: string,
  effect: Effect.Effect<A, E, R>,
) =>
  effect.pipe(
    Effect.catchDefect(() => Effect.fail(badWire(operation, entity, { _tag: "CodecDefect" }))),
  )

export const requireWire = (actual: number | undefined, entity: string) =>
  actual === 1
    ? Effect.void
    : Effect.fail(
        new WorkflowWireError({
          operation: "Decode",
          entity,
          ...(actual === undefined ? {} : { wire: actual }),
        }),
      )

const packSlot = (value: unknown, entity: string): Effect.Effect<Slot, WorkflowWireError> =>
  value === undefined
    ? Effect.succeed({ _tag: "Undefined" })
    : Schema.decodeUnknownEffect(Schema.Json)(value, strict).pipe(
        Effect.map((json) => ({ _tag: "Json" as const, value: json })),
        Effect.mapError((error) => badWire("Encode", entity, error)),
      )

const unpack = (value: Slot) => (value._tag === "Undefined" ? undefined : value.value)

export const defectCodec: ValueCodec = {
  encode: (value) =>
    Schema.encodeUnknownEffect(defect)(value).pipe(
      Effect.mapError((error) => badWire("Encode", "Defect", error)),
    ),
  decode: (value) =>
    Schema.decodeUnknownEffect(defect)(value).pipe(
      Effect.mapError((error) => badWire("Decode", "Defect", error)),
    ),
}

type ExitCodecs = {
  readonly die?: ValueCodec
  readonly fail?: ValueCodec
}

export const encodeExit = Effect.fnUntraced(
  function* (exit: Exit.Exit<unknown, unknown>, entity: string, codecs: ExitCodecs = {}) {
    if (Exit.isSuccess(exit)) {
      return { _tag: "Success", value: yield* packSlot(exit.value, entity) } satisfies Schema.Json
    }
    const reasons = yield* Effect.forEach(
      exit.cause.reasons,
      (entry): Effect.Effect<Reason, WorkflowWireError> => {
        if (Cause.isFailReason(entry)) {
          const value = codecs.fail ? codecs.fail.encode(entry.error) : Effect.succeed(entry.error)
          return value.pipe(
            Effect.flatMap((value) => packSlot(value, entity)),
            Effect.map((error) => ({ _tag: "Fail", error })),
          )
        }
        if (Cause.isDieReason(entry)) {
          const value = codecs.die ? codecs.die.encode(entry.defect) : Effect.succeed(entry.defect)
          return value.pipe(
            Effect.flatMap((value) => packSlot(value, entity)),
            Effect.map((defect) => ({ _tag: "Die", defect })),
          )
        }
        return Effect.succeed(
          entry.fiberId === undefined
            ? { _tag: "Interrupt" }
            : { _tag: "Interrupt", fiberId: entry.fiberId },
        )
      },
    )
    return { _tag: "Failure", reasons } satisfies Schema.Json
  },
  (effect, _, entity, _codecs?: ExitCodecs) => codecDefects("Encode", entity, effect),
)

export const decodeExit = Effect.fnUntraced(
  function* (data: unknown, entity: string, codecs: ExitCodecs = {}) {
    const value = yield* Schema.decodeUnknownEffect(envelope)(data, strict).pipe(
      Effect.mapError((error) => badWire("Decode", entity, error)),
    )
    if (value._tag === "Success") return Exit.succeed(unpack(value.value))
    const reasons = yield* Effect.forEach(
      value.reasons,
      (entry): Effect.Effect<Cause.Reason<unknown>, WorkflowWireError> => {
        switch (entry._tag) {
          case "Fail": {
            const unpacked = unpack(entry.error)
            return (codecs.fail ? codecs.fail.decode(unpacked) : Effect.succeed(unpacked)).pipe(
              Effect.map(Cause.makeFailReason),
            )
          }
          case "Die": {
            const unpacked = unpack(entry.defect)
            return (codecs.die ? codecs.die.decode(unpacked) : Effect.succeed(unpacked)).pipe(
              Effect.map(Cause.makeDieReason),
            )
          }
          case "Interrupt":
            return Effect.succeed(Cause.makeInterruptReason(entry.fiberId))
        }
      },
    )
    return Exit.failCause(Cause.fromReasons(reasons))
  },
  (effect, _, entity, _codecs?: ExitCodecs) => codecDefects("Decode", entity, effect),
)

export const hardStopExit = { _tag: "Failure", reasons: [{ _tag: "Interrupt" }] } as const
export const clockExit = { _tag: "Success", value: { _tag: "Json", value: null } } as const
