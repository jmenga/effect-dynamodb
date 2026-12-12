import { it } from "@effect/vitest"
import { Deferred, Effect, Exit, Fiber, Layer, Option, Schema } from "effect"
import { PersistedQueue } from "effect/persistence"
import { Activity, DurableDeferred, WorkflowEngine } from "effect/workflow"
import { expect } from "vitest"
import { DynamoWorkflow, WorkflowDriver } from "../src/index.js"
import {
  cancellationReplay,
  cancellationReplayRoutes,
  cleanupRead,
  unavailableCleanup,
} from "./helpers/CancellationReplay.js"
import { describeConnected, fixture, until } from "./helpers/Connected.js"
import { cancelledRead, layout, puts, timings } from "./helpers/ConnectedClient.js"
import { Callback, Job, routes } from "./helpers/WorkerWorkflows.js"

const large = "x".repeat(430_000)

describeConnected("Real DynamoDB item-size refusals", () => {
  it.live("rejects large invocation, deferred, and queue value atomically", () =>
    Effect.gen(function* () {
      const env = yield* fixture(DynamoWorkflow.makeStore(layout), { ...timings, routes })
      const live = Job.toLayer(() => Effect.succeed("unused")).pipe(
        Layer.provideMerge(env.backend()),
      )
      yield* Effect.gen(function* () {
        const payload = { id: "large", value: large, mode: "unused" }
        const id = yield* Job.executionId(payload)
        const start = yield* Job.execute(payload, { discard: true }).pipe(Effect.exit)
        expect(Exit.isFailure(start) && start.cause.reasons[0]).toMatchObject({
          _tag: "Die",
          defect: { _tag: "WorkflowPayloadTooLarge", entity: "Invocation" },
        })
        const callback = yield* DurableDeferred.succeed(Callback, {
          token: DurableDeferred.tokenFromExecutionId(Callback, { workflow: Job, executionId: id }),
          value: large,
        }).pipe(Effect.exit)
        expect(Exit.isFailure(callback) && callback.cause.reasons[0]).toMatchObject({
          _tag: "Die",
          defect: { _tag: "WorkflowPayloadTooLarge", entity: "DeferredExit" },
        })
        const queue = yield* PersistedQueue.make({ name: "size", schema: Schema.String })
        expect(yield* queue.offer(large, { id: "oversize" }).pipe(Effect.flip)).toMatchObject({
          cause: { _tag: "WorkflowPayloadTooLarge", entity: "QueueValue" },
        })
        for (const name of [
          "Execution",
          "Invocation",
          "DeferredExit",
          "QueueValue",
          "QueueItem",
          "QueueOrder",
          "QueueSequence",
          "DueWork",
        ]) {
          expect(yield* env.rows(name)).toHaveLength(0)
        }
        expect(env.faults.refused).toHaveLength(3)
      }).pipe(Effect.provide(live))
    }).pipe(Effect.scoped),
  )

  it.live.each(["activity", "result"] as const)(
    "fences Block after DynamoDB rejects a large %s",
    (mode) =>
      Effect.gen(function* () {
        const env = yield* fixture(DynamoWorkflow.makeStore(layout), { ...timings, routes })
        let size = large
        const result = Effect.sync(() => size)
        const live = Job.toLayer(() =>
          mode === "activity"
            ? Activity.make({ name: "large", success: Schema.String, execute: result })
            : result,
        ).pipe(Layer.provideMerge(env.backend()))
        yield* Effect.gen(function* () {
          const driver = yield* WorkflowDriver
          const id = yield* Job.execute({ id: "owner", mode, value: "small" }, { discard: true })
          const first = yield* env.run(Job._tag, id)
          const entity = mode === "activity" ? "ActivityExit" : "RunResult"
          expect(yield* driver.drive(first).pipe(Effect.flip)).toMatchObject({
            _tag: "WorkflowPayloadTooLarge",
            entity,
          })
          expect(Option.getOrThrow(yield* Job.poll(id))).toMatchObject({
            _tag: "Suspended",
            failed: true,
          })
          expect(yield* env.rows("ActivityExit")).toHaveLength(0)
          const blocked = (yield* env.rows("RunResult"))[0]!
          expect(JSON.stringify(blocked).length).toBeLessThan(8192)
          expect(yield* env.rows("DueWork")).toHaveLength(0)
          expect(env.faults.refused.some((request) => puts(request, entity).length > 0)).toBe(true)
          size = "fits"
          yield* Job.resume(id)
          expect(yield* driver.drive(first)).toBe("stale")
          yield* driver.drive(yield* env.run(Job._tag, id))
          expect(yield* Job.execute({ id: "owner", mode, value: "ignored" })).toBe("fits")
        }).pipe(Effect.provide(live))
      }).pipe(Effect.scoped),
  )

  it.live.each(["resume", "revoke"] as const)("rejects a sampled Block that races %s", (action) =>
    Effect.gen(function* () {
      const env = yield* fixture(DynamoWorkflow.makeStore(layout), { ...timings, routes })
      let size = large
      const live = Job.toLayer(() => Effect.sync(() => size)).pipe(
        Layer.provideMerge(env.backend()),
      )
      const reached = yield* Deferred.make<void>()
      const send = yield* Deferred.make<void>()
      yield* Effect.gen(function* () {
        const driver = yield* WorkflowDriver
        const input = { id: "block", mode: "unused", value: "small" }
        const id = yield* Job.execute(input, { discard: true })
        env.faults.hook = (at, request) =>
          Effect.gen(function* () {
            if (at !== "before" || !puts(request, "Execution").some((row) => row.failedPark?.BOOL))
              return
            env.faults.hook = undefined
            yield* Deferred.succeed(reached, undefined)
            yield* Deferred.await(send)
          })
        const blocking = yield* driver
          .drive(yield* env.run(Job._tag, id))
          .pipe(Effect.result, Effect.forkScoped)
        yield* Deferred.await(reached)
        if (action === "resume") {
          yield* Job.resume(id).pipe(Effect.provide(env.backend()))
        } else {
          yield* WorkflowEngine.WorkflowEngine.use((engine) =>
            engine.interruptUnsafe(Job, id),
          ).pipe(Effect.provide(env.backend()))
        }
        yield* Deferred.succeed(send, undefined)
        yield* Fiber.join(blocking)
        expect(yield* env.rows("RunResult")).toHaveLength(0)
        expect((yield* env.header(id)).state?.S).toBe(action === "resume" ? "ready" : "hardStop")
        size = "repaired"
        yield* driver.drive(yield* env.run(Job._tag, id))
        const final = Option.getOrThrow(yield* Job.poll(id))
        expect(final).toMatchObject({
          _tag: "Complete",
          exit: action === "resume" ? Exit.succeed("repaired") : Exit.interrupt(),
        })
      }).pipe(Effect.provide(live))
    }).pipe(Effect.scoped),
  )
})

