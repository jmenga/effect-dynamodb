import type { AttributeValue, TransactWriteItem } from "@aws-sdk/client-dynamodb"
import { it } from "@effect/vitest"
import { Deferred, Duration, Effect, Exit, Fiber, Layer, Option, Schema, Scope } from "effect"
import { PersistedQueue } from "effect/persistence"
import { TestClock } from "effect/testing"
import { Activity, DurableClock, DurableDeferred, Workflow } from "effect/workflow"
import { DynamoValidationError } from "effect-dynamodb"
import { describe, expect } from "vitest"
import { WorkflowDriver } from "../src/index.js"
import type { ActiveHeader } from "../src/internal/Definitions.js"
import { lineageOf } from "../src/internal/Predecessor.js"
import { config, entity, memory, route } from "./helpers/Memory.js"

type Item = Record<string, AttributeValue>
type Env = ReturnType<typeof memory>

const n = (item: Item | undefined, field: string) =>
  item?.[field]?.N === undefined ? undefined : Number(item[field]!.N)

/** Every Execution put the engine sent, in order. */
const headerPuts = (env: Env): Item[] =>
  env.table.requests
    .filter(({ command }) => command === "TransactWriteItems")
    .flatMap(({ input }) =>
      ((input.TransactItems ?? []) as TransactWriteItem[]).flatMap(({ Put }) =>
        Put?.Item && entity(Put.Item) === "Wf1Execution" ? [Put.Item as Item] : [],
      ),
    )

/** The puts that began an activation: the first running put of each epoch. */
const claimPuts = (env: Env, id: string): Item[] => {
  const seen = new Set<number>()
  return headerPuts(env).filter((item) => {
    if (item.executionId?.S !== id || item.state?.S !== "running") return false
    const epoch = n(item, "epoch")!
    if (seen.has(epoch)) return false
    seen.add(epoch)
    return true
  })
}

/** Lets woken fibers run until `ready` holds. */
const until = (ready: () => boolean) =>
  Effect.gen(function* () {
    for (let turn = 0; turn < 1000 && !ready(); turn++) yield* Effect.yieldNow
    expect(ready()).toBe(true)
  })

const lastClaim = (env: Env, id: string) => claimPuts(env, id).at(-1)!
const stalls = (item: Item | undefined) => [n(item, "stallDeaths"), n(item, "stallYields")]

/** What a release by `owner` leaves, and what the next claim must carry forward. */
const lineage = (item: Item | undefined) => ({
  lastOwner: item?.lastOwner?.S,
  lastEnd: item?.lastEnd?.S,
  journal: n(item, "journal"),
  claimJournal: n(item, "claimJournal"),
  stallDeaths: n(item, "stallDeaths"),
  stallYields: n(item, "stallYields"),
})

const header = (fields: Partial<ActiveHeader>): ActiveHeader => ({
  workflowName: "W",
  executionId: "e",
  revision: 3,
  state: "ready",
  handlerRevision: "1",
  wire: 1,
  epoch: 4,
  pending: "none",
  cancel: "none",
  failedPark: false,
  pins: 0,
  inDone: false,
  outDone: false,
  cancelChildren: false,
  ...fields,
})

