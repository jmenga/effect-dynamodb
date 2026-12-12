import { it } from "@effect/vitest"
import { Cause, Clock, Deferred, Duration, Effect, Exit, Fiber, Layer, Schema } from "effect"
import { PersistedQueue } from "effect/persistence"
import { DurableDeferred, DurableQueue } from "effect/workflow"
import { expect } from "vitest"
import { DynamoWorkflow, WorkflowDriver } from "../src/index.js"
import { itemId, queueKey, workId } from "../src/internal/Protocol.js"
import { describeConnected, fixture, until } from "./helpers/Connected.js"
import { layout, lostReply, puts, timings } from "./helpers/ConnectedClient.js"
import { frozenAt } from "./helpers/ControlledClock.js"
import { worker } from "./helpers/Processes.js"
import {
  History,
  historyHandler,
  populateHistory,
  protectedCount,
} from "./helpers/ProtectedQueue.js"
import { handler, Job, Jobs, routes } from "./helpers/WorkerWorkflows.js"

const store = DynamoWorkflow.makeStore(layout)
const setup = () => fixture(store, { ...timings, routes })
const registration = handler(
  () => Effect.void,
  () => Effect.void,
)
const input = (id: string) => ({ id, mode: "queue", value: id })
const persisted = (maxAttempts = 2) =>
  PersistedQueue.make({ name: "raw", schema: Schema.NumberFromString, maxAttempts })

