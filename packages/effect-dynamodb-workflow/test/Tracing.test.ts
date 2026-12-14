import { it } from "@effect/vitest"
import { Deferred, Effect, Fiber, Layer, Option, Schema, Tracer } from "effect"
import { TestClock } from "effect/testing"
import {
  Activity,
  DurableClock,
  DurableDeferred,
  DurableQueue,
  Workflow,
  WorkflowEngine,
} from "effect/workflow"
import { ConsumedCapacity } from "effect-dynamodb"
import { expect } from "vitest"
import { DynamoWorkflow, WorkflowDriver } from "../src/index.js"
import { digestTarget, target } from "../src/internal/Storage.js"
import { config, entity, memory, route } from "./helpers/Memory.js"
import { recordedSpan, recordingTracer, spanContext } from "./helpers/RecordingTracer.js"

const workflow = (name: string) =>
  Workflow.make(name, {
    payload: { id: Schema.String },
    success: Schema.String,
    error: Schema.String,
    idempotencyKey: ({ id }) => id,
  })

const Task = workflow("TracedTask")
const Child = workflow("TracedChild")
const Answer = DurableDeferred.make("answer", { success: Schema.String })
const settings = { ...config, routes: { TracedTask: route, TracedChild: route } }
const capacity = ConsumedCapacity.layer()
const admit = () => Task.execute({ id: "private input" }, { discard: true })
const callback = (id: string) =>
  DurableDeferred.succeed(Answer, {
    token: DurableDeferred.tokenFromExecutionId(Answer, { workflow: Task, executionId: id }),
    value: "callback answer",
  })

const link = (role: string, span: Tracer.Span) => ({
  ...spanContext(span),
  external: true,
  role,
})

function descendsFrom(span: Tracer.Span, ancestor: Tracer.Span): boolean {
  const parent = Option.getOrUndefined(span.parent)
  return parent === ancestor || (parent?._tag === "Span" && descendsFrom(parent, ancestor))
}

it.effect("links admission and the clock wake while keeping replay beneath the driver span", () => {
  const env = memory(settings)
  const traces = recordingTracer()
  const live = Task.toLayer(() =>
    Effect.gen(function* () {
      yield* Activity.make({ name: "trace-activity", execute: Effect.void })
      yield* DurableClock.sleep({ name: "trace-timer", duration: "50 millis" })
      return "done"
    }),
  ).pipe(Layer.provideMerge(env.backend))
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const id = yield* admit().pipe(Effect.withSpan("Submit", { sampled: false }))
    const origin = traces.latest("TracedTask.execute")
    expect(env.run(id).originTrace?.M).toMatchObject({
      traceId: { S: origin.traceId },
      spanId: { S: origin.spanId },
      sampled: { BOOL: false },
    })
    expect(origin.traceId).not.toBe("noop")
    expect(origin.spanId).not.toBe("noop")
    // Joining under a different span leaves the successful admission's context in place.
    expect(yield* admit()).toBe(id)
    yield* TestClock.adjust(23)
    const sweep = yield* driver
      .sweep({ maxPages: 40 })
      .pipe(Effect.withSpan("First sweep"), Effect.provide(capacity, { local: true }))
    expect(sweep.advanced).toBe(1)
    const first = traces.latest("Workflow.Activate")
    const digest = yield* digestTarget(target({ workflowName: Task._tag, executionId: id }))
    expect(recordedSpan(first)).toMatchObject({
      sampled: false,
      parent: spanContext(traces.latest("First sweep")),
      links: [link("origin", origin)],
    })
    expect(Object.fromEntries(first.attributes)).toEqual({
      "workflow.name": Task._tag,
      "workflow.target": digest,
      "workflow.revision": "1",
      "workflow.reason": "run",
      "workflow.epoch": 1,
      "workflow.delay_ms": 23,
    })
    expect(first.traceId).not.toBe(origin.traceId)
    expect(origin.sampled).toBe(false)
    for (const name of [
      "Workflow.Claim",
      "Workflow.Replay",
      "trace-activity",
      "Workflow.RecordActivity",
      "WorkflowEngine.scheduleClock",
      "Workflow.Park",
    ]) {
      const span = traces.latest(name)
      expect(span, name).toBeDefined()
      expect(descendsFrom(span, first), name).toBe(true)
      expect(span.sampled, name).toBe(false)
    }
    for (const span of traces.spans.filter((span) => descendsFrom(span, first))) {
      expect(span.sampled, span.name).toBe(false)
    }
    yield* TestClock.adjust(50)
    expect(yield* driver.drive(env.ticket("clock", id))).toBe("advanced")
    yield* TestClock.adjust(37)
    expect(yield* driver.drive(env.ticket("run", id)).pipe(Effect.withSpan("Second sweep"))).toBe(
      "advanced",
    )
    const second = recordedSpan(traces.latest("Workflow.Activate"))
    expect(second.sampled).toBe(true)
    expect(second.parent).toEqual(spanContext(traces.latest("Second sweep")))
    expect(second.attributes).toMatchObject({
      "workflow.reason": "wake",
      "workflow.epoch": 2,
      "workflow.delay_ms": 37,
    })
    expect(second.links).toEqual([
      link("origin", origin),
      link("previous", first),
      link("signal", traces.latest("Workflow.FireClock")),
    ])
  }).pipe(
    Effect.provide(live, { local: true }),
    Effect.provideService(Tracer.Tracer, traces.tracer),
  )
})

