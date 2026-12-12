import { it } from "@effect/vitest"
import { Cause, Deferred, Duration, Effect, Exit, Fiber, Layer, Option } from "effect"
import { DurableClock, DurableDeferred, Workflow, WorkflowEngine } from "effect/workflow"
import { expect } from "vitest"
import { DynamoWorkflow, WorkflowDriver } from "../src/index.js"
import { workId } from "../src/internal/Protocol.js"
import { describeConnected, fixture, until } from "./helpers/Connected.js"
import { layout, lostReply, puts, timings } from "./helpers/ConnectedClient.js"
import { Callback, handler, Job, routes } from "./helpers/WorkerWorkflows.js"

const setup = (retentionMs?: number) =>
  fixture(DynamoWorkflow.makeStore(layout), {
    ...timings,
    routes,
    ...(retentionMs !== undefined && { retentionMs }),
  })
const input = (id: string, mode = "plain", value = id) => ({ id, mode, value })
const token = (id: string) =>
  DurableDeferred.tokenFromExecutionId(Callback, { workflow: Job, executionId: id })
const complete = (id: string, value: string) =>
  DurableDeferred.succeed(Callback, { token: token(id), value })
const terminal = (id: string, value: string) =>
  Job.poll(id).pipe(
    Effect.tap((result) =>
      Effect.sync(() => {
        expect(Option.getOrThrow(result)).toMatchObject({
          _tag: "Complete",
          exit: Exit.succeed(value),
        })
      }),
    ),
  )

