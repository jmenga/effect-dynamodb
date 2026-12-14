import { it } from "@effect/vitest"
import {
  Cause,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Schedule,
  Schema,
  SchemaGetter,
} from "effect"
import { PersistedQueue } from "effect/persistence"
import { TestClock } from "effect/testing"
import { Activity, DurableClock, DurableDeferred, Workflow, WorkflowEngine } from "effect/workflow"
import { DynamoError } from "effect-dynamodb"
import { expect } from "vitest"
import { WorkflowDriver } from "../src/index.js"
import {
  cancellationReplay,
  cancellationReplayRoutes,
  cleanupRead,
  unavailableCleanup,
} from "./helpers/CancellationReplay.js"
import { config, entity, memory, route } from "./helpers/Memory.js"
import {
  expectReplayHandoffs,
  Replay,
  replayHandler,
  secondActivityRead,
  wakeReplay,
} from "./helpers/ReplayCeiling.js"

const Task = Workflow.make("Task", {
  payload: { id: Schema.String },
  success: Schema.String,
  error: Schema.String,
  idempotencyKey: ({ id }) => id,
})
const done = DurableDeferred.make("done", { success: Schema.String })
const complete = (id: string, value: string) =>
  DurableDeferred.done(done, {
    token: DurableDeferred.tokenFromExecutionId(done, { workflow: Task, executionId: id }),
    exit: Exit.succeed(value),
  })

it.effect(
  "reports repeated timed handoffs that replay cached activities without reaching fresh work",
  () => {
    const env = memory({ ...config, routes: { ReplayCeiling: route } })
    const live = replayHandler().pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Replay.execute({ id: "prefix" }, { discard: true })
      expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
      expect(env.run(id).state?.S).toBe("parked")
      yield* wakeReplay(id)
      for (let step = 0; step < 2; step++) {
        const replaying = yield* Deferred.make<void>()
        env.faults.beforeSnapshot = (input) =>
          secondActivityRead(input)
            ? Deferred.succeed(replaying, undefined).pipe(Effect.andThen(Effect.never))
            : Effect.void
        const activation = yield* driver.drive(env.ticket("run", id)).pipe(Effect.forkScoped)
        yield* Deferred.await(replaying)
        yield* TestClock.adjust(config.activationSliceMs - config.handoffReserveMs)
        expect(yield* Fiber.join(activation)).toBe("yielded")
        expect(env.rows("ActivityExit")).toHaveLength(2)
      }
      yield* expectReplayHandoffs(2)
      env.faults.beforeSnapshot = undefined
      expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
      expect(env.rows("ActivityExit")).toHaveLength(3)
      expect(env.run(id).state?.S).toBe("terminal")
    }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
  },
)

it.effect(
  "preempts a live body miss and replays the callback while abandoning unrecorded work",
  () => {
    const env = memory({ ...config, routes: { Task: route } })
    const started = Deferred.makeUnsafe<void>()
    let calls = 0
    let released = 0
    let abandonedCompensations = 0
    const work = Activity.make({
      name: "long",
      execute: Effect.gen(function* () {
        calls++
        if (calls === 1) {
          yield* Workflow.provideScope(
            Effect.acquireRelease(Effect.void, () =>
              Effect.sync(() => {
                released++
              }),
            ),
          )
          yield* Deferred.succeed(started, undefined)
          yield* Effect.never
        }
      }),
    })
    const live = Task.toLayer(() =>
      Effect.gen(function* () {
        yield* Workflow.addFinalizer((exit) =>
          Effect.sync(() => {
            if (Exit.isFailure(exit)) abandonedCompensations++
          }),
        )
        const [value] = yield* Effect.all([DurableDeferred.await(done), work], { concurrency: 2 })
        return value
      }),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Task.execute({ id: "live" }, { discard: true })
      const start = yield* driver.drive(env.ticket("run", id)).pipe(Effect.forkScoped)
      yield* Deferred.await(started)
      yield* TestClock.adjust(config.watchMs)
      env.faults.afterWrite = (items) => items.some((item) => entity(item) === "Wf1DeferredExit")
      yield* complete(id, "callback")
      yield* TestClock.adjust(config.watchMs * 2)
      expect(yield* Fiber.join(start)).toBe("advanced")
      expect(env.run(id).state?.S).toBe("ready")
      expect(env.rows("ActivityExit")).toHaveLength(0)
      expect(released).toBe(1)
      expect(abandonedCompensations).toBe(0)
      yield* driver.drive(env.ticket("run", id))
      expect(yield* Task.execute({ id: "live" })).toBe("callback")
      expect(calls).toBe(2)
    }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
  },
)

