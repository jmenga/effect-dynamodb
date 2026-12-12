import { Effect, Schema } from "effect"
import { PersistedQueue } from "effect/persistence"
import { Workflow } from "effect/workflow"
import { expect } from "vitest"
import { type Hint, WorkflowDriver } from "../../src/index.js"

export const protectedCount = 33

const queue = () => PersistedQueue.make({ name: "protected-history", schema: Schema.String })

export const History = Workflow.make("History", {
  payload: { id: Schema.String },
  idempotencyKey: ({ id }) => id,
})

export const historyHandler = () =>
  History.toLayer(() =>
    Effect.gen(function* () {
      const q = yield* queue()
      for (let i = 0; i < protectedCount; i++) {
        yield* q.offer("protected", { id: `protected-${i}` }).pipe(Effect.orDie)
      }
    }),
  )

export const populateHistory = <E>(
  hint: (id: string) => Effect.Effect<Hint, E>,
  tick: Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const id = yield* History.execute({ id: "source" }, { discard: true })
    expect(yield* driver.drive(yield* hint(id))).toBe("advanced")
    const q = yield* queue()
    for (let i = 0; i < protectedCount; i++) {
      yield* tick
      expect(yield* q.take((value) => Effect.succeed(value))).toBe("protected")
    }
    yield* q.offer("tail", { id: "tail" })
    yield* tick
    expect(yield* q.take((value) => Effect.succeed(value))).toBe("tail")
  })
