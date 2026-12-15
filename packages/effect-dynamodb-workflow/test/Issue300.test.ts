import { it } from "@effect/vitest"
import { Deferred, Effect, Exit, Fiber, Layer, Schema } from "effect"
import { TestClock } from "effect/testing"
import { Activity, Workflow } from "effect/workflow"
import { expect } from "vitest"
import { WorkflowOwnershipLost } from "../src/Errors.js"
import { WorkflowDriver } from "../src/index.js"
import type { Header } from "../src/internal/Definitions.js"
import { settings } from "../src/internal/Protocol.js"
import { hasOwner, lost, type Owner, sampleOwner } from "../src/internal/Storage.js"
import { config, entity, memory, route } from "./helpers/Memory.js"

const Task = Workflow.make("Task", {
  payload: { id: Schema.String },
  success: Schema.String,
  error: Schema.String,
  idempotencyKey: ({ id }) => id,
})

// #300: a header read sent before a renewal and answered after the renewal
// commits carries the old leaseUntil. Once the clock passes that old lease the
// same owner and epoch still hold the renewed lease, so the read is no loss.
// The activation slice is longer than the lease so one activation can outlive
// the lease it was claimed with.
const timings = { ...config, skewMs: 10, activationSliceMs: 5000 }

it.effect("keeps a same-epoch owner when a delayed header read returns a pre-renewal lease", () => {
  const env = memory({ ...timings, routes: { Task: route } })
  const started = Deferred.makeUnsafe<void>()
  const finish = Deferred.makeUnsafe<void>()
  const held = Deferred.makeUnsafe<void>()
  const releaseRead = Deferred.makeUnsafe<void>()
  let leaseAtRead: string | undefined
  const live = Task.toLayer(() =>
    Activity.make({
      name: "long",
      success: Schema.String,
      execute: Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(finish)),
        Effect.as("done"),
      ),
    }),
  ).pipe(Layer.provideMerge(env.backend))
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const id = yield* Task.execute({ id: "stale-read" }, { discard: true })
    const drive = yield* driver.drive(env.ticket("run", id)).pipe(Effect.forkScoped)
    yield* Deferred.await(started)
    const claimed = env.run(id)
    expect(claimed.epoch?.N).toBe("1")
    const lease1 = Number(claimed.leaseUntil?.N)
    expect(lease1).toBe(timings.leaseMs)
    // Hold the answer of the next read of the header alone: its result was
    // computed before the hold, so it carries the lease as it stood then.
    env.faults.afterSnapshot = (input) => {
      const items = input.TransactItems ?? []
      const key = items[0]?.Get?.Key
      if (items.length !== 1 || key?.pk?.S !== claimed.pk?.S || key?.sk?.S !== claimed.sk?.S)
        return Effect.void
      env.faults.afterSnapshot = undefined
      leaseAtRead = env.run(id).leaseUntil?.N
      return Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(releaseRead)))
    }
    // Step virtual time until the watch loop sends that read, before any renewal.
    let wall = 0
    while (!Deferred.isDoneUnsafe(held)) {
      expect(wall).toBeLessThan(timings.renewMs)
      yield* TestClock.adjust(1)
      wall += 1
      yield* Effect.sleep(1).pipe(TestClock.withLive)
    }
    expect(leaseAtRead).toBe(String(lease1))
    // Let the heartbeat renew while the read is in flight, until wall + skew
    // has passed the lease the read carries.
    let renewed = lease1
    while (wall + timings.skewMs < lease1 + 50) {
      const step = timings.renewMs - (wall % timings.renewMs)
      yield* TestClock.adjust(step)
      wall += step
      const expected = wall + timings.leaseMs
      yield* Effect.gen(function* () {
        while (Number(env.run(id).leaseUntil?.N) !== expected) yield* Effect.sleep(1)
      }).pipe(Effect.timeout(2000), TestClock.withLive)
      renewed = expected
    }
    expect(drive.pollUnsafe()).toBeUndefined()
    expect(wall + timings.skewMs).toBeGreaterThan(lease1)
    expect(renewed - timings.skewMs).toBeGreaterThan(wall + timings.handoffReserveMs)
    expect(env.run(id)).toMatchObject({ epoch: { N: "1" }, state: { S: "running" } })
    // The old answer arrives: same owner, same epoch, a lease the clock has passed.
    yield* Deferred.succeed(releaseRead, undefined)
    yield* Effect.sleep(20).pipe(TestClock.withLive)
    expect(drive.pollUnsafe()).toBeUndefined()
    yield* Deferred.succeed(finish, undefined)
    expect(yield* Fiber.join(drive)).toBe("advanced")
    expect(env.run(id).epoch?.N).toBe("1")
    expect(env.run(id).state?.S).toBe("terminal")
    // No second claim: headers were written only at submission (epoch 0) and
    // by the one claim (epoch 1).
    const epochs = env.table.requests
      .filter(({ command }) => command === "TransactWriteItems")
      .flatMap(({ input }) => input.TransactItems ?? [])
      .flatMap(({ Put }) => (entity(Put?.Item) === "Wf1Execution" ? [Put?.Item?.epoch?.N] : []))
    expect(new Set(epochs)).toEqual(new Set(["0", "1"]))
    expect(yield* Task.execute({ id: "stale-read" })).toBe("done")
  }).pipe(
    Effect.ensuring(Deferred.succeed(releaseRead, undefined)),
    Effect.scoped,
    Effect.provide(live, { local: true }),
  )
})