it.effect("keeps activity-only waits out of body preemption and wakes them after Park", () => {
  const env = memory({ ...config, routes: { Task: route } })
  const started = Deferred.makeUnsafe<void>()
  const release = Deferred.makeUnsafe<void>()
  let siblings = 0
  const first = Activity.make({
    name: "wait",
    success: Schema.String,
    execute: DurableDeferred.await(done),
  })
  const sibling = Activity.make({
    name: "sibling",
    execute: Deferred.succeed(started, undefined).pipe(
      Effect.andThen(Deferred.await(release)),
      Effect.tap(() =>
        Effect.sync(() => {
          siblings++
        }),
      ),
    ),
  })
  const live = Task.toLayer(() =>
    Effect.all([first, sibling], { concurrency: 2 }).pipe(Effect.map(([value]) => value)),
  ).pipe(Layer.provideMerge(env.backend))
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const id = yield* Task.execute({ id: "activity-wait" }, { discard: true })
    const fiber = yield* driver.drive(env.ticket("run", id)).pipe(Effect.forkScoped)
    yield* Deferred.await(started)
    yield* TestClock.adjust(config.watchMs)
    yield* complete(id, "activity")
    yield* TestClock.adjust(config.watchMs * 2)
    expect(fiber.pollUnsafe()).toBeUndefined()
    expect(env.run(id).pending?.S).toBe("automatic")
    yield* Deferred.succeed(release, undefined)
    yield* Fiber.join(fiber)
    expect(env.run(id).state?.S).toBe("ready")
    yield* driver.drive(env.ticket("run", id))
    expect(yield* Task.execute({ id: "activity-wait" })).toBe("activity")
    expect(siblings).toBe(1)
    expect(env.rows("ActivityExit")).toHaveLength(2)
  }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
})

it.effect("coalesces activity waiters and a canceled branch leaves a live waiter running", () => {
  const env = memory({ ...config, routes: { Task: route } })
  const started = Deferred.makeUnsafe<void>()
  const release = Deferred.makeUnsafe<void>()
  let calls = 0
  const shared = Activity.make({
    name: "shared",
    success: Schema.String,
    execute: Effect.gen(function* () {
      calls++
      yield* Deferred.succeed(started, undefined)
      yield* Deferred.await(release)
      return "shared"
    }),
  })
  const live = Task.toLayer(() =>
    Effect.gen(function* () {
      const one = yield* Effect.forkChild(shared)
      const two = yield* Effect.forkChild(shared)
      yield* Deferred.await(started)
      yield* Effect.yieldNow
      yield* Fiber.interrupt(one)
      yield* Deferred.succeed(release, undefined)
      return yield* Fiber.join(two)
    }),
  ).pipe(Layer.provideMerge(env.backend))
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const id = yield* Task.execute({ id: "share" }, { discard: true })
    expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
    expect(calls).toBe(1)
    expect(env.rows("ActivityExit")).toHaveLength(1)
    expect(yield* Task.execute({ id: "share" })).toBe("shared")
  }).pipe(Effect.provide(live, { local: true }))
})

it.effect(
  "cooperative cleanup replays cached work, fences finalizer activities and settles the real interrupt",
  () => {
    const env = memory({ ...config, routes: { Task: route } })
    let body = 0
    let compensation = 0
    let finished = false
    const live = Task.toLayer(() =>
      Effect.gen(function* () {
        yield* Activity.make({
          name: "prepare",
          execute: Effect.sync(() => {
            body++
          }),
        })
        yield* Workflow.addFinalizer((exit) =>
          Effect.gen(function* () {
            expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
            yield* Activity.make({
              name: "cleanup",
              execute: Effect.sync(() => {
                compensation++
              }),
            })
            finished = true
          }),
        )
        return yield* DurableDeferred.await(done)
      }),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Task.execute({ id: "cancel" }, { discard: true })
      yield* driver.drive(env.ticket("run", id))
      expect(env.run(id).state?.S).toBe("parked")
      expect(finished).toBe(false)
      yield* Task.interrupt(id)
      yield* Task.interrupt(id)
      yield* driver.drive(env.ticket("run", id))
      expect(body).toBe(1)
      expect(compensation).toBe(1)
      expect(finished).toBe(true)
      expect(env.run(id).cancelChildren?.BOOL).toBe(true)
      expect(env.rows("ActivityExit")).toHaveLength(2)
      const result = Option.getOrThrow(yield* Task.poll(id))
      expect(
        result._tag === "Complete" &&
          Exit.isFailure(result.exit) &&
          Cause.hasInterruptsOnly(result.exit.cause),
      ).toBe(true)
    }).pipe(Effect.provide(live, { local: true }))
  },
)