it.effect("chains a deadline handoff and a takeover under separate driver spans", () => {
  const env = memory({ ...settings, skewMs: 10 })
  const replacementSettings = { ...settings, skewMs: 20 }
  const traces = recordingTracer()
  const firstStarted = Deferred.makeUnsafe<void>()
  const secondStarted = Deferred.makeUnsafe<void>()
  let attempts = 0
  const live = Task.toLayer(() =>
    Effect.suspend(() => {
      attempts++
      const started = attempts === 1 ? firstStarted : secondStarted
      return Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))
    }),
  ).pipe(Layer.provideMerge(env.backend))
  const replacement = Task.toLayer(() => Effect.succeed("done")).pipe(
    Layer.provideMerge(env.store.layer(replacementSettings).pipe(Layer.provide(env.layer))),
  )
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const id = yield* admit().pipe(Effect.withSpan("Submit", { sampled: false }))
    const origin = traces.latest("TracedTask.execute")
    const drive = (name: string) => driver.drive(env.ticket("run", id)).pipe(Effect.withSpan(name))
    const firstDriver = yield* drive("Deadline").pipe(Effect.forkScoped)
    yield* Deferred.await(firstStarted)
    const first = traces.latest("Workflow.Activate")
    yield* TestClock.adjust(config.activationSliceMs - config.handoffReserveMs)
    expect(yield* Fiber.join(firstDriver)).toBe("yielded")

    yield* TestClock.adjust(19)
    const secondDriver = yield* drive("Handoff").pipe(Effect.forkScoped)
    yield* Deferred.await(secondStarted)
    const second = traces.latest("Workflow.Activate")
    expect(recordedSpan(second)).toMatchObject({
      attributes: { "workflow.reason": "handoff", "workflow.epoch": 2, "workflow.delay_ms": 19 },
      parent: spanContext(traces.latest("Handoff")),
      links: [link("origin", origin), link("previous", first)],
    })
    yield* Fiber.interrupt(secondDriver)
    expect(env.run(id).state?.S).toBe("running")
    yield* Task.resume(id).pipe(Effect.withSpan("Operator"))
    const pending = traces.latest("Workflow.Resume")
    const leaseUntil = Number(env.run(id).leaseUntil!.N)
    yield* TestClock.setTime(leaseUntil + replacementSettings.skewMs + 31)
    expect(
      yield* WorkflowDriver.use((driver) => driver.drive(env.ticket("run", id))).pipe(
        Effect.withSpan("Recovery"),
        Effect.provide(replacement, { local: true }),
      ),
    ).toBe("advanced")
    expect(recordedSpan(traces.latest("Workflow.Activate"))).toMatchObject({
      attributes: { "workflow.reason": "takeover", "workflow.epoch": 3, "workflow.delay_ms": 31 },
      parent: spanContext(traces.latest("Recovery")),
      sampled: false,
      links: [link("origin", origin), link("previous", second), link("signal", pending)],
    })
  }).pipe(
    Effect.scoped,
    Effect.provide(live, { local: true }),
    Effect.provideService(Tracer.Tracer, traces.tracer),
  )
})

