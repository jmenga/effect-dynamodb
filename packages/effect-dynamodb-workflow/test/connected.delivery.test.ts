import { it } from "@effect/vitest"
import { Deferred, Effect, Exit, Fiber, Layer, Option, Schema } from "effect"
import { Activity, DurableClock, DurableDeferred, Workflow, WorkflowEngine } from "effect/workflow"
import { expect } from "vitest"
import { type DriverService, DynamoWorkflow, WorkflowDriver } from "../src/index.js"
import { workId } from "../src/internal/Protocol.js"
import { describeConnected, fixture } from "./helpers/Connected.js"
import { layout, puts, route, timings } from "./helpers/ConnectedClient.js"
import { worker } from "./helpers/Processes.js"

const Child = Workflow.make("Child", {
  payload: { id: Schema.String },
  success: Schema.String,
  idempotencyKey: ({ id }) => id,
})
const Parent = Workflow.make("Parent", {
  payload: { id: Schema.String },
  success: Schema.String,
  idempotencyKey: ({ id }) => id,
})

const fanout = 101
const setup = () =>
  fixture(DynamoWorkflow.makeStore(layout), {
    ...timings,
    activationSliceMs: 60_000,
    handoffReserveMs: 100,
    retentionMs: 0,
    routes: { Child: route, Parent: route },
  })
type Env = Effect.Success<ReturnType<typeof setup>>
const childKey = (executionId: string) => ({ workflowName: Child._tag, executionId })
const parentKey = (executionId: string) => ({ workflowName: Parent._tag, executionId })
const drain = (env: Env, driver: DriverService, id: string) =>
  Effect.gen(function* () {
    for (let page = 0; page < 110; page++) {
      const hint = yield* env.ticket(id).pipe(Effect.option)
      if (Option.isNone(hint)) return page
      expect(yield* driver.drive(hint.value)).toBe("advanced")
    }
    expect.fail(`Ticket did not drain: ${id}`)
  })