it.effect(
  "renews without overwriting pending state and yields with a fresh recovery generation",
  () => {
    const env = memory({ ...config, skewMs: 10, routes: { Task: route } })
    const started = Deferred.makeUnsafe<void>()
    let runs = 0
    const live = Task.toLayer(() =>
      Effect.gen(function* () {
        if (++runs === 1) {
          yield* Deferred.succeed(started, undefined)
          yield* Effect.never
        }
        return "resumed"
      }),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Task.execute({ id: "renew" }, { discard: true })
      const first = yield* driver.drive(env.ticket("run", id)).pipe(Effect.forkScoped)
      yield* Deferred.await(started)
      const recovery = env.ticket("run", id)
      yield* Task.resume(id)
      let renewedWrite = false
      env.faults.afterWrite = (items) => {
        const hit = items.some((item) => item.state?.S === "running")
        if (hit) renewedWrite = true
        return hit
      }
      // Wait for the heartbeat timer to be armed, advance to it, then wait for
      // the renewal write to commit: its storage work can still be in flight.
      yield* TestClock.testClockWith((clock) =>
        Effect.gen(function* () {
          while (!clock.stateUnsafe().sleeps.some(([due]) => due === config.renewMs)) {
            yield* Effect.sleep(1)
          }
        }).pipe(Effect.timeout(2000), TestClock.withLive),
      )
      yield* TestClock.adjust(config.renewMs)
      yield* Effect.gen(function* () {
        while (!renewedWrite) yield* Effect.sleep(1)
      }).pipe(Effect.timeout(2000), TestClock.withLive)
      expect(env.run(id).pending?.S).toBe("explicit")
      expect(Number(env.run(id).leaseUntil?.N)).toBe(config.leaseMs + config.renewMs)
      expect(yield* driver.drive(recovery)).toBe("stale")
      const renewed = env.ticket("run", id)
      yield* TestClock.adjust(config.activationSliceMs - config.handoffReserveMs - config.renewMs)
      expect(yield* Fiber.join(first)).toBe("yielded")
      expect(env.run(id).state?.S).toBe("ready")
      expect(yield* driver.drive(renewed)).toBe("stale")
      expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
      expect(env.run(id).epoch?.N).toBe("2")
      expect(yield* Task.execute({ id: "renew" })).toBe("resumed")
    }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
  },
)

it.effect(
  "an interrupted driver leaves a recoverable lease and another engine takes it over after skew",
  () => {
    const options = { ...config, skewMs: 10, routes: { Task: route } }
    const env = memory(options)
    const started = Deferred.makeUnsafe<void>()
    const lostWorker = Task.toLayer(() =>
      Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
    ).pipe(Layer.provideMerge(env.backend))
    const successor = Task.toLayer(() => Effect.succeed("successor")).pipe(
      Layer.provideMerge(env.store.layer(options).pipe(Layer.provide(env.layer))),
    )
    return Effect.gen(function* () {
      const [id, recovery] = yield* Effect.gen(function* () {
        const driver = yield* WorkflowDriver
        const id = yield* Task.execute({ id: "takeover" }, { discard: true })
        const drive = yield* driver.drive(env.ticket("run", id)).pipe(Effect.forkScoped)
        yield* Deferred.await(started)
        yield* Fiber.interrupt(drive)
        return [id, env.ticket("run", id)] as const
      }).pipe(Effect.scoped, Effect.provide(lostWorker, { local: true }))
      yield* TestClock.adjust(config.leaseMs + options.skewMs - 1)
      yield* Effect.gen(function* () {
        const driver = yield* WorkflowDriver
        expect(yield* driver.drive(recovery)).toBe("early")
        yield* TestClock.adjust(1)
        expect(yield* driver.drive(recovery)).toBe("advanced")
        expect(env.run(id).epoch?.N).toBe("2")
        expect(yield* Task.execute({ id: "takeover" })).toBe("successor")
      }).pipe(Effect.provide(successor, { local: true }))
    })
  },
)