it.effect.each([true, false])(
  "uses sampled=%s from the explicit resume of a failure suspension",
  (sampled) => {
    const env = memory(settings)
    const traces = recordingTracer()
    let failed = true
    const live = Task.annotate(Workflow.SuspendOnFailure, true)
      .toLayer(() =>
        Effect.suspend(() => (failed ? Effect.fail("failed") : Effect.succeed("done"))),
      )
      .pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* admit().pipe(Effect.withSpan("Submit", { sampled: false }))
      yield* driver.drive(env.ticket("run", id))
      const first = traces.latest("Workflow.Activate")
      expect(env.run(id).failedPark?.BOOL).toBe(true)
      yield* callback(id)
      expect(env.rows("DueWork")).toHaveLength(0)
      failed = false
      yield* Task.resume(id).pipe(Effect.withSpan("Operator", { sampled }))
      const signal = traces.latest("Workflow.Resume")
      expect(descendsFrom(signal, traces.latest("Operator"))).toBe(true)
      expect(signal.sampled).toBe(sampled)
      expect(
        yield* driver
          .drive(env.ticket("run", id))
          .pipe(Effect.withSpan("Driver", { sampled: !sampled })),
      ).toBe("advanced")
      expect(recordedSpan(traces.latest("Workflow.Activate"))).toMatchObject({
        sampled,
        parent: spanContext(traces.latest("Driver")),
        attributes: { "workflow.reason": "wake", "workflow.epoch": 2 },
        links: [
          link("origin", traces.latest("TracedTask.execute")),
          link("previous", first),
          link("signal", signal),
        ],
      })
    }).pipe(
      Effect.provide(live, { local: true }),
      Effect.provideService(Tracer.Tracer, traces.tracer),
    )
  },
)

it.effect.each(["running", "parked"] as const)(
  "links a callback that signals a %s execution",
  (state) => {
    const env = memory(settings)
    const traces = recordingTracer()
    const parkPlanned = Deferred.makeUnsafe<void>()
    const releasePark = Deferred.makeUnsafe<void>()
    const live = Task.toLayer(() => DurableDeferred.await(Answer)).pipe(
      Layer.provideMerge(env.backend),
    )
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* admit()
      if (state === "running") {
        env.faults.beforeWrite = (items) => {
          if (!items.some((row) => entity(row) === "Wf1Execution" && row.state?.S === "parked"))
            return Effect.void
          env.faults.beforeWrite = undefined
          return Deferred.succeed(parkPlanned, undefined).pipe(
            Effect.andThen(Deferred.await(releasePark)),
          )
        }
      }
      const first = yield* driver.drive(env.ticket("run", id)).pipe(Effect.forkScoped)
      if (state === "running") yield* Deferred.await(parkPlanned)
      else expect(yield* Fiber.join(first)).toBe("advanced")
      expect(env.run(id).state?.S).toBe(state)
      const previous = traces.latest("Workflow.Activate")
      yield* callback(id).pipe(Effect.withSpan("Callback service"))
      const signal = traces.latest("Workflow.CompleteDeferred")
      expect(descendsFrom(signal, traces.latest("Callback service"))).toBe(true)
      if (state === "running") {
        expect(env.run(id).pendingTrace?.M?.spanId?.S).toBe(signal.spanId)
        yield* Deferred.succeed(releasePark, undefined)
        yield* TestClock.adjust(90)
        expect(yield* Fiber.join(first)).toBe("advanced")
      }
      expect(env.run(id).state?.S).toBe("ready")
      expect(env.rows("DueWork")[0]?.signalTrace?.M?.spanId?.S).toBe(signal.spanId)
      expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
      const resumed = recordedSpan(traces.latest("Workflow.Activate"))
      expect(resumed.attributes["workflow.reason"]).toBe("wake")
      expect(resumed.links).toEqual([
        link("origin", traces.latest("TracedTask.execute")),
        link("previous", previous),
        link("signal", signal),
      ])
      expect(env.run(id).pendingTrace).toBeUndefined()
    }).pipe(
      Effect.scoped,
      Effect.provide(live, { local: true }),
      Effect.provideService(Tracer.Tracer, traces.tracer),
    )
  },
)

