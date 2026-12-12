import type { AttributeValue } from "@aws-sdk/client-dynamodb"
import { Effect, Exit, Layer, Schema } from "effect"
import { Activity, DurableDeferred, Workflow } from "effect/workflow"
import { expect } from "vitest"
import { type Hint, WorkflowDriver } from "../../src/index.js"
import { route } from "./Memory.js"

export const replayRoutes = { ReplayHydration: route, HydratedChild: route }
export const replayEvidence = ["activity", "deferred", "child"] as const

const parent = Workflow.make("ReplayHydration", {
  payload: { id: Schema.String },
  success: Schema.String,
  idempotencyKey: ({ id }) => id,
})
const child = Workflow.make("HydratedChild", {
  payload: { id: Schema.String },
  success: Schema.String,
  idempotencyKey: ({ id }) => id,
})
const callback = DurableDeferred.make("replay", { success: Schema.String })
const large = "value".repeat(500)

type Fixture<RunError, RowsError, ExpireError> = {
  readonly run: (workflow: string, id: string) => Effect.Effect<Hint, RunError>
  readonly rows: (
    name: string,
  ) => Effect.Effect<readonly Record<string, AttributeValue>[], RowsError>
  readonly expire: (id: string) => Effect.Effect<void, ExpireError>
  readonly breakReader: (broken: boolean) => void
}

export function replayHydration<E, RunError, RowsError, ExpireError>(
  evidence: (typeof replayEvidence)[number],
  backend: Layer.Layer<WorkflowDriver | import("effect/workflow").WorkflowEngine.WorkflowEngine, E>,
  fixture: Fixture<RunError, RowsError, ExpireError>,
) {
  let activityCalls = 0
  const live = Layer.merge(
    parent.toLayer(({ id }) =>
      Effect.gen(function* () {
        if (evidence === "child") return yield* child.execute({ id })
        const cached =
          evidence === "activity"
            ? yield* Activity.make({
                name: "large",
                success: Schema.String,
                execute: Effect.sync(() => {
                  activityCalls++
                  return large
                }),
              })
            : undefined
        const signal = yield* DurableDeferred.await(callback)
        return cached ?? signal
      }),
    ),
    child.toLayer(() => Effect.succeed(large)),
  ).pipe(Layer.provideMerge(backend))
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const input = { id: evidence }
    if (evidence === "child") {
      const id = yield* child.execute(input, { discard: true })
      expect(yield* driver.drive(yield* fixture.run(child._tag, id))).toBe("advanced")
    }
    const id = yield* parent.execute(input, { discard: true })
    if (evidence !== "child") {
      expect(yield* driver.drive(yield* fixture.run(parent._tag, id))).toBe("advanced")
      yield* DurableDeferred.done(callback, {
        token: DurableDeferred.tokenFromExecutionId(callback, {
          workflow: parent,
          executionId: id,
        }),
        exit: Exit.succeed(evidence === "deferred" ? large : "ready"),
      })
    }
    fixture.breakReader(true)
    const failed = yield* driver.drive(yield* fixture.run(parent._tag, id)).pipe(Effect.result)
    expect(failed).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "WorkflowStorageError",
        operation: { activity: "Activity", deferred: "ReadDeferred", child: "ReadResult" }[
          evidence
        ],
        cause: { _tag: "StorageDefect" },
      },
    })
    expect(JSON.stringify(failed)).not.toContain("private blob diagnostic")
    const rows = yield* fixture.rows("RunResult")
    expect(rows.some((row) => row.executionId?.S === id)).toBe(false)
    fixture.breakReader(false)
    yield* fixture.expire(id)
    expect(yield* driver.drive(yield* fixture.run(parent._tag, id))).toBe("advanced")
    expect(yield* parent.poll(id)).toMatchObject({
      _tag: "Some",
      value: { _tag: "Complete", exit: { _tag: "Success", value: large } },
    })
    expect(activityCalls).toBe(evidence === "activity" ? 1 : 0)
  }).pipe(Effect.provide(live, { local: true }))
}
