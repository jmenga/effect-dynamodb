import { it } from "@effect/vitest"
import { Deferred, Effect, Fiber, Layer, Schema } from "effect"
import { Activity, Workflow } from "effect/workflow"
import { expect } from "vitest"
import { DynamoWorkflow, WorkflowDriver } from "../src/index.js"
import { describeConnected, fixture, until } from "./helpers/Connected.js"
import { type Item, layout, route, timings } from "./helpers/ConnectedClient.js"
import { worker } from "./helpers/Processes.js"
import { Job, routes } from "./helpers/WorkerWorkflows.js"

const n = (item: Item, field: string) =>
  item[field]?.N === undefined ? undefined : Number(item[field]!.N)

/** The fields each activation's ending and each claim leave on the header (design #302 §4, §5). */
const lineage = (item: Item) => ({
  lastEnd: item.lastEnd?.S,
  journal: n(item, "journal"),
  claimJournal: n(item, "claimJournal"),
  stalls: [n(item, "stallDeaths"), n(item, "stallYields")],
})

const Yielding = Workflow.make("LineageYields", {
  payload: { id: Schema.String },
  success: Schema.String,
  idempotencyKey: ({ id }) => id,
})

describeConnected("Activation lineage on the real header", () => {
  it.live("records timed yields, an idle streak and the progress that resets it", () =>
    Effect.gen(function* () {
      const env = yield* fixture(DynamoWorkflow.makeStore(), {
        ...timings,
        activationSliceMs: 1400,
        handoffReserveMs: 250,
        routes: { LineageYields: route },
      })
      const started = Array.from({ length: 5 }, () => Deferred.makeUnsafe<void>())
      let activation = 0
      const live = Yielding.toLayer(() =>
        Effect.gen(function* () {
          const current = activation++
          yield* Activity.make({ name: "a", execute: Effect.void })
          if (current === 3) yield* Activity.make({ name: "b", execute: Effect.void })
          yield* Deferred.succeed(started[current]!, undefined)
          // Runs until the slice deadline hands it off.
          return yield* Effect.never
        }),
      ).pipe(Layer.provideMerge(env.backend()))
      yield* Effect.gen(function* () {
        const driver = yield* WorkflowDriver
        const id = yield* Yielding.execute({ id: "yields" }, { discard: true })
        const owners = new Set<string | undefined>()
        const drive = (index: number) =>
          Effect.gen(function* () {
            const fiber = yield* driver
              .drive(yield* env.run(Yielding._tag, id))
              .pipe(Effect.forkScoped)
            yield* Deferred.await(started[index]!)
            expect(yield* Fiber.join(fiber)).toBe("yielded")
            const header = yield* env.header(id)
            expect(header.state?.S).toBe("ready")
            expect(header.owner).toBeUndefined()
            owners.add(header.lastOwner?.S)
            return lineage(header)
          })
        // Records "a", then hands off at the deadline after the whole slice of body time.
        expect(yield* drive(0)).toEqual({
          lastEnd: "timedYield",
          journal: 1,
          claimJournal: 0,
          stalls: [0, 0],
        })
        // Its predecessor made progress, so the counts stay 0; it replays and makes none.
        expect(yield* drive(1)).toEqual({
          lastEnd: "timedYield",
          journal: 1,
          claimJournal: 1,
          stalls: [0, 0],
        })
        // An idle timed yield before it: the streak starts.
        expect(yield* drive(2)).toEqual({
          lastEnd: "timedYield",
          journal: 1,
          claimJournal: 1,
          stalls: [0, 1],
        })
        // A second idle one; this activation records "b".
        expect(yield* drive(3)).toEqual({
          lastEnd: "timedYield",
          journal: 2,
          claimJournal: 1,
          stalls: [0, 2],
        })
        // Progress resets both.
        expect(yield* drive(4)).toEqual({
          lastEnd: "timedYield",
          journal: 2,
          claimJournal: 2,
          stalls: [0, 0],
        })
        expect(owners.size).toBe(5)
        expect(owners.has(undefined)).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
    }).pipe(Effect.scoped),
  )

  it.live(
    "counts each owner killed in another process, one claimed and killed before its body",
    () =>
      Effect.gen(function* () {
        const env = yield* fixture(DynamoWorkflow.makeStore(layout), { ...timings, routes })
        const starter = yield* worker(env.name, {
          action: "start",
          id: "deaths",
          mode: "hold",
          value: "held",
        })
        const id = String((yield* starter.wait("done")).value)
        expect(yield* starter.kill).toBe("SIGKILL")
        const expire = (header: Item) =>
          until(
            Effect.sync(() => Date.now()),
            (now) => now > Number(header.leaseUntil?.N) + timings.skewMs,
          )

        // A runs its body to the hold and dies there.
        const a = yield* worker(env.name, {
          action: "drive",
          hint: yield* env.run(Job._tag, id),
          sink: true,
        })
        yield* a.wait("hold")
        expect(yield* a.kill).toBe("SIGKILL")
        const afterA = yield* env.header(id)
        expect(afterA.state?.S).toBe("running")
        expect(n(afterA, "epoch")).toBe(1)
        expect(lineage(afterA)).toEqual({
          lastEnd: undefined,
          journal: undefined,
          claimJournal: 0,
          stalls: [0, 0],
        })
        yield* expire(afterA)

        // B's claim commits and counts A; B dies before its body runs.
        const b = yield* worker(env.name, {
          action: "drive",
          hint: yield* env.run(Job._tag, id),
          barrier: { at: "after", transition: "claim" },
        })
        yield* b.wait("barrier")
        const afterB = yield* env.header(id)
        expect(yield* b.kill).toBe("SIGKILL")
        expect(n(afterB, "epoch")).toBe(2)
        expect(afterB.owner?.S).not.toBe(afterA.owner?.S)
        expect(lineage(afterB)).toEqual({
          lastEnd: undefined,
          journal: undefined,
          claimJournal: 0,
          stalls: [1, 0],
        })
        yield* expire(afterB)

        // C counts B too, runs the body to the end and keeps the count.
        const c = yield* worker(env.name, {
          action: "drive",
          hint: yield* env.run(Job._tag, id),
          sink: true,
          barrier: { at: "after", transition: "claim" },
        })
        yield* c.wait("barrier")
        const afterC = yield* env.header(id)
        expect(n(afterC, "epoch")).toBe(3)
        expect(afterC.owner?.S).not.toBe(afterB.owner?.S)
        expect(lineage(afterC).stalls).toEqual([2, 0])
        yield* c.release("barrier")
        yield* c.wait("hold")
        yield* c.release("hold")
        expect((yield* c.wait("done")).value).toBe("advanced")
        const finished = yield* env.header(id)
        expect(finished.state?.S).toBe("terminal")
        expect(lineage(finished).stalls).toEqual([2, 0])
        expect(yield* env.rows("RunResult")).toHaveLength(1)
      }).pipe(Effect.scoped),
  )
})