it.effect("unsafe interruption abandons active code before handler-free settlement", () => {
  const env = memory({ ...config, routes: { Task: route } })
  const started = Deferred.makeUnsafe<void>()
  let compensated = false
  const live = Task.toLayer(() =>
    Effect.gen(function* () {
      yield* Workflow.addFinalizer(() =>
        Effect.sync(() => {
          compensated = true
        }),
      )
      yield* Deferred.succeed(started, undefined)
      return yield* Effect.never
    }),
  ).pipe(Layer.provideMerge(env.backend))
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const engine = yield* WorkflowEngine.WorkflowEngine
    const id = yield* Task.execute({ id: "hard" }, { discard: true })
    const drive = yield* driver.drive(env.ticket("run", id)).pipe(Effect.forkScoped)
    yield* Deferred.await(started)
    yield* engine.interruptUnsafe(Task, id)
    expect(yield* Fiber.join(drive)).toBe("stale")
    yield* Task.resume(id)
    yield* complete(id, "ignored")
    expect(env.run(id).state?.S).toBe("hardStop")
    expect(env.rows("DeferredExit")).toHaveLength(0)
    expect(yield* driver.drive(env.ticket("settle", id))).toBe("advanced")
    expect(env.run(id).state?.S).toBe("terminal")
    expect(compensated).toBe(false)
  }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
})

it.effect(
  "a cached callback followed by a live activity never preempts, and the waiting caller wakes on Finish",
  () => {
    const env = memory({ ...config, routes: { Task: route } })
    const started = Deferred.makeUnsafe<void>()
    const released = Deferred.makeUnsafe<void>()
    let calls = 0
    const live = Task.toLayer(() =>
      Effect.gen(function* () {
        const value = yield* DurableDeferred.await(done)
        yield* Activity.make({
          name: "after-cache",
          execute: Effect.gen(function* () {
            calls++
            yield* Deferred.succeed(started, undefined)
            yield* Deferred.await(released)
          }),
        })
        return value
      }),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Task.executionId({ id: "cached" })
      yield* complete(id, "cached")
      yield* Task.execute({ id: "cached" }, { discard: true })
      const waiting = yield* Task.execute({ id: "cached" }).pipe(Effect.forkScoped)
      const running = yield* driver.drive(env.ticket("run", id)).pipe(Effect.forkScoped)
      yield* Deferred.await(started)
      yield* complete(id, "duplicate")
      yield* TestClock.adjust(config.watchMs * 2)
      expect(running.pollUnsafe()).toBeUndefined()
      expect(waiting.pollUnsafe()).toBeUndefined()
      expect(env.run(id).pending?.S).toBe("none")
      yield* Deferred.succeed(released, undefined)
      expect(yield* Fiber.join(running)).toBe("advanced")
      expect(yield* Fiber.join(waiting)).toBe("cached")
      expect(calls).toBe(1)
    }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
  },
)

it.effect("a canceled last waiter closes the old producer before the same key runs again", () => {
  const env = memory({ ...config, routes: { Task: route } })
  const started = Deferred.makeUnsafe<void>()
  const replacementWaiting = Deferred.makeUnsafe<void>()
  const release = Deferred.makeUnsafe<void>()
  let calls = 0
  let retired = false
  const activity = Activity.make({
    name: "retry-after-branch",
    success: Schema.String,
    execute: Effect.gen(function* () {
      calls++
      if (calls === 1) {
        yield* Workflow.provideScope(
          Effect.acquireRelease(Effect.void, () =>
            Effect.sync(() => {
              retired = true
            }),
          ),
        )
        yield* Deferred.succeed(started, undefined)
        yield* Effect.uninterruptible(Deferred.await(release))
      } else {
        expect(retired).toBe(true)
      }
      return "producer"
    }),
  })
  const live = Task.toLayer(() =>
    Effect.gen(function* () {
      const first = yield* activity.pipe(Effect.forkChild)
      yield* Deferred.await(started)
      yield* Fiber.interrupt(first)
      return yield* Deferred.succeed(replacementWaiting, undefined).pipe(Effect.andThen(activity))
    }),
  ).pipe(Layer.provideMerge(env.backend))
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const id = yield* Task.execute({ id: "last-waiter" }, { discard: true })
    const run = yield* driver.drive(env.ticket("run", id)).pipe(Effect.forkScoped)
    yield* Deferred.await(replacementWaiting)
    yield* Effect.yieldNow
    expect(calls).toBe(1)
    yield* Deferred.succeed(release, undefined)
    expect(yield* Fiber.join(run)).toBe("advanced")
    expect(calls).toBe(2)
    expect(env.rows("ActivityExit")).toHaveLength(1)
  }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
})

