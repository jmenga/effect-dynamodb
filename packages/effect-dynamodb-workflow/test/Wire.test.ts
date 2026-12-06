import { it } from "@effect/vitest"
import { Cause, Context, Effect, Exit, Layer, Option, Schema, SchemaGetter } from "effect"
import { DurableDeferred, Workflow } from "effect/workflow"
import { expect } from "vitest"
import { keyText } from "../../effect-dynamodb/test/helpers/RecordingTable.js"
import { DynamoWorkflow, WorkflowDriver } from "../src/index.js"
import { decodeExit, defectCodec, encodeExit } from "../src/internal/Wire.js"
import { config, memory, route } from "./helpers/Memory.js"

it.effect("preserves void, null, and the wire fixture", () =>
  Effect.gen(function* () {
    const unset = { _tag: "Success", value: { _tag: "Undefined" } }
    const nil = { _tag: "Success", value: { _tag: "Json", value: null } }
    expect(yield* encodeExit(Exit.void, "DeferredExit")).toEqual(unset)
    expect(yield* encodeExit(Exit.succeed(null), "DeferredExit")).toEqual(nil)
    expect(yield* decodeExit(unset, "DeferredExit")).toEqual(Exit.void)
    expect(yield* decodeExit(nil, "DeferredExit")).toEqual(Exit.succeed(null))
  }),
)

it.effect("preserves ordered mixed reasons, optional fiber IDs, and empty causes", () =>
  Effect.gen(function* () {
    const fixture = {
      _tag: "Failure",
      reasons: [
        { _tag: "Interrupt" },
        { _tag: "Fail", error: { _tag: "Json", value: { type: "business" } } },
        { _tag: "Die", defect: { _tag: "Json", value: { message: "already encoded" } } },
        { _tag: "Interrupt", fiberId: 17 },
      ],
    }
    const exit = yield* decodeExit(fixture, "DeferredExit")
    expect(yield* encodeExit(exit, "DeferredExit")).toEqual(fixture)
    expect(yield* decodeExit({ _tag: "Failure", reasons: [] }, "DeferredExit")).toEqual(
      Exit.failCause(Cause.empty),
    )
  }),
)

it.effect("uses the defect codec only for domain defects and rejects malformed envelopes", () =>
  Effect.gen(function* () {
    const data = yield* encodeExit(Exit.die(new Error("broken")), "ActivityExit", {
      die: defectCodec,
    })
    const decoded = yield* decodeExit(data, "ActivityExit", { die: defectCodec })
    expect(Exit.isFailure(decoded) && Cause.squash(decoded.cause)).toBeInstanceOf(Error)
    const invalid = yield* Effect.flip(
      decodeExit(
        {
          _tag: "Success",
          value: { _tag: "Undefined", value: null },
        },
        "ActivityExit",
      ),
    )
    expect(invalid._tag).toBe("WorkflowWireError")
  }),
)

it.effect(
  "pins effectful schemas and preserves Schema.Class values across a mixed-revision deployment",
  () => {
    const audit: string[] = []
    class Audit extends Context.Service<Audit, string>()("workflow-test/Audit") {}
    const counted = (name: string) =>
      Schema.String.pipe(
        Schema.decodeTo(Schema.String, {
          decode: SchemaGetter.transformEffect((value: string) =>
            Effect.map(Audit, (label) => {
              audit.push(`${label}:${name}:decode`)
              return value
            }),
          ),
          encode: SchemaGetter.transformEffect((value: string) =>
            Effect.map(Audit, (label) => {
              audit.push(`${label}:${name}:encode`)
              return value
            }),
          ),
        }),
      )
    class Value extends Schema.Class<Value>("value")({ text: counted("result") }) {}
    const Versioned = Workflow.make("Versioned", {
      payload: { id: Schema.String, text: counted("payload") },
      success: Value,
      error: counted("error"),
      idempotencyKey: ({ id }) => id,
    })
    const firstOptions = {
      ...config,
      routes: { Versioned: { current: "1", supported: ["1", "2"] } },
    }
    const nextOptions = {
      ...firstOptions,
      routes: { Versioned: { current: "2", supported: ["1", "2"] } },
    }
    const env = memory(firstOptions)
    const first = Versioned.toLayer(({ id, text }) =>
      id === "failure" ? Effect.fail(text) : Effect.succeed(new Value({ text })),
    ).pipe(DynamoWorkflow.forRevision("1"), Layer.provide(Layer.succeed(Audit, "old")))
    const next = Versioned.toLayer(() => Effect.succeed(new Value({ text: "new" }))).pipe(
      DynamoWorkflow.forRevision("2"),
      Layer.provide(Layer.succeed(Audit, "new")),
    )
    const withStore = (options: typeof firstOptions) =>
      env.store.layer(options).pipe(Layer.provide(env.layer))
    return Effect.gen(function* () {
      const ids = yield* Effect.gen(function* () {
        return yield* Effect.forEach(["success", "failure"], (id) =>
          Versioned.execute({ id, text: `first-${id}` }, { discard: true }),
        )
      }).pipe(
        Effect.provide(first.pipe(Layer.provideMerge(withStore(firstOptions))), { local: true }),
      )
      const ticket = env.ticket("run", ids[0])
      yield* Effect.gen(function* () {
        const driver = yield* WorkflowDriver
        expect(yield* driver.drive(ticket).pipe(Effect.flip)).toMatchObject({
          _tag: "WorkflowRevisionError",
          target: expect.stringMatching(/^[a-f0-9]{64}$/),
        })
        expect(env.ticket("run", ids[0])).toEqual(ticket)
      }).pipe(
        Effect.provide(next.pipe(Layer.provideMerge(withStore(nextOptions))), { local: true }),
      )
      yield* Effect.gen(function* () {
        const driver = yield* WorkflowDriver
        yield* driver.drive(ticket)
        yield* driver.drive(env.ticket("run", ids[1]))
        const restored = yield* Versioned.execute({ id: "success", text: "replacement" })
        expect(restored).toBeInstanceOf(Value)
        expect(restored.text).toBe("first-success")
        expect(
          yield* Versioned.execute({ id: "failure", text: "replacement" }).pipe(Effect.flip),
        ).toBe("first-failure")
        expect(audit.sort()).toEqual(
          [
            "old:error:decode",
            "old:error:encode",
            "old:payload:decode",
            "old:payload:decode",
            "old:payload:encode",
            "old:payload:encode",
            "old:result:decode",
            "old:result:encode",
          ].sort(),
        )
      }).pipe(
        Effect.provide(Layer.merge(first, next).pipe(Layer.provideMerge(withStore(nextOptions))), {
          local: true,
        }),
      )
    }).pipe(Effect.provideService(Audit, "caller"))
  },
)