describe("deriving the predecessor and the no-progress counts from the claim image", () => {
  const derive = (fields: Partial<ActiveHeader>) => Effect.runSync(lineageOf(header(fields)))

  it("reports no predecessor for a first run or an earlier release's ready row, and restarts the counts", () => {
    for (const fields of [{ epoch: 0 }, {}, { stallDeaths: 4, stallYields: 2 }]) {
      expect(derive(fields)).toEqual({
        journal: 0,
        predecessor: Option.none(),
        stalls: { deaths: 0, idleYields: 0 },
      })
    }
  })

  it("reports owner death from an expired running image, an earlier release's included", () => {
    expect(derive({ state: "running", owner: "dead", leaseUntil: 10 })).toEqual({
      journal: 0,
      predecessor: Option.some({ owner: "dead", epoch: 4, disposition: "ownerDeath", journal: 0 }),
      stalls: { deaths: 1, idleYields: 0 },
    })
    // Deaths count whatever the marker says; progress it does show still ends the idle yields.
    expect(
      derive({
        state: "running",
        owner: "dead",
        leaseUntil: 10,
        claimJournal: 5,
        journal: 7,
        stallDeaths: 2,
        stallYields: 3,
      }),
    ).toEqual({
      journal: 7,
      predecessor: Option.some({ owner: "dead", epoch: 4, disposition: "ownerDeath", journal: 5 }),
      stalls: { deaths: 3, idleYields: 0 },
    })
    expect(
      derive({
        state: "running",
        owner: "dead",
        leaseUntil: 10,
        claimJournal: 5,
        journal: 5,
        stallDeaths: 2,
        stallYields: 3,
      }).stalls,
    ).toEqual({ deaths: 3, idleYields: 3 })
  })

  it("counts an idle timed yield, and progress, a suspension, a park or a block resets both", () => {
    const released = { lastOwner: "prev", claimJournal: 5, stallDeaths: 2, stallYields: 3 }
    expect(derive({ ...released, lastEnd: "timedYield", journal: 5 })).toEqual({
      journal: 5,
      predecessor: Option.some({ owner: "prev", epoch: 4, disposition: "timedYield", journal: 5 }),
      stalls: { deaths: 2, idleYields: 4 },
    })
    expect(derive({ ...released, lastEnd: "timedYield", journal: 6 }).stalls).toEqual({
      deaths: 0,
      idleYields: 0,
    })
    for (const lastEnd of ["suspended", "parked", "blocked"]) {
      const derived = derive({ ...released, lastEnd, journal: 5 })
      expect(Option.map(derived.predecessor, (p) => p.disposition)).toEqual(Option.some(lastEnd))
      expect(derived.stalls).toEqual({ deaths: 0, idleYields: 0 })
    }
  })

  it("leaves both counts after an interrupt without progress, and resets both after one with it", () => {
    const interrupted = {
      lastOwner: "prev",
      lastEnd: "interrupt",
      claimJournal: 5,
      stallDeaths: 2,
      stallYields: 3,
    }
    const derived = derive({ ...interrupted, journal: 5 })
    expect(Option.map(derived.predecessor, (p) => p.disposition)).toEqual(Option.some("interrupt"))
    expect(derived.stalls).toEqual({ deaths: 2, idleYields: 3 })
    expect(derive({ ...interrupted, journal: 6 }).stalls).toEqual({ deaths: 0, idleYields: 0 })
  })

  it("reads an ending from a later release, or one without its owner, as no predecessor", () => {
    for (const fields of [
      { lastOwner: "prev", lastEnd: "laterRelease", stallYields: 3 },
      { lastEnd: "timedYield", stallYields: 3 },
      { lastOwner: "prev", stallYields: 3 },
    ]) {
      const derived = derive({ ...fields, claimJournal: 1, journal: 1 })
      expect(derived.predecessor).toEqual(Option.none())
      expect(derived.stalls).toEqual({ deaths: 0, idleYields: 0 })
    }
  })

  it("never reads a released image as an owner death, whatever owner it still holds", () => {
    for (const state of ["ready", "parked", "blocked"] as const) {
      const derived = derive({ state, owner: "stale", leaseUntil: 10, stallDeaths: 2 } as never)
      expect(derived.predecessor).toEqual(Option.none())
      expect(derived.stalls).toEqual({ deaths: 0, idleYields: 0 })
    }
  })

  it("refuses a count past the safe integers", () => {
    const failure = Effect.runSync(
      Effect.flip(
        lineageOf(
          header({
            state: "running",
            owner: "dead",
            leaseUntil: 10,
            stallDeaths: Number.MAX_SAFE_INTEGER,
          }),
        ),
      ),
    )
    expect(failure).toMatchObject({ _tag: "WorkflowLimitError", code: "EDD-9191" })
  })
})

const Flow = Workflow.make("StateFlow", {
  payload: { id: Schema.String },
  success: Schema.String,
  idempotencyKey: ({ id }) => id,
})
const Child = Workflow.make("StateChild", {
  payload: { id: Schema.String },
  success: Schema.String,
  idempotencyKey: ({ id }) => id,
})
const routes = { routes: { StateFlow: route, StateChild: route } }
const gate = DurableDeferred.make("state-gate")
const own = DurableDeferred.make("state-own")
const done = (id: string) =>
  DurableDeferred.succeed(gate, {
    token: DurableDeferred.tokenFromExecutionId(gate, { workflow: Flow, executionId: id }),
    value: undefined,
  })