it.effect("a real durable race releases the losing deferred before later sibling work", () => {
  const env = memory({ ...config, routes: { Task: route } })
  const winner = Deferred.makeUnsafe<string>()
  const racing = Deferred.makeUnsafe<void>()
  const working = Deferred.makeUnsafe<void>()
  const release = Deferred.makeUnsafe<void>()
  const live = Task.toLayer(() =>
    Effect.gen(function* () {
      const value = yield* DurableDeferred.raceAll({
        name: "winner",
        success: Schema.String,
        error: Schema.Never,
        effects: [
          DurableDeferred.await(done),
          Deferred.succeed(racing, undefined).pipe(Effect.andThen(Deferred.await(winner))),
        ],
      })
      yield* Activity.make({
        name: "after-race",
        execute: Deferred.succeed(working, undefined).pipe(Effect.andThen(Deferred.await(release))),
      })
      return value
    }),
  ).pipe(Layer.provideMerge(env.backend))
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const id = yield* Task.execute({ id: "race" }, { discard: true })
    const run = yield* driver.drive(env.ticket("run", id)).pipe(Effect.forkScoped)
    yield* Deferred.await(racing)
    yield* TestClock.adjust(1)
    yield* Deferred.succeed(winner, "winner")
    yield* Deferred.await(working)
    yield* complete(id, "late loser")
    yield* TestClock.adjust(config.watchMs * 2)
    expect(run.pollUnsafe()).toBeUndefined()
    yield* Deferred.succeed(release, undefined)
    expect(yield* Fiber.join(run)).toBe("advanced")
    expect(yield* Task.execute({ id: "race" })).toBe("winner")
    expect(env.rows("DeferredExit")).toHaveLength(2)
  }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
})

it.effect(
  "uses the live activity interrupt policy and persists the nested durable clock only once",
  () => {
    const env = memory({ ...config, routes: { Task: route } })
    let attempts = 0
    const live = Task.toLayer(() =>
      Activity.make({
        name: "nested",
        success: Schema.String,
        interruptRetryPolicy: Schedule.recurs(1),
        execute: Effect.gen(function* () {
          if (++attempts === 1) return yield* Effect.failCause(Cause.interrupt())
          yield* DurableClock.sleep({ name: "nested-clock", duration: 5 })
          return "nested result"
        }),
      }),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Task.execute({ id: "nested" }, { discard: true })
      yield* driver.drive(env.ticket("run", id))
      expect(attempts).toBe(2)
      expect(env.rows("ActivityExit")).toHaveLength(0)
      expect(env.rows("ClockEntry")).toHaveLength(1)
      yield* TestClock.adjust(5)
      yield* driver.drive(env.ticket("clock", id))
      yield* driver.drive(env.ticket("run", id))
      expect(attempts).toBe(3)
      expect(yield* Task.execute({ id: "nested" })).toBe("nested result")
      expect(env.rows("ClockEntry")).toHaveLength(1)
      expect(env.rows("ActivityExit")).toHaveLength(1)
    }).pipe(Effect.provide(live, { local: true }))
  },
)

