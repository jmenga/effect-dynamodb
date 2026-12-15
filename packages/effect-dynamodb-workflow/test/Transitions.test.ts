import type { TransactWriteItem } from "@aws-sdk/client-dynamodb"
import { it } from "@effect/vitest"
import { Cause, Deferred, Duration, Effect, Exit, Fiber, Layer, Option, Schema } from "effect"
import { TestClock } from "effect/testing"
import { Activity, DurableClock, DurableDeferred, Workflow, WorkflowEngine } from "effect/workflow"
import { expect } from "vitest"
import { WorkflowDriver } from "../src/index.js"
import { config, entity, memory, route } from "./helpers/Memory.js"

const Task = Workflow.make("Task", {
  payload: { id: Schema.String },
  success: Schema.String,
  error: Schema.String,
  idempotencyKey: ({ id }) => id,
})

it.effect("records an activity across a same-epoch renewal using only the source fence", () => {
  const env = memory({ ...config, routes: { Task: route } })
  const arrived = Deferred.makeUnsafe<void>()
  const release = Deferred.makeUnsafe<void>()
  const allowRenewal = Deferred.makeUnsafe<void>()
  const renewed = Deferred.makeUnsafe<void>()
  let dropped = false
  const live = Task.toLayer(() =>
    Activity.make({ name: "once", success: Schema.String, execute: Effect.succeed("once") }),
  ).pipe(Layer.provideMerge(env.backend))
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    env.faults.beforeWrite = (items) => {
      if (items.some((item) => entity(item) === "Wf1ActivityExit"))
        return Deferred.succeed(arrived, undefined).pipe(Effect.andThen(Deferred.await(release)))
      if (items.some((row) => entity(row) === "Wf1Execution" && row.leaseUntil?.N === "1100"))
        return Deferred.await(allowRenewal)
      return Effect.void
    }
    const id = yield* Task.execute({ id: "fenced" }, { discard: true })
    const drive = yield* driver.drive(env.ticket("run", id)).pipe(Effect.forkScoped)
    yield* Deferred.await(arrived)
    const recovery = env.ticket("run", id)
    const revision = Number(env.run(id).revision?.N)
    env.faults.afterWrite = (items) => {
      const hit = items.some(
        (row) => entity(row) === "Wf1Execution" && row.leaseUntil?.N === "1100",
      )
      if (hit) {
        // The harness drops this reply. Record it before waking the test, so
        // the assertion doesn't depend on when the waiting fiber resumes.
        dropped = true
        Deferred.doneUnsafe(renewed, Exit.void)
      }
      return hit
    }
    // Wait for the heartbeat timer to be armed at virtual time zero.
    yield* TestClock.testClockWith((clock) =>
      Effect.gen(function* () {
        while (!clock.stateUnsafe().sleeps.some(([due]) => due === config.renewMs)) {
          yield* Effect.sleep(1)
        }
      }).pipe(Effect.timeout(2000), TestClock.withLive),
    )
    yield* TestClock.adjust(config.renewMs)
    // Advancing the clock wakes the heartbeat. Its storage work can suspend.
    yield* Deferred.succeed(allowRenewal, undefined)
    yield* Deferred.await(renewed).pipe(Effect.timeout(2000), TestClock.withLive)
    expect(dropped).toBe(true)
    expect(env.ticket("run", id).generation).not.toBe(recovery.generation)
    expect(Number(env.run(id).revision?.N)).toBe(revision + 1)
    expect(env.run(id).epoch?.N).toBe("1")
    yield* Deferred.succeed(release, undefined)
    expect(yield* Fiber.join(drive)).toBe("advanced")
    const transactions: TransactWriteItem[][] = env.table.requests
      .filter(({ command }) => command === "TransactWriteItems")
      .map(({ input }) => input.TransactItems)
    const record = transactions.find((items) =>
      items.some(({ Put }) => entity(Put?.Item) === "Wf1ActivityExit"),
    )
    expect(record).toHaveLength(2)
    const source = record?.find(({ ConditionCheck }) => ConditionCheck)?.ConditionCheck
    expect(Object.values(source?.ExpressionAttributeNames ?? {}).sort()).toEqual([
      "epoch",
      "leaseUntil",
      "owner",
      "state",
    ])
    expect(source?.ConditionExpression).toContain(" > ")
    const renew = transactions.find((items) =>
      items.some(
        ({ Put }) => entity(Put?.Item) === "Wf1Execution" && Put?.Item?.leaseUntil?.N === "1100",
      ),
    )
    const replacement = renew?.find(({ Put }) => entity(Put?.Item) === "Wf1Execution")?.Put
    expect(Object.values(replacement?.ExpressionAttributeNames ?? {})).toEqual(
      expect.arrayContaining(["revision", "owner", "epoch", "leaseUntil", "state"]),
    )
    const hint = renew?.find(({ Put }) => entity(Put?.Item) === "Wf1DueWork")?.Put
    expect(Object.values(hint?.ExpressionAttributeNames ?? {})).toEqual(
      expect.arrayContaining(["generation", "kind"]),
    )
    expect(hint?.Item).not.toHaveProperty("payload")
    expect(hint?.Item).not.toHaveProperty("exit")
    expect(env.rows("ActivityExit")).toHaveLength(1)
  }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
})

