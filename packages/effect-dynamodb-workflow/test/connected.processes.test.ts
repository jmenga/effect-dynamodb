import { it } from "@effect/vitest"
import { Cause, Effect, Exit, Layer, Option, Schema } from "effect"
import { PersistedQueue } from "effect/persistence"
import { DurableDeferred, WorkflowEngine } from "effect/workflow"
import { expect } from "vitest"
import { DynamoWorkflow, WorkflowDriver } from "../src/index.js"
import { workId } from "../src/internal/Protocol.js"
import { describeConnected, fixture, until } from "./helpers/Connected.js"
import { layout, timings } from "./helpers/ConnectedClient.js"
import { worker } from "./helpers/Processes.js"
import type { recordedSpan } from "./helpers/RecordingTracer.js"
import { Callback, handler, Job, routes } from "./helpers/WorkerWorkflows.js"

const setup = () => fixture(DynamoWorkflow.makeStore(layout), { ...timings, routes })
const input = (id: string) => ({ id, mode: "apply", value: "original" })

describeConnected("Workflow recovery across OS processes", () => {
  it.live("links a cold driver takeover to the activation committed by a killed process", () =>
    Effect.gen(function* () {
      const env = yield* setup()
      const starter = yield* worker(env.name, { action: "start", ...input("trace"), trace: true })
      const id = String((yield* starter.wait("done")).value)
      const spans = (process: Effect.Success<ReturnType<typeof worker>>) => {
        const event = process.events.filter(({ name }) => name === "traces").at(-1)
        return event?.value as ReturnType<typeof recordedSpan>[]
      }
      const context = ({ spanId, traceId, sampled }: ReturnType<typeof recordedSpan>) => ({
        spanId,
        traceId,
        sampled,
      })
      const origin = spans(starter).find(({ name }) => name === "Job.execute")!
      yield* starter.kill
      const first = yield* worker(env.name, {
        action: "drive",
        hint: yield* env.run(Job._tag, id),
        barrier: { at: "after", transition: "claim" },
        trace: true,
      })
      yield* first.wait("barrier")
      const started = spans(first).find(({ name }) => name === "Workflow.Activate")!
      expect(started).toMatchObject({
        parent: context(spans(first).find(({ name }) => name === "Process.drive")!),
        attributes: { "workflow.reason": "run", "workflow.epoch": 1 },
        links: [{ ...context(origin), role: "origin", external: true }],
      })
      expect(yield* first.kill).toBe("SIGKILL")
      const stopped = yield* env.header(id)
      expect(stopped.activationTrace?.M).toEqual({
        traceId: { S: started.traceId },
        spanId: { S: started.spanId },
        sampled: { BOOL: started.sampled },
      })
      yield* until(
        Effect.sync(() => Date.now()),
        (now) => now > Number(stopped.leaseUntil?.N) + timings.skewMs,
      )
      const second = yield* worker(env.name, {
        action: "drive",
        hint: yield* env.run(Job._tag, id),
        trace: true,
      })
      expect(first.pid).not.toBe(second.pid)
      expect((yield* second.wait("done")).value).toBe("advanced")
      const recovered = spans(second).find(({ name }) => name === "Workflow.Activate")!
      expect(recovered.traceId).not.toBe(started.traceId)
      expect(recovered).toMatchObject({
        parent: context(spans(second).find(({ name }) => name === "Process.drive")!),
        attributes: { "workflow.reason": "takeover", "workflow.epoch": 2 },
        links: [
          { ...context(origin), role: "origin", external: true },
          { ...context(started), role: "previous", external: true },
        ],
      })
    }).pipe(Effect.scoped),
  )

  it.live.each(["before", "after"] as const)("kills the owner %s RecordActivity", (at) =>
    Effect.gen(function* () {
      const env = yield* setup()
      const starter = yield* worker(env.name, { action: "start", ...input(at) })
      const id = String((yield* starter.wait("done")).value)
      expect(yield* starter.kill).toBe("SIGKILL")
      const first = yield* worker(env.name, {
        action: "drive",
        hint: yield* env.run(Job._tag, id),
        sink: true,
        ...(at === "after" && { barrier: { at, transition: "record" } }),
      })
      const calls = []
      const applied = new Set<string>()
      const firstCall = yield* first.wait("apply")
      calls.push(firstCall)
      applied.add(firstCall.key!)
      if (at === "after") {
        yield* first.release("apply")
        yield* first.wait("barrier")
      }
      expect(yield* first.kill).toBe("SIGKILL")
      expect(yield* env.rows("ActivityExit")).toHaveLength(at === "before" ? 0 : 1)
      const stopped = yield* env.header(id)
      yield* until(
        Effect.sync(() => Date.now()),
        (now) => now > Number(stopped.leaseUntil?.N) + timings.skewMs,
      )
      const second = yield* worker(env.name, {
        action: "drive",
        hint: yield* env.run(Job._tag, id),
        sink: true,
      })
      expect(first.pid).not.toBe(second.pid)
      if (at === "before") {
        const repeated = yield* second.wait("apply")
        calls.push(repeated)
        applied.add(repeated.key!)
        yield* second.release("apply")
      }
      expect((yield* second.wait("done")).value).toBe("advanced")
      expect(calls.map(({ attempt, key }) => [attempt, key])).toEqual(
        at === "before"
          ? [
              [1, firstCall.key],
              [1, firstCall.key],
            ]
          : [[1, firstCall.key]],
      )
      expect(applied.size).toBe(1)
      expect(second.events.filter((event) => event.name === "apply")).toHaveLength(
        at === "before" ? 1 : 0,
      )
      expect(yield* env.rows("ActivityExit")).toHaveLength(1)
      expect(yield* env.rows("RunResult")).toHaveLength(1)
      expect((yield* env.header(id)).epoch?.N).toBe("2")
    }).pipe(Effect.scoped),
  )

  it.live("races two independent claim transactions against the same generation", () =>
    Effect.gen(function* () {
      const env = yield* setup()
      const starter = yield* worker(env.name, { action: "start", ...input("race") })
      const id = String((yield* starter.wait("done")).value)
      const hint = yield* env.run(Job._tag, id)
      const [one, two] = yield* Effect.all(
        [1, 2].map(() =>
          worker(env.name, {
            action: "drive",
            hint,
            barrier: { at: "before", transition: "claim" },
          }),
        ),
        { concurrency: 2 },
      )
      yield* Effect.all([one!.wait("barrier"), two!.wait("barrier")], { concurrency: 2 })
      yield* Effect.all([one!.release("barrier"), two!.release("barrier")], { concurrency: 2 })
      const outcomes = yield* Effect.all([one!.wait("done"), two!.wait("done")], { concurrency: 2 })
      expect(outcomes.map(({ value }) => value).sort()).toEqual(["advanced", "stale"])
      expect(
        [...one!.events, ...two!.events].filter(({ name }) => name === "handler"),
      ).toHaveLength(1)
      expect((yield* env.header(id)).epoch?.N).toBe("1")
      expect(yield* env.rows("ActivityExit")).toHaveLength(1)
    }).pipe(Effect.scoped),
  )

  it.live("restarts admission after killing the starter immediately after Start committed", () =>
    Effect.gen(function* () {
      const env = yield* setup()
      const first = yield* worker(env.name, {
        action: "start",
        ...input("admission"),
        barrier: { at: "after", transition: "start" },
      })
      expect((yield* first.wait("barrier")).value).toBe(3)
      expect(yield* first.kill).toBe("SIGKILL")
      const saved = yield* env.rows("Invocation")
      const other = yield* worker(env.name, {
        action: "start",
        ...input("admission"),
        mode: "plain",
        value: "different",
      })
      const id = String((yield* other.wait("done")).value)
      expect(yield* env.rows("Invocation")).toEqual(saved)
      expect((yield* env.header(id)).state?.S).toBe("ready")
      expect(yield* env.rows("DueWork")).toHaveLength(1)
    }).pipe(Effect.scoped),
  )

  it.live("converges concurrent admissions with different revisions and payloads", () =>
    Effect.gen(function* () {
      const env = yield* setup()
      const [one, two] = yield* Effect.all(
        ["1", "2"].map((revision) =>
          worker(env.name, {
            action: "start",
            ...input("revision-race"),
            mode: "plain",
            value: `revision-${revision}`,
            revision,
            barrier: { at: "before", transition: "start" },
          }),
        ),
        { concurrency: 2 },
      )
      yield* Effect.all([one!.wait("barrier"), two!.wait("barrier")], { concurrency: 2 })
      yield* Effect.all([one!.release("barrier"), two!.release("barrier")], { concurrency: 2 })
      const [first, second] = yield* Effect.all([one!.wait("done"), two!.wait("done")], {
        concurrency: 2,
      })
      expect(first.value).toBe(second.value)
      const id = String(first.value)
      const invocation = yield* env.rows("Invocation")
      expect(invocation).toHaveLength(1)
      const revision = invocation[0]?.handlerRevision?.S
      expect(["1", "2"]).toContain(revision)
      expect((yield* env.header(id)).handlerRevision?.S).toBe(revision)
      expect(yield* env.rows("DueWork")).toHaveLength(1)
      const drive = yield* worker(env.name, {
        action: "drive",
        hint: yield* env.run(Job._tag, id),
        revision: revision!,
      })
      expect((yield* drive.wait("done")).value).toBe("advanced")
      const registered = handler(
        () => Effect.void,
        () => Effect.void,
      ).pipe(
        Layer.provideMerge(
          env.backend({ routes: { Job: { current: revision!, supported: ["1", "2"] } } }),
        ),
      )
      expect(yield* Job.execute(input("revision-race")).pipe(Effect.provide(registered))).toBe(
        `revision-${revision}`,
      )
    }).pipe(Effect.scoped),
  )

  it.live.each([
    { transition: "record", mode: "apply" },
    { transition: "renew", mode: "hold" },
    { transition: "park", mode: "wait" },
    { transition: "finish", mode: "plain" },
    { transition: "start", mode: "detached" },
    { transition: "signal", mode: "signal" },
  ] as const)(
    "rejects the old owner's sampled $transition after a new process takes over",
    ({ transition, mode }) =>
      Effect.gen(function* () {
        const env = yield* setup()
        const value = yield* Job.executionId(input("external-signal-target"))
        const starter = yield* worker(env.name, { action: "start", ...input(mode), mode, value })
        const id = String((yield* starter.wait("done")).value)
        const old = yield* worker(env.name, {
          action: "drive",
          hint: yield* env.run(Job._tag, id),
          frozenTime: Date.now(),
          barrier: { at: "before", transition },
          sink: transition === "renew",
        })
        yield* old.wait("barrier")
        expect((yield* env.header(id)).epoch?.N).toBe("1")
        const lease = Number((yield* env.header(id)).leaseUntil?.N)
        yield* until(
          Effect.sync(() => Date.now()),
          (now) => now > lease + timings.skewMs,
        )
        const successor = yield* worker(env.name, {
          action: "drive",
          hint: yield* env.run(Job._tag, id),
          barrier: { at: "after", transition: "claim" },
        })
        yield* successor.wait("barrier")
        expect((yield* env.header(id)).epoch?.N).toBe("2")
        yield* old.release("barrier")
        expect((yield* old.wait("sent")).value).toBe("TransactionCanceledException")
        expect(yield* env.rows("Invocation")).toHaveLength(1)
        expect(yield* env.rows("DeferredExit")).toHaveLength(0)
        expect(yield* env.rows("ActivityExit")).toHaveLength(0)
        expect(yield* env.rows("RunResult")).toHaveLength(0)
        expect((yield* env.header(id)).epoch?.N).toBe("2")
        yield* successor.kill
        yield* old.kill
      }).pipe(Effect.scoped),
  )

  it.live("accepts a request sampled before expiry when no takeover has committed", () =>
    Effect.gen(function* () {
      const env = yield* setup()
      const starter = yield* worker(env.name, { action: "start", ...input("pre-takeover") })
      const id = String((yield* starter.wait("done")).value)
      const old = yield* worker(env.name, {
        action: "drive",
        hint: yield* env.run(Job._tag, id),
        frozenTime: Date.now(),
        barrier: { at: "before", transition: "record" },
      })
      yield* old.wait("barrier")
      const lease = Number((yield* env.header(id)).leaseUntil?.N)
      yield* until(
        Effect.sync(() => Date.now()),
        (now) => now > lease + timings.skewMs,
      )
      yield* old.release("barrier")
      expect((yield* old.wait("sent")).value).toBe("committed")
      expect(yield* env.rows("ActivityExit")).toHaveLength(1)
      expect((yield* env.header(id)).epoch?.N).toBe("1")
    }).pipe(Effect.scoped),
  )

  it.live(
    "recovers ready work, a dead owner, a positive sleep and scheduled retry using cold scheduled invocations",
    () =>
      Effect.gen(function* () {
        const env = yield* setup()
        const ids: Record<string, string> = {}
        const start = (mode: string) =>
          Effect.gen(function* () {
            const starter = yield* worker(env.name, {
              action: "start",
              id: mode,
              mode,
              value: mode,
            })
            ids[mode] = String((yield* starter.wait("done")).value)
            expect(starter.events.some(({ name }) => name === "dropped-hint")).toBe(true)
            yield* starter.kill
          })
        for (const mode of ["plain", "apply", "sleep"]) yield* start(mode)
        const owner = yield* worker(env.name, {
          action: "drive",
          hint: yield* env.run(Job._tag, ids.apply!),
          sink: true,
        })
        yield* owner.wait("apply")
        yield* owner.kill

        const parkThroughSchedule = (executionId: string) =>
          worker(env.name, {
            action: "scheduled",
            barrier: { at: "after", transition: "park", executionId },
            sweep: { maxPages: 40, maxClaims: 40, concurrency: 1 },
          })
        const sleeper = yield* parkThroughSchedule(ids.sleep!)
        yield* sleeper.wait("barrier")
        const sleepClock = (yield* env.rows("ClockEntry")).find(
          (row) => row.executionId?.S === ids.sleep,
        )
        expect(sleepClock?.state?.S).toBe("pending")
        expect(Number(sleepClock?.deadline?.N)).toBeGreaterThan(0)
        expect(yield* sleeper.kill).toBe("SIGKILL")

        yield* start("retry")
        const initial = yield* parkThroughSchedule(ids.retry!)
        yield* initial.wait("barrier")
        const firstClocks = yield* env.rows("ClockEntry")
        const retryClock = firstClocks.find((row) => row.executionId?.S === ids.retry)
        expect(retryClock?.state?.S).toBe("pending")
        expect(
          (yield* env.rows("ActivityExit")).some(
            (row) =>
              row.executionId?.S === ids.retry &&
              row.activityName?.S === "try" &&
              row.attempt?.N === "1",
          ),
        ).toBe(true)
        yield* initial.kill

        const attempts = initial.events
          .filter(({ name }) => name === "attempt")
          .map(({ attempt }) => attempt)
        const deadlines = new Map(
          [sleepClock!, retryClock!].map((row) => [row.clockId?.S, row.deadline?.N]),
        )
        for (let pass = 0; pass < 8; pass++) {
          const next = yield* worker(env.name, {
            action: "scheduled",
            sweep: { maxPages: 40, maxClaims: 64, concurrency: 4 },
          })
          yield* next.wait("done")
          attempts.push(
            ...next.events.filter(({ name }) => name === "attempt").map(({ attempt }) => attempt),
          )
          yield* next.kill
          if ((yield* env.rows("Execution")).every((row) => row.state?.S === "terminal")) break
        }
        expect(attempts).toEqual([1, 2])
        const clocks = yield* env.rows("ClockEntry")
        expect(clocks).toHaveLength(2)
        for (const row of clocks) {
          expect(row.state?.S).toBe("fired")
          if (deadlines.has(row.clockId?.S))
            expect(row.deadline?.N).toBe(deadlines.get(row.clockId?.S))
        }
        expect((yield* env.header(ids.apply!)).epoch?.N).toBe("2")
        expect((yield* env.rows("Execution")).map((row) => row.state?.S)).toEqual(
          Array(4).fill("terminal"),
        )
      }).pipe(Effect.scoped),
  )

  it.live.each(["terminal-success", "terminal-failure"] as const)(
    "runs a fresh finalizer activity after %s wins cooperative cancellation on DynamoDB",
    (mode) =>
      Effect.gen(function* () {
        const env = yield* setup()
        const starter = yield* worker(env.name, { action: "start", ...input(mode), mode })
        const id = String((yield* starter.wait("done")).value)
        yield* Job.interrupt(id).pipe(Effect.provide(env.backend()))
        const next = yield* worker(env.name, {
          action: "drive",
          hint: yield* env.run(Job._tag, id),
        })
        expect((yield* next.wait("done")).value).toBe("advanced")
        expect(next.events.find(({ name }) => name === "terminal-finalizer")?.value).toBe(
          mode === "terminal-success" ? "Success" : "Failure",
        )
        expect((yield* env.header(id)).state?.S).toBe("terminal")
        expect((yield* env.header(id)).cancelChildren?.BOOL).toBe(false)
        expect(yield* env.rows("ActivityExit")).toHaveLength(1)
      }).pipe(Effect.scoped),
  )

  it.live.each(["before", "after"] as const)(
    "preserves the queue item at the %s-ack window of a generic workflow take",
    (at) =>
      Effect.gen(function* () {
        const env = yield* setup()
        yield* Effect.gen(function* () {
          const queue = yield* PersistedQueue.make({ name: "nested", schema: Schema.String })
          yield* queue.offer("work", { id: "one" })
        }).pipe(Effect.provide(env.backend()))
        const starter = yield* worker(env.name, {
          action: "start",
          ...input(at),
          mode: "nested-take",
        })
        const id = String((yield* starter.wait("done")).value)
        const owner = yield* worker(env.name, {
          action: "drive",
          hint: yield* env.run(Job._tag, id),
          frozenTime: Date.now(),
          barrier: { at, transition: "ack" },
        })
        const observed = yield* owner.wait("barrier", "done")
        if (observed.name === "barrier") {
          if (at === "before") {
            yield* WorkflowEngine.WorkflowEngine.use((engine) =>
              engine.interruptUnsafe(Job, id),
            ).pipe(Effect.provide(env.backend()))
            expect((yield* env.header(id)).state?.S).toBe("hardStop")
            yield* owner.release("barrier")
            yield* owner.wait("sent", "done")
          } else {
            expect(yield* env.rows("ActivityExit")).toHaveLength(0)
          }
        } else {
          expect(observed.value).toBe("advanced")
          expect(owner.events.some(({ name }) => name === "take-refused")).toBe(true)
        }
        expect(yield* owner.kill).toBe("SIGKILL")
        expect((yield* env.rows("QueueItem"))[0]).toMatchObject({
          state: { S: "pending" },
          attempts: { N: "0" },
        })
      }).pipe(Effect.scoped),
  )

  it.live.each([
    "cleanup",
    "cleanup-linked",
    "cleanup-detached",
    "cleanup-offer",
    "cleanup-callback",
  ] as const)(
    "replays deposited cooperative cleanup after the finalizer owner dies in %s",
    (mode) =>
      Effect.gen(function* () {
        const env = yield* setup()
        const starter = yield* worker(env.name, {
          action: "start",
          ...input(mode),
          mode,
        })
        const id = String((yield* starter.wait("done")).value)
        const drive = yield* worker(env.name, {
          action: "drive",
          hint: yield* env.run(Job._tag, id),
        })
        expect((yield* drive.wait("done")).value).toBe("advanced")
        expect((yield* env.header(id)).state?.S).toBe("parked")
        yield* Job.interrupt(id).pipe(Effect.provide(env.backend()))
        const cleaning = yield* worker(env.name, {
          action: "drive",
          hint: yield* env.run(Job._tag, id),
          sink: true,
        })
        yield* cleaning.wait("cleanup")
        expect((yield* env.header(id)).cancel?.S).toBe("delivering")
        yield* DurableDeferred.succeed(Callback, {
          token: DurableDeferred.tokenFromExecutionId(Callback, { workflow: Job, executionId: id }),
          value: "too late",
        }).pipe(Effect.provide(env.backend()))
        expect(yield* cleaning.kill).toBe("SIGKILL")
        expect(yield* env.rows("ActivityExit")).toHaveLength(0)
        const lease = Number((yield* env.header(id)).leaseUntil?.N)
        yield* until(
          Effect.sync(() => Date.now()),
          (now) => now > lease + timings.skewMs,
        )
        const next = yield* worker(env.name, {
          action: "drive",
          hint: yield* env.run(Job._tag, id),
        })
        expect((yield* next.wait("done")).value).toBe("advanced")
        expect(next.events.filter(({ name }) => name === "cleanup")).toHaveLength(1)
        expect(next.events.filter(({ name }) => name === "callback-body")).toHaveLength(0)
        expect((yield* env.rows("ActivityExit")).map((row) => row.activityName?.S)).toEqual([
          "cancel-cleanup",
        ])
        expect(yield* env.rows("Execution")).toHaveLength(1)
        expect(yield* env.rows("ChildOf")).toHaveLength(0)
        expect(yield* env.rows("QueueItem")).toHaveLength(0)
        expect(yield* env.rows("DeferredExit")).toHaveLength(1)
        const header = yield* env.header(id)
        expect(header.cancelChildren?.BOOL).toBe(true)
        expect(header.state?.S).toBe("terminal")
      }).pipe(Effect.scoped),
  )

  it.live("settles after killing the revoker and never replays a handler", () =>
    Effect.gen(function* () {
      const env = yield* setup()
      const starter = yield* worker(env.name, { action: "start", ...input("revoked") })
      const id = String((yield* starter.wait("done")).value)
      const old = yield* env.run(Job._tag, id)
      const finishing = yield* worker(env.name, {
        action: "drive",
        hint: old,
        frozenTime: Date.now(),
        barrier: { at: "before", transition: "finish" },
      })
      yield* finishing.wait("barrier")
      const revoke = yield* worker(env.name, {
        action: "revoke",
        id,
        noHandler: true,
        barrier: { at: "after", transition: "hardStop" },
      })
      yield* revoke.wait("barrier")
      yield* revoke.kill
      yield* finishing.release("barrier")
      expect((yield* finishing.wait("sent")).value).toBe("TransactionCanceledException")
      yield* finishing.kill
      yield* Effect.gen(function* () {
        expect(yield* Job.poll(id)).toEqual(Option.none())
      }).pipe(Effect.provide(env.backend()))
      const hint = yield* env.ticket(workId("settle", { workflowName: Job._tag, executionId: id }))
      const [one, two] = yield* Effect.all(
        [hint, hint].map((hint) => worker(env.name, { action: "drive", hint, noHandler: true })),
        { concurrency: 2 },
      )
      const results = yield* Effect.all([one!.wait("done"), two!.wait("done")], { concurrency: 2 })
      expect(results.map(({ value }) => value).sort()).toEqual(["advanced", "stale"])
      yield* Effect.gen(function* () {
        const driver = yield* WorkflowDriver
        expect(yield* driver.drive(old)).toBe("stale")
        const result = Option.getOrThrow(yield* Job.poll(id))
        expect(
          result._tag === "Complete" &&
            Exit.isFailure(result.exit) &&
            Cause.hasInterruptsOnly(result.exit.cause),
        ).toBe(true)
      }).pipe(Effect.provide(env.backend()))
      expect(yield* env.rows("RunResult")).toHaveLength(1)
      expect((yield* env.rows("DueWork")).map((row) => row.kind?.S).sort()).toEqual(["in", "out"])
    }).pipe(Effect.scoped),
  )
})