it.effect(
  "retires an old monitor without interrupting a successor after the old read returns",
  () => {
    const env = memory({ ...config, routes: { Task: route } })
    const started = Deferred.makeUnsafe<void>()
    const oldRead = Deferred.makeUnsafe<void>()
    const releaseRead = Deferred.makeUnsafe<void>()
    const successorStarted = Deferred.makeUnsafe<void>()
    const releaseSuccessor = Deferred.makeUnsafe<void>()
    const long = Activity.make({
      name: "old-monitor-long",
      execute: Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
    })
    const old = Task.toLayer(() =>
      Effect.all([DurableDeferred.await(done), long], { concurrency: 2 }).pipe(
        Effect.map(([value]) => value),
      ),
    ).pipe(Layer.provideMerge(env.backend))
    const successor = Task.toLayer(() =>
      Effect.gen(function* () {
        const value = yield* DurableDeferred.await(done)
        yield* Deferred.succeed(successorStarted, undefined)
        yield* Deferred.await(releaseSuccessor)
        return value
      }),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const [id, recovery] = yield* Effect.gen(function* () {
        const driver = yield* WorkflowDriver
        const id = yield* Task.execute({ id: "stale-monitor" }, { discard: true })
        const drive = yield* driver.drive(env.ticket("run", id)).pipe(Effect.forkScoped)
        yield* Deferred.await(started)
        yield* TestClock.adjust(config.watchMs)
        env.faults.afterSnapshot = (input) => {
          if (
            input.TransactItems?.length !== 1 ||
            !input.TransactItems[0]?.Get?.Key?.sk?.S?.includes("done")
          )
            return Effect.void
          env.faults.afterSnapshot = undefined
          return Effect.uninterruptible(
            Deferred.succeed(oldRead, undefined).pipe(Effect.andThen(Deferred.await(releaseRead))),
          )
        }
        yield* complete(id, "transfer")
        yield* Deferred.await(oldRead)
        yield* Fiber.interrupt(drive)
        return [id, env.ticket("run", id)] as const
      }).pipe(Effect.scoped, Effect.provide(old, { local: true }))
      yield* TestClock.adjust(config.leaseMs - config.watchMs)
      yield* Effect.gen(function* () {
        const driver = yield* WorkflowDriver
        const drive = yield* driver.drive(recovery).pipe(Effect.forkScoped)
        yield* Deferred.await(successorStarted)
        yield* Deferred.succeed(releaseRead, undefined)
        yield* TestClock.adjust(config.watchMs)
        expect(env.run(id)).toMatchObject({ epoch: { N: "2" }, state: { S: "running" } })
        expect(drive.pollUnsafe()).toBeUndefined()
        yield* Deferred.succeed(releaseSuccessor, undefined)
        expect(yield* Fiber.join(drive)).toBe("advanced")
        expect(yield* Task.execute({ id: "stale-monitor" })).toBe("transfer")
      }).pipe(Effect.scoped, Effect.provide(successor, { local: true }))
    }).pipe(Effect.ensuring(Deferred.succeed(releaseRead, undefined)))
  },
)

for (const outcome of ["success", "failure"] as const) {
  it.effect(
    `runs a fresh finalizer activity after ordinary ${outcome} wins cooperative cancellation`,
    () => {
      const env = memory({ ...config, routes: { Task: route } })
      const observed: Exit.Exit<unknown, unknown>[] = []
      const live = Task.toLayer(() =>
        Effect.gen(function* () {
          yield* Workflow.addFinalizer((exit) =>
            Activity.make({
              name: "terminal-cleanup",
              execute: Effect.sync(() => {
                observed.push(exit)
              }),
            }),
          )
          if (outcome === "failure") return yield* Effect.fail("ordinary failure")
          return "ordinary success"
        }),
      ).pipe(Layer.provideMerge(env.backend))
      return Effect.gen(function* () {
        const id = yield* Task.execute({ id: outcome }, { discard: true })
        yield* Task.interrupt(id)
        const driver = yield* WorkflowDriver
        expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
        expect(env.run(id).state?.S).toBe("terminal")
        expect(env.run(id).cancelChildren?.BOOL).toBe(false)
        expect(env.rows("ActivityExit")).toHaveLength(1)
        expect(observed).toHaveLength(1)
        const result = Option.getOrThrow(yield* Task.poll(id))
        expect(result._tag).toBe("Complete")
        if (result._tag === "Complete") {
          for (const exit of [observed[0]!, result.exit]) {
            if (outcome === "failure") {
              expect(Exit.isFailure(exit) && Cause.findErrorOption(exit.cause)).toEqual(
                Option.some("ordinary failure"),
              )
            } else {
              expect(Exit.isSuccess(exit) && exit.value).toBe("ordinary success")
            }
          }
        }
      }).pipe(Effect.provide(live, { local: true }))
    },
  )
}

