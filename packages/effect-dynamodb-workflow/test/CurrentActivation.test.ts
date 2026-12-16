import { it } from "@effect/vitest"
import { Clock, Deferred, Effect, Fiber, Layer, Option, Schema } from "effect"
import { Activity, DurableDeferred, DurableQueue, Workflow } from "effect/workflow"
import { describe, expect } from "vitest"
import { ActivationHook, DynamoWorkflow, WorkflowDriver } from "../src/index.js"
import { frozenAt } from "./helpers/ControlledClock.js"
import { config, entity, memory, route } from "./helpers/Memory.js"

const Job = Workflow.make("Identity", {
  payload: { id: Schema.String },
  idempotencyKey: ({ id }) => id,
})
const Child = Workflow.make("Child", {
  payload: { id: Schema.String },
  idempotencyKey: ({ id }) => id,
})
const options = {
  ...config,
  routes: { Identity: { current: "blue", supported: ["blue"] }, Child: route },
}
const gate = DurableDeferred.make("wait")
const jobs = DurableQueue.make({
  name: "jobs",
  payload: { id: Schema.String },
  success: Schema.Void,
  error: Schema.Never,
  idempotencyKey: ({ id }) => id,
})
type Identity = DynamoWorkflow.CurrentActivation
const identity = Effect.gen(function* () {
  return Option.getOrThrow(yield* DynamoWorkflow.currentActivation)
})

function hooked() {
  const env = memory(options)
  const calls: ActivationHook.Activation[] = []
  const outside: string[] = []
  const observe = (name: string) =>
    Effect.gen(function* () {
      if (
        Option.isNone(yield* DynamoWorkflow.currentActivation) &&
        Option.isNone(yield* Effect.serviceOption(env.store.table.Tag))
      )
        outside.push(name)
    })
  const hook = ActivationHook.layer((a) =>
    Effect.gen(function* () {
      calls.push(a)
      yield* observe(a.reason)
      return ActivationHook.Continue()
    }),
  )
  const backend = () =>
    env.store
      .layer({ ...options, activation: {} })
      .pipe(Layer.provide(Layer.merge(hook, env.layer)))
  return { ...env, backend, calls, outside, observe }
}