it.effect.each(["ready", "parked", "unsafe"] as const)(
  "links interrupt cleanup from %s and samples only if the interrupt schedules cleanup",
  (mode) => {
    const env = memory(settings)
    const traces = recordingTracer()
    const live = Task.toLayer(() => DurableDeferred.await(Answer)).pipe(
      Layer.provideMerge(env.backend),
    )
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* admit().pipe(Effect.withSpan("Submit", { sampled: false }))
      const origin = traces.latest("TracedTask.execute")
      yield* TestClock.adjust(11)
      if (mode !== "ready") yield* driver.drive(env.ticket("run", id))
      const previous = mode === "ready" ? undefined : traces.latest("Workflow.Activate")
      const interrupt =
        mode === "unsafe"
          ? WorkflowEngine.WorkflowEngine.use((engine) => engine.interruptUnsafe(Task, id))
          : Task.interrupt(id)
      yield* interrupt.pipe(Effect.withSpan("Cancel request", { sampled: true }))
      const signal = traces.latest(
        mode === "unsafe" ? "Workflow.HardInterrupt" : "Workflow.Interrupt",
      )
      expect(descendsFrom(signal, traces.latest("Cancel request"))).toBe(true)
      expect(signal.sampled).toBe(true)
      yield* TestClock.adjust(17)
      const ticket = env.ticket(mode === "unsafe" ? "settle" : "run", id)
      expect(
        yield* driver
          .drive(ticket)
          .pipe(
            Effect.withSpan("Cleanup driver", { sampled: false }),
            Effect.provide(capacity, { local: true }),
          ),
      ).toBe("advanced")
      const cleanup = traces.latest("Workflow.Activate")
      expect(recordedSpan(cleanup)).toMatchObject({
        sampled: mode !== "ready",
        parent: spanContext(traces.latest("Cleanup driver")),
        attributes: {
          "workflow.reason": "cleanup",
          "workflow.epoch": mode === "ready" ? 1 : 2,
          "workflow.delay_ms": mode === "ready" ? 28 : 17,
        },
        links: [
          link("origin", origin),
          ...(previous ? [link("previous", previous)] : []),
          link("signal", signal),
        ],
      })
      expect(env.run(id).activationTrace?.M?.spanId?.S).toBe(cleanup.spanId)
      if (mode === "unsafe")
        expect(descendsFrom(traces.latest("Workflow.SettleHardStop"), cleanup)).toBe(true)
    }).pipe(
      Effect.provide(live, { local: true }),
      Effect.provideService(Tracer.Tracer, traces.tracer),
    )
  },
)

it.effect.each([true, false])(
  "honors child admission tracing enabled=%s and links the parent wake to child-result delivery",
  (enabled) => {
    const env = memory(settings)
    const traces = recordingTracer()
    const live = Layer.merge(
      Task.toLayer(({ id }) => Child.execute({ id }).pipe(Effect.withTracerEnabled(enabled))),
      Child.toLayer(() => Effect.succeed("child result")),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const parentId = yield* admit().pipe(Effect.withSpan("Submit", { sampled: false }))
      const origin = traces.latest("TracedTask.execute")
      expect(yield* driver.drive(env.ticket("run", parentId))).toBe("advanced")
      const parent = traces.latest("Workflow.Activate")
      expect(parent.sampled).toBe(false)
      expect(env.run(parentId).state?.S).toBe("parked")
      const childId = yield* Child.executionId({ id: "private input" })
      expect(env.run(childId).originTrace?.M?.spanId?.S).toBe(enabled ? parent.spanId : undefined)
      expect(
        yield* driver.drive(env.ticket("run", childId)).pipe(Effect.withSpan("Child driver")),
      ).toBe("advanced")
      const child = traces.latest("Workflow.Activate")
      expect(recordedSpan(child)).toMatchObject({
        parent: spanContext(traces.latest("Child driver")),
        sampled: !enabled,
        links: enabled ? [link("origin", parent)] : [],
      })
      expect(
        yield* driver.drive(env.ticket("in", childId)).pipe(Effect.withSpan("Delivery driver")),
      ).toBe("advanced")
      const signal = traces.latest("Workflow.DeliverInbound")
      expect(descendsFrom(signal, traces.latest("Delivery driver"))).toBe(true)
      expect(yield* driver.drive(env.ticket("run", parentId))).toBe("advanced")
      expect(recordedSpan(traces.latest("Workflow.Activate")).links).toEqual([
        link("origin", origin),
        link("previous", parent),
        link("signal", signal),
      ])
    }).pipe(
      Effect.provide(live, { local: true }),
      Effect.provideService(Tracer.Tracer, traces.tracer),
    )
  },
)