describeConnected("Transactional workflow snapshots on DynamoDB", () => {
  it.live("records completed activity work after a transactional read conflict", () =>
    Effect.gen(function* () {
      const env = yield* fixture(DynamoWorkflow.makeStore(layout), { ...timings, routes })
      let calls = 0
      let injected = false
      const live = Job.toLayer(() =>
        Activity.make({
          name: "external",
          success: Schema.String,
          execute: Effect.sync(() => {
            calls++
            return "computed"
          }),
        }),
      ).pipe(Layer.provideMerge(env.backend()))
      yield* Effect.gen(function* () {
        const driver = yield* WorkflowDriver
        const id = yield* Job.execute(
          { id: "conflict", mode: "activity", value: "" },
          { discard: true },
        )
        env.faults.beforeSnapshot = (input) => {
          if (
            calls === 0 ||
            injected ||
            !input.TransactItems?.some(({ Get }) => Get?.Key?.pk?.S?.includes("Wf1ActivityExit"))
          )
            return Effect.void
          injected = true
          return Effect.fail(cancelledRead("TransactionConflict", "None"))
        }
        expect(yield* driver.drive(yield* env.run(Job._tag, id))).toBe("advanced")
        expect(yield* Job.execute({ id: "conflict", mode: "activity", value: "" })).toBe("computed")
        expect(yield* env.rows("ActivityExit")).toHaveLength(1)
        expect(injected).toBe(true)
        expect(calls).toBe(1)
      }).pipe(Effect.provide(live))
    }).pipe(Effect.scoped),
  )
})

describeConnected("Cancellation replay on DynamoDB", () => {
  it.live(
    "replays a previously executed resume and reconstructs compensation after cancellation takeover",
    () =>
      Effect.gen(function* () {
        const env = yield* fixture(DynamoWorkflow.makeStore(layout), {
          ...timings,
          routes: cancellationReplayRoutes,
        })
        yield* cancellationReplay(env.backend(), {
          run: (workflow, id) => env.run(workflow, id),
          state: (id) => env.header(id).pipe(Effect.map((row) => row.state?.S)),
          expire: (id) =>
            Effect.gen(function* () {
              const row = yield* env.header(id)
              expect(row.cancel?.S).toBe("delivering")
              yield* until(
                Effect.sync(() => Date.now()),
                (now) => now > Number(row.leaseUntil?.N) + timings.skewMs,
              )
            }),
          failCleanupRead: () => {
            env.faults.beforeSnapshot = (input) => {
              if (!cleanupRead(input)) return Effect.void
              env.faults.beforeSnapshot = undefined
              return Effect.fail(unavailableCleanup())
            }
          },
        })
      }).pipe(Effect.scoped),
  )
})