it.effect(
  "a hard revocation that beats Finish leaves exactly the handler-free terminal outcome",
  () => {
    const env = memory({ ...config, routes: { Task: route } })
    const arrived = Deferred.makeUnsafe<void>()
    const release = Deferred.makeUnsafe<void>()
    const live = Task.toLayer(() => Effect.succeed("normal")).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const engine = yield* WorkflowEngine.WorkflowEngine
      const id = yield* Task.execute({ id: "hard-finish-race" }, { discard: true })
      env.faults.beforeWrite = (items) => {
        if (!items.some((item) => entity(item) === "Wf1RunResult" && item.kind?.S === "complete"))
          return Effect.void
        env.faults.beforeWrite = undefined
        return Deferred.succeed(arrived, undefined).pipe(Effect.andThen(Deferred.await(release)))
      }
      const racing = yield* driver.drive(env.ticket("run", id)).pipe(Effect.forkScoped)
      yield* Deferred.await(arrived)
      expect(yield* Task.poll(id)).toEqual(Option.none())
      yield* engine.interruptUnsafe(Task, id)
      const settlement = env.ticket("settle", id)
      yield* engine.interruptUnsafe(Task, id)
      expect(env.ticket("settle", id)).toEqual(settlement)
      expect(yield* driver.drive(settlement)).toBe("advanced")
      yield* Deferred.succeed(release, undefined)
      yield* TestClock.adjust(100)
      expect(yield* Fiber.join(racing)).toBe("stale")
      expect(env.run(id).terminalKind?.S).toBe("interruptedHard")
      expect(env.run(id).epoch?.N).toBe("2")
      expect(env.rows("RunResult")).toHaveLength(1)
      expect(
        env
          .rows("DueWork")
          .map((item) => item.kind?.S)
          .sort(),
      ).toEqual(["in", "out"])
    }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
  },
)

it.effect("normal Finish wins a cooperative interrupt before cleanup is entered", () => {
  const env = memory({ ...config, routes: { Task: route } })
  const reached = Deferred.makeUnsafe<void>()
  const release = Deferred.makeUnsafe<void>()
  let finalizers = 0
  const live = Task.toLayer(() =>
    Effect.gen(function* () {
      yield* Workflow.addFinalizer((exit) =>
        Effect.sync(() => {
          expect(Exit.isSuccess(exit)).toBe(true)
          finalizers++
        }),
      )
      yield* Deferred.succeed(reached, undefined)
      yield* Deferred.await(release)
      return "finish"
    }),
  ).pipe(Layer.provideMerge(env.backend))
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const id = yield* Task.execute({ id: "cooperative" }, { discard: true })
    const drive = yield* driver.drive(env.ticket("run", id)).pipe(Effect.forkScoped)
    yield* Deferred.await(reached)
    yield* Task.interrupt(id)
    expect(env.run(id).cancel?.S).toBe("cooperative")
    yield* Deferred.succeed(release, undefined)
    expect(yield* Fiber.join(drive)).toBe("advanced")
    expect(yield* Task.execute({ id: "cooperative" })).toBe("finish")
    expect(finalizers).toBe(1)
    expect(env.run(id).cancelChildren?.BOOL).toBe(false)
  }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
})