// The read-side check as every owner check runs it: sample this owner's
// confirmed lease, then hold the header read to it.
const checkHeader = (row: Header, owner: Owner) =>
  Effect.gen(function* () {
    const s = yield* settings({ ...timings, routes: { Task: route } })
    const margin = yield* sampleOwner(owner, s, "Watch")
    if (!hasOwner(row, owner, margin, s.skewMs)) return yield* lost(owner, "Watch")
    return margin
  })

// Claimed at 0 with lease 1000, then renewed: the confirmed lease is 2000.
const renewedOwner = (): Owner => ({
  key: { workflowName: "Task", executionId: "fence" },
  owner: "owner-a",
  epoch: 1,
  runId: "run-a",
  open: true,
  journal: { claim: 0, count: 0 },
  safeUntil: 2000 - timings.skewMs,
  clockAnchor: { wall: 0, mono: 0n },
})

const header = (fields: Partial<Header>): Header => ({
  workflowName: "Task",
  executionId: "fence",
  revision: 3,
  state: "running",
  owner: "owner-a",
  epoch: 1,
  leaseUntil: 1000,
  ...fields,
})

const isLost = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) &&
  exit.cause.reasons.some((r) => r._tag === "Fail" && r.error instanceof WorkflowOwnershipLost)

it.effect(
  "holds a pre-renewal header to the confirmed lease only for the same owner and epoch",
  () =>
    Effect.gen(function* () {
      // Past the lease the stale read carries, inside the confirmed one.
      yield* TestClock.adjust(1500)
      const owner = renewedOwner()
      expect(yield* checkHeader(header({}), owner)).toBe(1500 + timings.skewMs)
      // Another epoch, another owner or a row no longer running is still a loss,
      // whatever lease that row carries.
      for (const row of [
        header({ epoch: 2 }),
        header({ epoch: 2, leaseUntil: 9000 }),
        header({ epoch: 0, leaseUntil: 9000 }),
        header({ owner: "owner-b", leaseUntil: 9000 }),
        header({ state: "parked" }),
        header({ leaseUntil: undefined }),
      ])
        expect(isLost(yield* Effect.exit(checkHeader(row, owner)))).toBe(true)
      // Leniency never reaches past the confirmed lease.
      expect(hasOwner(header({}), owner, 2000, timings.skewMs)).toBe(false)
      expect(hasOwner(header({}), owner, 1999, timings.skewMs)).toBe(true)
    }),
)

it.effect("loses a same-epoch owner once its confirmed lease has expired", () =>
  Effect.gen(function* () {
    const owner = renewedOwner()
    // The confirmed lease minus skew has passed: a stale and a current read
    // of the same owner and epoch are both a loss.
    yield* TestClock.adjust(2000 - timings.skewMs)
    expect(isLost(yield* Effect.exit(checkHeader(header({}), owner)))).toBe(true)
    expect(isLost(yield* Effect.exit(checkHeader(header({ leaseUntil: 2000 }), owner)))).toBe(true)
  }),
)