const step = (name: string) => Activity.make({ name, execute: Effect.void })

it.effect(
  "a claim starts the counts, a park records its owner, ending and marker, and both survive a wake",
  () => {
    const env = memory({ ...config, ...routes })
    const live = Flow.toLayer(() =>
      Effect.gen(function* () {
        yield* step("a")
        yield* step("b")
        yield* DurableDeferred.await(gate)
        return "done"
      }),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Flow.execute({ id: "park" }, { discard: true })
      expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
      const claim = lastClaim(env, id)
      expect(lineage(claim)).toEqual({
        lastOwner: undefined,
        lastEnd: undefined,
        journal: undefined,
        claimJournal: 0,
        stallDeaths: 0,
        stallYields: 0,
      })
      const parked = {
        lastOwner: claim.owner?.S,
        lastEnd: "suspended",
        journal: 2,
        claimJournal: 0,
        stallDeaths: 0,
        stallYields: 0,
      }
      expect(env.run(id).state?.S).toBe("parked")
      expect(lineage(env.run(id))).toEqual(parked)

      // A callback's wake replaces the header and keeps all six.
      yield* done(id)
      expect(env.run(id).state?.S).toBe("ready")
      expect(lineage(env.run(id))).toEqual(parked)

      expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
      expect(lineage(lastClaim(env, id))).toEqual({
        lastOwner: undefined,
        lastEnd: undefined,
        journal: 2,
        claimJournal: 2,
        stallDeaths: 0,
        stallYields: 0,
      })
      // Replayed activities aren't progress.
      const finished = {
        lastOwner: undefined,
        lastEnd: undefined,
        journal: 2,
        claimJournal: 2,
        stallDeaths: 0,
        stallYields: 0,
      }
      expect(env.run(id).state?.S).toBe("terminal")
      expect(lineage(env.run(id))).toEqual(finished)
      // Delivery flags replace the terminal header and keep them.
      yield* driver.drive(env.ticket("in", id))
      yield* driver.drive(env.ticket("out", id))
      expect(env.run(id).inDone?.BOOL).toBe(true)
      expect(env.run(id).outDone?.BOOL).toBe(true)
      expect(lineage(env.run(id))).toEqual(finished)
    }).pipe(Effect.provide(live, { local: true }))
  },
)

it.effect(
  "each journal entry the body commits advances the marker once, and replay adds none",
  () => {
    const env = memory({ ...config, ...routes })
    const live = Layer.mergeAll(
      Flow.toLayer((_, executionId) =>
        Effect.gen(function* () {
          yield* step("a")
          yield* DurableDeferred.done(own, {
            token: DurableDeferred.tokenFromExecutionId(own, { workflow: Flow, executionId }),
            exit: Exit.void,
          })
          yield* Child.execute({ id: "linked" }, { discard: true })
          yield* Flow.interrupt("missing")
          const queue = yield* PersistedQueue.make({ name: "jobs", schema: Schema.Number }).pipe(
            Effect.orDie,
          )
          yield* queue.offer(1, { id: "job" }).pipe(Effect.orDie)
          yield* DurableClock.sleep({ name: "nap", duration: Duration.hours(1) })
          return "done"
        }),
      ),
      Child.toLayer(() => Effect.succeed("child")),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      // The child exists and has run before the parent links it.
      const child = yield* Child.execute({ id: "linked" }, { discard: true })
      expect(yield* driver.drive(env.ticket("run", child))).toBe("advanced")
      const childLineage = lineage(env.run(child))
      expect(childLineage).toMatchObject({ claimJournal: 0, stallDeaths: 0, stallYields: 0 })

      const id = yield* Flow.execute({ id: "entries" }, { discard: true })
      expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
      // activity, own deferred, child link, signal receipt, queue offer, clock entry. Its own
      // completion was pending at Park, so it was requeued, which is a suspension too. Only an
      // explicit request outlives the requeue.
      expect(env.run(id).state?.S).toBe("ready")
      expect(env.run(id).pending?.S).toBe("none")
      expect(lineage(env.run(id))).toMatchObject({
        lastEnd: "suspended",
        journal: 6,
        claimJournal: 0,
      })
      // The link's pin replaced the child's header and kept its fields.
      expect(n(env.run(child), "pins")).toBe(1)
      expect(lineage(env.run(child))).toEqual(childLineage)
      // The replay finds every entry stored and parks on the clock.
      expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
      expect(env.run(id).state?.S).toBe("parked")
      expect(lineage(env.run(id))).toMatchObject({
        lastEnd: "suspended",
        journal: 6,
        claimJournal: 6,
      })

      yield* TestClock.adjust(Duration.hours(1))
      expect(yield* driver.drive(env.ticket("clock", id))).toBe("advanced")
      // The clock's wake keeps them too.
      expect(env.run(id).state?.S).toBe("ready")
      expect(lineage(env.run(id))).toMatchObject({
        lastEnd: "suspended",
        journal: 6,
        claimJournal: 6,
      })
      expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
      expect(env.run(id).state?.S).toBe("terminal")
      expect(lineage(env.run(id))).toMatchObject({ journal: 6, claimJournal: 6 })
      // Releasing the child's pin keeps the child's fields.
      yield* driver.drive(env.ticket("out", id))
      expect(n(env.run(child), "pins")).toBe(0)
      expect(lineage(env.run(child))).toEqual(childLineage)
    }).pipe(Effect.provide(live, { local: true }))
  },
)

