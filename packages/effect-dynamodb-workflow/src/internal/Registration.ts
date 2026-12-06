import { Context, Effect, Layer, Schema } from "effect"
import { Workflow, type WorkflowEngine } from "effect/workflow"
import { ConsumedCapacity } from "effect-dynamodb"
import { WorkflowRevisionError } from "../Errors.js"
import { type Settings, tuple } from "./Protocol.js"
import { badWire, type ValueCodec } from "./Wire.js"

export const RegistrationRevision = Context.Reference<string | undefined>(
  "@effect-dynamodb/workflow/RegistrationRevision",
  { defaultValue: () => undefined },
)

export const forRevision =
  (revision: string) =>
  <A, E, R>(registration: Layer.Layer<A, E, R>): Layer.Layer<A, E, R> =>
    registration.pipe(Layer.provide(Layer.succeed(RegistrationRevision, revision)))

export function codec(schema: Schema.Top, context: Context.Context<never>, entity: string) {
  const json = Schema.toCodecJson(schema)
  return {
    encode: (value: unknown) =>
      Schema.encodeUnknownEffect(json)(value).pipe(
        Effect.provideContext(context as unknown as Context.Context<unknown>),
        Effect.mapError((error) => badWire("Encode", entity, error)),
      ),
    decode: (value: unknown) =>
      Schema.decodeUnknownEffect(json)(value).pipe(
        Effect.provideContext(context as unknown as Context.Context<unknown>),
        Effect.mapError((error) => badWire("Decode", entity, error)),
      ),
  } satisfies ValueCodec
}

export function jsonValue(value: unknown, entity: string) {
  return Schema.decodeUnknownEffect(Schema.Json)(value).pipe(
    Effect.mapError((error) => badWire("Encode", entity, error)),
  )
}

export type Handler = Parameters<WorkflowEngine.Encoded["register"]>[1]

export type Registration = {
  readonly workflow: Workflow.Any
  readonly run: Handler
  readonly revision: string
  readonly payload: ValueCodec
  readonly result: ValueCodec
  readonly error: ValueCodec
  readonly withdraw: Set<() => void>
}

export function registrations(settings: Settings) {
  const live = new Map<string, Registration>()
  const get = (workflowName: string, revision: string) =>
    live.get(tuple("registration", workflowName, revision))
  const require = (workflowName: string, revision: string) => {
    const found = get(workflowName, revision)
    return found
      ? Effect.succeed(found)
      : Effect.fail(
          new WorkflowRevisionError({
            operation: "Routing",
            workflowName,
            revision,
          }),
        )
  }

  const register: WorkflowEngine.Encoded["register"] = Effect.fnUntraced(function* (workflow, run) {
    const route = settings.routes.get(workflow._tag)
    const revision = (yield* RegistrationRevision) ?? route?.current
    if (revision === undefined || !route?.supported.includes(revision)) {
      return yield* Effect.die(
        new WorkflowRevisionError({
          operation: "Register",
          workflowName: workflow._tag,
          ...(revision === undefined ? {} : { revision }),
        }),
      )
    }
    const key = tuple("registration", workflow._tag, revision)
    const context = ConsumedCapacity.detachContext(yield* Effect.context<never>())
    const entry: Registration = {
      workflow,
      run,
      revision,
      payload: codec(workflow.payloadSchema, context, "Invocation"),
      result: codec(
        Workflow.Result({ success: workflow.successSchema, error: workflow.errorSchema }),
        context,
        "RunResult",
      ),
      error: codec(workflow.errorSchema, context, "RunResult"),
      withdraw: new Set(),
    }
    yield* Effect.acquireRelease(
      Effect.suspend(() => {
        if (live.has(key))
          return Effect.die(
            new WorkflowRevisionError({
              operation: "Register",
              workflowName: workflow._tag,
              revision,
            }),
          )
        live.set(key, entry)
        return Effect.void
      }),
      () =>
        Effect.sync(() => {
          if (live.get(key) !== entry) return
          live.delete(key)
          for (const retire of entry.withdraw) retire()
        }),
    )
  })

  return { get, require, register }
}

export type Registrations = ReturnType<typeof registrations>