describeConnected("Workflow delivery and retention on DynamoDB", () => {
  it.live(
    "wakes 101 parents after a fixed-size Finish and restarts the first and final inbound pages",
    () =>
      Effect.gen(function* () {
        const env = yield* setup()
        const live = Layer.merge(
          Child.toLayer(({ id }) => Effect.succeed(id)),
          Parent.toLayer(() => Child.execute({ id: "shared" })),
        ).pipe(Layer.provideMerge(env.backend()))
        yield* Effect.gen(function* () {
          const driver = yield* WorkflowDriver
          const child = yield* Child.executionId({ id: "shared" })
          const parents = yield* Effect.forEach(
            Array.from({ length: fanout }, (_, index) => index),
            (index) => Parent.execute({ id: `join-${index}` }, { discard: true }),
            { concurrency: 4 },
          )
          yield* Effect.forEach(
            parents,
            (id) => env.run(Parent._tag, id).pipe(Effect.flatMap((hint) => driver.drive(hint))),
            { concurrency: 2, discard: true },
          )
          expect((yield* env.header(child)).pins?.N).toBe(String(fanout))
          expect(yield* env.rows("ParentOf")).toHaveLength(fanout)
          expect(yield* env.rows("ChildOf")).toHaveLength(fanout)
          yield* driver.drive(yield* env.run(Child._tag, child))
          const finish = env.faults.commits.find((request) =>
            puts(request, "RunResult").some(
              (row) => row.executionId?.S === child && row.kind?.S === "complete",
            ),
          )
          expect(finish?.TransactItems).toHaveLength(6)
          expect(
            puts(finish!, "DueWork")
              .map((row) => row.kind?.S)
              .sort(),
          ).toEqual(["forget", "in", "out"])
          expect(Option.getOrThrow(yield* Child.poll(child))).toMatchObject({
            _tag: "Complete",
            exit: Exit.succeed("shared"),
          })
          expect(
            (yield* env.rows("Execution")).filter((row) => row.state?.S === "parked"),
          ).toHaveLength(fanout)
          const inbound = workId("in", childKey(child))
          const first = yield* env.ticket(inbound)
          const crash = yield* worker(env.name, {
            action: "drive",
            hint: first,
            noHandler: true,
            barrier: { at: "before", transition: "delivery" },
          })
          yield* crash.wait("barrier")
          expect(yield* crash.kill).toBe("SIGKILL")
          expect(yield* env.ticket(inbound)).toEqual(first)
          for (let i = 0; i < fanout - 1; i++) {
            yield* driver.drive(yield* env.ticket(inbound))
          }
          expect(yield* driver.drive(first)).toBe("stale")
          expect(
            (yield* env.rows("Execution")).filter((row) => row.state?.S === "parked"),
          ).toHaveLength(1)
          const last = yield* env.ticket(inbound)
          const crashLast = yield* worker(env.name, {
            action: "drive",
            hint: last,
            noHandler: true,
            barrier: { at: "after", transition: "delivery" },
          })
          yield* crashLast.wait("barrier")
          expect(yield* crashLast.kill).toBe("SIGKILL")
          expect(yield* driver.drive(last)).toBe("stale")
          yield* drain(env, driver, inbound)
          yield* drain(env, driver, workId("out", childKey(child)))
          expect(
            (yield* env.rows("Execution")).filter((row) => row.state?.S === "ready"),
          ).toHaveLength(fanout)
          expect(yield* driver.forget(childKey(child))).toBe("ineligible")
          const parent = parents[0]!
          yield* driver.drive(yield* env.run(Parent._tag, parent))
          expect(Option.getOrThrow(yield* Parent.poll(parent))).toMatchObject({
            _tag: "Complete",
            exit: Exit.succeed("shared"),
          })
          yield* drain(env, driver, workId("out", parentKey(parent)))
          expect((yield* env.header(child)).pins?.N).toBe(String(fanout - 1))
          expect(yield* env.rows("ParentOf")).toHaveLength(fanout - 1)
          expect(yield* env.rows("ChildOf")).toHaveLength(fanout - 1)
          expect(yield* driver.forget(childKey(child))).toBe("ineligible")
        }).pipe(Effect.provide(live))
      }).pipe(Effect.scoped),
    180_000,
  )

  it.live(
    "releases 101 discarded children exactly once through first and last page crashes",
    () =>
      Effect.gen(function* () {
        const env = yield* setup()
        const live = Layer.merge(
          Child.toLayer(({ id }) => Effect.succeed(id)),
          Parent.toLayer(() =>
            Effect.gen(function* () {
              yield* Child.execute({ id: "detached" }, { discard: true, detached: true })
              for (let i = 0; i < fanout; i++)
                yield* Child.execute({ id: `discard-${i}` }, { discard: true })
              return "done"
            }),
          ),
        ).pipe(Layer.provideMerge(env.backend()))
        yield* Effect.gen(function* () {
          const driver = yield* WorkflowDriver
          const id = yield* Parent.execute({ id: "big" }, { discard: true })
          expect(yield* driver.drive(yield* env.run(Parent._tag, id))).toBe("advanced")
          const all = yield* env.rows("Execution")
          expect(all.filter((row) => row.pins?.N === "1")).toHaveLength(fanout)
          const detached = yield* Child.executionId({ id: "detached" })
          expect((yield* env.header(detached)).pins?.N).toBe("0")
          const outbound = workId("out", parentKey(id))
          const finish = env.faults.commits.find((request) =>
            puts(request, "RunResult").some(
              (row) => row.executionId?.S === id && row.kind?.S === "complete",
            ),
          )
          expect(finish?.TransactItems).toHaveLength(6)
          const first = yield* env.ticket(outbound)
          const crash = yield* worker(env.name, {
            action: "drive",
            hint: first,
            noHandler: true,
            barrier: { at: "after", transition: "delivery" },
          })
          yield* crash.wait("barrier")
          yield* crash.kill
          expect(yield* driver.drive(first)).toBe("stale")
          expect(yield* env.rows("ChildOf")).toHaveLength(fanout - 1)
          for (let i = 1; i < fanout - 1; i++) yield* driver.drive(yield* env.ticket(outbound))
          expect(yield* env.rows("ChildOf")).toHaveLength(1)
          const last = yield* env.ticket(outbound)
          const lastCrash = yield* worker(env.name, {
            action: "drive",
            hint: last,
            noHandler: true,
            barrier: { at: "before", transition: "delivery" },
          })
          yield* lastCrash.wait("barrier")
          yield* lastCrash.kill
          expect(yield* env.ticket(outbound)).toEqual(last)
          expect(yield* driver.forget(parentKey(id))).toBe("ineligible")
          yield* drain(env, driver, outbound)
          yield* drain(env, driver, workId("in", parentKey(id)))
          expect(yield* env.rows("ChildOf")).toHaveLength(0)
          expect(yield* env.rows("ParentOf")).toHaveLength(0)
          expect((yield* env.rows("Execution")).every((row) => row.pins?.N === "0")).toBe(true)
          expect(yield* driver.forget(parentKey(id))).toBe("marked")
        }).pipe(Effect.provide(live))
      }).pipe(Effect.scoped),
    180_000,
  )

  it.live("propagates cooperative cancellation to a shared child and wakes the other parent", () =>
    Effect.gen(function* () {
      const env = yield* setup()
      const gate = DurableDeferred.make("child-gate")
      const live = Layer.merge(
        Child.toLayer(() => DurableDeferred.await(gate).pipe(Effect.as("normal"))),
        Parent.toLayer(() =>
          Child.execute({ id: "shared-cancel" }).pipe(
            Effect.catchDefect(() => Effect.succeed("child-interrupted")),
          ),
        ),
      ).pipe(Layer.provideMerge(env.backend()))
      yield* Effect.gen(function* () {
        const driver = yield* WorkflowDriver
        const child = yield* Child.executionId({ id: "shared-cancel" })
        const first = yield* Parent.execute({ id: "first" }, { discard: true })
        const other = yield* Parent.execute({ id: "other" }, { discard: true })
        for (const parent of [first, other])
          yield* driver.drive(yield* env.run(Parent._tag, parent))
        yield* driver.drive(yield* env.run(Child._tag, child))
        expect((yield* env.header(child)).pins?.N).toBe("2")
        yield* Parent.interrupt(first)
        yield* driver.drive(yield* env.run(Parent._tag, first))
        yield* drain(env, driver, workId("out", parentKey(first)))
        expect((yield* env.header(child)).cancel?.S).toBe("cooperative")
        expect((yield* env.header(child)).pins?.N).toBe("1")
        yield* driver.drive(yield* env.run(Child._tag, child))
        yield* drain(env, driver, workId("in", childKey(child)))
        yield* driver.drive(yield* env.run(Parent._tag, other))
        expect(yield* Parent.poll(other)).toMatchObject({
          _tag: "Some",
          value: { _tag: "Complete", exit: Exit.succeed("child-interrupted") },
        })
        yield* drain(env, driver, workId("out", parentKey(other)))
        expect((yield* env.header(child)).pins?.N).toBe("0")
        expect(yield* env.rows("ChildOf")).toHaveLength(0)
      }).pipe(Effect.provide(live))
    }).pipe(Effect.scoped),
  )

  it.live(
    "keeps terminal polls coherent across Finish and Forget, including a late join that pins the result",
    () =>
      Effect.gen(function* () {
        const env = yield* setup()
        const blocked = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const live = Layer.merge(
          Child.toLayer(({ id }) => Effect.succeed(id)),
          Parent.toLayer(() => Child.execute({ id: "last" })),
        ).pipe(Layer.provideMerge(env.backend()))
        yield* Effect.gen(function* () {
          const driver = yield* WorkflowDriver
          const child = yield* Child.execute({ id: "last" }, { discard: true })
          env.faults.hook = (edge, request) =>
            Effect.gen(function* () {
              if (
                edge !== "before" ||
                !puts(request, "RunResult").some((row) => row.executionId?.S === child)
              )
                return
              env.faults.hook = undefined
              yield* Deferred.succeed(blocked, undefined)
              yield* Deferred.await(release)
            })
          const run = yield* driver.drive(yield* env.run(Child._tag, child)).pipe(Effect.forkScoped)
          yield* Deferred.await(blocked)
          expect(yield* Child.poll(child)).toEqual(Option.none())
          const parent = yield* Parent.execute({ id: "late" }, { discard: true })
          yield* driver.drive(yield* env.run(Parent._tag, parent))
          expect((yield* env.header(child)).pins?.N).toBe("1")
          yield* Deferred.succeed(release, undefined)
          expect(yield* Fiber.join(run)).toBe("advanced")
          yield* drain(env, driver, workId("in", childKey(child)))
          yield* drain(env, driver, workId("out", childKey(child)))
          expect(yield* driver.forget(childKey(child))).toBe("ineligible")
          expect(Option.getOrThrow(yield* Child.poll(child))).toMatchObject({
            exit: Exit.succeed("last"),
          })
          yield* driver.drive(yield* env.run(Parent._tag, parent))
          yield* drain(env, driver, workId("out", parentKey(parent)))
          const forgetting = yield* Deferred.make<void>()
          const retire = yield* Deferred.make<void>()
          env.faults.hook = (edge, request) =>
            Effect.gen(function* () {
              if (
                edge !== "before" ||
                !puts(request, "Execution").some((row) => row.state?.S === "forgotten")
              )
                return
              yield* Deferred.succeed(forgetting, undefined)
              yield* Deferred.await(retire)
            })
          const marking = yield* driver.forget(childKey(child)).pipe(Effect.forkScoped)
          yield* Deferred.await(forgetting)
          expect(Option.getOrThrow(yield* Child.poll(child))).toMatchObject({
            exit: Exit.succeed("last"),
          })
          yield* Deferred.succeed(retire, undefined)
          expect(yield* Fiber.join(marking)).toBe("marked")
          expect(yield* Child.poll(child)).toEqual(Option.none())
        }).pipe(Effect.provide(live))
      }).pipe(Effect.scoped),
  )

  it.live("keeps the first revision and payload through rollout and a collection crash", () =>
    Effect.gen(function* () {
      const store = DynamoWorkflow.makeStore(layout)
      const route = { current: "1", supported: ["1", "2"] }
      const env = yield* fixture(store, { ...timings, retentionMs: 0, routes: { Child: route } })
      const release = DurableDeferred.make("release", { success: Schema.String })
      const Versioned = Workflow.make("Child", {
        payload: { id: Schema.String, value: Schema.String },
        success: Schema.String,
        idempotencyKey: ({ id }) => id,
      })
      const v1 = Versioned.toLayer(({ value }) =>
        Effect.gen(function* () {
          const engine = yield* WorkflowEngine.WorkflowEngine
          const instance = yield* WorkflowEngine.WorkflowInstance
          yield* engine.scheduleClock(Versioned, {
            executionId: instance.executionId,
            clock: DurableClock.make({ name: "unused-clock", duration: "1 hour" }),
          })
          const recorded = yield* Activity.make({
            name: "save",
            success: Schema.String,
            execute: Effect.succeed(value),
          })
          return `v1:${recorded}:${yield* DurableDeferred.await(release)}`
        }),
      ).pipe(DynamoWorkflow.forRevision("1"))
      const v2 = Versioned.toLayer(({ value }) => Effect.succeed(`v2:${value}`)).pipe(
        DynamoWorkflow.forRevision("2"),
      )
      const old = v1.pipe(Layer.provideMerge(env.backend()))
      const input = { id: "once", value: "first" }
      const { id, oldHint } = yield* Effect.gen(function* () {
        const driver = yield* WorkflowDriver
        const id = yield* Versioned.execute(input, { discard: true })
        const oldHint = yield* env.run(Versioned._tag, id)
        yield* driver.drive(oldHint)
        return { id, oldHint }
      }).pipe(Effect.provide(old))
      const replacement = env.backend({ routes: { Child: { ...route, current: "2" } } })
      const newOnly = v2.pipe(Layer.provideMerge(replacement))
      const token = DurableDeferred.tokenFromExecutionId(release, {
        workflow: Versioned,
        executionId: id,
      })
      yield* Effect.gen(function* () {
        const driver = yield* WorkflowDriver
        expect(
          yield* Versioned.execute({ ...input, value: "replacement" }, { discard: true }),
        ).toBe(id)
        yield* DurableDeferred.succeed(release, { token, value: "compatible" })
        expect(
          yield* driver.drive(yield* env.run(Versioned._tag, id)).pipe(Effect.flip),
        ).toMatchObject({
          _tag: "WorkflowRevisionError",
          target: expect.stringMatching(/^[a-f0-9]{64}$/),
        })
      }).pipe(Effect.provide(newOnly))
      const both = Layer.merge(v1, v2).pipe(Layer.provideMerge(replacement))
      yield* Effect.gen(function* () {
        const driver = yield* WorkflowDriver
        yield* driver.drive(yield* env.run(Versioned._tag, id))
        expect(yield* Versioned.execute({ ...input, value: "later" })).toBe("v1:first:compatible")
        expect(yield* env.rows("Invocation")).toHaveLength(1)
        const key = childKey(id)
        yield* drain(env, driver, workId("in", key))
        yield* drain(env, driver, workId("out", key))
        yield* Effect.sleep(timings.skewMs + 1)
        expect(yield* driver.forget(key)).toBe("marked")
        const collect = workId("collect", key)
        const first = yield* env.ticket(collect)
        const crash = yield* worker(env.name, {
          action: "drive",
          hint: first,
          noHandler: true,
          barrier: { at: "after", transition: "collect" },
        })
        yield* crash.wait("barrier")
        yield* crash.kill
        expect(yield* driver.drive(first)).toBe("stale")
        yield* drain(env, driver, collect)
        yield* DurableDeferred.succeed(release, { token, value: "late" })
        expect(yield* driver.drive(oldHint)).toBe("stale")
        expect(yield* Versioned.poll(id)).toEqual(Option.none())
        const replay = yield* Versioned.execute(input, { discard: true }).pipe(Effect.exit)
        expect(Exit.isFailure(replay)).toBe(true)
        for (const name of [
          "Invocation",
          "ActivityExit",
          "DeferredExit",
          "RunResult",
          "ClockEntry",
          "DueWork",
        ])
          expect(yield* env.rows(name)).toHaveLength(0)
        expect((yield* env.header(id)).state?.S).toBe("forgotten")
      }).pipe(Effect.provide(both))
    }).pipe(Effect.scoped),
  )
})