it.effect("omits the signal context restored from an untraced durable queue producer", () => {
  const env = memory(settings)
  const traces = recordingTracer()
  const queue = DurableQueue.make({
    name: "TracedJobs",
    payload: { id: Schema.String },
    success: Schema.String,
    idempotencyKey: ({ id }) => id,
  })
  const live = Layer.merge(
    Task.toLayer((payload) => DurableQueue.process(queue, payload)),
    DynamoWorkflow.queueConsumer(queue, () => Effect.succeed("processed")),
  ).pipe(Layer.provideMerge(env.backend))
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const id = yield* admit()
    expect(yield* driver.drive(env.ticket("run", id)).pipe(Effect.withTracerEnabled(false))).toBe(
      "advanced",
    )
    expect(env.run(id).state?.S).toBe("parked")
    expect(yield* driver.drive(env.ticket("queue"))).toBe("advanced")
    expect(traces.latest("Workflow.QueueHandler").traceId).toBe("noop")
    expect(env.rows("DueWork").find((row) => row.kind?.S === "run")?.signalTrace).toBeUndefined()
    expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
    expect(recordedSpan(traces.latest("Workflow.Activate")).links).toEqual([
      link("origin", traces.latest("TracedTask.execute")),
    ])
    expect((yield* Task.poll(id)).pipe(Option.getOrThrow)._tag).toBe("Complete")
  }).pipe(
    Effect.provide(live, { local: true }),
    Effect.provideService(Tracer.Tracer, traces.tracer),
  )
})

it.effect("ignores stored link contexts containing either Effect no-op identifier", () => {
  const env = memory(settings)
  const traces = recordingTracer()
  const live = Task.toLayer(() => DurableDeferred.await(Answer)).pipe(
    Layer.provideMerge(env.backend),
  )
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const id = yield* admit()
    yield* driver.drive(env.ticket("run", id))
    const origin = traces.latest("TracedTask.execute")
    const previous = env.run(id).activationTrace!.M!
    previous.spanId = { S: "noop" }
    yield* callback(id)
    const ready = env.rows("DueWork").find((row) => row.kind?.S === "run")!
    ready.signalTrace!.M!.traceId = { S: "noop" }
    expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
    expect(recordedSpan(traces.latest("Workflow.Activate")).links).toEqual([link("origin", origin)])
  }).pipe(
    Effect.provide(live, { local: true }),
    Effect.provideService(Tracer.Tracer, traces.tracer),
  )
})

it.effect(
  "reads a legacy header with no context and starts linking from its first traced claim",
  () => {
    const env = memory(settings)
    const traces = recordingTracer()
    const live = Task.toLayer(() => DurableDeferred.await(Answer)).pipe(
      Layer.provideMerge(env.backend),
    )
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* admit()
      delete env.run(id).originTrace
      expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
      const first = traces.latest("Workflow.Activate")
      expect(first.links).toEqual([])
      yield* callback(id).pipe(Effect.withSpan("Callback"))
      const signal = traces.latest("Workflow.CompleteDeferred")
      const drive = (executionId: string) =>
        driver
          .drive(env.ticket("run", executionId))
          .pipe(Effect.withSpan("Driver", { sampled: false }))
      expect(yield* drive(id)).toBe("advanced")
      expect(recordedSpan(traces.latest("Workflow.Activate"))).toMatchObject({
        sampled: false,
        parent: spanContext(traces.latest("Driver")),
        links: [link("previous", first), link("signal", signal)],
      })
      const sampledId = yield* Task.execute({ id: "sampled order" }, { discard: true }).pipe(
        Effect.withSpan("Submit", { sampled: true }),
      )
      expect(yield* drive(sampledId)).toBe("advanced")
      expect(recordedSpan(traces.latest("Workflow.Activate"))).toMatchObject({
        sampled: true,
        parent: spanContext(traces.latest("Driver")),
      })
    }).pipe(
      Effect.provide(live, { local: true }),
      Effect.provideService(Tracer.Tracer, traces.tracer),
    )
  },
)