for (const action of ["linked", "existing-unlinked", "detached", "offer", "callback"] as const) {
  it.effect(`keeps delivered cancellation replay-only before a fresh ${action}`, () => {
    const env = memory({ ...config, routes: { Task: route } })
    const cleaned: boolean[] = []
    const live = Task.toLayer(({ id }) =>
      Effect.gen(function* () {
        if (id !== "parent") return "child"
        yield* Workflow.addFinalizer((exit) =>
          Activity.make({
            name: "cancel-cleanup",
            execute: Effect.sync(() => {
              cleaned.push(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))
            }),
          }),
        )
        yield* DurableDeferred.await(done)
        if (action === "offer") {
          const queue = yield* PersistedQueue.make({ name: "fresh", schema: Schema.String })
          yield* queue.offer("work", { id: "fresh" }).pipe(Effect.orDie)
        } else if (action === "callback") {
          yield* complete("other-execution", "new")
        } else {
          yield* Task.execute({ id: "child" }, { discard: true, detached: action === "detached" })
        }
        return "too late"
      }),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Task.execute({ id: "parent" }, { discard: true })
      expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
      expect(env.run(id).state?.S).toBe("parked")
      yield* Task.interrupt(id)
      env.faults.beforeWrite = (items) =>
        items.some((row) => entity(row) === "Wf1ActivityExit")
          ? Effect.fail(new DynamoError({ operation: "TransactWriteItems", cause: "offline" }))
          : Effect.void
      expect(yield* driver.drive(env.ticket("run", id)).pipe(Effect.result)).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "WorkflowStorageError", operation: "RecordActivity" },
      })
      expect(env.run(id).cancel?.S).toBe("delivering")
      env.faults.beforeWrite = undefined
      const child =
        action === "existing-unlinked"
          ? yield* Task.execute({ id: "child" }, { discard: true })
          : undefined
      yield* complete(id, "late approval")
      yield* TestClock.adjust(config.leaseMs)
      expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
      expect(env.run(id).state?.S).toBe("terminal")
      expect(env.run(id).cancelChildren?.BOOL).toBe(true)
      expect(cleaned).toEqual([true, true])
      expect(env.rows("Execution")).toHaveLength(child ? 2 : 1)
      if (child) expect(env.run(child).cancel?.S).toBe("none")
      expect(env.rows("ChildOf")).toHaveLength(0)
      expect(env.rows("QueueItem")).toHaveLength(0)
      expect(env.rows("DeferredExit")).toHaveLength(1)
      expect(env.rows("ActivityExit")).toHaveLength(1)
    }).pipe(Effect.provide(live, { local: true }))
  })
}

it.effect("settles an externally completed interrupt-only deferred without handing off", () => {
  const env = memory({ ...config, routes: { Task: route } })
  const live = Task.toLayer(() => DurableDeferred.await(done)).pipe(Layer.provideMerge(env.backend))
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const id = yield* Task.execute({ id: "interrupted-deferred" }, { discard: true })
    yield* driver.drive(env.ticket("run", id))
    yield* DurableDeferred.done(done, {
      token: DurableDeferred.tokenFromExecutionId(done, { workflow: Task, executionId: id }),
      exit: Exit.interrupt(),
    })
    expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
    expect(env.run(id).state?.S).toBe("terminal")
    const result = Option.getOrThrow(yield* Task.poll(id))
    expect(
      result._tag === "Complete" && Exit.isFailure(result.exit) && Cause.hasDies(result.exit.cause),
    ).toBe(true)
  }).pipe(Effect.provide(live, { local: true }))
})