it.effect(
  "FireClock reconciles the duplicate-exit fallback without waking or rewriting twice",
  () => {
    const env = memory({ ...config, skewMs: 2, routes: { Task: route } })
    const clock = DurableClock.make({ name: "fractional", duration: Duration.nanos(1_500_001n) })
    const live = Task.toLayer(() =>
      DurableClock.sleep({ name: clock.name, duration: clock.duration }).pipe(Effect.as("timer")),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Task.execute({ id: "clock-fallback" }, { discard: true })
      yield* driver.drive(env.ticket("run", id))
      expect(env.rows("ClockEntry")[0]?.deadline?.N).toBe("2")
      const timer = env.ticket("clock", id)
      yield* TestClock.adjust(3)
      expect(yield* driver.drive(timer)).toBe("early")
      yield* TestClock.adjust(1)
      const planned = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      env.faults.beforeWrite = (items) => {
        if (!items.some((item) => entity(item) === "Wf1ClockEntry" && item.state?.S === "fired"))
          return Effect.void
        env.faults.beforeWrite = undefined
        return Deferred.succeed(planned, undefined).pipe(Effect.andThen(Deferred.await(release)))
      }
      const firing = yield* driver.drive(timer).pipe(Effect.forkScoped)
      yield* Deferred.await(planned)
      const token = DurableDeferred.tokenFromExecutionId(clock.deferred, {
        workflow: Task,
        executionId: id,
      })
      yield* DurableDeferred.done(clock.deferred, { token, exit: Exit.void })
      const saved = env.rows("DeferredExit")[0]?.completionId?.S
      const wake = env.ticket("run", id)
      env.faults.afterWrite = (items) =>
        items.some((item) => entity(item) === "Wf1ClockEntry" && item.state?.S === "fired")
      yield* Deferred.succeed(release, undefined)
      yield* TestClock.adjust(100)
      expect(yield* Fiber.join(firing)).toBe("advanced")
      expect(env.rows("DeferredExit")[0]?.completionId?.S).toBe(saved)
      expect(env.ticket("run", id)).toEqual(wake)
      expect(yield* driver.drive(timer)).toBe("stale")
      yield* driver.drive(wake)
      expect(yield* Task.execute({ id: "clock-fallback" })).toBe("timer")
    }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
  },
)

it.effect(
  "retains a failed suspension across automatic completion and lets explicit resume replay it",
  () => {
    const env = memory({ ...config, routes: { Task: route } })
    let replay = false
    const Callback = DurableDeferred.make("failed-signal")
    const live = Task.annotate(Workflow.SuspendOnFailure, true)
      .toLayer(() =>
        Effect.suspend(() => (replay ? Effect.succeed("replayed") : Effect.fail("domain"))),
      )
      .pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Task.execute({ id: "failed" }, { discard: true })
      yield* driver.drive(env.ticket("run", id))
      const before = env.run(id).revision?.N
      const suspended = Option.getOrThrow(yield* Task.poll(id))
      expect(
        suspended._tag === "Suspended" &&
          suspended.failed &&
          suspended.cause &&
          Cause.hasDies(suspended.cause),
      ).toBe(true)
      yield* DurableDeferred.done(Callback, {
        token: DurableDeferred.tokenFromExecutionId(Callback, { workflow: Task, executionId: id }),
        exit: Exit.void,
      })
      expect(env.run(id).revision?.N).toBe(before)
      expect(env.rows("DueWork")).toHaveLength(0)
      replay = true
      yield* Task.resume(id)
      yield* driver.drive(env.ticket("run", id))
      expect(yield* Task.execute({ id: "failed" })).toBe("replayed")
    }).pipe(Effect.provide(live, { local: true }))
  },
)