it.effect(
  "a deadline handoff is a timed yield after minBodyMs of body time, an interrupt before",
  () => {
    const env = memory({ ...config, ...routes })
    const started: Deferred.Deferred<void>[] = Array.from({ length: 6 }, () =>
      Deferred.makeUnsafe(),
    )
    let activation = 0
    const live = Flow.toLayer(() =>
      Effect.gen(function* () {
        const current = activation++
        yield* step("a")
        if (current === 4) yield* step("b")
        yield* Deferred.succeed(started[current]!, undefined)
        return yield* Effect.never
      }),
    ).pipe(Layer.provideMerge(env.backend))
    const slice = config.activationSliceMs - config.handoffReserveMs
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Flow.execute({ id: "yields" }, { discard: true })
      let remaining = 10_000
      const drive = (index: number, run: Effect.Effect<void>) =>
        Effect.gen(function* () {
          const fiber = yield* driver
            .drive(env.ticket("run", id), { remainingMillis: () => remaining })
            .pipe(Effect.forkScoped)
          yield* Deferred.await(started[index]!)
          yield* run
          expect(yield* Fiber.join(fiber)).toBe("yielded")
          remaining = 10_000
          return lineage(env.run(id))
        })
      // 1: records "a", then hands off at the slice deadline.
      expect(yield* drive(0, TestClock.adjust(slice))).toMatchObject({
        lastEnd: "timedYield",
        journal: 1,
        claimJournal: 0,
      })
      // 2: progress since the predecessor's claim, so the counts stay 0; no progress of its own.
      expect(yield* drive(1, TestClock.adjust(slice))).toMatchObject({
        lastEnd: "timedYield",
        journal: 1,
        claimJournal: 1,
      })
      expect(stalls(lastClaim(env, id))).toEqual([0, 0])
      // 3: an idle timed yield counts. This one is starved: the invocation ends it at once.
      const starved = Effect.sync(() => {
        remaining = config.handoffReserveMs
      }).pipe(Effect.andThen(TestClock.adjust(config.watchMs)))
      expect(yield* drive(2, starved)).toMatchObject({ lastEnd: "interrupt", journal: 1 })
      expect(stalls(lastClaim(env, id))).toEqual([0, 1])
      // 4: an interrupt leaves the counts. This body ran past minBodyMs before the invocation ended it.
      const late = TestClock.adjust(300).pipe(
        Effect.andThen(
          Effect.sync(() => {
            remaining = config.handoffReserveMs
          }),
        ),
        Effect.andThen(TestClock.adjust(config.watchMs)),
      )
      expect(yield* drive(3, late)).toMatchObject({ lastEnd: "timedYield", journal: 1 })
      expect(stalls(lastClaim(env, id))).toEqual([0, 1])
      // 5: a second idle timed yield; this activation records "b".
      expect(yield* drive(4, TestClock.adjust(slice))).toMatchObject({
        lastEnd: "timedYield",
        journal: 2,
        claimJournal: 1,
      })
      expect(stalls(lastClaim(env, id))).toEqual([0, 2])
      // 6: progress resets both.
      yield* drive(5, TestClock.adjust(slice))
      expect(stalls(lastClaim(env, id))).toEqual([0, 0])
    }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
  },
)