describeConnected("Workflow transactions on DynamoDB", () => {
  it.live(
    "reconciles committed Start, Claim, Renew, RecordActivity and Finish replies across clients",
    () =>
      Effect.gen(function* () {
        const env = yield* setup()
        const applied = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const renewed = yield* Deferred.make<void>()
        const dropped: string[] = []
        let leaseWrites = 0
        env.faults.hook = (phase, request) =>
          Effect.gen(function* () {
            if (phase !== "after") return
            const header = puts(request, "Execution")[0]
            let label: string | undefined
            if (puts(request, "Invocation").length) label = "Start"
            if (header?.state?.S === "running" && !puts(request, "DeferredExit").length)
              label = ++leaseWrites === 1 ? "Claim" : "Renew"
            if (puts(request, "ActivityExit").length) label = "RecordActivity"
            if (header?.state?.S === "terminal") label = "Finish"
            if (!label || dropped.includes(label)) return
            dropped.push(label)
            if (label === "Renew") yield* Deferred.succeed(renewed, undefined)
            return yield* lostReply()
          })
        const registration = handler(
          () => Effect.void,
          () => Deferred.succeed(applied, undefined).pipe(Effect.andThen(Deferred.await(release))),
        )
        const live = registration.pipe(Layer.provideMerge(env.backend()))
        const id = yield* Job.execute(input("loss", "apply"), { discard: true }).pipe(
          Effect.provide(live),
        )
        const cold = registration.pipe(Layer.provideMerge(env.backend()))
        yield* Effect.gen(function* () {
          expect(yield* Job.execute(input("loss", "plain", "ignored"), { discard: true })).toBe(id)
          const driver = yield* WorkflowDriver
          const running = yield* driver.drive(yield* env.run(Job._tag, id)).pipe(Effect.forkScoped)
          yield* Deferred.await(applied)
          yield* Deferred.await(renewed)
          expect(yield* Job.poll(id)).toEqual(Option.none())
          yield* Deferred.succeed(release, undefined)
          expect(yield* Fiber.join(running)).toBe("advanced")
          yield* terminal(id, "loss")
        }).pipe(Effect.provide(cold))
        expect(dropped).toEqual(["Start", "Claim", "Renew", "RecordActivity", "Finish"])
        expect(yield* env.rows("Invocation")).toHaveLength(1)
        expect(yield* env.rows("ActivityExit")).toHaveLength(1)
        expect(yield* env.rows("RunResult")).toHaveLength(1)
        expect((yield* env.header(id)).epoch?.N).toBe("1")
        expect((yield* env.rows("DueWork")).map((row) => row.kind?.S).sort()).toEqual(["in", "out"])
      }).pipe(Effect.scoped),
  )

  it.live.each([false, true])("reconciles FireClock with existing-exit fallback=%s", (fallback) =>
    Effect.gen(function* () {
      const env = yield* setup()
      const clock = DurableClock.make({ name: "timer", duration: Duration.millis(150) })
      const live = Job.toLayer(() =>
        DurableClock.sleep({ name: clock.name, duration: clock.duration }).pipe(Effect.as("fired")),
      ).pipe(Layer.provideMerge(env.backend()))
      yield* Effect.gen(function* () {
        const driver = yield* WorkflowDriver
        const id = yield* Job.execute(input("clock"), { discard: true })
        yield* driver.drive(yield* env.run(Job._tag, id))
        const timer = yield* env.ticket(
          workId("clock", { workflowName: Job._tag, executionId: id }, clock.name),
        )
        const row = (yield* env.rows("ClockEntry"))[0]!
        yield* until(
          Effect.sync(() => Date.now()),
          (now) => now >= Number(row.deadline?.N) + timings.skewMs,
        )
        const arrived = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        let lost = 0
        let gated = false
        env.faults.hook = (phase, request) =>
          Effect.gen(function* () {
            if (!puts(request, "ClockEntry").some((row) => row.state?.S === "fired")) return
            if (fallback && !gated && phase === "before") {
              gated = true
              yield* Deferred.succeed(arrived, undefined)
              yield* Deferred.await(release)
            }
            if (phase === "after" && lost++ === 0) return yield* lostReply()
          })
        const firing = yield* driver.drive(timer).pipe(Effect.forkScoped)
        let winner: string | undefined
        if (fallback) {
          yield* Deferred.await(arrived)
          yield* DurableDeferred.done(clock.deferred, {
            token: DurableDeferred.tokenFromExecutionId(clock.deferred, {
              workflow: Job,
              executionId: id,
            }),
            exit: Exit.void,
          }).pipe(Effect.provide(env.backend()))
          winner = (yield* env.rows("DeferredExit"))[0]?.completionId?.S
          yield* Deferred.succeed(release, undefined)
        }
        expect(yield* Fiber.join(firing)).toBe("advanced")
        expect(lost).toBe(1)
        const exits = yield* env.rows("DeferredExit")
        expect(exits).toHaveLength(1)
        if (fallback) {
          expect(exits[0]?.completionId?.S).toBe(winner)
          expect(env.faults.refused.some((request) => puts(request, "ClockEntry").length > 0)).toBe(
            true,
          )
        }
        expect(yield* driver.drive(timer)).toBe("stale")
        yield* driver.drive(yield* env.run(Job._tag, id))
        yield* terminal(id, "fired")
      }).pipe(Effect.provide(live))
    }).pipe(Effect.scoped),
  )

  it.live(
    "adopts early callbacks and preserves the first encoded completion on both sides of Park",
    () =>
      Effect.gen(function* () {
        const env = yield* setup(0)
        const registration = handler(
          () => Effect.void,
          () => Effect.void,
        )
        const live = registration.pipe(Layer.provideMerge(env.backend()))
        yield* Effect.gen(function* () {
          const driver = yield* WorkflowDriver
          const early = yield* Job.executionId(input("early"))
          yield* complete(early, "before-start").pipe(Effect.provide(env.backend()))
          expect((yield* env.rows("DeferredExit"))[0]).not.toHaveProperty("ttl")
          yield* Job.execute(input("early", "wait"), { discard: true })
          yield* driver.drive(yield* env.run(Job._tag, early))
          yield* terminal(early, "before-start")

          for (const phase of ["before", "after"] as const) {
            const id = yield* Job.execute(input(phase, "wait"), { discard: true })
            const arrived = yield* Deferred.make<void>()
            const release = yield* Deferred.make<void>()
            env.faults.hook = (edge, request) =>
              Effect.gen(function* () {
                if (
                  edge !== phase ||
                  !puts(request, "RunResult").some((row) => row.kind?.S === "suspended")
                )
                  return
                env.faults.hook = undefined
                yield* Deferred.succeed(arrived, undefined)
                yield* Deferred.await(release)
              })
            const parked = yield* driver.drive(yield* env.run(Job._tag, id)).pipe(Effect.forkScoped)
            yield* Deferred.await(arrived)
            yield* Effect.all(
              ["alpha", "beta"].map((value) =>
                complete(id, value).pipe(Effect.provide(env.backend())),
              ),
              { concurrency: 2 },
            )
            const exits = yield* env.rows("DeferredExit")
            const found = exits.filter((row) => row.executionId?.S === id)
            expect(found).toHaveLength(1)
            yield* complete(id, "later")
            expect(
              (yield* env.rows("DeferredExit")).filter((row) => row.executionId?.S === id),
            ).toEqual(found)
            yield* Deferred.succeed(release, undefined)
            yield* Fiber.join(parked)
            yield* driver.drive(yield* env.run(Job._tag, id))
            expect(["alpha", "beta"]).toContain(yield* Job.execute(input(phase)))
          }
        }).pipe(Effect.provide(live))
      }).pipe(Effect.scoped),
  )

  it.live("keeps consumed and sibling/finalizer deferreds from interrupting later activity", () =>
    Effect.gen(function* () {
      const env = yield* setup()
      const reached = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const local = DurableDeferred.make("final")
      const sibling = DurableDeferred.make("sibling")
      const live = Job.toLayer((_input, id) =>
        Effect.gen(function* () {
          const first = yield* DurableDeferred.await(Callback)
          const localToken = yield* DurableDeferred.token(local)
          yield* Workflow.addFinalizer(() =>
            DurableDeferred.succeed(local, { token: localToken, value: undefined }),
          )
          const siblingToken = yield* DurableDeferred.token(sibling)
          yield* DurableDeferred.succeed(sibling, { token: siblingToken, value: undefined }).pipe(
            Effect.forkScoped,
            Effect.flatMap((fiber) => Fiber.join(fiber)),
          )
          yield* Deferred.succeed(reached, undefined)
          yield* Deferred.await(release)
          return `${first}:${id}`
        }),
      ).pipe(Layer.provideMerge(env.backend()))
      yield* Effect.gen(function* () {
        const driver = yield* WorkflowDriver
        const id = yield* Job.execute(input("consumed"), { discard: true })
        yield* complete(id, "winner")
        const run = yield* driver.drive(yield* env.run(Job._tag, id)).pipe(Effect.forkScoped)
        yield* Deferred.await(reached)
        yield* complete(id, "duplicate").pipe(Effect.provide(env.backend()))
        yield* Effect.sleep(timings.watchMs * 5)
        expect((yield* env.header(id)).state?.S).toBe("running")
        yield* Deferred.succeed(release, undefined)
        expect(yield* Fiber.join(run)).toBe("advanced")
        yield* terminal(id, `winner:${id}`)
        expect(yield* env.rows("DeferredExit")).toHaveLength(3)
      }).pipe(Effect.provide(live))
    }).pipe(Effect.scoped),
  )

  it.live("resumes a failed suspension explicitly and executes cooperative finalizers", () =>
    Effect.gen(function* () {
      const env = yield* setup()
      const finalized: boolean[] = []
      let fixed = false
      const live = Job.annotate(Workflow.SuspendOnFailure, true)
        .toLayer(({ mode }) =>
          Effect.gen(function* () {
            yield* Workflow.addFinalizer((exit) =>
              Effect.sync(() => {
                finalized.push(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))
              }),
            )
            if (mode === "waiting") return yield* DurableDeferred.await(Callback)
            if (!fixed) return yield* Effect.fail("broken")
            return "fixed"
          }),
        )
        .pipe(Layer.provideMerge(env.backend()))
      yield* Effect.gen(function* () {
        const driver = yield* WorkflowDriver
        const id = yield* Job.execute(input("failed"), { discard: true })
        yield* driver.drive(yield* env.run(Job._tag, id))
        expect(Option.getOrThrow(yield* Job.poll(id))).toMatchObject({
          _tag: "Suspended",
          failed: true,
        })
        yield* complete(id, "ignored")
        expect((yield* env.header(id)).state?.S).toBe("parked")
        fixed = true
        yield* Job.resume(id)
        yield* driver.drive(yield* env.run(Job._tag, id))
        yield* terminal(id, "fixed")

        const waiting = yield* Job.execute(input("cancel", "waiting"), { discard: true })
        yield* driver.drive(yield* env.run(Job._tag, waiting))
        yield* Job.interrupt(waiting)
        yield* driver.drive(yield* env.run(Job._tag, waiting))
        expect(finalized).toEqual([false, true])
        expect((yield* env.header(waiting)).cancelChildren?.BOOL).toBe(true)
      }).pipe(Effect.provide(live))
    }).pipe(Effect.scoped),
  )

  it.live("lets normal Finish win both cooperative cancellation and later revocation", () =>
    Effect.gen(function* () {
      const env = yield* setup()
      const arrived = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const live = Job.toLayer(() =>
        Deferred.succeed(arrived, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.as("finished"),
        ),
      ).pipe(Layer.provideMerge(env.backend()))
      yield* Effect.gen(function* () {
        const driver = yield* WorkflowDriver
        const id = yield* Job.execute(input("finish"), { discard: true })
        const run = yield* driver.drive(yield* env.run(Job._tag, id)).pipe(Effect.forkScoped)
        yield* Deferred.await(arrived)
        yield* Job.interrupt(id).pipe(Effect.provide(env.backend()))
        expect((yield* env.header(id)).cancel?.S).toBe("cooperative")
        yield* Deferred.succeed(release, undefined)
        expect(yield* Fiber.join(run)).toBe("advanced")
        const engine = yield* WorkflowEngine.WorkflowEngine
        yield* engine.interruptUnsafe(Job, id)
        yield* terminal(id, "finished")
        expect((yield* env.header(id)).cancelChildren?.BOOL).toBe(false)
      }).pipe(Effect.provide(live))
    }).pipe(Effect.scoped),
  )
})
