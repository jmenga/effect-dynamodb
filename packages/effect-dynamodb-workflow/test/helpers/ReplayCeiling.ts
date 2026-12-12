import type { TransactGetItemsCommandInput } from "@aws-sdk/client-dynamodb"
import { Effect, Metric, Schema } from "effect"
import { Activity, DurableDeferred, Workflow } from "effect/workflow"
import { expect } from "vitest"

export const Replay = Workflow.make("ReplayCeiling", {
  payload: { id: Schema.String },
  success: Schema.String,
  idempotencyKey: ({ id }) => id,
})

const gate = DurableDeferred.make("replay-gate")

export const replayHandler = () =>
  Replay.toLayer(({ id }) =>
    Effect.gen(function* () {
      for (const name of ["first", "second"]) {
        yield* Activity.make({ name, execute: Effect.void })
      }
      yield* DurableDeferred.await(gate)
      return yield* Activity.make({
        name: "fresh",
        success: Schema.String,
        execute: Effect.succeed(id),
      })
    }),
  )

export const wakeReplay = (executionId: string) =>
  DurableDeferred.succeed(gate, {
    token: DurableDeferred.tokenFromExecutionId(gate, { workflow: Replay, executionId }),
    value: undefined,
  })

export const secondActivityRead = (input: TransactGetItemsCommandInput) =>
  input.TransactItems?.some(({ Get }) => Get?.Key?.sk?.S?.includes("#activityName_second"))

export const expectReplayHandoffs = (count: number) =>
  Effect.gen(function* () {
    expect(yield* Metric.snapshot).toContainEqual(
      expect.objectContaining({
        id: "effect_dynamodb.workflow.events",
        attributes: { operation: "Activate", outcome: "replay-only-handoff" },
        state: expect.objectContaining({ count }),
      }),
    )
  })