describe("currentActivation", () => {
  it.effect(
    "follows the body into activities, children, interruption, finalizers and compensation",
    () => {
      const env = memory(options)
      const seen = new Map<string, Identity>()
      const record = (name: string) =>
        Effect.gen(function* () {
          seen.set(name, yield* identity)
        })
      const headers: Identity[] = []
      const live = Job.toLayer((_, id) =>
        Effect.gen(function* () {
          const h = env.run(id)
          headers.push({
            workflowName: Job._tag,
            executionId: id,
            revision: h.handlerRevision!.S!,
            owner: h.owner!.S!,
            epoch: Number(h.epoch!.N),
          })
          yield* record("body")
          yield* Activity.make({ name: "observe", execute: record("activity") })
          yield* Fiber.join(yield* Effect.forkChild(record("child")))
          yield* Fiber.join(yield* Effect.forkDetach(record("detached")))
          yield* Effect.scoped(Effect.addFinalizer(() => record("scope")))
          const ready = yield* Deferred.make<void>()
          const child = yield* Effect.forkChild(
            Deferred.succeed(ready, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => record("interrupt")),
            ),
          )
          yield* Deferred.await(ready)
          yield* Fiber.interrupt(child)
          yield* Workflow.addFinalizer(() => record("finalizer"))
          yield* Workflow.withCompensation(Effect.void, () => record("compensation"))
          yield* DurableDeferred.await(gate)
        }),
      ).pipe(Layer.provideMerge(env.backend))
      return Effect.gen(function* () {
        const driver = yield* WorkflowDriver
        const id = yield* Job.execute({ id: "inherit" }, { discard: true })
        yield* driver.drive(env.ticket("run", id))
        expect(env.run(id).state?.S).toBe("parked")
        yield* Job.interrupt(id)
        yield* driver.drive(env.ticket("run", id))
        expect(headers.map((h) => h.epoch)).toEqual([1, 2])
        for (const name of [
          "body",
          "child",
          "detached",
          "scope",
          "interrupt",
          "finalizer",
          "compensation",
        ]) {
          expect(seen.get(name), name).toEqual(headers[1])
        }
        expect(seen.get("activity")).toEqual(headers[0])
      }).pipe(Effect.provide(live, { local: true }))
    },
  )

  it.live("uses the hook attempt that committed after a lost claim", () => {
    const env = hooked()
    let body: Identity | undefined
    const live = Job.toLayer(() =>
      Effect.gen(function* () {
        body = yield* identity
      }),
    ).pipe(Layer.provideMerge(env.backend()))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Job.execute({ id: "race" }, { discard: true })
      env.faults.beforeWrite = (rows) =>
        Effect.sync(() => {
          if (rows.some((row) => entity(row) === "Wf1Execution" && row.state?.S === "running")) {
            env.faults.beforeWrite = undefined
            const h = env.run(id)
            h.revision = { N: String(Number(h.revision!.N) + 1) }
          }
        })
      expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
      expect(env.calls).toHaveLength(2)
      const { workflowName, executionId, revision, owner, epoch } = env.calls[1]!
      expect(owner).not.toBe(env.calls[0]!.owner)
      expect(body).toEqual({ workflowName, executionId, revision, owner, epoch })
    }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
  })

  it.effect("gives a cleanup claim its own identity and keeps hooks and consumers outside", () => {
    const env = hooked()
    const seen: Identity[] = []
    const live = Layer.merge(
      Job.toLayer(({ id }) =>
        Effect.gen(function* () {
          seen.push(yield* identity)
          yield* DurableQueue.process(jobs, { id })
          yield* DurableDeferred.await(gate)
        }),
      ),
      DynamoWorkflow.queueConsumer(jobs, () => env.observe("consumer")),
    ).pipe(Layer.provideMerge(env.backend()))
    return Effect.gen(function* () {
      yield* env.observe("outside")
      const driver = yield* WorkflowDriver
      const id = yield* Job.execute({ id: "queue" }, { discard: true })
      yield* driver.drive(env.ticket("run", id))
      yield* driver.drive(env.ticket("queue"))
      yield* driver.drive(env.ticket("run", id))
      yield* Job.interrupt(id)
      yield* driver.drive(env.ticket("run", id))
      expect(env.outside).toEqual(["outside", "run", "consumer", "wake", "cleanup"])
      expect(seen.map((a) => a.epoch)).toEqual([1, 2, 3])
      expect(seen[2]!.owner).toBe(env.calls[2]!.owner)
    }).pipe(Effect.provide(live, { local: true }))
  })

  it.effect("drops the parent for the child's hook and restores it after driving the child", () => {
    const env = hooked()
    const seen: Identity[] = []
    const live = Layer.merge(
      Child.toLayer(() =>
        Effect.gen(function* () {
          seen.push(yield* identity)
        }),
      ),
      Job.toLayer(({ id }) =>
        Effect.gen(function* () {
          seen.push(yield* identity)
          const child = yield* Child.execute({ id }, { discard: true })
          const driver = yield* WorkflowDriver
          yield* driver.drive(env.ticket("run", child)).pipe(Effect.orDie)
          seen.push(yield* identity)
        }),
      ),
    ).pipe(Layer.provideMerge(env.backend()))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Job.execute({ id: "parent" }, { discard: true })
      yield* driver.drive(env.ticket("run", id))
      expect(env.outside).toEqual(["run", "run"])
      expect(seen.map((a) => a.workflowName)).toEqual(["Identity", "Child", "Identity"])
      expect(seen[1]!.owner).toBe(env.calls[1]!.owner)
      expect(seen[2]).toEqual(seen[0])
    }).pipe(Effect.provide(live, { local: true }))
  })

  it.effect("a predecessor still running after takeover reads its original owner and epoch", () => {
    const env = hooked()
    const first = Deferred.makeUnsafe<void>()
    const second = Deferred.makeUnsafe<void>()
    const release = Deferred.makeUnsafe<void>()
    const seen: Identity[] = []
    const live = () =>
      Job.toLayer(() =>
        Effect.gen(function* () {
          seen.push(yield* identity)
          if (seen.length === 1) {
            yield* Deferred.succeed(first, undefined)
            yield* Deferred.await(second)
            seen.push(yield* identity)
          } else {
            yield* Deferred.succeed(second, undefined)
            yield* Deferred.await(release)
          }
        }),
      ).pipe(Layer.provideMerge(env.backend()))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Job.execute({ id: "takeover" }, { discard: true })
      const old = yield* Effect.forkScoped(driver.drive(env.ticket("run", id)))
      yield* Deferred.await(first)
      // Only the successor's clock advances. The predecessor is still in the body.
      const clock = yield* Clock.Clock
      const next = yield* Effect.gen(function* () {
        return yield* (yield* WorkflowDriver).drive(env.ticket("run", id))
      }).pipe(
        Effect.provide(live(), { local: true }),
        Effect.provideService(Clock.Clock, frozenAt(clock, config.leaseMs)),
        Effect.forkScoped,
      )
      expect(yield* Fiber.join(old)).toBe("stale")
      expect(env.outside).toEqual(["run", "takeover"])
      expect(seen.map((a) => a.epoch)).toEqual([1, 2, 1])
      expect(seen[1]!.owner).toBe(env.run(id).owner!.S)
      expect(seen[0]!.owner).not.toBe(seen[1]!.owner)
      expect(seen[2]).toEqual(seen[0])
      yield* Deferred.succeed(release, undefined)
      expect(yield* Fiber.join(next)).toBe("advanced")
    }).pipe(Effect.scoped, Effect.provide(live(), { local: true }))
  })

  it.effect(
    "returns a fresh value whose mutation cannot change the next read or journal write",
    () => {
      const env = memory(options)
      let after: Identity | undefined
      const live = Job.toLayer(() =>
        Effect.gen(function* () {
          const first = yield* identity
          Object.assign(first, {
            epoch: 99,
            owner: "other",
            executionId: "different",
            revision: "other",
            workflowName: "other",
          })
          after = yield* identity
          yield* Activity.make({ name: "record", execute: Effect.void })
        }),
      ).pipe(Layer.provideMerge(env.backend))
      return Effect.gen(function* () {
        const id = yield* Job.execute({ id: "mutate" }, { discard: true })
        yield* (yield* WorkflowDriver).drive(env.ticket("run", id))
        expect(after).toEqual({
          workflowName: "Identity",
          executionId: id,
          revision: "blue",
          epoch: 1,
          owner: expect.any(String),
        })
        expect(after!.owner).not.toBe("other")
        expect(env.rows("ActivityExit").map((row) => row.executionId?.S)).toEqual([id])
        expect(env.run(id).state?.S).toBe("terminal")
      }).pipe(Effect.provide(live, { local: true }))
    },
  )
})