describeConnected("Persisted queue on DynamoDB", () => {
  it.live(
    "limits cleanup of retained workflow-owned queue entries and reaches an eligible tail",
    () =>
      Effect.gen(function* () {
        const env = yield* fixture(DynamoWorkflow.makeStore({ shards: 1, slices: 1 }), {
          ...timings,
          routes: { History: routes.Job },
        })
        const live = historyHandler().pipe(Layer.provideMerge(env.backend()))
        yield* Effect.gen(function* () {
          yield* populateHistory((id) => env.run(History._tag, id), Effect.sleep(1))
          const settled = (yield* env.rows("DueWork")).filter(
            (row) => row.kind?.S === "queueCompleted",
          )
          expect(settled).toHaveLength(protectedCount + 1)
          yield* until(
            env.raw.query({
              TableName: env.name,
              IndexName: "workflowDue",
              KeyConditionExpression: "duePk = :pk",
              ExpressionAttributeValues: { ":pk": settled[0]!.duePk! },
            }),
            (page) => page.Count === protectedCount + 1,
          )
          yield* Effect.sleep(timings.skewMs + 1)
          const raw = yield* PersistedQueue.PersistedQueueStore
          const ttl = { timeToLive: Duration.zero, failedTimeToLive: undefined }
          yield* raw.cleanup(ttl)
          expect(yield* env.rows("QueueItem")).toHaveLength(protectedCount + 1)
          yield* raw.cleanup(ttl)
          const remaining = yield* env.rows("QueueItem")
          expect(remaining).toHaveLength(protectedCount)
          expect(remaining.every((row) => row.itemId?.S !== "tail")).toBe(true)
        }).pipe(Effect.provide(live, { local: true }))
      }).pipe(Effect.scoped),
  )

  it.live(
    "kills the upstream worker between deferred completion and ack, reconciling a lost successor ack",
    () =>
      Effect.gen(function* () {
        const env = yield* fixture(store, { ...timings, routes, retentionMs: 0 })
        const live = Layer.merge(
          registration,
          DynamoWorkflow.queueConsumer(Jobs, () => Effect.succeed("duplicate")),
        ).pipe(Layer.provideMerge(env.backend()))
        yield* Effect.gen(function* () {
          const driver = yield* WorkflowDriver
          const id = yield* Job.execute(input("original"), { discard: true })
          yield* driver.drive(yield* env.run(Job._tag, id))
          const old = yield* worker(env.name, {
            action: "queue",
            barrier: { at: "before", transition: "ack" },
          })
          yield* old.wait("queue-call")
          yield* old.wait("barrier")
          expect(yield* old.kill).toBe("SIGKILL")
          const before = (yield* env.rows("QueueItem"))[0]!
          const exit = (yield* env.rows("DeferredExit"))[0]
          expect(exit).toBeDefined()
          expect(before.state?.S).toBe("processing")
          yield* until(
            Effect.sync(() => Date.now()),
            (now) => now > Number(before.leaseUntil?.N) + timings.skewMs,
          )
          let lost = 0
          env.faults.hook = (edge, request) =>
            edge === "after" &&
            puts(request, "QueueItem").some((row) => row.state?.S === "completed") &&
            lost++ === 0
              ? Effect.fail(lostReply())
              : Effect.void
          const ticket = yield* env.ticket(
            itemId(queueKey(before.queueName!.S!, before.itemId!.S!)),
          )
          expect(yield* driver.drive(ticket)).toBe("advanced")
          expect(yield* driver.drive(ticket)).toBe("stale")
          expect(lost).toBe(1)
          expect(yield* env.rows("DeferredExit")).toEqual([exit])
          expect(yield* env.rows("QueueItem")).toMatchObject([
            {
              state: { S: "completed" },
              attempts: { N: "2" },
              claimEpoch: { N: "2" },
            },
          ])
          expect(yield* env.rows("QueueOrder")).toHaveLength(0)
          yield* driver.drive(yield* env.run(Job._tag, id))
          expect(yield* Job.execute(input("original"))).toBe("original")
          const raw = yield* PersistedQueue.PersistedQueueStore
          yield* Effect.sleep(timings.skewMs + 1)
          yield* raw.cleanup({ timeToLive: Duration.zero, failedTimeToLive: undefined })
          expect(yield* env.rows("QueueItem")).toHaveLength(1)
          const key = { workflowName: Job._tag, executionId: id }
          yield* driver.drive(yield* env.ticket(workId("in", key)))
          yield* driver.drive(yield* env.ticket(workId("out", key)))
          expect(yield* driver.forget(key)).toBe("marked")
          yield* raw.cleanup({ timeToLive: Duration.zero, failedTimeToLive: undefined })
          expect(yield* env.rows("QueueItem")).toHaveLength(0)
        }).pipe(Effect.provide(live))
      }).pipe(Effect.scoped),
  )

  it.live(
    "replicates the upstream worker, redelivers the item, and rejects the old deferred write",
    () =>
      Effect.gen(function* () {
        const env = yield* setup()
        const live = registration.pipe(Layer.provideMerge(env.backend()))
        yield* Effect.gen(function* () {
          const driver = yield* WorkflowDriver
          const id = yield* Job.execute(input("replicated"), { discard: true })
          yield* driver.drive(yield* env.run(Job._tag, id))
          const row = (yield* env.rows("QueueItem"))[0]!
          const deferred = DurableDeferred.make(`DurableQueue/Jobs/${row.itemId?.S}`, {
            success: Schema.String,
          })
          const token = DurableDeferred.tokenFromExecutionId(deferred, {
            workflow: Job,
            executionId: id,
          })
          const first = yield* Deferred.make<void>()
          const second = yield* Deferred.make<void>()
          const oldReturn = yield* Deferred.make<void>()
          const newReturn = yield* Deferred.make<void>()
          const stale = yield* Deferred.make<Exit.Exit<void>>()
          let calls = 0
          const renewStarted = yield* Deferred.make<void>()
          const releaseRenewal = yield* Deferred.make<void>()
          let firstOwner: string | undefined
          env.faults.hook = (edge, request) => {
            const current = puts(request, "QueueItem")[0]
            if (current?.state?.S !== "processing" || current.claimEpoch?.N !== "1")
              return Effect.void
            const claiming = request.TransactItems?.some(({ ConditionCheck }) =>
              ConditionCheck?.Key?.pk?.S?.includes("Wf1QueueOrder"),
            )
            if (edge === "after" && claiming) firstOwner = current.owner?.S
            if (edge !== "before" || claiming || current.owner?.S !== firstOwner) return Effect.void
            return Deferred.succeed(renewStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseRenewal)),
            )
          }

          // Stall the watchdog independently of wall time and renewal. This
          // models an old handler returning before its watchdog gets CPU.
          const clock = yield* Clock.Clock
          const stalled: Clock.Clock = {
            currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
            currentTimeMillis: clock.currentTimeMillis,
            currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
            currentTimeNanos: clock.currentTimeNanos,
            monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
            monotonicTimeNanos: clock.monotonicTimeNanos,
            sleep: (duration) =>
              Duration.toMillis(duration) <= timings.watchMs ? Effect.never : clock.sleep(duration),
          }
          yield* DurableQueue.makeWorker(
            Jobs,
            () =>
              Effect.gen(function* () {
                if (++calls === 1) {
                  yield* Deferred.succeed(first, undefined)
                  yield* Deferred.await(oldReturn)
                  const exit = yield* DurableDeferred.done(deferred, {
                    token,
                    exit: Exit.succeed("old"),
                  }).pipe(Effect.exit)
                  yield* Deferred.succeed(stale, exit)
                  return "old"
                }
                yield* Deferred.succeed(second, undefined)
                yield* Deferred.await(newReturn)
                return "new"
              }),
            { concurrency: 2 },
          ).pipe(Effect.provideService(Clock.Clock, stalled), Effect.forkScoped)
          yield* Effect.addFinalizer(() =>
            Effect.all(
              [
                Deferred.succeed(releaseRenewal, undefined),
                Deferred.succeed(oldReturn, undefined),
                Deferred.succeed(newReturn, undefined),
              ],
              { discard: true },
            ),
          )
          yield* Deferred.await(first).pipe(Effect.timeout("5 seconds"))
          expect((yield* env.rows("QueueItem"))[0]?.claimEpoch?.N).toBe("1")
          yield* Deferred.await(renewStarted).pipe(Effect.timeout("5 seconds"))
          yield* Deferred.await(second).pipe(Effect.timeout("10 seconds"))
          yield* Deferred.succeed(releaseRenewal, undefined)
          yield* Deferred.succeed(oldReturn, undefined)
          const refused = yield* Deferred.await(stale)
          expect(Exit.isFailure(refused) && Cause.hasDies(refused.cause)).toBe(true)
          expect(yield* env.rows("DeferredExit")).toHaveLength(0)
          expect(yield* env.rows("QueueItem")).toMatchObject([
            { state: { S: "processing" }, claimEpoch: { N: "2" }, attempts: { N: "2" } },
          ])
          yield* Deferred.succeed(newReturn, undefined)
          yield* until(env.rows("QueueItem"), (rows) => rows[0]?.state?.S === "completed")
          yield* driver.drive(yield* env.run(Job._tag, id))
          expect(yield* Job.execute(input("replicated"))).toBe("new")
          expect(calls).toBe(2)
        }).pipe(Effect.provide(live))
      }).pipe(Effect.scoped),
  )

  it.live("rejects an old ack sent to DynamoDB after a successor has claimed its incarnation", () =>
    Effect.gen(function* () {
      const env = yield* setup()
      yield* Effect.gen(function* () {
        const queue = yield* persisted()
        yield* queue.offer(1, { id: "ack" })
        const prepared = yield* Deferred.make<void>()
        const send = yield* Deferred.make<void>()
        const successor = yield* Deferred.make<void>()
        const finish = yield* Deferred.make<void>()
        const wall = Date.now()
        const ns = BigInt(wall) * 1_000_000n
        const frozen: Clock.Clock = {
          currentTimeMillisUnsafe: () => wall,
          currentTimeMillis: Effect.succeed(wall),
          currentTimeNanosUnsafe: () => ns,
          currentTimeNanos: Effect.succeed(ns),
          monotonicTimeNanosUnsafe: () => 0n,
          monotonicTimeNanos: Effect.succeed(0n),
          sleep: () => Effect.never,
        }
        env.faults.hook = (edge, request) =>
          edge === "before" &&
          puts(request, "QueueItem").some(
            (row) => row.state?.S === "completed" && row.claimEpoch?.N === "1",
          )
            ? Deferred.succeed(prepared, undefined).pipe(
                Effect.andThen(Deferred.await(send)),
                Effect.asVoid,
              )
            : Effect.void
        const old = yield* queue
          .take(() => Effect.void)
          .pipe(Effect.provideService(Clock.Clock, frozen), Effect.result, Effect.forkScoped)
        yield* Deferred.await(prepared)
        const next = yield* queue
          .take(() =>
            Deferred.succeed(successor, undefined).pipe(Effect.andThen(Deferred.await(finish))),
          )
          .pipe(Effect.provide(env.backend()), Effect.forkScoped)
        yield* Deferred.await(successor)
        yield* Deferred.succeed(send, undefined)
        expect(yield* Fiber.join(old)).toMatchObject({
          _tag: "Failure",
          failure: { cause: { _tag: "WorkflowOwnershipLost", epoch: 1 } },
        })
        expect(
          env.faults.refused.some((request) =>
            puts(request, "QueueItem").some(
              (row) => row.state?.S === "completed" && row.claimEpoch?.N === "1",
            ),
          ),
        ).toBe(true)
        yield* Deferred.succeed(finish, undefined)
        yield* Fiber.join(next)
        expect(yield* env.rows("QueueItem")).toMatchObject([
          { state: { S: "completed" }, claimEpoch: { N: "2" } },
        ])
      }).pipe(Effect.provide(env.backend()))
    }).pipe(Effect.scoped),
  )

  it.live(
    "exhausts a reclaimed final attempt, dead-letters decode failures, and redrives at the tail",
    () =>
      Effect.gen(function* () {
        const env = yield* setup()
        yield* Effect.gen(function* () {
          const queue = yield* persisted(1)
          const raw = yield* PersistedQueue.PersistedQueueStore
          const driver = yield* WorkflowDriver
          const claimed = yield* Deferred.make<void>()
          yield* queue.offer(1, { id: "exhaust" })
          yield* raw.offer({
            name: "raw",
            id: "poison",
            element: { invalid: true },
            isCustomId: true,
          })
          yield* queue.offer(2, { id: "following" })
          let firstClaim = false
          let lostExhaustion = 0
          env.faults.hook = (edge, request) => {
            if (
              edge === "after" &&
              puts(request, "QueueItem").some(
                (row) => row.itemId?.S === "exhaust" && row.state?.S === "failed",
              ) &&
              lostExhaustion++ === 0
            )
              return Effect.fail(lostReply())
            if (
              !puts(request, "QueueItem").some(
                (row) => row.itemId?.S === "exhaust" && row.state?.S === "processing",
              )
            )
              return Effect.void
            if (edge === "after") firstClaim = true
            return edge === "before" && firstClaim ? Effect.never : Effect.void
          }
          yield* queue
            .take(() => Deferred.succeed(claimed, undefined).pipe(Effect.andThen(Effect.never)))
            .pipe(Effect.forkScoped)
          yield* Deferred.await(claimed)
          const row = (yield* env.rows("QueueItem")).find((row) => row.itemId?.S === "exhaust")!
          yield* until(
            Effect.sync(() => Date.now()),
            (now) => now > Number(row.leaseUntil?.N) + timings.skewMs,
          )
          expect(yield* queue.take((value) => Effect.succeed(value))).toBe(2)
          expect(lostExhaustion).toBe(1)
          const failed = (yield* env.rows("QueueItem")).filter((row) => row.state?.S === "failed")
          expect(failed.map((row) => [row.itemId?.S, row.lastFailureKind?.S]).sort()).toEqual([
            ["exhaust", "exhausted"],
            ["poison", "decode"],
          ])
          env.faults.hook = undefined
          yield* queue.offer(3, { id: "delay", delay: Duration.seconds(10) })
          yield* queue.offer(4, { id: "following", deduplicate: "untilExecuted" })
          expect(yield* driver.redrive("raw", "exhaust")).toBe("reopened")
          expect(yield* queue.take((value) => Effect.succeed(value))).toBe(4)
          expect(yield* queue.take((value) => Effect.succeed(value))).toBe(1)
          const clock = yield* Clock.Clock
          const visible = Date.now() + 11_000
          expect(
            yield* queue
              .take((value) => Effect.succeed(value))
              .pipe(Effect.provideService(Clock.Clock, frozenAt(clock, visible))),
          ).toBe(3)
          yield* raw
            .cleanup({ timeToLive: Duration.zero, failedTimeToLive: Duration.zero })
            .pipe(Effect.provideService(Clock.Clock, frozenAt(clock, visible + timings.skewMs + 1)))
          expect(yield* env.rows("QueueItem")).toHaveLength(0)
          expect(yield* env.rows("QueueValue")).toHaveLength(0)
          expect(yield* env.rows("QueueOrder")).toHaveLength(0)
        }).pipe(Effect.provide(env.backend()))
      }).pipe(Effect.scoped),
  )
})