it.effect("an interrupt-only body exit records interrupt", () => {
  const env = memory({ ...config, ...routes })
  const live = Flow.toLayer(() => Effect.interrupt).pipe(Layer.provideMerge(env.backend))
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const id = yield* Flow.execute({ id: "interrupt-only" }, { discard: true })
    expect(yield* driver.drive(env.ticket("run", id))).toBe("yielded")
    expect(lineage(env.run(id))).toMatchObject({
      lastOwner: lastClaim(env, id).owner?.S,
      lastEnd: "interrupt",
      journal: 0,
      claimJournal: 0,
    })
  }).pipe(Effect.provide(live, { local: true }))
})

it.effect(
  "a block records blocked, an explicit resume keeps it, and the next claim resets the counts",
  () => {
    const env = memory({ ...config, ...routes })
    let large = true
    const live = Flow.toLayer(() =>
      Effect.sync(() => (large ? "x".repeat(420_000) : "small")),
    ).pipe(Layer.provideMerge(env.backend))
    const sizeError = new DynamoValidationError({
      operation: "TransactWriteItems",
      cause: Object.assign(new Error("Item size has exceeded the maximum allowed size"), {
        name: "ValidationException",
      }),
    })
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Flow.execute({ id: "block" }, { discard: true })
      env.faults.beforeWrite = (items) =>
        items.some((item) => entity(item) === "Wf1RunResult" && item.kind?.S === "complete")
          ? Effect.fail(sizeError)
          : Effect.void
      yield* driver.drive(env.ticket("run", id)).pipe(Effect.flip)
      const blocked = {
        lastOwner: lastClaim(env, id).owner?.S,
        lastEnd: "blocked",
        journal: 0,
        claimJournal: 0,
        stallDeaths: 0,
        stallYields: 0,
      }
      expect(env.run(id).failedPark?.BOOL).toBe(true)
      expect(lineage(env.run(id))).toEqual(blocked)
      env.faults.beforeWrite = undefined
      large = false
      yield* Flow.resume(id)
      expect(env.run(id).state?.S).toBe("ready")
      expect(lineage(env.run(id))).toEqual(blocked)
      expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
      expect(lineage(lastClaim(env, id))).toMatchObject({
        lastEnd: undefined,
        claimJournal: 0,
        stallDeaths: 0,
        stallYields: 0,
      })
    }).pipe(Effect.provide(live, { local: true }))
  },
)

it.effect("a block that requeues under a pending cancellation doesn't record blocked", () => {
  const env = memory({ ...config, ...routes })
  const live = Flow.toLayer(() => Effect.sync(() => "x".repeat(420_000))).pipe(
    Layer.provideMerge(env.backend),
  )
  const sizeError = new DynamoValidationError({
    operation: "TransactWriteItems",
    cause: Object.assign(new Error("Item size has exceeded the maximum allowed size"), {
      name: "ValidationException",
    }),
  })
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const id = yield* Flow.execute({ id: "block-cancel" }, { discard: true })
    yield* Flow.interrupt(id)
    env.faults.beforeWrite = (items) =>
      items.some((item) => entity(item) === "Wf1RunResult" && item.kind?.S === "complete")
        ? Effect.fail(sizeError)
        : Effect.void
    yield* driver.drive(env.ticket("run", id)).pipe(Effect.exit)
    // Nothing parked it, so no one has to resume it: the cancellation requeued it.
    expect(env.run(id).state?.S).toBe("ready")
    expect(env.run(id).failedPark?.BOOL).toBe(false)
    expect(lineage(env.run(id))).toMatchObject({
      lastOwner: lastClaim(env, id).owner?.S,
      lastEnd: "suspended",
    })
  }).pipe(Effect.provide(live, { local: true }))
})