it.effect(
  "owner header writes carry the journal marker, releases their ending, and claims the counts",
  () => {
    const env = memory({ ...config, routes: { Task: route } })
    const started = Deferred.makeUnsafe<void>()
    const gate = DurableDeferred.make("marker-gate")
    let activation = 0
    const live = Task.toLayer(() =>
      Effect.gen(function* () {
        const current = activation++
        yield* Activity.make({ name: "a", execute: Effect.void })
        if (current === 0) {
          yield* Deferred.succeed(started, undefined)
          return yield* Effect.never
        }
        yield* DurableDeferred.await(gate)
        return "done"
      }),
    ).pipe(Layer.provideMerge(env.backend))
    const attributes = [
      "lastOwner",
      "lastEnd",
      "journal",
      "claimJournal",
      "stallDeaths",
      "stallYields",
    ] as const
    const executionPuts = (id: string) =>
      env.table.requests
        .filter(({ command }) => command === "TransactWriteItems")
        .flatMap(({ input }) =>
          (input.TransactItems as TransactWriteItem[]).flatMap(({ Put }) =>
            Put?.Item && entity(Put.Item) === "Wf1Execution" && Put.Item.executionId?.S === id
              ? [Put.Item]
              : [],
          ),
        )
    const sent = (id: string) =>
      executionPuts(id).map((item) => ({
        state: item.state?.S,
        ...Object.fromEntries(
          attributes.flatMap((name) => {
            const value = item[name]
            return value === undefined ? [] : [[name, value.S ?? Number(value.N)]]
          }),
        ),
      }))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Task.execute({ id: "marker" }, { discard: true })
      const first = yield* driver.drive(env.ticket("run", id)).pipe(Effect.forkScoped)
      yield* Deferred.await(started)
      yield* TestClock.adjust(config.activationSliceMs - config.handoffReserveMs)
      expect(yield* Fiber.join(first)).toBe("yielded")
      expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
      yield* DurableDeferred.succeed(gate, {
        token: DurableDeferred.tokenFromExecutionId(gate, { workflow: Task, executionId: id }),
        value: undefined,
      })
      expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
      const writes = sent(id)
      // Renewals repeat one shape; keep one of each run.
      const distinct = writes.filter(
        (write, index) =>
          index === 0 || JSON.stringify(write) !== JSON.stringify(writes[index - 1]),
      )
      // Each activation's owner, in claim order.
      const owners = [
        ...new Set(
          executionPuts(id).flatMap((item) =>
            item.state?.S === "running" ? [item.owner!.S!] : [],
          ),
        ),
      ]
      const counts = { stallDeaths: 0, stallYields: 0 }
      expect(distinct).toEqual([
        // Admission writes none of the six.
        { state: "ready" },
        // Claim 1: the counts start, nothing before it.
        { state: "running", claimJournal: 0, ...counts },
        // Renewals restate the claim's marker and add the activity they saw commit.
        { state: "running", journal: 1, claimJournal: 0, ...counts },
        // The deadline handoff names its owner and ending.
        {
          state: "ready",
          lastOwner: owners[0],
          lastEnd: "timedYield",
          journal: 1,
          claimJournal: 0,
          ...counts,
        },
        // Claim 2 clears the ending; progress since claim 1 keeps the counts at 0.
        { state: "running", journal: 1, claimJournal: 1, ...counts },
        {
          state: "parked",
          lastOwner: owners[1],
          lastEnd: "suspended",
          journal: 1,
          claimJournal: 1,
          ...counts,
        },
        // The callback's wake is not an owner write: it carries all six forward.
        {
          state: "ready",
          lastOwner: owners[1],
          lastEnd: "suspended",
          journal: 1,
          claimJournal: 1,
          ...counts,
        },
        { state: "running", journal: 1, claimJournal: 1, ...counts },
        { state: "terminal", journal: 1, claimJournal: 1, ...counts },
      ])
      expect(owners).toHaveLength(3)
      expect(writes.length).toBeGreaterThan(distinct.length)
    }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
  },
)