describeConnected("Interrupt-only durable queue handlers on DynamoDB", () => {
  it.live("processes B from B's hint despite an always-interrupting earlier item A", () =>
    Effect.gen(function* () {
      const env = yield* setup()
      const calls: string[] = []
      const live = Layer.merge(
        registration,
        DynamoWorkflow.queueConsumer(Jobs, ({ id }) =>
          Effect.suspend(() => {
            calls.push(id)
            return id === "A" ? Effect.interrupt : Effect.succeed("processed B")
          }),
        ),
      ).pipe(Layer.provideMerge(env.backend()))
      yield* Effect.gen(function* () {
        const driver = yield* WorkflowDriver
        const a = yield* Job.execute(input("A"), { discard: true })
        yield* driver.drive(yield* env.run(Job._tag, a))
        const b = yield* Job.execute(input("B"), { discard: true })
        yield* driver.drive(yield* env.run(Job._tag, b))
        const items = yield* env.rows("QueueItem")
        const aItem = items.find((row) => row.seq?.N === "1")!
        const bItem = items.find((row) => row.seq?.N === "2")!
        const bHint = yield* env.ticket(itemId(queueKey(bItem.queueName!.S!, bItem.itemId!.S!)))

        expect(yield* driver.drive(bHint)).toBe("yielded")
        expect(
          (yield* env.rows("QueueItem")).find((row) => row.itemId?.S === aItem.itemId?.S),
        ).toMatchObject({ state: { S: "pending" }, attempts: { N: "0" } })
        for (let i = 0; i < 4 && !calls.includes("B"); i++) yield* driver.drive(bHint)
        expect(calls).toEqual(["A", "B"])
        expect(yield* driver.drive(yield* env.run(Job._tag, b))).toBe("advanced")
        expect(yield* Job.execute(input("B"))).toBe("processed B")
      }).pipe(Effect.provide(live, { local: true }))
    }).pipe(Effect.scoped),
  )

  it.live.each(["finite", "upstream"] as const)(
    "settles work after a %s handler interrupts",
    (kind) =>
      Effect.gen(function* () {
        const env = yield* setup()
        let calls = 0
        const live = Layer.merge(
          registration,
          DynamoWorkflow.queueConsumer(Jobs, () =>
            Effect.suspend(() => (++calls === 1 ? Effect.interrupt : Effect.succeed("retried"))),
          ),
        ).pipe(Layer.provideMerge(env.backend()))
        yield* Effect.gen(function* () {
          const driver = yield* WorkflowDriver
          const id = yield* Job.execute(input(kind), { discard: true })
          yield* driver.drive(yield* env.run(Job._tag, id))
          // DurableQueue chooses a hashed item ID. Read the actual due-work key.
          const queueTicket = Effect.gen(function* () {
            const rows = yield* env.rows("DueWork")
            return yield* env.ticket(rows.find((row) => row.kind?.S === "queue")!.workId!.S!)
          })
          if (kind === "finite") {
            expect(yield* driver.drive(yield* queueTicket).pipe(Effect.exit)).toMatchObject({
              _tag: "Success",
              value: "yielded",
            })
            expect(yield* env.rows("DeferredExit")).toHaveLength(0)
            expect((yield* env.rows("QueueItem"))[0]).toMatchObject({
              state: { S: "pending" },
              attempts: { N: "0" },
            })
            const next = yield* queueTicket
            const [item] = yield* env.rows("QueueItem")
            yield* until(
              Effect.sync(() => Date.now()),
              (now) => now >= Number(item?.dueAt?.N),
            )
            expect(yield* driver.drive(next)).toBe("advanced")
          } else {
            yield* DurableQueue.makeWorker(Jobs, () => Effect.interrupt).pipe(Effect.forkScoped)
            yield* until(env.rows("QueueItem"), (rows) => rows[0]?.state?.S === "completed")
            expect(yield* env.rows("DeferredExit")).toHaveLength(1)
          }
          expect(yield* driver.drive(yield* env.run(Job._tag, id))).toBe("advanced")
          expect((yield* env.header(id)).state?.S).toBe("terminal")
          expect(yield* Job.poll(id)).toMatchObject({
            _tag: "Some",
            value: {
              _tag: "Complete",
              exit: kind === "finite" ? { _tag: "Success", value: "retried" } : { _tag: "Failure" },
            },
          })
        }).pipe(Effect.provide(live))
      }).pipe(Effect.scoped),
  )
})