it.effect(
  "a renewal writes the marker, and an owner death counts with the marker as last renewed",
  () => {
    const options = { ...config, skewMs: 10, ...routes }
    const env = memory(options)
    const started = Array.from({ length: 3 }, () => Deferred.makeUnsafe<void>())
    const afterRenewal = Deferred.makeUnsafe<void>()
    const recordedLate = Deferred.makeUnsafe<void>()
    let activation = 0
    const live = Flow.toLayer(() =>
      Effect.gen(function* () {
        const current = activation++
        if (current === 0) yield* step("a")
        yield* Deferred.succeed(started[current]!, undefined)
        if (current === 0) {
          yield* Deferred.await(afterRenewal)
          yield* step("late")
          yield* Deferred.succeed(recordedLate, undefined)
        }
        return yield* Effect.never
      }),
    ).pipe(Layer.provideMerge(env.backend))
    // Each activation is dropped without a handoff: its lease lapses.
    const die = (index: number, run: Effect.Effect<void> = Effect.void) =>
      Effect.gen(function* () {
        const driver = yield* WorkflowDriver
        const fiber = yield* driver.drive(env.ticket("run", id)).pipe(Effect.forkScoped)
        yield* Deferred.await(started[index]!)
        yield* run
        yield* Fiber.interrupt(fiber)
      }).pipe(Effect.scoped)
    let id = ""
    return Effect.gen(function* () {
      id = yield* Flow.execute({ id: "deaths" }, { discard: true })
      yield* die(
        0,
        Effect.gen(function* () {
          yield* TestClock.adjust(options.renewMs)
          const renewal = () =>
            headerPuts(env).find(
              (item) => n(item, "leaseUntil") === options.leaseMs + options.renewMs,
            )
          yield* until(() => renewal() !== undefined)
          // The renewal restates the claim's marker and adds the one write it saw commit.
          expect(lineage(renewal())).toMatchObject({ journal: 1, claimJournal: 0 })
          yield* Deferred.succeed(afterRenewal, undefined)
          yield* Deferred.await(recordedLate)
        }),
      )
      expect(env.rows("ActivityExit")).toHaveLength(2)
      yield* TestClock.adjust(options.leaseMs + options.skewMs)
      // The write after the last renewal is missing from the marker.
      yield* die(1)
      expect(lineage(lastClaim(env, id))).toMatchObject({
        claimJournal: 1,
        stallDeaths: 1,
        stallYields: 0,
      })
      yield* TestClock.adjust(options.leaseMs + options.skewMs)
      yield* die(2)
      expect(lineage(lastClaim(env, id))).toMatchObject({
        claimJournal: 1,
        stallDeaths: 2,
        stallYields: 0,
      })
    }).pipe(Effect.provide(live, { local: true }))
  },
)

it.effect(
  "an earlier release's replacement during an activation is repaired by the next renewal, or reads as no progress",
  () => {
    const options = { ...config, skewMs: 10, ...routes }
    const env = memory(options)
    const started: Deferred.Deferred<void>[] = Array.from({ length: 3 }, () =>
      Deferred.makeUnsafe(),
    )
    let activation = 0
    const live = Flow.toLayer(() =>
      Effect.gen(function* () {
        const current = activation++
        yield* step("a")
        yield* Deferred.succeed(started[current]!, undefined)
        return yield* Effect.never
      }),
    ).pipe(Layer.provideMerge(env.backend))
    // What a header replacement by an earlier release (1.49.0 to 1.50.1) leaves: none of the six.
    const replacedBy149 = () => {
      const row = env.run(id)
      for (const field of [
        "lastOwner",
        "lastEnd",
        "journal",
        "claimJournal",
        "stallDeaths",
        "stallYields",
      ])
        delete row[field]
    }
    let id = ""
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      id = yield* Flow.execute({ id: "legacy" }, { discard: true })
      const first = yield* driver.drive(env.ticket("run", id)).pipe(Effect.forkScoped)
      yield* Deferred.await(started[0]!)
      yield* TestClock.adjust(config.activationSliceMs - config.handoffReserveMs)
      expect(yield* Fiber.join(first)).toBe("yielded")
      const second = yield* driver.drive(env.ticket("run", id)).pipe(Effect.forkScoped)
      yield* Deferred.await(started[1]!)
      expect(lineage(env.run(id))).toMatchObject({ claimJournal: 1, journal: 1 })
      replacedBy149()
      yield* TestClock.adjust(options.renewMs)
      yield* until(() => env.run(id).claimJournal !== undefined)
      expect(lineage(env.run(id))).toEqual({
        lastOwner: undefined,
        lastEnd: undefined,
        journal: 1,
        claimJournal: 1,
        stallDeaths: undefined,
        stallYields: undefined,
      })
      // Dropped again, and the owner dies before it renews: both read 0.
      replacedBy149()
      yield* Fiber.interrupt(second)
      yield* TestClock.adjust(options.leaseMs + options.skewMs)
      const third = yield* driver.drive(env.ticket("run", id)).pipe(Effect.forkScoped)
      yield* Deferred.await(started[2]!)
      expect(lineage(lastClaim(env, id))).toMatchObject({
        claimJournal: 0,
        stallDeaths: 1,
        stallYields: 0,
      })
      // A client's cancel request replaces the running header and keeps all six.
      expect(env.run(id).journal).toBeUndefined()
      yield* TestClock.adjust(options.renewMs)
      yield* until(() => env.run(id).journal !== undefined)
      const before = lineage(env.run(id))
      expect(before).toMatchObject({ journal: 0, claimJournal: 0, stallDeaths: 1, stallYields: 0 })
      yield* Flow.interrupt(id)
      expect(env.run(id).cancel?.S).toBe("cooperative")
      expect(lineage(env.run(id))).toEqual(before)
      yield* Fiber.interrupt(third)
    }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
  },
)