it.effect(
  "rejects a body offer sent after cancellation was delivered during transaction planning",
  () => {
    const env = memory({ ...config, watchMs: config.renewMs, routes: { Task: route } })
    const planned = Deferred.makeUnsafe<void>()
    const release = Deferred.makeUnsafe<void>()
    env.faults.beforeTransaction = (request) => {
      if (!request.TransactItems?.some(({ Put }) => entity(Put?.Item) === "Wf1QueueItem"))
        return Effect.void
      env.faults.beforeTransaction = undefined
      return Deferred.succeed(planned, undefined).pipe(Effect.andThen(Deferred.await(release)))
    }
    const live = Task.toLayer((_, id) =>
      Effect.gen(function* () {
        const queue = yield* PersistedQueue.make({ name: "racing-offer", schema: Schema.String })
        const offer = yield* queue.offer("work", { id: "one" }).pipe(Effect.forkDetach)
        yield* Workflow.addFinalizer(() =>
          Effect.gen(function* () {
            expect(env.run(id).cancel?.S).toBe("delivering")
            yield* Deferred.succeed(release, undefined)
            const exit = yield* Fiber.await(offer)
            expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
          }),
        )
        yield* Deferred.await(planned)
        return yield* DurableDeferred.await(done)
      }),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Task.execute({ id: "racing-offer" }, { discard: true })
      yield* Task.interrupt(id)
      const drive = yield* driver.drive(env.ticket("run", id)).pipe(Effect.forkScoped)
      // The fenced send backs off before rechecking cancellation. Keep the lease clock fixed
      // until that retry is armed, then wake only the retry, before the first watch or renewal.
      const retryAt = yield* TestClock.testClockWith((clock) =>
        Effect.gen(function* () {
          while (true) {
            const retry = clock.stateUnsafe().sleeps.find(([due]) => due < config.renewMs)
            if (retry) return retry[0]
            yield* Effect.sleep(1)
          }
        }).pipe(Effect.timeout(2000), TestClock.withLive),
      )
      yield* TestClock.adjust(retryAt)
      expect(yield* Fiber.join(drive)).toBe("advanced")
      expect(env.run(id).state?.S).toBe("terminal")
      expect(env.run(id).cancelChildren?.BOOL).toBe(true)
      expect(env.rows("QueueItem")).toHaveLength(0)
      expect(env.rows("QueueValue")).toHaveLength(0)
    }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
  },
)

it.effect(
  "replays a previously executed resume and reconstructs compensation after cancellation takeover",
  () => {
    const env = memory({ ...config, routes: cancellationReplayRoutes })
    return cancellationReplay(env.backend, {
      run: (_, id) => Effect.sync(() => env.ticket("run", id)),
      state: (id) => Effect.sync(() => env.run(id).state?.S),
      expire: (id) =>
        Effect.sync(() => {
          expect(env.run(id).cancel?.S).toBe("delivering")
        }).pipe(Effect.andThen(TestClock.adjust(config.leaseMs))),
      failCleanupRead: () => {
        env.faults.beforeSnapshot = (input) => {
          if (!cleanupRead(input)) return Effect.void
          env.faults.beforeSnapshot = undefined
          return Effect.fail(unavailableCleanup())
        }
      },
    })
  },
)

it.effect(
  "refuses detached child admission when the encoding activity loses its last waiter",
  () => {
    const encoding = Deferred.makeUnsafe<void>()
    const release = Deferred.makeUnsafe<void>()
    const encoded = Deferred.makeUnsafe<void>()
    const childPayload = Schema.String.pipe(
      Schema.decodeTo(Schema.String, {
        decode: SchemaGetter.passthrough(),
        encode: SchemaGetter.transformEffect((id: string) =>
          Effect.uninterruptible(
            Deferred.succeed(encoding, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as(id),
            ),
          ),
        ),
      }),
    )
    const Child = Workflow.make("EncodingChild", {
      payload: { id: childPayload },
      idempotencyKey: ({ id }) => id,
    })
    const env = memory({ ...config, routes: { Task: route, EncodingChild: route } })
    const childId = "child"
    const live = Layer.merge(
      Child.toLayer(() => Effect.void),
      Task.toLayer(() =>
        Effect.gen(function* () {
          const activity = Activity.make({
            name: "encoding-child",
            execute: Child.execute({ id: childId }, { discard: true, detached: true }).pipe(
              Effect.ensuring(Deferred.succeed(encoded, undefined)),
              Effect.uninterruptible,
            ),
          })
          const waiter = yield* activity.pipe(Effect.forkChild)
          yield* Deferred.await(encoding)
          yield* Fiber.interrupt(waiter)
          yield* Deferred.succeed(release, undefined)
          yield* Deferred.await(encoded)
          return "parent still active"
        }),
      ),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Task.execute({ id: "cancel-encoding" }, { discard: true })
      expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
      expect(yield* Task.execute({ id: "cancel-encoding" })).toBe("parent still active")
      expect(env.rows("ActivityExit")).toHaveLength(0)
      expect(env.rows("Execution").map((row) => row.workflowName?.S)).toEqual(["Task"])
    }).pipe(Effect.provide(live, { local: true }))
  },
)