describeConnected("Queue redrive races on DynamoDB", () => {
  for (const next of ["replacement incarnation", "later failed delivery"] as const) {
    it.live(`keeps the ${next} failed when a stale redrive reaches DynamoDB`, () =>
      Effect.gen(function* () {
        const env = yield* setup()
        yield* Effect.gen(function* () {
          const driver = yield* WorkflowDriver
          const queue = yield* persisted(1)
          const failDelivery = () => queue.take(() => Effect.fail("failed")).pipe(Effect.flip)
          yield* queue.offer(1, { id: "same" })
          expect(yield* failDelivery()).toBe("failed")
          const planned = yield* Deferred.make<void>()
          const send = yield* Deferred.make<void>()
          env.faults.hook = (phase, request) => {
            if (phase !== "before" || puts(request, "QueueSequence").length === 0)
              return Effect.void
            env.faults.hook = undefined
            return Deferred.succeed(planned, undefined).pipe(Effect.andThen(Deferred.await(send)))
          }
          const delayed = yield* driver.redrive("raw", "same").pipe(Effect.forkScoped)
          yield* Deferred.await(planned)
          if (next === "replacement incarnation") {
            yield* queue.offer(2, { id: "same", deduplicate: "untilExecuted" })
          } else {
            expect(yield* driver.redrive("raw", "same")).toBe("reopened")
          }
          expect(yield* failDelivery()).toBe("failed")
          const successor = yield* env.rows("QueueItem")
          expect(successor[0]?.state?.S).toBe("failed")
          yield* Deferred.succeed(send, undefined)
          expect(yield* Fiber.join(delayed)).toBe("ineligible")
          expect(yield* env.rows("QueueItem")).toEqual(successor)
        }).pipe(Effect.provide(env.backend()))
      }).pipe(Effect.scoped),
    )
  }
})