it.effect("a header with an ending from a later release decodes and reports no predecessor", () => {
  const env = memory({ ...config, ...routes })
  const live = Flow.toLayer(() =>
    Effect.gen(function* () {
      yield* DurableDeferred.await(gate)
      return "done"
    }),
  ).pipe(Layer.provideMerge(env.backend))
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const id = yield* Flow.execute({ id: "later" }, { discard: true })
    expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
    const row = env.run(id)
    row.lastEnd = { S: "laterRelease" }
    row.stallYields = { N: "3" }
    yield* done(id)
    expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
    expect(stalls(lastClaim(env, id))).toEqual([0, 0])
  }).pipe(Effect.provide(live, { local: true }))
})

it.effect("a journal write whose reply was lost and later reconciled isn't counted", () => {
  const env = memory({ ...config, ...routes })
  const live = Flow.toLayer(() =>
    Effect.gen(function* () {
      yield* step("a")
      yield* DurableDeferred.await(gate)
      return "done"
    }),
  ).pipe(Layer.provideMerge(env.backend))
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const id = yield* Flow.execute({ id: "reconciled" }, { discard: true })
    env.faults.afterWrite = (items) => items.some((item) => entity(item) === "Wf1ActivityExit")
    expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
    expect(env.rows("ActivityExit")).toHaveLength(1)
    expect(lineage(env.run(id))).toMatchObject({ lastEnd: "suspended", journal: 0 })
  }).pipe(Effect.provide(live, { local: true }))
})

it.effect(
  "a journal write still committing when a deadline handoff stops the body counts once the closing join ends",
  () => {
    // No renewal before the deadline, so the held write's guards still hold when released.
    const env = memory({ ...config, renewMs: 900, ...routes })
    const arrived = Deferred.makeUnsafe<void>()
    const release = Deferred.makeUnsafe<void>()
    const live = Flow.toLayer((_, executionId) =>
      Effect.gen(function* () {
        // The stop can't interrupt this write, so the closing join waits for it.
        yield* DurableDeferred.done(own, {
          token: DurableDeferred.tokenFromExecutionId(own, { workflow: Flow, executionId }),
          exit: Exit.void,
        }).pipe(Effect.uninterruptible)
        return yield* Effect.never
      }),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Flow.execute({ id: "in-flight" }, { discard: true })
      env.faults.beforeWrite = (items) =>
        items.some((item) => entity(item) === "Wf1DeferredExit")
          ? Deferred.succeed(arrived, undefined).pipe(Effect.andThen(Deferred.await(release)))
          : Effect.void
      const fiber = yield* driver.drive(env.ticket("run", id)).pipe(Effect.forkScoped)
      yield* Deferred.await(arrived)
      yield* TestClock.adjust(config.activationSliceMs - config.handoffReserveMs)
      // Let the watchdog decide the handoff and start the closing join.
      yield* Effect.yieldNow.pipe(Effect.repeat({ times: 50 }))
      expect(env.run(id).state?.S).toBe("running")
      yield* Deferred.succeed(release, undefined)
      expect(yield* Fiber.join(fiber)).toBe("yielded")
      expect(env.rows("DeferredExit")).toHaveLength(1)
      expect(lineage(env.run(id))).toMatchObject({ lastEnd: "timedYield", journal: 1 })
    }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
  },
)