it.effect("reconstructs encoded deferred defects and escaping mixed workflow faults", () => {
  const Callback = Workflow.make("Callback", {
    payload: { id: Schema.String },
    error: Schema.String,
    idempotencyKey: ({ id }) => id,
  }).annotate(Workflow.CaptureDefects, false)
  const deferred = DurableDeferred.make("exception")
  const env = memory({ ...config, routes: { Callback: route } })
  const registration = Callback.toLayer(({ id }) =>
    id === "mixed"
      ? Effect.failCause(
          Cause.fromReasons([
            Cause.makeFailReason("typed"),
            Cause.makeDieReason(new Error("mixed fault")),
          ]),
        )
      : DurableDeferred.await(deferred).pipe(
          Effect.catchDefect((error) =>
            Effect.sync(() => {
              expect(error).toBeInstanceOf(Error)
              expect(error).toMatchObject({ message: "encoded once" })
            }),
          ),
        ),
  )
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const callbackId = yield* Callback.executionId({ id: "defect" })
    const token = DurableDeferred.tokenFromExecutionId(deferred, {
      workflow: Callback,
      executionId: callbackId,
    })
    yield* DurableDeferred.done(deferred, { token, exit: Exit.die(new Error("encoded once")) })
    yield* Callback.execute({ id: "defect" }, { discard: true })
    yield* driver.drive(env.ticket("run", callbackId))
    const complete = Option.getOrThrow(yield* Callback.poll(callbackId))
    expect(complete._tag === "Complete" && Exit.isSuccess(complete.exit)).toBe(true)
    const mixed = yield* Callback.execute({ id: "mixed" }, { discard: true })
    yield* driver.drive(env.ticket("run", mixed))
    const observed = yield* Effect.exit(Callback.poll(mixed))
    expect(Exit.isFailure(observed) && observed.cause.reasons[0]).toMatchObject({
      _tag: "Die",
      defect: {
        reasons: [
          { _tag: "Fail", error: "typed" },
          { _tag: "Die", defect: { message: "mixed fault" } },
        ],
      },
    })
  }).pipe(Effect.provide(registration.pipe(Layer.provideMerge(env.backend)), { local: true }))
})

it.effect("unknown versions fail without rewriting stored history", () => {
  const Old = Workflow.make("Old", {
    payload: { id: Schema.String },
    idempotencyKey: ({ id }) => id,
  })
  const env = memory({ ...config, routes: { Old: route } })
  const live = Old.toLayer(() => Effect.void).pipe(Layer.provideMerge(env.backend))
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const id = yield* Old.execute({ id: "unknown" }, { discard: true })
    const invocation = env.rows("Invocation")[0]!
    env.table.items.set(keyText(invocation.pk!.S!, invocation.sk!.S!), {
      ...invocation,
      wire: { N: "99" },
    })
    expect(yield* driver.drive(env.ticket("run", id)).pipe(Effect.flip)).toMatchObject({
      _tag: "WorkflowWireError",
      wire: 99,
    })
    expect(env.rows("Invocation")[0]?.wire?.N).toBe("99")
    expect(env.rows("RunResult")).toHaveLength(0)
  }).pipe(Effect.provide(live, { local: true }))
})
