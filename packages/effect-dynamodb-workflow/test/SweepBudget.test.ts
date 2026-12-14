import { it } from "@effect/vitest"
import { Deferred, Effect, Fiber, Layer, Schema } from "effect"
import { TestClock } from "effect/testing"
import { Activity, DurableDeferred, Workflow } from "effect/workflow"
import { expect } from "vitest"
import { shardOf } from "../../schema/src/internal/Shards.js"
import { WorkflowDriver } from "../src/index.js"
import { sliceOf, workId } from "../src/internal/Protocol.js"
import { config, memory, route } from "./helpers/Memory.js"

it("populates and balances physical shards across logical slices", () => {
  const size = 65_536
  const ids = Array.from({ length: size }, (_, i) =>
    workId("run", { workflowName: "Task", executionId: `execution-${i}` }),
  )
  for (const [shards, slices] of [
    [2, 2],
    [4, 4],
    [4, 8],
    [8, 4],
    [16, 16],
  ] as const) {
    const counts = Array<number>(shards * slices).fill(0)
    for (const id of ids) {
      const index = shardOf([id], shards) * slices + sliceOf(id, slices)
      counts[index] = counts[index]! + 1
    }
    const expected = size / counts.length
    expect(Math.min(...counts), `${shards} shards × ${slices} slices`).toBeGreaterThan(
      expected * 0.7,
    )
    expect(Math.max(...counts)).toBeLessThan(expected * 1.3)
  }
})

const task = (name: string) =>
  Workflow.make(name, {
    payload: { id: Schema.String },
    success: Schema.String,
    idempotencyKey: ({ id }) => id,
  })

function countsOf(requests: ReturnType<ReturnType<typeof memory>["table"]["take"]>) {
  const counts: Record<string, number> = {}
  for (const { command } of requests) counts[command] = (counts[command] ?? 0) + 1
  return counts
}

it.effect("bounds admission, claim, activity and signal requests by operation", () =>
  Effect.gen(function* () {
    const job = task("Budget")
    const done = DurableDeferred.make("done", { success: Schema.String })
    const claimed = yield* Deferred.make<void>()
    const startActivity = yield* Deferred.make<void>()
    const recorded = yield* Deferred.make<void>()
    const finish = yield* Deferred.make<void>()
    const env = memory({ ...config, routes: { Budget: route } })
    const live = job
      .toLayer(({ id }) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(claimed, undefined)
          yield* Deferred.await(startActivity)
          yield* Activity.make({ name: "work", execute: Effect.void })
          yield* Deferred.succeed(recorded, undefined)
          yield* Deferred.await(finish)
          return yield* DurableDeferred.await(done).pipe(Effect.as(id))
        }),
      )
      .pipe(Layer.provideMerge(env.backend))
    yield* Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      env.table.take()
      const id = yield* job.execute({ id: "budget" }, { discard: true })
      const admission = countsOf(env.table.take())
      const activation = yield* driver.drive(env.ticket("run", id)).pipe(Effect.forkScoped)
      yield* Deferred.await(claimed)
      const claim = countsOf(env.table.take())
      yield* Deferred.succeed(startActivity, undefined)
      yield* Deferred.await(recorded)
      const activity = countsOf(env.table.take())
      yield* Deferred.succeed(finish, undefined)
      expect(yield* Fiber.join(activation)).toBe("advanced")
      env.table.take()
      yield* job.resume(id)
      const resume = countsOf(env.table.take())
      expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
      env.table.take()
      yield* DurableDeferred.succeed(done, {
        token: DurableDeferred.tokenFromExecutionId(done, { workflow: job, executionId: id }),
        value: "complete",
      })
      const complete = countsOf(env.table.take())
      yield* job.interrupt(id)
      const interrupt = countsOf(env.table.take())
      expect({ admission, claim, activity, resume, complete, interrupt }).toEqual({
        admission: { TransactGetItems: 1, TransactWriteItems: 1 },
        claim: { TransactGetItems: 4, GetItem: 1, TransactWriteItems: 1 },
        activity: { TransactGetItems: 4, TransactWriteItems: 1 },
        resume: { TransactGetItems: 1, GetItem: 1, TransactWriteItems: 1 },
        complete: { TransactGetItems: 1, GetItem: 1, TransactWriteItems: 1 },
        interrupt: { TransactGetItems: 1, GetItem: 1, TransactWriteItems: 1 },
      })
    }).pipe(Effect.provide(live, { local: true }))
  }).pipe(Effect.scoped),
)

it.effect("bounds default empty, sparse and saturated sweep requests by operation", () =>
  Effect.gen(function* () {
    const measurements = yield* Effect.forEach(
      ["empty", "sparse", "saturated"] as const,
      (load) => {
        const first = task("First")
        const second = task("Second")
        const env = memory({ ...config, routes: { First: route, Second: route } }, {})
        const live = Layer.merge(
          first.toLayer(({ id }) => Effect.succeed(id)),
          second.toLayer(({ id }) => Effect.succeed(id)),
        ).pipe(Layer.provideMerge(env.backend))
        return Effect.gen(function* () {
          const driver = yield* WorkflowDriver
          // Warm every cursor, then rotate to the start of the eight run slots.
          for (let pass = 0; pass < 7; pass++) {
            expect((yield* driver.sweep()).examined).toBe(0)
          }
          if (load === "sparse") yield* first.execute({ id: "only" }, { discard: true })
          if (load === "saturated") {
            for (const workflow of [first, second]) {
              const perSlice = [0, 0, 0, 0]
              for (let i = 0; perSlice.some((count) => count < 10); i++) {
                const payload = { id: `backlog-${i}` }
                const executionId = yield* workflow.executionId(payload)
                const slice = sliceOf(
                  workId("run", { workflowName: workflow._tag, executionId }),
                  4,
                )
                if (perSlice[slice]! >= 10) continue
                yield* TestClock.adjust(1)
                yield* workflow.execute(payload, { discard: true })
                perSlice[slice] = perSlice[slice]! + 1
              }
            }
          }
          env.table.take()
          const stats = yield* driver.sweep()
          const requests = env.table.take()
          const counts: Record<string, number> = {}
          for (const { command, input } of requests) {
            counts[command] = (counts[command] ?? 0) + 1
            if (command === "GetItem") expect(input.ConsistentRead).toBe(true)
            if (command === "Query") expect(input.IndexName).toBe("workflowDue")
          }
          expect(stats).toMatchObject({
            pages: load === "saturated" ? 4 : 8,
            advanced: { empty: 0, sparse: 1, saturated: 32 }[load],
            errors: 0,
          })
          return [load, counts] as const
        }).pipe(Effect.provide(live, { local: true }))
      },
    )
    expect(Object.fromEntries(measurements)).toEqual({
      empty: { TransactGetItems: 12, TransactWriteItems: 4, GetItem: 4, Query: 32 },
      sparse: { TransactGetItems: 19, TransactWriteItems: 6, GetItem: 6, Query: 32 },
      saturated: { TransactGetItems: 230, TransactWriteItems: 102, GetItem: 98, Query: 19 },
    })
  }),
)