it.effect(
  "entering cooperative cleanup restates the marker, and the cleanup claim reads the park",
  () => {
    const env = memory({ ...config, ...routes })
    const live = Flow.toLayer(() =>
      Effect.gen(function* () {
        yield* step("a")
        yield* DurableDeferred.await(gate)
        return "done"
      }),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Flow.execute({ id: "cleanup" }, { discard: true })
      expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
      yield* Flow.interrupt(id)
      expect(env.run(id).cancel?.S).toBe("cooperative")
      expect(lineage(env.run(id))).toMatchObject({
        lastEnd: "suspended",
        journal: 1,
        claimJournal: 0,
      })
      expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
      expect(lineage(lastClaim(env, id))).toMatchObject({
        claimJournal: 1,
        stallDeaths: 0,
        stallYields: 0,
      })
      const delivering = headerPuts(env).find(
        (item) => item.executionId?.S === id && item.cancel?.S === "delivering",
      )
      expect(lineage(delivering)).toMatchObject({ journal: 1, claimJournal: 1 })
      expect(env.run(id).terminalKind?.S).toBe("complete")
    }).pipe(Effect.provide(live, { local: true }))
  },
)

it.effect("a withdrawal handoff records interrupt, whatever the body time", () => {
  const env = memory({ ...config, ...routes })
  const started = Deferred.makeUnsafe<void>()
  const registration = Flow.toLayer(() =>
    Effect.gen(function* () {
      yield* step("a")
      yield* Deferred.succeed(started, undefined)
      return yield* Effect.never
    }),
  )
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const scope = yield* Scope.make()
    yield* Layer.buildWithScope(registration, scope)
    const id = yield* Flow.execute({ id: "withdrawn" }, { discard: true })
    const fiber = yield* driver.drive(env.ticket("run", id)).pipe(Effect.forkScoped)
    yield* Deferred.await(started)
    // Well past minBodyMs, short of the deadline.
    yield* TestClock.adjust(config.activationSliceMs - config.handoffReserveMs - 50)
    expect(env.run(id).state?.S).toBe("running")
    yield* Scope.close(scope, Exit.void)
    expect(yield* Fiber.join(fiber)).toBe("yielded")
    expect(lineage(env.run(id))).toMatchObject({ lastEnd: "interrupt", journal: 1 })
  }).pipe(Effect.scoped, Effect.provide(env.backend, { local: true }))
})

it.effect(
  "a claim whose registration is withdrawn before the body starts records interrupt",
  () => {
    const env = memory({ ...config, ...routes })
    const registration = Flow.toLayer(() => Effect.succeed("done"))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const scope = yield* Scope.make()
      yield* Layer.buildWithScope(registration, scope)
      const id = yield* Flow.execute({ id: "unregistered" }, { discard: true })
      // The claim's own write withdraws the registration as it commits.
      env.faults.beforeWrite = (items) =>
        items.some((item) => entity(item) === "Wf1Execution" && item.state?.S === "running")
          ? Scope.close(scope, Exit.void)
          : Effect.void
      expect(yield* driver.drive(env.ticket("run", id))).toBe("yielded")
      expect(claimPuts(env, id)).toHaveLength(1)
      expect(env.run(id).state?.S).toBe("ready")
      expect(lineage(env.run(id))).toMatchObject({
        lastOwner: lastClaim(env, id).owner?.S,
        lastEnd: "interrupt",
        journal: 0,
        claimJournal: 0,
      })
    }).pipe(Effect.scoped, Effect.provide(env.backend, { local: true }))
  },
)

it.effect("a body's signal to its own execution restates the marker under its fence", () => {
  const env = memory({ ...config, ...routes })
  const live = Flow.toLayer((_, executionId) =>
    Effect.gen(function* () {
      yield* step("a")
      yield* step("b")
      yield* Flow.resume(executionId)
      yield* DurableDeferred.await(gate)
      return "done"
    }),
  ).pipe(Layer.provideMerge(env.backend))
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const id = yield* Flow.execute({ id: "self" }, { discard: true })
    expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
    const signalled = headerPuts(env).find(
      (item) =>
        item.executionId?.S === id && item.state?.S === "running" && item.pending?.S === "explicit",
    )
    expect(lineage(signalled)).toMatchObject({ journal: 2, claimJournal: 0 })
  }).pipe(Effect.provide(live, { local: true }))
})
