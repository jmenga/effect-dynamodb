import type { TransactGetItemsCommandInput } from "@aws-sdk/client-dynamodb"
import { Cause, Effect, Exit, Layer, Option, Schema } from "effect"
import { Activity, DurableDeferred, Workflow, type WorkflowEngine } from "effect/workflow"
import { DynamoError } from "effect-dynamodb"
import { expect } from "vitest"
import { type Hint, WorkflowDriver } from "../../src/index.js"

const Target = Workflow.make("ResumeTarget", {
  payload: { id: Schema.String },
  idempotencyKey: ({ id }) => id,
})
const Parent = Workflow.make("ResumeParent", {
  payload: { id: Schema.String, target: Schema.String },
  idempotencyKey: ({ id }) => id,
})
const waiting = DurableDeferred.make("waiting")
export const cancellationReplayRoutes = {
  ResumeTarget: { current: "1", supported: ["1"] },
  ResumeParent: { current: "1", supported: ["1"] },
}

export const cleanupRead = (input: TransactGetItemsCommandInput) =>
  input.TransactItems?.some(({ Get }) => Get?.Key?.sk?.S?.includes("release-resource"))

export function cancellationReplay<E, R, E2, R2, E3, R3>(
  backend: Layer.Layer<WorkflowDriver | WorkflowEngine.WorkflowEngine, E, R>,
  env: {
    readonly run: (workflow: string, id: string) => Effect.Effect<Hint, E2, R2>
    readonly state: (id: string) => Effect.Effect<string | undefined, E2, R2>
    readonly expire: (id: string) => Effect.Effect<void, E3, R3>
    readonly failCleanupRead: () => void
  },
) {
  let acquisitions = 0
  let releases = 0
  const live = Layer.merge(
    Target.toLayer(() => DurableDeferred.await(waiting)),
    Parent.toLayer(({ target }) =>
      Effect.gen(function* () {
        yield* Target.resume(target)
        yield* Activity.make({
          name: "acquire-resource",
          execute: Effect.sync(() => {
            acquisitions++
          }),
        })
        yield* Workflow.addFinalizer(() =>
          Activity.make({
            name: "release-resource",
            execute: Effect.sync(() => {
              releases++
            }),
          }),
        )
        yield* DurableDeferred.await(waiting)
      }),
    ),
  ).pipe(Layer.provideMerge(backend))

  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const drive = (workflow: string, id: string) =>
      env.run(workflow, id).pipe(Effect.flatMap((hint) => driver.drive(hint)))
    const target = yield* Target.execute({ id: "target" }, { discard: true })
    expect(yield* drive(Target._tag, target)).toBe("advanced")
    expect(yield* env.state(target)).toBe("parked")
    const parent = yield* Parent.execute({ id: "parent", target }, { discard: true })
    expect(yield* drive(Parent._tag, parent)).toBe("advanced")
    expect(yield* env.state(parent)).toBe("parked")
    expect(yield* env.state(target)).toBe("ready")

    yield* Parent.interrupt(parent)
    env.failCleanupRead()
    expect(yield* drive(Parent._tag, parent).pipe(Effect.result)).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "WorkflowStorageError", operation: "Activity" },
    })
    expect(yield* env.state(parent)).toBe("running")
    expect(acquisitions).toBe(1)
    expect(releases).toBe(0)

    expect(yield* drive(Target._tag, target)).toBe("advanced")
    expect(yield* env.state(target)).toBe("parked")
    yield* env.expire(parent)
    expect(yield* drive(Parent._tag, parent)).toBe("advanced")
    expect(yield* env.state(target)).toBe("parked")
    expect(acquisitions).toBe(1)
    expect(releases).toBe(1)
    const result = Option.getOrThrow(yield* Parent.poll(parent))
    expect(
      result._tag === "Complete" &&
        Exit.isFailure(result.exit) &&
        Cause.hasInterruptsOnly(result.exit.cause),
    ).toBe(true)
  }).pipe(Effect.provide(live, { local: true }))
}

export const unavailableCleanup = () =>
  new DynamoError({ operation: "TransactGetItems", cause: "cleanup read unavailable" })
