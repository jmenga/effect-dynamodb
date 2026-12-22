import { createHash } from "node:crypto"
import type { AttributeValue, TransactWriteItem } from "@aws-sdk/client-dynamodb"
import { it } from "@effect/vitest"
import {
  Cause,
  Clock,
  Context,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Logger,
  Metric,
  Option,
  Schema,
  Tracer,
} from "effect"
import { TestClock } from "effect/testing"
import { Activity, DurableClock, DurableDeferred, Workflow, WorkflowEngine } from "effect/workflow"
import {
  BlobStore,
  Compression,
  ConcurrentModification,
  ConsumedCapacity,
  DynamoClient,
  DynamoError,
  DynamoModel,
  DynamoSchema,
  DynamoValidationError,
  Entity,
  EventStore,
  Expression,
  Offload,
  ShardLayouts,
  Table,
  type TableConfig,
  Transaction,
  ValidationError,
} from "effect-dynamodb"
import * as ZlibCompression from "effect-dynamodb/compression/zlib"
import { describe, expect } from "vitest"
import { classifyError } from "../../effect-dynamodb/src/DynamoClient.js"
import { transactionCanceled } from "../../effect-dynamodb/test/helpers/DynamoExpressions.js"
import { ActivationHook, DynamoWorkflow, type Options, WorkflowDriver } from "../src/index.js"
import { HandlerFailed, internalsOf } from "../src/internal/HookInternals.js"
import { Archive, Documents, Files, history, Recorded } from "./helpers/HookStreams.js"
import { config, entity, memory, route } from "./helpers/Memory.js"
import { recordedSpan, recordingTracer, spanContext } from "./helpers/RecordingTracer.js"

type Item = Record<string, AttributeValue>

const n = (item: Item | undefined, field: string) =>
  item?.[field]?.N === undefined ? undefined : Number(item[field]!.N)

const AppSchema = DynamoSchema.make({ name: "app", version: 1 })
const Displaced = Entity.make({
  entityType: "Displaced",
  model: Schema.Struct({
    id: Schema.String,
    epoch: Schema.Number,
    owner: Schema.String,
    disposition: Schema.String,
  }),
  primaryKey: {
    pk: { field: "pk", composite: ["id"] },
    sk: { field: "sk", composite: ["epoch"] },
  },
})
const Slot = Entity.make({
  entityType: "Slot",
  model: Schema.Struct({ id: Schema.String, slot: Schema.String }),
  primaryKey: { pk: { field: "pk", composite: ["id"] }, sk: { field: "sk", composite: [] } },
  unique: { slot: ["slot"] },
})
const Versioned = Entity.make({
  entityType: "Versioned",
  model: Schema.Struct({ id: Schema.String, note: Schema.String }),
  primaryKey: { pk: { field: "pk", composite: ["id"] }, sk: { field: "sk", composite: [] } },
  versioned: true,
})
const Retained = Entity.make({
  entityType: "Retained",
  model: Schema.Struct({ id: Schema.String, note: Schema.String }),
  primaryKey: { pk: { field: "pk", composite: ["id"] }, sk: { field: "sk", composite: [] } },
  versioned: { retain: true },
})
const AppTable = Table.make({
  schema: AppSchema,
  entities: { Displaced, Slot, Versioned, Retained },
})
const Undeclared = Entity.make({
  entityType: "Undeclared",
  model: Schema.Struct({ id: Schema.String }),
  primaryKey: { pk: { field: "pk", composite: ["id"] }, sk: { field: "sk", composite: [] } },
})
// Registers Undeclared on a table the hook doesn't declare.
Table.make({
  schema: DynamoSchema.make({ name: "other", version: 1 }),
  entities: { Undeclared },
})

const appDb = DynamoClient.make({
  entities: { Displaced, Slot, Versioned, Retained },
  tables: { AppTable },
})

const Flow = Workflow.make("HookFlow", {
  payload: { id: Schema.String },
  success: Schema.String,
  idempotencyKey: ({ id }) => id,
})
const Child = Workflow.make("HookChild", {
  payload: { id: Schema.String },
  success: Schema.String,
  idempotencyKey: ({ id }) => id,
})
const routes = { routes: { HookFlow: route, HookChild: route } }
const gate = DurableDeferred.make("hook-gate")
const done = (id: string) =>
  DurableDeferred.succeed(gate, {
    token: DurableDeferred.tokenFromExecutionId(gate, { workflow: Flow, executionId: id }),
    value: undefined,
  })

/** A store whose activation hook is `onActivation`, with an application table "app" beside it. */
function hooked(
  options: Options & { readonly activation: NonNullable<Options["activation"]> },
  onActivation: (
    activation: ActivationHook.Activation,
  ) => Effect.Effect<ActivationHook.Decision, unknown, DynamoClient | TableConfig>,
  hookOptions:
    | { readonly tables?: ReadonlyArray<Table.Table> }
    | ((store: DynamoWorkflow.Backend<never>) => {
        readonly tables?: ReadonlyArray<Table.Table>
      }) = {
    tables: [AppTable],
  },
  wrapHook: <A, E, R>(layer: Layer.Layer<A, E, R>) => Layer.Layer<A, E, R> = (layer) => layer,
) {
  const env = memory(options)
  const services = Layer.mergeAll(env.layer, AppTable.layer({ name: "app" }))
  const hook = wrapHook(
    ActivationHook.layer(
      onActivation,
      typeof hookOptions === "function" ? hookOptions(env.store) : hookOptions,
    ),
  ).pipe(Layer.provide(services))
  const backend = env.store.layer(options).pipe(Layer.provide(hook), Layer.provide(env.layer))
  return { ...env, backend, services }
}

/** Runs `assert` on the effect's value. */
const verify =
  <A>(assert: (a: A) => void) =>
  <E, R>(self: Effect.Effect<A, E, R>) =>
    Effect.flatMap(self, (a) => Effect.sync(() => assert(a)))

type Env = Pick<ReturnType<typeof memory>, "table" | "rows">

const sends = (env: Env) =>
  env.table.requests
    .filter(({ command }) => command === "TransactWriteItems")
    .map(({ input }) => (input.TransactItems ?? []) as TransactWriteItem[])

const runTicket = (env: Env, id: string) =>
  env.rows("DueWork").find((row) => row.kind?.S === "run" && row.target?.L?.[1]?.S === id)

describe("the activation hook", () => {
  it.effect(
    "runs on every claim with the predecessor, and its writes commit with the claim",
    () => {
      const seen: ActivationHook.Activation[] = []
      let executed = 0
      const env = hooked({ ...config, ...routes, activation: {} }, (activation) =>
        Effect.gen(function* () {
          seen.push(activation)
          const db = yield* appDb
          const writes = Option.match(activation.predecessor, {
            onNone: () => [],
            onSome: (p) => [
              db.entities.Displaced.create({
                id: activation.executionId,
                epoch: p.epoch,
                owner: p.owner,
                disposition: p.disposition,
              }),
            ],
          })
          return ActivationHook.Continue({ writes })
        }),
      )
      const live = Flow.toLayer(() =>
        Effect.gen(function* () {
          yield* Activity.make({ name: "a", execute: Effect.sync(() => void executed++) })
          yield* DurableDeferred.await(gate)
          return "done"
        }),
      ).pipe(Layer.provideMerge(env.backend))
      return Effect.gen(function* () {
        const driver = yield* WorkflowDriver
        const id = yield* Flow.execute({ id: "replay" }, { discard: true })
        expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
        const firstOwner = env.run(id).lastOwner?.S
        expect(seen).toHaveLength(1)
        expect(seen[0]).toEqual({
          workflowName: "HookFlow",
          executionId: id,
          revision: "1",
          owner: firstOwner,
          epoch: 1,
          reason: "run",
          cancelling: false,
          resumeRequested: false,
          journal: 0,
          stalls: { deaths: 0, idleYields: 0 },
          predecessor: Option.none(),
        })
        yield* done(id)
        expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
        expect(env.run(id).terminalKind?.S).toBe("complete")
        // The hook runs on replay, and the activity before the suspension ran once.
        expect(seen.map((a) => a.reason)).toEqual(["run", "wake"])
        expect(executed).toBe(1)
        expect(seen[1]).toMatchObject({
          epoch: 2,
          journal: 1,
          predecessor: Option.some({
            owner: firstOwner,
            epoch: 1,
            disposition: "suspended",
            journal: 0,
          }),
        })
        // The accounting row went in the claim transaction, after the engine's two items.
        const claim = sends(env).find((items) =>
          items.some(({ Put }) => Put?.Item?.__edd_e__?.S === "Displaced"),
        )!
        expect(claim.map((item) => entity(item.Put?.Item) ?? Object.keys(item)[0])).toEqual([
          "Wf1Execution",
          "Wf1DueWork",
          "Displaced",
        ])
        const rows = [...env.table.items.values()].filter((item) => entity(item) === "Displaced")
        expect(rows.map((row) => [n(row, "epoch"), row.owner?.S, row.disposition?.S])).toEqual([
          [1, firstOwner, "suspended"],
        ])
      }).pipe(Effect.provide(live, { local: true }))
    },
  )
  it.effect("parks instead of claiming, and every later claim honours the park", () => {
    const seen: ActivationHook.Activation[] = []
    const decisions: ActivationHook.Decision[] = [
      ActivationHook.Park({ reason: "stalled" }),
      ActivationHook.Park(),
      ActivationHook.Continue(),
    ]
    let bodies = 0
    const env = hooked({ ...config, ...routes, activation: {} }, (activation) =>
      Effect.sync(() => {
        seen.push(activation)
        return decisions[seen.length - 1]!
      }),
    )
    const live = Flow.toLayer(() =>
      Effect.gen(function* () {
        bodies++
        yield* DurableDeferred.await(gate)
        return "done"
      }),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Flow.execute({ id: "park" }, { discard: true })
      const hint = env.ticket("run", id)
      const reads = env.table.requests.length
      expect(yield* driver.drive(hint)).toBe("advanced")
      expect(bodies).toBe(0)
      // The Invocation is never read: no payload load, no replay.
      expect(
        env.table.requests
          .slice(reads)
          .some(({ input }) => JSON.stringify(input).includes("Wf1Invocation")),
      ).toBe(false)
      const h = env.run(id)
      expect({
        state: h.state?.S,
        failedPark: h.failedPark?.BOOL,
        epoch: n(h, "epoch"),
        owner: h.owner?.S,
        lastOwner: h.lastOwner?.S,
        lastEnd: h.lastEnd?.S,
        pending: h.pending?.S,
      }).toEqual({
        state: "parked",
        failedPark: true,
        epoch: 1,
        owner: undefined,
        lastOwner: seen[0]!.owner,
        lastEnd: "parked",
        pending: "none",
      })
      expect(runTicket(env, id)).toBeUndefined()
      expect(env.rows("RunResult").map((row) => row.kind?.S)).toEqual(["suspended"])
      const polled = yield* Flow.poll(id)
      expect(polled).toMatchObject({ _tag: "Some", value: { _tag: "Suspended" } })
      // The park went in one transaction: header, result, ticket delete.
      const park = sends(env).at(-1)!
      expect(
        park.map((item) => [Object.keys(item)[0], entity(item.Put?.Item ?? item.Delete?.Key)]),
      ).toEqual([
        ["Put", "Wf1Execution"],
        ["Put", "Wf1RunResult"],
        ["Delete", undefined],
      ])

      // A deferred completion, a stale hint and a sweep leave it parked.
      yield* done(id)
      expect(env.run(id).state?.S).toBe("parked")
      expect(yield* driver.drive(hint)).toBe("stale")
      yield* driver.sweep()
      expect(seen).toHaveLength(1)
      expect(bodies).toBe(0)

      // An explicit resume consults the hook again, which parks again.
      yield* Flow.resume(id)
      expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
      expect(seen[1]).toMatchObject({
        reason: "wake",
        epoch: 2,
        predecessor: Option.some({ owner: seen[0]!.owner, epoch: 1, disposition: "parked" }),
      })
      expect(env.run(id).state?.S).toBe("parked")
      expect(bodies).toBe(0)

      // Resumed and continued, the body runs and replays the completion.
      yield* Flow.resume(id)
      expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
      expect(bodies).toBe(1)
      expect(env.run(id).terminalKind?.S).toBe("complete")
    }).pipe(Effect.provide(live, { local: true }))
  })

  it.effect("honours a park while cancelling, keeping the cancellation pending", () => {
    const seen: ActivationHook.Activation[] = []
    let park = true
    let bodies = 0
    const env = hooked({ ...config, ...routes, activation: {} }, (activation) =>
      Effect.sync(() => {
        seen.push(activation)
        return park ? ActivationHook.Park() : ActivationHook.Continue()
      }),
    )
    const live = Flow.toLayer(() =>
      Effect.gen(function* () {
        bodies++
        yield* DurableDeferred.await(gate)
        return "done"
      }),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Flow.execute({ id: "cancel" }, { discard: true })
      park = false
      expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
      expect(bodies).toBe(1)
      park = true
      yield* Flow.interrupt(id)
      expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
      expect(seen.at(-1)).toMatchObject({ reason: "cleanup", cancelling: true })
      expect(env.run(id).state?.S).toBe("parked")
      expect(env.run(id).cancel?.S).toBe("cooperative")
      expect(bodies).toBe(1)
      // A second interrupt is a no-op, and an automatic wake leaves it parked.
      yield* Flow.interrupt(id)
      yield* done(id)
      expect(env.run(id).state?.S).toBe("parked")
      // A resume leads to a cleanup claim, which may continue into compensation.
      park = false
      yield* Flow.resume(id)
      expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
      expect(seen.at(-1)).toMatchObject({
        reason: "cleanup",
        cancelling: true,
        predecessor: Option.some({ disposition: "parked" }),
      })
      expect(env.run(id).state?.S).toBe("terminal")
    }).pipe(Effect.provide(live, { local: true }))
  })

  it.effect("settles a hook park on a hard interrupt without calling the hook", () => {
    let calls = 0
    const env = hooked({ ...config, ...routes, activation: {} }, () =>
      Effect.sync(() => {
        calls++
        return ActivationHook.Park()
      }),
    )
    const live = Flow.toLayer(() => Effect.succeed("done")).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Flow.execute({ id: "hard" }, { discard: true })
      expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
      yield* WorkflowEngine.WorkflowEngine.use((engine) => engine.interruptUnsafe(Flow, id))
      expect(yield* driver.drive(env.ticket("settle", id))).toBe("advanced")
      expect(env.run(id).terminalKind?.S).toBe("interruptedHard")
      expect(calls).toBe(1)
    }).pipe(Effect.provide(live, { local: true }))
  })
  it.effect(
    "leaves a hook park parked through a clock fire and a child's result, on a header a release before this one replaced",
    () => {
      const seen: string[] = []
      let park = false
      let bodies = 0
      const env = hooked({ ...config, ...routes, activation: {} }, (activation) =>
        Effect.sync(() => {
          seen.push(activation.workflowName)
          return park && activation.workflowName === "HookFlow"
            ? ActivationHook.Park()
            : ActivationHook.Continue()
        }),
      )
      const live = Layer.mergeAll(
        Child.toLayer(() => DurableDeferred.await(gate).pipe(Effect.as("child"))),
        Flow.toLayer(({ id }) =>
          Effect.gen(function* () {
            bodies++
            yield* Child.execute({ id })
            yield* DurableClock.sleep({ name: "nap", duration: "1 hour" })
            return "done"
          }),
        ),
      ).pipe(Layer.provideMerge(env.backend))
      // What a header replacement by a release before this one leaves: none of the six.
      const replacedByOlderRelease = (id: string) => {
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
      const parked = (id: string) => ({
        state: env.run(id).state?.S,
        failedPark: env.run(id).failedPark?.BOOL,
      })
      return Effect.gen(function* () {
        const driver = yield* WorkflowDriver
        const id = yield* Flow.execute({ id: "wakes" }, { discard: true })
        const child = yield* Child.executionId({ id: "wakes" })
        // The body links the child and suspends on its result; the child suspends on the gate.
        expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
        expect(yield* driver.drive(env.ticket("run", child))).toBe("advanced")
        // A resume reaches the hook, which parks.
        park = true
        yield* Flow.resume(id)
        expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
        expect(parked(id)).toEqual({ state: "parked", failedPark: true })
        replacedByOlderRelease(id)
        // The child finishes and delivers its result: an automatic wake.
        yield* DurableDeferred.succeed(gate, {
          token: DurableDeferred.tokenFromExecutionId(gate, {
            workflow: Child,
            executionId: child,
          }),
          value: undefined,
        })
        expect(yield* driver.drive(env.ticket("run", child))).toBe("advanced")
        expect(env.run(child).terminalKind?.S).toBe("complete")
        expect(yield* driver.drive(env.ticket("in", child))).toBe("advanced")
        expect(parked(id)).toEqual({ state: "parked", failedPark: true })
        expect(seen.filter((name) => name === "HookFlow")).toHaveLength(2)
        expect(bodies).toBe(1)

        // Resumed and continued, the body takes the result and sleeps; the hook parks it again.
        park = false
        yield* Flow.resume(id)
        expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
        expect(bodies).toBe(2)
        expect(parked(id)).toEqual({ state: "parked", failedPark: false })
        park = true
        yield* Flow.resume(id)
        expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
        expect(parked(id)).toEqual({ state: "parked", failedPark: true })
        replacedByOlderRelease(id)
        // The clock fires: another automatic wake.
        yield* TestClock.adjust("1 hour")
        expect(yield* driver.drive(env.ticket("clock", id))).toBe("advanced")
        expect(parked(id)).toEqual({ state: "parked", failedPark: true })
        expect(
          env.rows("DueWork").some((row) => row.kind?.S === "run" && row.target?.L?.[1]?.S === id),
        ).toBe(false)
        expect(seen.filter((name) => name === "HookFlow")).toHaveLength(4)
        expect(bodies).toBe(2)
        expect(yield* Flow.poll(id)).toMatchObject({ _tag: "Some", value: { _tag: "Suspended" } })
      }).pipe(Effect.provide(live, { local: true }))
    },
  )
})

/** Drives `id`'s run ticket with `decide` as the hook and returns what is left behind. */
/** Ticks the test clock until `fiber` ends, so a hook that never answers reaches its timeout. */
const ticks = (fiber: Fiber.Fiber<unknown, unknown>) =>
  Effect.gen(function* () {
    for (let i = 0; i < 400 && fiber.pollUnsafe() === undefined; i++) yield* TestClock.adjust(50)
  })

/**
 * Moves the test clock only to a sleep due within `horizon` ms, such as a conflict backoff, until
 * `fiber` ends. Blind ticks also move it while the drive awaits real work, such as a digest, so
 * under load they spend a tight budget at random; this moves it only while the drive waits on a
 * sleep, which costs it exactly that sleep.
 */
const sleepsWithin = (horizon: number) => (fiber: Fiber.Fiber<unknown, unknown>) =>
  Effect.gen(function* () {
    const clock = yield* TestClock.testClockWith(Effect.succeed)
    for (let i = 0; i < 10_000 && fiber.pollUnsafe() === undefined; i++) {
      const { timestamp, sleeps } = clock.stateUnsafe()
      const due = sleeps.find(([at]) => at - timestamp <= horizon)?.[0]
      if (due === undefined) yield* Effect.sleep(1).pipe(TestClock.withLive)
      else yield* TestClock.adjust(due - timestamp)
    }
  })

/** Leaves the test clock to the faults, which move it themselves. */
const still = (fiber: Fiber.Fiber<unknown, unknown>) => Fiber.await(fiber).pipe(Effect.asVoid)

const deferredBy = (
  decide: (
    activation: ActivationHook.Activation,
  ) => Effect.Effect<unknown, unknown, DynamoClient | TableConfig>,
  options: Partial<Options> = {},
  prepare?: (id: string) => Effect.Effect<void, unknown, DynamoClient | TableConfig>,
  fault?: (env: ReturnType<typeof hooked>, id: string) => void,
  advance: (fiber: Fiber.Fiber<unknown, unknown>) => Effect.Effect<void> = ticks,
) => {
  let calls = 0
  let bodies = 0
  const env = hooked({ ...config, ...routes, activation: { retryMs: 5000 }, ...options }, (a) =>
    Effect.suspend(() => {
      calls++
      return decide(a) as Effect.Effect<
        ActivationHook.Decision,
        unknown,
        DynamoClient | TableConfig
      >
    }),
  )
  const live = Flow.toLayer(() =>
    Effect.sync(() => {
      bodies++
      return "done"
    }),
  ).pipe(Layer.provideMerge(env.backend))
  return Effect.gen(function* () {
    const driver = yield* WorkflowDriver
    const id = yield* Flow.execute({ id: "deferred" }, { discard: true })
    if (prepare) yield* prepare(id).pipe(Effect.provide(env.services), Effect.orDie)
    fault?.(env, id)
    const before = runTicket(env, id)!
    const header = env.run(id)
    const now = yield* Clock.currentTimeMillis
    const disposition = yield* driver.drive(env.ticket("run", id)).pipe(Effect.forkScoped)
    yield* advance(disposition)
    const outcome = yield* Fiber.await(disposition).pipe(
      Effect.map((exit) => (exit._tag === "Success" ? exit.value : exit.cause)),
    )
    const after = runTicket(env, id)
    return {
      outcome,
      calls,
      bodies,
      rows: (type: string) => [...env.table.items.values()].filter((item) => entity(item) === type),
      header: { before: n(header, "revision"), after: n(env.run(id), "revision") },
      state: env.run(id).state?.S,
      ticket: {
        moved: after?.generation?.S !== before.generation?.S,
        delay: after ? n(after, "due")! - now : undefined,
        kept: after?.readyReason?.S === before.readyReason?.S,
      },
    }
  }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
}

describe("a hook that fails or is refused defers the ticket and claims nothing", () => {
  const expectDeferred = (result: Effect.Success<ReturnType<typeof deferredBy>>, delay = 5000) => {
    expect(result.outcome).toBe("yielded")
    expect(result.bodies).toBe(0)
    expect(result.state).toBe("ready")
    expect(result.header.after).toBe(result.header.before)
    expect(result.ticket.moved).toBe(true)
    expect(result.ticket.kept).toBe(true)
    expect(result.ticket.delay).toBeGreaterThanOrEqual(delay)
    expect(result.ticket.delay).toBeLessThan(delay + 5000)
  }

  const key = { id: "a" }
  for (const [name, op] of [
    ["purge", Versioned.purge(key)],
    ["restore", Versioned.restore(key)],
    ["getVersion", Retained.getVersion(key, 1)],
    ["deleted.get", Versioned.deleted.get(key)],
    [
      "checked getVersion",
      Transaction.check(
        Retained.getVersion(key, 1),
        Expression.condition({ attributeNotExists: "pk" }),
      ),
    ],
  ] as const) {
    it.effect(`refuses ${name} in a hook's writes before sending them`, () => {
      const tracing = recordingTracer()
      const logs: ReturnType<typeof Logger.formatStructured.log>[] = []
      const requests: string[] = []
      return deferredBy(
        () => Effect.succeed(ActivationHook.Continue({ writes: [op as never] })),
        {},
        () =>
          Versioned.put({ ...key, note: "live" })
            .asEffect()
            .pipe(Effect.asVoid),
        (env) => {
          env.table.hooks.onRequest = ({ command, input }) => {
            if (
              input.TableName === "app" ||
              input.TransactItems?.some((item: Record<string, { TableName: string }>) =>
                Object.values(item).some((part) => part.TableName === "app"),
              )
            )
              requests.push(command)
          }
        },
      ).pipe(
        verify((result) => {
          expectDeferred(result)
          expect(result.calls).toBe(1)
          expect(requests).toEqual([])
          expect(result.rows("Versioned")).toHaveLength(1)
          const { status } = tracing.latest("Workflow.ActivationHook")
          const exit = status._tag === "Ended" ? status.exit : undefined
          const error =
            exit?._tag === "Failure" && Option.getOrUndefined(Cause.findErrorOption(exit.cause))
          expect(error).toMatchObject({ _tag: "WorkflowActivationRefused", problem: "write" })
          expect(logs.map((line) => line.annotations)).toEqual([
            {
              "workflow.target": expect.stringMatching(/^[a-f0-9]{64}$/),
              "workflow.error": "WorkflowActivationRefused",
              "workflow.code": "EDD-9193",
              "workflow.problem": "write",
            },
          ])
        }),
        Effect.withTracer(tracing.tracer),
        Effect.provide(
          Logger.layer([Logger.make((options) => logs.push(Logger.formatStructured.log(options)))]),
          { local: true },
        ),
      )
    })
  }

  for (const [problem, decision] of [
    ["a value that isn't a decision", { _tag: "Nope" }],
    ["writes that aren't a list", { _tag: "Continue", writes: "no" }],
    ["a write that isn't a descriptor", ActivationHook.Continue({ writes: [{} as never] })],
    [
      "a write on a workflow store entity",
      ActivationHook.Continue({
        writes: [
          DynamoWorkflow.makeStore().table.entities.Layout.put({
            namespace: "x",
            version: 1,
            shards: 1,
            slices: 1,
            sliceHash: "x",
            indexName: "x",
          }) as never,
        ],
      }),
    ],
    [
      "a write on an undeclared table",
      ActivationHook.Continue({ writes: [Undeclared.put({ id: "x" }) as never] }),
    ],
    ["a park reason over 1,024 bytes", ActivationHook.Park({ reason: "é".repeat(513) })],
    [
      "a decision that throws when read",
      {
        _tag: "Continue",
        get writes(): never {
          throw new Error("unreadable")
        },
      },
    ],
  ] as const) {
    it.effect(`refuses ${problem}`, () =>
      deferredBy(() => Effect.succeed(decision)).pipe(
        verify((result) => {
          expectDeferred(result)
          expect(result.calls).toBe(1)
        }),
      ),
    )
  }

  it.effect("accepts a park reason of exactly 1,024 bytes", () =>
    deferredBy(() => Effect.succeed(ActivationHook.Park({ reason: "é".repeat(512) }))).pipe(
      verify((result) => {
        expect(result.outcome).toBe("advanced")
        expect(result.state).toBe("parked")
      }),
    ),
  )

  it.effect("defers a typed failure", () =>
    deferredBy(() => Effect.fail("boom")).pipe(verify((result) => expectDeferred(result))),
  )

  it.effect("defers a defect", () =>
    deferredBy(() => Effect.die("boom")).pipe(verify((result) => expectDeferred(result))),
  )

  it.effect("defers a hook that outlives timeoutMs, without holding the invocation", () =>
    deferredBy(() => Effect.never.pipe(Effect.uninterruptible), {
      activation: { timeoutMs: 100, retryMs: 5000 },
    }).pipe(verify((result) => expectDeferred(result))),
  )

  /** Creates a row `takenRow` already holds, so the caller's condition always loses. */
  const createTaken = (a: ActivationHook.Activation) =>
    Effect.gen(function* () {
      const db = yield* appDb
      return ActivationHook.Continue({
        writes: [
          db.entities.Displaced.create({
            id: a.executionId,
            epoch: 0,
            owner: "taken",
            disposition: "x",
          }),
        ],
      })
    })
  const takenRow = (id: string) =>
    appDb.pipe(
      Effect.flatMap((db) =>
        db.entities.Displaced.put({ id, epoch: 0, owner: "first", disposition: "x" }).asEffect(),
      ),
      Effect.asVoid,
    )

  it.effect(
    "defers a caller condition that keeps losing, after rerunning the hook each attempt",
    () =>
      Effect.gen(function* () {
        const result = yield* deferredBy(
          createTaken,
          { activationSliceMs: 30000, leaseMs: 40000 },
          takenRow,
        )
        expectDeferred(result)
        expect(result.calls).toBe(7)
      }),
  )

  it.effect(
    "defers a caller condition that keeps losing while a short slice can still send the deferral",
    () =>
      Effect.gen(function* () {
        // 800 ms slice, 100 ms reserve, 175 ms minBodyMs: 525 ms above it pays for the first
        // retry (60 ms backoff at most + the hook's 300 ms) and the second (120 + 300), but after
        // two backoffs of 40 to 60 and 80 to 120 ms, not the third (240 + 300).
        const result = yield* deferredBy(
          createTaken,
          { activation: { timeoutMs: 300, retryMs: 5000 } },
          takenRow,
          undefined,
          sleepsWithin(250),
        )
        expectDeferred(result)
        expect(result.calls).toBe(3)
      }),
  )

  it.effect("sends the deferral of a caller loss with less than minBodyMs of budget left", () =>
    Effect.gen(function* () {
      // The claim's round trip takes 600 of the slice's 700 ms, leaving 100 ms: under the
      // 175 ms minBodyMs the claim needed, yet enough for the deferral, which runs no body.
      // The fault moves the clock itself, so nothing else does: the 100 ms are exact.
      const result = yield* deferredBy(
        createTaken,
        {},
        takenRow,
        (env) => {
          let slowed = false
          env.faults.beforeTransaction = (input) => {
            const claim = (input.TransactItems ?? []).some(
              ({ Put }) =>
                entity(Put?.Item) === "Wf1Execution" && Put?.Item?.state?.S === "running",
            )
            if (!claim || slowed) return Effect.void
            slowed = true
            return TestClock.adjust(600)
          }
        },
        still,
      )
      expectDeferred(result)
      expect(result.calls).toBe(1)
    }),
  )

  it.live("defers a synchronous hook that overruns timeoutMs", () => {
    let bodies = 0
    // A roomy slice, so only the 15 ms bound is tight however slowly the test runs.
    const options = { ...config, ...routes, activationSliceMs: 30000, leaseMs: 40000 }
    const env = hooked({ ...options, activation: { timeoutMs: 15, retryMs: 5000 } }, () =>
      Effect.sync(() => {
        // Holds the event loop past the bound, so the timer can't fire first.
        const end = Date.now() + 70
        while (Date.now() < end) {}
        return ActivationHook.Continue()
      }),
    )
    const live = Flow.toLayer(() =>
      Effect.sync(() => {
        bodies++
        return "done"
      }),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Flow.execute({ id: "overrun" }, { discard: true })
      const before = runTicket(env, id)!.generation?.S
      expect(yield* driver.drive(env.ticket("run", id))).toBe("yielded")
      expect(bodies).toBe(0)
      expect(env.run(id).state?.S).toBe("ready")
      expect(runTicket(env, id)!.generation?.S).not.toBe(before)
    }).pipe(Effect.provide(live, { local: true }))
  })
})

describe("a write on the workflow store", () => {
  it.effect("is refused even when the hook declares the store's own table", () => {
    const tracing = recordingTracer()
    let calls = 0
    let storeEntities: DynamoWorkflow.Backend<never>["table"]["entities"]
    const env = hooked(
      { ...config, ...routes, activation: {} },
      (a) =>
        Effect.sync(() => {
          calls++
          return ActivationHook.Continue({
            writes: [storeEntities.DueWork.delete({ workId: `run.${a.executionId}` }) as never],
          })
        }),
      (store) => {
        storeEntities = store.table.entities
        return { tables: [AppTable, store.table] }
      },
    )
    const live = Flow.toLayer(() => Effect.succeed("done")).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Flow.execute({ id: "store" }, { discard: true })
      expect(yield* driver.drive(env.ticket("run", id))).toBe("yielded")
      expect(calls).toBe(1)
      const failed = tracing.latest("Workflow.ActivationHook")
      const exit = failed.status._tag === "Ended" ? failed.status.exit : undefined
      expect(exit?._tag === "Failure" && Cause.squash(exit.cause)).toMatchObject({
        _tag: "WorkflowActivationRefused",
        problem: "store",
      })
    }).pipe(Effect.provide(live, { local: true }), Effect.withTracer(tracing.tracer))
  })
})

describe("attributing a cancelled claim that carries caller items", () => {
  const writeSlot = (a: ActivationHook.Activation) =>
    Effect.gen(function* () {
      const db = yield* appDb
      return ActivationHook.Continue({
        writes: [db.entities.Slot.create({ id: `${a.executionId}-${a.epoch}`, slot: "taken" })],
      })
    })
  const takeSlot = () =>
    appDb.pipe(
      Effect.flatMap((db) => db.entities.Slot.put({ id: "holder", slot: "taken" }).asEffect()),
      Effect.asVoid,
    )
  const account = (a: ActivationHook.Activation) =>
    Effect.gen(function* () {
      const db = yield* appDb
      return ActivationHook.Continue({
        writes: [
          db.entities.Displaced.create({
            id: a.executionId,
            epoch: a.epoch,
            owner: a.owner,
            disposition: "x",
          }),
        ],
      })
    })
  /** Moves H's revision under the first claim transaction, as a concurrent writer would. */
  const raceHeader = (env: ReturnType<typeof hooked>, id: string) => {
    let raced = false
    env.faults.beforeTransaction = (input) =>
      Effect.sync(() => {
        const claim = (input.TransactItems ?? []).some(
          ({ Put }) => entity(Put?.Item) === "Wf1Execution" && Put?.Item?.state?.S === "running",
        )
        if (!claim || raced) return
        raced = true
        const h = env.run(id)
        h.revision = { N: String(n(h, "revision")! + 1) }
      })
  }

  it.effect("defers a caller's taken unique value at once when H is unchanged", () =>
    deferredBy(writeSlot, {}, takeSlot).pipe(
      verify((result) => {
        expect(result.outcome).toBe("yielded")
        expect(result.calls).toBe(1)
        expect(result.bodies).toBe(0)
        expect(result.ticket.delay).toBeGreaterThanOrEqual(5000)
      }),
    ),
  )

  it.effect("retries a taken unique value as a claim conflict when H also moved", () =>
    deferredBy(writeSlot, {}, takeSlot, raceHeader).pipe(
      verify((result) => {
        expect(result.outcome).toBe("yielded")
        expect(result.calls).toBe(2)
        expect(result.ticket.delay).toBeGreaterThanOrEqual(5000)
      }),
    ),
  )

  it.effect(
    "retries a lost engine condition with fresh state, committing the caller's items once",
    () =>
      deferredBy(account, {}, undefined, raceHeader).pipe(
        verify((result) => {
          expect(result.outcome).toBe("advanced")
          expect(result.calls).toBe(2)
          expect(result.bodies).toBe(1)
          expect(result.rows("Displaced")).toHaveLength(1)
        }),
      ),
  )

  it.effect(
    "defers a caller expression DynamoDB refuses as invalid at once when H is unchanged",
    () =>
      deferredBy((a) =>
        Effect.gen(function* () {
          const db = yield* appDb
          // `status` is a reserved word, so DynamoDB refuses the expression on every send.
          return ActivationHook.Continue({
            writes: [
              Transaction.check(db.entities.Slot.get({ id: a.executionId }), {
                expression: "attribute_not_exists(status)",
                names: {},
                values: {},
              }),
            ],
          })
        }),
      ).pipe(
        verify((result) => {
          expect(result.outcome).toBe("yielded")
          expect(result.calls).toBe(1)
          expect(result.bodies).toBe(0)
          expect(result.ticket.moved).toBe(true)
          expect(result.ticket.delay).toBeGreaterThanOrEqual(5000)
        }),
      ),
  )

  it.effect("defers a transaction over DynamoDB's item limit", () =>
    deferredBy((a) =>
      Effect.gen(function* () {
        const db = yield* appDb
        return ActivationHook.Continue({
          writes: Array.from({ length: 99 }, (_, epoch) =>
            db.entities.Displaced.create({
              id: a.executionId,
              epoch,
              owner: a.owner,
              disposition: "x",
            }),
          ),
        })
      }),
    ).pipe(
      verify((result) => {
        expect(result.outcome).toBe("yielded")
        expect(result.calls).toBe(1)
        expect(result.rows("Displaced")).toHaveLength(0)
      }),
    ),
  )

  /** The H revision moves under every claim transaction. */
  const raceEvery = (env: ReturnType<typeof hooked>, id: string) => {
    env.faults.beforeTransaction = (input) =>
      Effect.sync(() => {
        const claim = (input.TransactItems ?? []).some(
          ({ Put }) => entity(Put?.Item) === "Wf1Execution" && Put?.Item?.state?.S === "running",
        )
        if (!claim) return
        const h = env.run(id)
        h.revision = { N: String(n(h, "revision")! + 1) }
      })
  }
  const long = { activationSliceMs: 30000, leaseMs: 40000 }
  /** Stores the caller's Versioned row at version 2. */
  const versionTwo = (id: string) =>
    appDb.pipe(
      Effect.flatMap((db) =>
        db.entities.Versioned.put({ id, note: "a" })
          .asEffect()
          .pipe(Effect.andThen(db.entities.Versioned.put({ id, note: "b" }).asEffect())),
      ),
      Effect.asVoid,
    )
  const staleUpdate = (a: ActivationHook.Activation) =>
    Effect.gen(function* () {
      const db = yield* appDb
      return ActivationHook.Continue({
        writes: [
          db.entities.Versioned.update({ id: a.executionId }).set({ note: "c" }).expectedVersion(1),
        ],
      })
    })
  const storageError = (outcome: unknown) =>
    expect(Cause.isCause(outcome) && Cause.squash(outcome)).toMatchObject({
      _tag: "WorkflowStorageError",
      retryable: true,
    })

  it.effect(
    "defers a caller's stale expected version after rerunning the hook each attempt, when H is unchanged",
    () =>
      deferredBy(staleUpdate, long, versionTwo).pipe(
        verify((result) => {
          expect(result.outcome).toBe("yielded")
          expect(result.calls).toBe(7)
          expect(result.bodies).toBe(0)
          expect(result.header.after).toBe(result.header.before)
          expect(result.ticket.delay).toBeGreaterThanOrEqual(5000)
        }),
      ),
  )

  it.effect(
    "counts a caller's stale expected version as a claim conflict when H moved on the final attempt",
    () => {
      let env: ReturnType<typeof hooked> | undefined
      let id = ""
      let calls = 0
      return deferredBy(
        (a) =>
          Effect.suspend(() => {
            // On the final attempt a concurrent writer moves H after the hook's snapshot.
            if (++calls === 7) {
              const h = env!.run(id)
              h.revision = { N: String(n(h, "revision")! + 1) }
            }
            return staleUpdate(a)
          }),
        long,
        versionTwo,
        (hookedEnv, executionId) => {
          env = hookedEnv
          id = executionId
        },
      ).pipe(
        Effect.flatMap((result) => Effect.map(Metric.snapshot, (metrics) => ({ result, metrics }))),
        verify(({ result, metrics }) => {
          storageError(result.outcome)
          expect(result.calls).toBe(7)
          expect(result.ticket.moved).toBe(false)
          expect(result.state).toBe("ready")
          // The re-read finds H moved, so no deferral is attempted.
          expect(metrics).not.toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                attributes: { operation: "Activate", outcome: "hook-failed" },
              }),
            ]),
          )
        }),
        Effect.provideService(Metric.MetricRegistry, new Map()),
      )
    },
  )

  it.effect(
    "defers a caller's ConcurrentModification after every attempt, when H is unchanged",
    () =>
      deferredBy(account, long, undefined, (env) => {
        env.faults.beforeTransaction = (input) =>
          (input.TransactItems ?? []).some(({ Put }) => entity(Put?.Item) === "Displaced")
            ? Effect.fail(
                new ConcurrentModification({
                  entityType: "Displaced",
                  key: {},
                  attributes: [],
                  current: Option.none(),
                }) as never,
              )
            : Effect.void
      }).pipe(
        verify((result) => {
          expect(result.outcome).toBe("yielded")
          expect(result.calls).toBe(7)
          expect(result.rows("Displaced")).toHaveLength(0)
          expect(result.ticket.delay).toBeGreaterThanOrEqual(5000)
        }),
      ),
  )

  it.effect("defers an invalid item of an application entity whose type starts with Wf1", () =>
    deferredBy(account, {}, undefined, (env) => {
      env.faults.beforeTransaction = (input) =>
        (input.TransactItems ?? []).some(({ Put }) => entity(Put?.Item) === "Displaced")
          ? Effect.fail(
              new ValidationError({
                entityType: "Wf1Report",
                operation: "put",
                cause: "invalid",
              }) as never,
            )
          : Effect.void
    }).pipe(
      verify((result) => {
        expect(result.outcome).toBe("yielded")
        expect(result.calls).toBe(1)
        expect(result.bodies).toBe(0)
        expect(result.ticket.delay).toBeGreaterThanOrEqual(5000)
      }),
    ),
  )

  it.effect("defers an update of a caller row that doesn't exist at once", () =>
    deferredBy((a) =>
      Effect.gen(function* () {
        const db = yield* appDb
        return ActivationHook.Continue({
          writes: [
            db.entities.Versioned.update({ id: `missing-${a.executionId}` }).set({ note: "c" }),
          ],
        })
      }),
    ).pipe(
      verify((result) => {
        expect(result.outcome).toBe("yielded")
        expect(result.calls).toBe(1)
        expect(result.bodies).toBe(0)
        expect(result.rows("Versioned")).toHaveLength(0)
        expect(result.ticket.delay).toBeGreaterThanOrEqual(5000)
      }),
    ),
  )

  it.effect(
    "keeps a spent conflicts budget a retryable storage error when H moves under every claim",
    () =>
      deferredBy(account, long, undefined, raceEvery).pipe(
        Effect.flatMap((result) => Effect.map(Metric.snapshot, (metrics) => ({ result, metrics }))),
        verify(({ result, metrics }) => {
          storageError(result.outcome)
          expect(result.calls).toBe(7)
          expect(result.rows("Displaced")).toHaveLength(0)
          expect(result.ticket.moved).toBe(false)
          expect(result.state).toBe("ready")
          // The final attempt's re-read finds H moved, so no deferral is attempted.
          expect(metrics).not.toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                attributes: { operation: "Activate", outcome: "hook-failed" },
              }),
            ]),
          )
        }),
        Effect.provideService(Metric.MetricRegistry, new Map()),
      ),
  )

  it.effect(
    "keeps a spent conflicts budget whose last loss was an engine conflict a retryable storage error",
    () =>
      deferredBy(account, long, undefined, (env) => {
        // Every claim transaction loses its engine item to a concurrent transaction.
        env.faults.beforeTransaction = (input) =>
          (input.TransactItems ?? []).some(({ Put }) => entity(Put?.Item) === "Displaced")
            ? Effect.fail(
                classifyError("TransactWriteItems")(
                  transactionCanceled(
                    (input.TransactItems ?? []).map((_, index) => ({
                      Code: index === 0 ? "TransactionConflict" : "None",
                    })),
                  ),
                ),
              )
            : Effect.void
      }).pipe(
        verify((result) => {
          storageError(result.outcome)
          expect(result.calls).toBe(7)
          expect(result.rows("Displaced")).toHaveLength(0)
          expect(result.ticket.moved).toBe(false)
          expect(result.state).toBe("ready")
        }),
      ),
  )

  it.effect("defers a caller item over DynamoDB's item size limit", () =>
    deferredBy(
      (a) =>
        Effect.gen(function* () {
          const db = yield* appDb
          return ActivationHook.Continue({
            writes: [
              db.entities.Displaced.create({
                id: a.executionId,
                epoch: a.epoch,
                owner: a.owner,
                disposition: "x".repeat(410 * 1024),
              }),
            ],
          })
        }),
      {},
      undefined,
      // The in-memory table doesn't measure items: DynamoDB's rejection, as the client reports it.
      (env) => {
        env.faults.beforeTransaction = (input) =>
          (input.TransactItems ?? []).some(({ Put }) => entity(Put?.Item) === "Displaced")
            ? Effect.fail(
                new DynamoValidationError({
                  operation: "TransactWriteItems",
                  cause: Object.assign(
                    new Error("Item size has exceeded the maximum allowed size"),
                    { name: "ValidationException" },
                  ),
                }),
              )
            : Effect.void
      },
    ).pipe(
      verify((result) => {
        expect(result.outcome).toBe("yielded")
        expect(result.calls).toBe(1)
        expect(result.bodies).toBe(0)
        expect(result.rows("Displaced")).toHaveLength(0)
        expect(result.ticket.delay).toBeGreaterThanOrEqual(5000)
      }),
    ),
  )

  it.effect("keeps a throttled claim a storage error", () =>
    deferredBy(account, {}, undefined, (env) => {
      env.faults.beforeTransaction = (input) =>
        (input.TransactItems ?? []).some(({ Put }) => entity(Put?.Item) === "Displaced")
          ? Effect.fail(
              new DynamoError({
                operation: "TransactWriteItems",
                cause: Object.assign(new Error("Rate exceeded"), { name: "ThrottlingException" }),
              }),
            )
          : Effect.void
    }).pipe(
      verify((result) => {
        expect(String(result.outcome)).toContain("WorkflowStorageError")
        expect(result.ticket.moved).toBe(false)
        expect(result.state).toBe("ready")
      }),
    ),
  )
})

describe("hook time and the activation's budgets", () => {
  it.effect(
    "returns WorkflowDeadline with nothing sent when the invocation's budget cuts the hook short",
    () => {
      let calls = 0
      const env = hooked(
        { ...config, ...routes, activation: { timeoutMs: 400, retryMs: 5000 } },
        () =>
          Effect.suspend(() => {
            calls++
            return Effect.never
          }),
      )
      const live = Flow.toLayer(() => Effect.succeed("done")).pipe(Layer.provideMerge(env.backend))
      return Effect.gen(function* () {
        const driver = yield* WorkflowDriver
        const id = yield* Flow.execute({ id: "budget" }, { discard: true })
        const before = runTicket(env, id)!.generation?.S
        const writes = sends(env).length
        // 350 ms left: the hook gets 350 - 100 (reserve) - 175 (minBodyMs) = 75 ms, under its 400 ms timeout.
        let remaining = 350
        const fiber = yield* driver
          .drive(env.ticket("run", id), { remainingMillis: () => remaining })
          .pipe(Effect.forkScoped)
        for (let i = 0; i < 20 && fiber.pollUnsafe() === undefined; i++) {
          yield* TestClock.adjust(10)
          remaining -= 10
        }
        const exit = yield* Fiber.await(fiber)
        expect(exit._tag === "Failure" && String(exit.cause)).toContain("WorkflowDeadline")
        expect(calls).toBe(1)
        expect(sends(env)).toHaveLength(writes)
        expect(runTicket(env, id)!.generation?.S).toBe(before)
      }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
    },
  )

  it.effect("doesn't call the hook with no more than minBodyMs of slice left", () => {
    let calls = 0
    const env = hooked({ ...config, ...routes, activation: { minBodyMs: 200 } }, () =>
      Effect.sync(() => {
        calls++
        return ActivationHook.Continue()
      }),
    )
    const live = Flow.toLayer(() => Effect.succeed("done")).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Flow.execute({ id: "floor" }, { discard: true })
      const requests = env.table.requests.length
      const exit = yield* driver
        .drive(env.ticket("run", id), { remainingMillis: () => 300 })
        .pipe(Effect.exit)
      expect(exit._tag === "Failure" && String(exit.cause)).toContain("WorkflowDeadline")
      expect(calls).toBe(0)
      expect(env.run(id).state?.S).toBe("ready")
      // Not even the claim snapshot is read.
      expect(env.table.requests.slice(requests).map(({ command }) => command)).toEqual([
        "TransactGetItems",
      ])
    }).pipe(Effect.provide(live, { local: true }))
  })

  it.effect("gates a retain-versioned caller put's retained-history query on the budget", () => {
    const env = hooked({ ...config, ...routes, activation: {} }, (a) =>
      Effect.gen(function* () {
        const db = yield* appDb
        return ActivationHook.Continue({
          writes: [db.entities.Retained.put({ id: a.executionId, note: "a" })],
        })
      }),
    )
    const live = Flow.toLayer(() => Effect.succeed("done")).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Flow.execute({ id: "retained" }, { discard: true })
      const start = env.table.requests.length
      const app = (command: string) =>
        env.table.requests
          .slice(start)
          .filter((request) => request.command === command && request.input.TableName === "app")
      // The budget runs out once the planner has read the caller's row.
      const exit = yield* driver
        .drive(env.ticket("run", id), {
          remainingMillis: () => (app("GetItem").length > 0 ? 0 : 60000),
        })
        .pipe(Effect.exit)
      expect(exit._tag === "Failure" && String(exit.cause)).toContain("WorkflowDeadline")
      expect(app("GetItem")).toHaveLength(1)
      expect(app("Query")).toHaveLength(0)
      expect(env.run(id).state?.S).toBe("ready")
    }).pipe(Effect.provide(live, { local: true }))
  })

  it.effect("starts the lease and the body's slice after the hook", () => {
    const hookMs = 200
    let bodyStarted = 0
    const entered = Deferred.makeUnsafe<number>()
    const env = hooked({ ...config, ...routes, activation: { timeoutMs: 300 } }, () =>
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((now) => Deferred.succeed(entered, now)),
        Effect.andThen(Effect.sleep(hookMs)),
        Effect.as(ActivationHook.Continue()),
      ),
    )
    const live = Flow.toLayer(() =>
      Effect.gen(function* () {
        bodyStarted = yield* Clock.currentTimeMillis
        return yield* Effect.never
      }),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Flow.execute({ id: "lease" }, { discard: true })
      const fiber = yield* driver.drive(env.ticket("run", id)).pipe(Effect.forkScoped)
      const start = yield* Deferred.await(entered)
      yield* TestClock.adjust(hookMs)
      for (let i = 0; i < 2000 && bodyStarted === 0; i++) yield* Effect.yieldNow
      expect(bodyStarted).toBe(start + hookMs)
      expect(n(env.run(id), "leaseUntil")).toBe(start + hookMs + config.leaseMs)
      // The slice (800 - 100 reserve) runs from the commit, not from the drive.
      yield* TestClock.adjust(config.activationSliceMs - config.handoffReserveMs - 1)
      expect(fiber.pollUnsafe()).toBeUndefined()
      yield* TestClock.adjust(50)
      expect(yield* Fiber.join(fiber)).toBe("yielded")
      expect(env.run(id).lastEnd?.S).toBe("timedYield")
    }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
  })
})

describe("the drive's own cap with a hook", () => {
  const hookMs = 4000
  const options = {
    ...config,
    ...routes,
    leaseMs: 60_000,
    renewMs: 10_000,
    activationSliceMs: 30_000,
    handoffReserveMs: 5_000,
    activation: { timeoutMs: 5_000 },
  }
  /** Drives a body that never finishes behind a hook taking hookMs, the caller reporting `callerMs`. */
  const slowHook = (callerMs: number, check: (bodyMs: number) => void) => {
    let bodyStarted = 0
    const entered = Deferred.makeUnsafe<void>()
    const env = hooked(options, () =>
      Deferred.succeed(entered, undefined).pipe(
        Effect.andThen(Effect.sleep(hookMs)),
        Effect.as(ActivationHook.Continue()),
      ),
    )
    const live = Flow.toLayer(() =>
      Effect.gen(function* () {
        bodyStarted = yield* Clock.currentTimeMillis
        return yield* Effect.never
      }),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Flow.execute({ id: "slow-hook" }, { discard: true })
      const clock = yield* Clock.clockWith(Effect.succeed)
      const start = clock.currentTimeMillisUnsafe()
      const fiber = yield* driver
        .drive(env.ticket("run", id), {
          remainingMillis: () => callerMs - (clock.currentTimeMillisUnsafe() - start),
        })
        .pipe(Effect.forkScoped)
      yield* Deferred.await(entered)
      yield* TestClock.adjust(hookMs)
      // The claim's send and the body's start await real work, such as a digest: wait for them
      // without moving the clock.
      for (let i = 0; i < 2000 && bodyStarted === 0; i++)
        yield* Effect.sleep(1).pipe(TestClock.withLive)
      expect(bodyStarted).toBe(start + hookMs)
      // Only the activation's own sleeps move the clock, so the body time is exact.
      yield* sleepsWithin(250)(fiber)
      const bodyMs = clock.currentTimeMillisUnsafe() - bodyStarted
      expect(yield* Fiber.join(fiber)).toBe("yielded")
      expect(env.run(id).lastEnd?.S).toBe("timedYield")
      check(bodyMs)
    }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
  }

  it.effect("gives the body the default slice from the commit, not from the drive", () =>
    // The caller has two minutes: the slice less the reserve, 25 s, runs from the commit.
    slowHook(120_000, (bodyMs) => {
      expect(bodyMs).toBeGreaterThanOrEqual(25_000)
      expect(bodyMs).toBeLessThanOrEqual(25_500)
    }),
  )

  it.effect("still ends the body within the caller's remaining time", () =>
    // 27 s from the drive, less the 4 s hook and the 5 s reserve: 18 s of body.
    slowHook(27_000, (bodyMs) => {
      expect(bodyMs).toBeGreaterThanOrEqual(18_000)
      expect(bodyMs).toBeLessThanOrEqual(18_500)
    }),
  )
})

describe("configuring the activation hook", () => {
  const acquire = (layer: Layer.Layer<WorkflowDriver, unknown>) =>
    Effect.provide(WorkflowDriver, layer, { local: true }).pipe(Effect.flip)

  it.effect("refuses activation without a hook, under options typed as plain Options", () => {
    const options: Options = { ...config, ...routes, activation: {} }
    const env = memory(options)
    return acquire(env.backend).pipe(
      verify((error) => {
        expect(error).toMatchObject({
          _tag: "WorkflowConfigError",
          code: "EDD-9187",
          setting: "activation",
        })
      }),
    )
  })

  it.effect("refuses a hook not built by ActivationHook.layer", () => {
    const options = { ...config, ...routes, activation: {} }
    const env = memory(options)
    const forged = Layer.succeed(ActivationHook.Hook, {} as ActivationHook.HookService)
    return acquire(
      env.store.layer(options).pipe(Layer.provide(forged), Layer.provide(env.layer)),
    ).pipe(
      verify((error) => {
        expect(error).toMatchObject({
          _tag: "WorkflowConfigError",
          code: "EDD-9187",
          setting: "activation",
        })
      }),
    )
  })

  it.effect("refuses a declared table whose layer is missing when the hook layer is built", () => {
    const options = { ...config, ...routes, activation: {} }
    const env = memory(options)
    const hook = ActivationHook.layer(() => Effect.succeed(ActivationHook.Continue()), {
      tables: [AppTable],
    })
    return acquire(
      env.store.layer(options).pipe(Layer.provide(hook), Layer.provide(env.layer)),
    ).pipe(
      verify((error) => {
        expect(error).toMatchObject({
          _tag: "WorkflowConfigError",
          code: "EDD-9187",
          setting: "activation.tables",
        })
      }),
    )
  })

  it.effect("doesn't read a provided hook without activation", () => {
    const options = { ...config, ...routes }
    const env = memory(options)
    const forged = Layer.succeed(ActivationHook.Hook, {} as ActivationHook.HookService)
    return Effect.provide(
      WorkflowDriver,
      env.store.layer(options).pipe(Layer.provide(forged), Layer.provide(env.layer)),
      { local: true },
    ).pipe(Effect.asVoid)
  })

  for (const [activation, setting, slice] of [
    [{ timeoutMs: 0 }, "activation.timeoutMs", {}],
    [{ minBodyMs: 1.5 }, "activation.minBodyMs", {}],
    [{ retryMs: -1 }, "activation.retryMs", {}],
    [{ timeoutMs: 600, minBodyMs: 100 }, "activation.timeoutMs", {}],
    [{ minBodyMs: 700 }, "activation.minBodyMs", {}],
    [{ minBodyMs: 699 }, "activation.minBodyMs", {}],
    [{}, "activation", { activationSliceMs: 5003, handoffReserveMs: 5000 }],
  ] as const) {
    it.effect(`refuses ${JSON.stringify(activation)} with setting ${setting}`, () => {
      const options = { ...config, ...routes, ...slice, activation }
      const env = hooked(options, () => Effect.succeed(ActivationHook.Continue()))
      return acquire(env.backend).pipe(
        verify((error) => {
          expect(error).toMatchObject({ _tag: "WorkflowConfigError", code: "EDD-9187", setting })
        }),
      )
    })
  }

  it.effect("derives valid defaults from the store's own slice", () => {
    const options = {
      ...config,
      ...routes,
      leaseMs: 20000,
      activationSliceMs: 10000,
      handoffReserveMs: 5000,
      activation: {},
    }
    const env = hooked(options, () => Effect.succeed(ActivationHook.Continue()))
    return Effect.provide(WorkflowDriver, env.backend, { local: true }).pipe(Effect.asVoid)
  })
})

describe("a park on an image with a pending explicit resume", () => {
  it.effect("is overridden once, and the next claim honours it", () => {
    const options = { ...config, skewMs: 10, ...routes, activation: {} }
    const seen: ActivationHook.Activation[] = []
    const started = Array.from({ length: 2 }, () => Deferred.makeUnsafe<void>())
    let bodies = 0
    const env = hooked(options, (activation) =>
      Effect.sync(() => {
        seen.push(activation)
        return seen.length === 1 ? ActivationHook.Continue() : ActivationHook.Park()
      }),
    )
    const live = Flow.toLayer(() =>
      Effect.gen(function* () {
        yield* Deferred.succeed(started[bodies++]!, undefined)
        return yield* Effect.never
      }),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Flow.execute({ id: "override" }, { discard: true })
      const first = yield* driver.drive(env.ticket("run", id)).pipe(Effect.forkScoped)
      yield* Deferred.await(started[0]!)
      // A resume arrives while the owner runs; then the owner dies.
      yield* Flow.resume(id)
      expect(env.run(id).pending?.S).toBe("explicit")
      yield* Fiber.interrupt(first)
      yield* TestClock.adjust(options.leaseMs + options.skewMs)
      const second = yield* driver.drive(env.ticket("run", id)).pipe(Effect.forkScoped)
      yield* Deferred.await(started[1]!)
      expect(seen[1]).toMatchObject({ reason: "takeover", resumeRequested: true })
      expect(bodies).toBe(2)
      expect(env.run(id).pending?.S).toBe("none")
      yield* Fiber.interrupt(second)
      yield* TestClock.adjust(options.leaseMs + options.skewMs)
      expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
      expect(seen[2]).toMatchObject({ reason: "takeover", resumeRequested: false })
      expect(env.run(id).state?.S).toBe("parked")
      expect(bodies).toBe(2)
      expect(yield* Metric.snapshot).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: "effect_dynamodb.workflow.events",
            attributes: { operation: "Activate", outcome: "park-overridden" },
            state: expect.objectContaining({ count: 1 }),
          }),
        ]),
      )
    }).pipe(
      Effect.scoped,
      Effect.provide(live, { local: true }),
      Effect.provideService(Metric.MetricRegistry, new Map()),
    )
  })
})

describe("a resume or cooperative interrupt that arrived while the predecessor ran", () => {
  /** Lets woken fibers run until `ready` holds. */
  const until = (ready: () => boolean) =>
    Effect.gen(function* () {
      for (let turn = 0; turn < 1000 && !ready(); turn++) yield* Effect.yieldNow
    })
  const overrides = (count: number) =>
    expect.arrayContaining([
      expect.objectContaining({
        id: "effect_dynamodb.workflow.events",
        attributes: { operation: "Activate", outcome: "park-overridden" },
        state: expect.objectContaining({ count }),
      }),
    ])

  it.effect("overrides a park once when the predecessor then suspended", () => {
    const seen: ActivationHook.Activation[] = []
    const running = Deferred.makeUnsafe<void>()
    const release = Deferred.makeUnsafe<void>()
    let bodies = 0
    const env = hooked({ ...config, ...routes, activation: {} }, (activation) =>
      Effect.sync(() => {
        seen.push(activation)
        return seen.length === 1 ? ActivationHook.Continue() : ActivationHook.Park()
      }),
    )
    const live = Flow.toLayer(() =>
      Effect.gen(function* () {
        if (bodies++ === 0) {
          yield* Deferred.succeed(running, undefined)
          yield* Deferred.await(release)
        }
        yield* DurableDeferred.await(gate)
        return "done"
      }),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Flow.execute({ id: "resumed-then-suspended" }, { discard: true })
      const first = yield* driver.drive(env.ticket("run", id)).pipe(Effect.forkScoped)
      yield* Deferred.await(running)
      yield* Flow.resume(id)
      expect(env.run(id).pending?.S).toBe("explicit")
      // The body suspends: pause can't park on the pending resume, so it requeues.
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(first)
      if (seen.length < 2) yield* driver.drive(env.ticket("run", id))
      expect(seen[1]).toMatchObject({
        reason: "wake",
        resumeRequested: true,
        predecessor: Option.some({ disposition: "suspended" }),
      })
      expect(bodies).toBe(2)
      expect(env.run(id).state?.S).toBe("parked")
      expect(env.run(id).pending?.S).toBe("none")
      // The next claim honours the park.
      yield* done(id)
      expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
      expect(seen[2]).toMatchObject({ reason: "wake", resumeRequested: false })
      expect(env.run(id).state?.S).toBe("parked")
      expect(bodies).toBe(2)
      expect(yield* Metric.snapshot).toEqual(overrides(1))
    }).pipe(
      Effect.scoped,
      Effect.provide(live, { local: true }),
      Effect.provideService(Metric.MetricRegistry, new Map()),
    )
  })

  it.effect("overrides a park once when the predecessor then yielded at its deadline", () => {
    const seen: ActivationHook.Activation[] = []
    const started = Array.from({ length: 2 }, () => Deferred.makeUnsafe<void>())
    let bodies = 0
    const env = hooked({ ...config, ...routes, activation: {} }, (activation) =>
      Effect.sync(() => {
        seen.push(activation)
        return seen.length === 1 ? ActivationHook.Continue() : ActivationHook.Park()
      }),
    )
    const live = Flow.toLayer(() =>
      Effect.gen(function* () {
        yield* Deferred.succeed(started[bodies++]!, undefined)
        return yield* Effect.never
      }),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Flow.execute({ id: "resumed-then-yielded" }, { discard: true })
      const first = yield* driver.drive(env.ticket("run", id)).pipe(Effect.forkScoped)
      yield* Deferred.await(started[0]!)
      yield* Flow.resume(id)
      yield* TestClock.adjust(config.activationSliceMs - config.handoffReserveMs)
      expect(yield* Fiber.join(first)).toBe("yielded")
      expect(env.run(id).state?.S).toBe("ready")
      expect(env.run(id).pending?.S).toBe("explicit")
      const second = yield* driver.drive(env.ticket("run", id)).pipe(Effect.forkScoped)
      yield* until(() => seen.length > 1)
      expect(seen[1]).toMatchObject({ reason: "wake", resumeRequested: true })
      yield* Deferred.await(started[1]!)
      expect(bodies).toBe(2)
      expect(env.run(id).pending?.S).toBe("none")
      expect(yield* Metric.snapshot).toEqual(overrides(1))
      yield* Fiber.interrupt(second)
    }).pipe(
      Effect.scoped,
      Effect.provide(live, { local: true }),
      Effect.provideService(Metric.MetricRegistry, new Map()),
    )
  })

  it.effect("overrides a cleanup park once after a cooperative interrupt and a handoff", () => {
    const seen: ActivationHook.Activation[] = []
    const started = Array.from({ length: 2 }, () => Deferred.makeUnsafe<void>())
    let bodies = 0
    const env = hooked({ ...config, ...routes, activation: {} }, (activation) =>
      Effect.sync(() => {
        seen.push(activation)
        return seen.length === 1 ? ActivationHook.Continue() : ActivationHook.Park()
      }),
    )
    const live = Flow.toLayer(() =>
      Effect.gen(function* () {
        yield* Deferred.succeed(started[bodies++]!, undefined)
        return yield* Effect.never
      }),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Flow.execute({ id: "interrupted-then-yielded" }, { discard: true })
      const first = yield* driver.drive(env.ticket("run", id)).pipe(Effect.forkScoped)
      yield* Deferred.await(started[0]!)
      yield* Flow.interrupt(id)
      yield* TestClock.adjust(config.activationSliceMs - config.handoffReserveMs)
      expect(yield* Fiber.join(first)).toBe("yielded")
      expect(env.run(id).cancel?.S).toBe("cooperative")
      const second = yield* driver.drive(env.ticket("run", id)).pipe(Effect.forkScoped)
      yield* until(() => seen.length > 1)
      expect(seen[1]).toMatchObject({ reason: "cleanup", cancelling: true, resumeRequested: true })
      yield* Deferred.await(started[1]!)
      expect(bodies).toBe(2)
      expect(yield* Metric.snapshot).toEqual(overrides(1))
      yield* Fiber.interrupt(second)
    }).pipe(
      Effect.scoped,
      Effect.provide(live, { local: true }),
      Effect.provideService(Metric.MetricRegistry, new Map()),
    )
  })
})

describe("a handler's failure inside the hook", () => {
  it.effect("is a tagged error carrying only its kind", () =>
    Effect.gen(function* () {
      const kinds: unknown[] = []
      for (const handler of [Effect.fail("secret"), Effect.die("secret"), Effect.interrupt]) {
        const service = yield* Effect.provide(
          Effect.service(ActivationHook.Hook),
          ActivationHook.layer(() => handler as Effect.Effect<ActivationHook.Decision, unknown>),
        )
        const error = yield* internalsOf(service)!
          .invoke({} as ActivationHook.Activation, Context.empty())
          .pipe(Effect.flip)
        expect(error).toBeInstanceOf(Error)
        expect(error).toBeInstanceOf(HandlerFailed)
        expect(error._tag).toBe("HandlerFailed")
        expect(error.cause).toBeUndefined()
        expect(JSON.stringify(error)).not.toContain("secret")
        kinds.push(error.kind)
      }
      expect(kinds).toEqual(["failure", "defect", "interrupt"])
    }),
  )
})

describe("a hook that continues with no items", () => {
  for (const enabled of [false, true]) {
    it.effect(
      `matches 1.51.0 through renewal, signal and completion with activation ${enabled ? "on" : "off"}`,
      () => {
        const run = (env: ReturnType<typeof memory>) =>
          Effect.gen(function* () {
            const started = yield* Deferred.make<void>()
            const release = yield* Deferred.make<void>()
            const live = Flow.toLayer(() =>
              Effect.gen(function* () {
                yield* Activity.make({ name: "a", execute: Effect.void })
                yield* Deferred.succeed(started, undefined)
                yield* Deferred.await(release)
                yield* DurableDeferred.await(gate)
                return "done"
              }),
            ).pipe(Layer.provideMerge(env.backend))
            return yield* Effect.gen(function* () {
              const driver = yield* WorkflowDriver
              const id = yield* Flow.execute({ id: "same" }, { discard: true })
              const drive = yield* driver.drive(env.ticket("run", id)).pipe(Effect.forkScoped)
              yield* Deferred.await(started)
              yield* TestClock.adjust(config.renewMs)
              yield* Effect.gen(function* () {
                while (n(env.run(id), "leaseUntil") !== config.leaseMs + config.renewMs)
                  yield* Effect.sleep(1)
              }).pipe(Effect.timeout(2000), TestClock.withLive)
              yield* Deferred.succeed(release, undefined)
              expect(yield* Fiber.join(drive)).toBe("advanced")
              yield* done(id)
              expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
              expect(env.run(id).terminalKind?.S).toBe("complete")
              // Recorded with this run against the built core and workflow at b5801d50 (1.51.0).
              // Preserve repeated references while normalising fresh owners, generations and trace ids.
              const ids = new Map<string, number>()
              const requests = JSON.stringify(env.table.requests).replace(
                /[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}|\b(?:[a-f0-9]{32}|[a-f0-9]{16})\b/g,
                (id) => {
                  if (!ids.has(id)) ids.set(id, ids.size)
                  return `<${id.length}-${ids.get(id)}>`
                },
              )
              return createHash("sha256").update(requests).digest("hex")
            }).pipe(Effect.provide(live, { local: true }))
          })

        const env = enabled
          ? hooked({ ...config, ...routes, activation: {} }, () =>
              Effect.succeed(ActivationHook.Continue()),
            )
          : memory({ ...config, ...routes })
        return run(env).pipe(
          verify((digest) =>
            expect(digest).toBe("16c2882d6d7e80ec6be36b6dec231e8eaef7d57472570b9f00d687f8b23a8fa7"),
          ),
        )
      },
    )
  }
  it.effect("sends exactly the requests a store without a hook sends", () => {
    const run = (env: Env & Pick<ReturnType<typeof memory>, "ticket" | "backend">) => {
      const live = Flow.toLayer(() =>
        Effect.gen(function* () {
          yield* Activity.make({ name: "a", execute: Effect.void })
          yield* DurableDeferred.await(gate)
          return "done"
        }),
      ).pipe(Layer.provideMerge(env.backend))
      return Effect.gen(function* () {
        const driver = yield* WorkflowDriver
        const id = yield* Flow.execute({ id: "same" }, { discard: true })
        yield* driver.drive(env.ticket("run", id))
        yield* done(id)
        yield* driver.drive(env.ticket("run", id))
        // Each request's command, and for a transaction its items' kinds and entity types, in order.
        return env.table.requests.map(({ command, input }) =>
          command === "TransactWriteItems"
            ? [
                command,
                ...((input.TransactItems ?? []) as TransactWriteItem[]).map((item) => {
                  const [kind, op] = Object.entries(item)[0]!
                  const row = (op as { Item?: Item }).Item
                  return `${kind}:${row ? entity(row) : JSON.stringify((op as { Key?: Item }).Key?.pk)}`
                }),
              ].join(" ")
            : command,
        )
      }).pipe(Effect.provide(live, { local: true }))
    }
    return Effect.gen(function* () {
      const plain = yield* run(memory({ ...config, ...routes }))
      let calls = 0
      const withHook = yield* run(
        hooked({ ...config, ...routes, activation: {} }, () =>
          Effect.sync(() => {
            calls++
            return ActivationHook.Continue()
          }),
        ),
      )
      expect(calls).toBe(2)
      expect(withHook).toEqual(plain)
    })
  })
})

describe("tracing and capacity", () => {
  it.effect(
    "runs the hook on the driver's clock and tracer, not the ones its layer was built with",
    () => {
      const tracing = recordingTracer()
      const built = recordingTracer()
      const frozen: Clock.Clock = {
        currentTimeMillisUnsafe: () => 1,
        currentTimeMillis: Effect.succeed(1),
        currentTimeNanosUnsafe: () => 1_000_000n,
        currentTimeNanos: Effect.succeed(1_000_000n),
        monotonicTimeNanosUnsafe: () => 1_000_000n,
        monotonicTimeNanos: Effect.succeed(1_000_000n),
        sleep: () => Effect.void,
      }
      const seen: Array<number> = []
      const env = hooked(
        { ...config, ...routes, activation: {} },
        () =>
          Clock.currentTimeMillis.pipe(
            Effect.tap((now) => Effect.sync(() => void seen.push(now))),
            Effect.andThen(Effect.void.pipe(Effect.withSpan("app.hook"))),
            Effect.as(ActivationHook.Continue()),
          ),
        { tables: [AppTable] },
        (layer) =>
          layer.pipe(
            Layer.provide(Layer.succeed(Clock.Clock, frozen)),
            Layer.provide(Layer.succeed(Tracer.Tracer, built.tracer)),
          ),
      )
      const live = Flow.toLayer(() => Effect.succeed("done")).pipe(Layer.provideMerge(env.backend))
      return Effect.gen(function* () {
        const driver = yield* WorkflowDriver
        yield* TestClock.adjust(5000)
        const id = yield* Flow.execute({ id: "clock" }, { discard: true })
        expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
        expect(seen).toEqual([5000])
        expect(recordedSpan(tracing.latest("app.hook")).parent).toEqual(
          spanContext(tracing.latest("Workflow.ActivationHook")),
        )
      }).pipe(Effect.provide(live, { local: true }), Effect.withTracer(tracing.tracer))
    },
  )

  it.effect("traces the hook under the activation and charges its requests to the claim", () => {
    const tracing = recordingTracer()
    const reports: ConsumedCapacity.OperationReport[] = []
    const observe = ConsumedCapacity.layer({
      onOperation: (report) => Effect.sync(() => void reports.push(report)),
    })
    let fail = false
    const env = hooked({ ...config, ...routes, activation: { retryMs: 5000 } }, (activation) =>
      Effect.gen(function* () {
        if (fail) return yield* Effect.fail("boom")
        // A read of its own, to be charged under the claim.
        const db = yield* appDb
        yield* db.entities.Displaced.get({ id: activation.executionId, epoch: 0 }).pipe(
          Effect.option,
        )
        return ActivationHook.Continue()
      }),
    )
    const live = Flow.toLayer(() => DurableDeferred.await(gate).pipe(Effect.as("done"))).pipe(
      Layer.provideMerge(env.backend),
    )
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Flow.execute({ id: "traced" }, { discard: true })
      expect(yield* driver.drive(env.ticket("run", id))).toBe("advanced")
      const activate = tracing.latest("Workflow.Activate")
      const hookSpan = tracing.latest("Workflow.ActivationHook")
      expect(recordedSpan(hookSpan)).toMatchObject({
        parent: spanContext(activate),
        attributes: { "workflow.hook.decision": "continue", "workflow.hook.items": 0 },
      })
      const claim = reports.find(({ operation }) => operation === "Workflow.Claim")!
      expect(claim.nested.some(({ operation }) => operation === "Workflow.ActivationHook")).toBe(
        true,
      )
      // The next activation links back with the predecessor's disposition.
      yield* done(id)
      fail = true
      expect(yield* driver.drive(env.ticket("run", id))).toBe("yielded")
      const second = tracing.latest("Workflow.Activate")
      expect(Object.fromEntries(second.attributes)).toMatchObject({
        "workflow.predecessor.disposition": "suspended",
      })
      expect(
        second.links.find(({ attributes }) => attributes["workflow.link"] === "previous")
          ?.attributes,
      ).toMatchObject({ "workflow.disposition": "suspended" })
      const failed = tracing.latest("Workflow.ActivationHook")
      expect(failed.status).toMatchObject({ _tag: "Ended", exit: { _tag: "Failure" } })
      expect(Object.fromEntries(failed.attributes)).toMatchObject({
        "workflow.hook.decision": "failed",
        "workflow.journal.progressed": false,
      })
      const deferring = reports.filter(({ operation }) => operation === "Workflow.Claim").at(-1)!
      expect(
        deferring.nested.some(({ operation }) => operation === "Workflow.ActivationDefer"),
      ).toBe(true)
    }).pipe(
      Effect.provide(live, { local: true }),
      Effect.provide(observe, { local: true }),
      Effect.withTracer(tracing.tracer),
    )
  })
})

describe("activation hook metrics", () => {
  const event = (outcome: string, count: number) =>
    expect.objectContaining({
      id: "effect_dynamodb.workflow.events",
      attributes: { operation: "Activate", outcome },
      state: expect.objectContaining({ count }),
    })

  it.effect("counts each decision, deferral and predecessor, and times each call", () => {
    const env = hooked({ ...config, ...routes, activation: { retryMs: 5000 } }, (a) =>
      Effect.suspend(() => {
        switch (a.executionId.length > 0 && ids.get(a.executionId)) {
          case "park":
            return Effect.succeed(ActivationHook.Park())
          case "fail":
            return Effect.fail("boom")
          case "refuse":
            return Effect.succeed(42 as never)
          default:
            return Effect.succeed(ActivationHook.Continue())
        }
      }),
    )
    const ids = new Map<string, string>()
    const live = Flow.toLayer(() => DurableDeferred.await(gate).pipe(Effect.as("done"))).pipe(
      Layer.provideMerge(env.backend),
    )
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      for (const kind of ["continue", "park", "fail", "refuse"]) {
        const id = yield* Flow.execute({ id: kind }, { discard: true })
        ids.set(id, kind)
        yield* driver.drive(env.ticket("run", id))
      }
      const continued = [...ids].find(([, kind]) => kind === "continue")![0]
      yield* done(continued)
      expect(yield* driver.drive(env.ticket("run", continued))).toBe("advanced")
      const metrics = yield* Metric.snapshot
      expect(metrics).toEqual(
        expect.arrayContaining([
          event("hook-continue", 2),
          event("hook-park", 1),
          event("hook-failed", 1),
          event("hook-refused", 1),
          event("hook-deferred", 2),
          event("predecessor-suspended", 1),
          expect.objectContaining({
            id: "effect_dynamodb.workflow.milliseconds",
            attributes: { operation: "ActivationHook" },
            state: expect.objectContaining({ count: 5 }),
          }),
        ]),
      )
      expect(metrics).not.toEqual(expect.arrayContaining([event("park-overridden", 1)]))
    }).pipe(
      Effect.provide(live, { local: true }),
      Effect.provideService(Metric.MetricRegistry, new Map()),
    )
  })
})

describe("a predecessor that died", () => {
  it.effect(
    "is accounted exactly once, through a lost claim reply and a successor that dies too",
    () => {
      const options = { ...config, skewMs: 10, ...routes, activation: {} }
      const seen: ActivationHook.Activation[] = []
      const started = Array.from({ length: 3 }, () => Deferred.makeUnsafe<void>())
      let bodies = 0
      const env = hooked(options, (activation) =>
        Effect.gen(function* () {
          seen.push(activation)
          const db = yield* appDb
          return ActivationHook.Continue({
            writes: Option.match(activation.predecessor, {
              onNone: () => [],
              onSome: (p) => [
                db.entities.Displaced.create({
                  id: activation.executionId,
                  epoch: p.epoch,
                  owner: p.owner,
                  disposition: p.disposition,
                }),
              ],
            }),
          })
        }),
      )
      const live = Flow.toLayer(() =>
        Effect.gen(function* () {
          yield* Deferred.succeed(started[bodies++]!, undefined)
          return yield* Effect.never
        }),
      ).pipe(Layer.provideMerge(env.backend))
      const refuseWrites = () => {
        env.faults.beforeTransaction = () =>
          Effect.fail(
            new DynamoError({ operation: "TransactWriteItems", cause: new Error("down") }),
          )
      }
      return Effect.gen(function* () {
        const driver = yield* WorkflowDriver
        const id = yield* Flow.execute({ id: "deaths" }, { discard: true })
        /** Runs one owner to its body, then kills it: nothing it writes after that lands. */
        const dies = (index: number) =>
          Effect.gen(function* () {
            const fiber = yield* driver.drive(env.ticket("run", id)).pipe(Effect.forkScoped)
            yield* Deferred.await(started[index]!)
            const owner = env.run(id).owner?.S
            refuseWrites()
            yield* Fiber.interrupt(fiber)
            env.faults.beforeTransaction = undefined
            expect(env.run(id).state?.S).toBe("running")
            yield* TestClock.adjust(options.leaseMs + options.skewMs + 1)
            return owner
          })
        const a = yield* dies(0)
        // B's claim, carrying A's row, is applied and its reply lost: reconciled, it runs.
        env.faults.afterWrite = (items) => items.some((item) => entity(item) === "Displaced")
        const b = yield* dies(1)
        expect(env.faults.afterWrite).toBeUndefined()
        const c = yield* driver.drive(env.ticket("run", id)).pipe(Effect.forkScoped)
        yield* Deferred.await(started[2]!)
        expect(
          seen
            .map((s) => Option.getOrUndefined(s.predecessor))
            .map((p) => p && [p.owner, p.epoch, p.disposition]),
        ).toEqual([undefined, [a, 1, "ownerDeath"], [b, 2, "ownerDeath"]])
        const rows = [...env.table.items.values()].filter((item) => entity(item) === "Displaced")
        expect(rows.map((row) => [n(row, "epoch"), row.owner?.S]).sort()).toEqual([
          [1, a],
          [2, b],
        ])
        expect(env.run(id).stallDeaths?.N).toBe("2")
        yield* Fiber.interrupt(c)
      }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
    },
  )
})

describe("a claim's deadlines around its commit and its retries", () => {
  const roomy = {
    ...config,
    ...routes,
    activationSliceMs: 30_000,
    handoffReserveMs: 5000,
    leaseMs: 60_000,
    renewMs: 10_000,
    activation: { timeoutMs: 5000 },
  }
  /** Ticks the test clock until `fiber` ends, at most `ms` of clock time. */
  const tick = (fiber: Fiber.Fiber<unknown, unknown>, ms: number, step = 25) =>
    Effect.gen(function* () {
      for (let i = 0; i < ms / step && fiber.pollUnsafe() === undefined; i++)
        yield* TestClock.adjust(step)
    })

  it.effect("doesn't let the drive's first deadline interrupt a committed claim", () => {
    let bodies = 0
    const env = hooked(roomy, () => Effect.sleep(4000).pipe(Effect.as(ActivationHook.Continue())))
    const live = Flow.toLayer(() =>
      Effect.sync(() => {
        bodies++
        return "done"
      }),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Flow.execute({ id: "late-confirm" }, { discard: true })
      // The claim's snapshot takes 17 s and the hook 4 s, so the claim commits at 21 s; reading
      // its ownership back takes 11 s more, past the drive's first 30 s cap.
      let read = false
      let confirmed = false
      env.faults.beforeSnapshot = (input) => {
        if (!read && input.TransactItems?.length === 2) {
          read = true
          return Effect.sleep(17_000)
        }
        if (!confirmed && env.run(id).state?.S === "running") {
          confirmed = true
          return Effect.sleep(11_000)
        }
        return Effect.void
      }
      const fiber = yield* driver.drive(env.ticket("run", id)).pipe(Effect.exit, Effect.forkScoped)
      yield* tick(fiber, 40_000)
      const result = yield* Fiber.join(fiber)
      expect(read && confirmed).toBe(true)
      expect(result).toMatchObject({ _tag: "Success", value: "advanced" })
      expect(bodies).toBe(1)
      expect(env.run(id).state?.S).not.toBe("running")
    }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
  })

  it.effect("doesn't let the drive's first deadline interrupt a claim whose reply was lost", () => {
    let bodies = 0
    const env = hooked(roomy, () => Effect.sleep(4000).pipe(Effect.as(ActivationHook.Continue())))
    const live = Flow.toLayer(() =>
      Effect.sync(() => {
        bodies++
        return "done"
      }),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Flow.execute({ id: "lost-reply" }, { discard: true })
      // The claim's snapshot takes 17 s and the hook 4 s, so the claim is sent at 21 s. It commits
      // but its reply is lost, and the read that finds it committed takes 11 s, past the drive's
      // first 30 s cap.
      let read = false
      let reconciled = false
      env.faults.beforeSnapshot = (input) => {
        if (!read && input.TransactItems?.length === 2) {
          read = true
          return Effect.sleep(17_000)
        }
        if (!reconciled && env.run(id).state?.S === "running") {
          reconciled = true
          return Effect.sleep(11_000)
        }
        return Effect.void
      }
      env.faults.afterWrite = (items) =>
        items.some((item) => entity(item) === "Wf1Execution" && item.state?.S === "running")
      const fiber = yield* driver.drive(env.ticket("run", id)).pipe(Effect.exit, Effect.forkScoped)
      yield* tick(fiber, 40_000)
      const result = yield* Fiber.join(fiber)
      expect(env.faults.afterWrite).toBeUndefined()
      expect(read && reconciled).toBe(true)
      expect(result).toMatchObject({ _tag: "Success", value: "advanced" })
      expect(bodies).toBe(1)
      expect(env.run(id).state?.S).not.toBe("running")
      expect(yield* Metric.snapshot).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: "effect_dynamodb.workflow.events",
            attributes: { operation: "Claim", outcome: "reconciled" },
            state: expect.objectContaining({ count: 1 }),
          }),
        ]),
      )
    }).pipe(
      Effect.scoped,
      Effect.provide(live, { local: true }),
      Effect.provideService(Metric.MetricRegistry, new Map()),
    )
  })

  it.effect("retries one transient caller conflict when the first backoff fits the budget", () => {
    let calls = 0
    let bodies = 0
    // 800 ms slice: 600 ms are left above minBodyMs, room for the first retry's backoff of at
    // most 60 ms and the hook's 200 ms, though not for the 1 s longest backoff.
    const env = hooked(
      { ...config, ...routes, activation: { timeoutMs: 200, minBodyMs: 100, retryMs: 5000 } },
      (a) =>
        Effect.gen(function* () {
          calls++
          const db = yield* appDb
          return ActivationHook.Continue({
            writes: [
              db.entities.Displaced.create({
                id: a.executionId,
                epoch: a.epoch,
                owner: a.owner,
                disposition: "x",
              }),
            ],
          })
        }),
    )
    const live = Flow.toLayer(() =>
      Effect.sync(() => {
        bodies++
        return "done"
      }),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Flow.execute({ id: "one-conflict" }, { discard: true })
      let conflicted = false
      env.faults.beforeTransaction = (input) => {
        const items = input.TransactItems ?? []
        if (conflicted || !items.some(({ Put }) => entity(Put?.Item) === "Displaced"))
          return Effect.void
        conflicted = true
        return Effect.fail(
          classifyError("TransactWriteItems")(
            transactionCanceled(
              items.map((_, i) => ({ Code: i === 2 ? "TransactionConflict" : "None" })),
            ),
          ),
        )
      }
      const fiber = yield* driver.drive(env.ticket("run", id)).pipe(Effect.forkScoped)
      // Only the retry's backoff moves the clock; the hook's 200 ms bound is past the horizon.
      yield* sleepsWithin(60)(fiber)
      expect(yield* Fiber.join(fiber)).toBe("advanced")
      expect(conflicted).toBe(true)
      expect(calls).toBe(2)
      expect(bodies).toBe(1)
    }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
  })

  it.effect(
    "defers at the first delivery when a retry couldn't pay for the claim's round trip",
    () => {
      let calls = 0
      let bodies = 0
      const env = hooked(
        {
          ...config,
          ...routes,
          activationSliceMs: 4000,
          leaseMs: 10_000,
          activation: { minBodyMs: 100, timeoutMs: 75, retryMs: 5000 },
        },
        (a) =>
          Effect.gen(function* () {
            calls++
            const db = yield* appDb
            return ActivationHook.Continue({
              writes: [
                db.entities.Displaced.create({
                  id: a.executionId,
                  epoch: 0,
                  owner: "x",
                  disposition: "x",
                }),
              ],
            })
          }),
      )
      const live = Flow.toLayer(() =>
        Effect.sync(() => {
          bodies++
          return "done"
        }),
      ).pipe(Layer.provideMerge(env.backend))
      return Effect.gen(function* () {
        const driver = yield* WorkflowDriver
        const id = yield* Flow.execute({ id: "slow-claim" }, { discard: true })
        // The caller's row already exists, so its create loses on every attempt.
        const db = yield* appDb.pipe(Effect.provide(env.services))
        yield* db.entities.Displaced.put({ id, epoch: 0, owner: "x", disposition: "x" })
          .asEffect()
          .pipe(Effect.provide(env.services))
        // Each claim transaction takes 2,050 ms: after the first loss 1,850 ms remain, enough for a
        // backoff and the hook's 75 ms but not for another 2,050 ms round trip and the deferral.
        env.faults.beforeTransaction = (input) =>
          input.TransactItems?.some(({ Put }) => entity(Put?.Item) === "Displaced")
            ? Effect.sleep(2050)
            : Effect.void
        const hint = env.ticket("run", id)
        const start = yield* Clock.currentTimeMillis
        const fiber = yield* driver.drive(hint).pipe(Effect.exit, Effect.forkScoped)
        yield* tick(fiber, 8000)
        expect(yield* Fiber.join(fiber)).toMatchObject({ _tag: "Success", value: "yielded" })
        expect(calls).toBe(1)
        expect(bodies).toBe(0)
        expect(env.ticket("run", id).generation).not.toBe(hint.generation)
        expect(n(runTicket(env, id), "due")! - start).toBeGreaterThanOrEqual(5000)
      }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
    },
  )

  it.effect(
    "doesn't renew a caller's allowance that doesn't count down when the cap restarts",
    () => {
      let completed = false
      const options = {
        ...roomy,
        handoffReserveMs: 500,
        activation: { timeoutMs: 100, minBodyMs: 100 },
      }
      const env = hooked(options, () => Effect.succeed(ActivationHook.Continue()))
      const live = Flow.toLayer(() =>
        Effect.sleep(3200).pipe(
          Effect.andThen(
            Effect.sync(() => {
              completed = true
              return "done"
            }),
          ),
        ),
      ).pipe(Layer.provideMerge(env.backend))
      return Effect.gen(function* () {
        const driver = yield* WorkflowDriver
        const id = yield* Flow.execute({ id: "fixed-allowance" }, { discard: true })
        const fiber = yield* driver
          .drive(env.ticket("run", id), { remainingMillis: () => 2000 })
          .pipe(Effect.exit, Effect.forkScoped)
        yield* tick(fiber, 5000)
        const result = yield* Fiber.join(fiber)
        // 2,000 ms from the start of the drive, less the 500 ms reserve: the body hands off at 1.5 s.
        expect(completed).toBe(false)
        expect(result).toMatchObject({ _tag: "Success", value: "yielded" })
        expect(env.run(id).state?.S).toBe("ready")
      }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
    },
  )

  it.effect("still reads a caller's live countdown as it is, though the cap restarts", () => {
    let bodies = 0
    const options = {
      ...roomy,
      handoffReserveMs: 500,
      activation: { timeoutMs: 100, minBodyMs: 100 },
    }
    const env = hooked(options, () => Effect.succeed(ActivationHook.Continue()))
    const live = Flow.toLayer(() =>
      Effect.sync(() => {
        bodies++
        return "done"
      }),
    ).pipe(Layer.provideMerge(env.backend))
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Flow.execute({ id: "countdown" }, { discard: true })
      // Reading the claim's ownership back takes 1.7 s of the caller's 2 s, into its 500 ms reserve.
      let confirmed = false
      env.faults.beforeSnapshot = () => {
        if (confirmed || env.run(id).state?.S !== "running") return Effect.void
        confirmed = true
        return Effect.sleep(1700)
      }
      const clock = yield* TestClock.testClockWith(Effect.succeed)
      const start = clock.currentTimeMillisUnsafe()
      const fiber = yield* driver
        .drive(env.ticket("run", id), {
          remainingMillis: () => 2000 - (clock.currentTimeMillisUnsafe() - start),
        })
        .pipe(Effect.forkScoped)
      yield* tick(fiber, 2500, 5)
      expect(confirmed).toBe(true)
      expect(yield* Fiber.join(fiber)).toBe("yielded")
      expect(bodies).toBe(0)
    }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
  })
})

describe("stream appends in activation writes", () => {
  const History = history(AppTable)
  const key = { id: "history" }
  const event = new Recorded({ value: "recorded" })
  const append = (version = 0) => History.appendOp(key, [event], version)
  const options = {
    ...config,
    ...routes,
    activationSliceMs: 30000,
    leaseMs: 40000,
    activation: { retryMs: 5000 },
  }
  const Devices = Entity.make({
    model: Schema.Struct({ id: Schema.String, tenant: Schema.String, group: Schema.String }),
    entityType: "Device",
    primaryKey: { pk: { field: "pk", composite: ["id"] }, sk: { field: "sk", composite: [] } },
    indexes: {
      byTenant: {
        name: "gsi1",
        pk: { field: "gsi1pk", composite: ["tenant"] },
        sk: { field: "gsi1sk", composite: ["group", "id"] },
        shards: { by: ["group"], layouts: "provided" },
      },
    },
  })
  const DeviceTable = Table.make({
    schema: DynamoSchema.make({ name: "devices", version: 1 }),
    entities: { Devices },
  })
  const layouts = ShardLayouts.layer([ShardLayouts.of(Devices, { byTenant: { default: 4 } })])
  type Memory = ReturnType<typeof memory>
  const run = (
    decide: (
      a: ActivationHook.Activation,
      env: Memory,
    ) => Effect.Effect<ActivationHook.Decision, unknown, DynamoClient | TableConfig>,
    setup: {
      prepare?: (
        env: Memory,
        id: string,
      ) => Effect.Effect<unknown, unknown, DynamoClient | TableConfig>
      undeclared?: boolean
      shards?: "hook" | "driver" | "none" | "bound"
      blobs?: ReturnType<typeof BlobStore.memory>
      remainingMillis?: () => number
    } = {},
  ) => {
    const env = memory(options)
    const tables = Layer.mergeAll(
      env.layer,
      AppTable.layer({ name: "app" }),
      Files.layer({ name: "files" }),
      DeviceTable.layer({ name: "devices" }),
      setup.shards === "hook" ? layouts : Layer.empty,
    )
    const services = setup.blobs ? Layer.merge(tables, BlobStore.layer(setup.blobs)) : tables
    const seen: ActivationHook.Activation[] = []
    const logs: ReturnType<typeof Logger.formatStructured.log>[] = []
    const hook = ActivationHook.layer(
      (a) => {
        seen.push(a)
        return decide(a, env)
      },
      { tables: setup.undeclared ? [] : [AppTable, Files, DeviceTable] },
    ).pipe(Layer.provide(services))
    const backend = env.store.layer(options).pipe(Layer.provide(hook), Layer.provide(env.layer))
    const live = Flow.toLayer(() => Effect.succeed("done")).pipe(Layer.provideMerge(backend))
    const other = BlobStore.memory()
    const unsettled: unknown[] = []
    return Effect.gen(function* () {
      const driver = yield* WorkflowDriver
      const id = yield* Flow.execute({ id: "append" }, { discard: true })
      if (setup.prepare) yield* setup.prepare(env, id).pipe(Effect.provide(services), Effect.orDie)
      const before = structuredClone(env.run(id))
      const start = env.table.requests.length
      const fiber = yield* driver
        .drive(
          env.ticket("run", id),
          setup.remainingMillis ? { remainingMillis: setup.remainingMillis } : {},
        )
        .pipe(
          Effect.provide([
            BlobStore.layer(other),
            Compression.layer([ZlibCompression.gzip()]),
            setup.shards === "driver"
              ? layouts
              : setup.shards
                ? Layer.empty
                : ShardLayouts.layer([]),
            Offload.layerObserver({
              onUnsettled: (upload) =>
                Effect.sync(() => {
                  unsettled.push(upload)
                }),
            }),
          ]),
          Effect.match({ onSuccess: (value) => value, onFailure: (error) => error }),
          Effect.forkScoped,
        )
      yield* ticks(fiber)
      const outcome = yield* Fiber.join(fiber)
      const requests = env.table.requests.slice(start)
      const events = yield* History.read(key).pipe(Effect.provide(services))
      return {
        env,
        id,
        seen,
        before,
        after: env.run(id),
        outcome,
        requests,
        events,
        services,
        other,
        unsettled,
        logs,
        metrics: yield* Metric.snapshot,
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(live, { local: true }),
      Effect.provide(
        Logger.layer([
          Logger.make((options) => {
            logs.push(Logger.formatStructured.log(options))
          }),
        ]),
      ),
      Effect.provideService(Metric.MetricRegistry, new Map()),
    )
  }
  type Run = Effect.Success<ReturnType<typeof run>>
  const deferred = (result: Run, reason: Record<string, string>) => {
    expect(result.outcome).toBe("yielded")
    expect(result.after).toEqual(result.before)
    expect(result.logs).toHaveLength(1)
    expect(result.logs[0]!.annotations).toEqual({
      "workflow.target": expect.stringMatching(/^[a-f0-9]{64}$/),
      ...("workflow.problem" in reason
        ? { "workflow.error": "WorkflowActivationRefused", "workflow.code": "EDD-9193" }
        : { "workflow.error": "WorkflowActivationFailed", "workflow.code": "EDD-9194" }),
      ...reason,
    })
  }
  const together = (result: Run, state: string) => {
    const claim = sends(result.env).find((items) =>
      items.some(({ Put }) => Put?.Item?.state?.S === state),
    )
    expect(claim?.some(({ Put }) => Put?.TableName === "app")).toBe(true)
    expect(result.events.map((e) => e.data)).toEqual([event])
  }
  for (const bound of [false, true]) {
    it.effect(`commits ${bound ? "a bound" : "an unbound"} append with the claim`, () =>
      run(() =>
        Effect.gen(function* () {
          const stream = bound ? yield* EventStore.bind(History) : History
          return ActivationHook.Continue({ writes: [stream.appendOp(key, [event], 0)] })
        }),
      ).pipe(verify((result) => together(result, "running"))),
    )
  }

  it.effect("commits a sealing append with the park", () =>
    Effect.gen(function* () {
      const result = yield* run(() =>
        Effect.succeed(
          ActivationHook.Park({
            writes: [
              History.appendOp(key, [event], 0, { seal: true, snapshot: { value: event.value } }),
            ],
          }),
        ),
      )
      together(result, "parked")
      const error = yield* History.append(key, [event], 1).pipe(
        Effect.flip,
        Effect.provide(result.services),
      )
      expect(error._tag).toBe("StreamSealed")
    }),
  )

  const stale = () => History.append(key, [new Recorded({ value: "prior" })], 0)
  it.effect("reconsiders a stale version and commits only the second decision", () =>
    Effect.gen(function* () {
      const result = yield* run((a) =>
        Effect.gen(function* () {
          const version = yield* History.currentVersion(key, { consistentRead: true })
          if (!version) yield* stale()
          return ActivationHook.Continue({
            writes: [History.appendOp(key, [new Recorded({ value: a.owner })], version)],
          })
        }),
      )
      expect(result.seen).toHaveLength(2)
      expect(result.events.map((e) => e.data.value)).toEqual(["prior", result.seen[1]!.owner])
    }),
  )
  it.effect("defers after seven stale versions without claiming or appending", () =>
    run(() => Effect.succeed(ActivationHook.Continue({ writes: [append(1)] }))).pipe(
      verify((result) => {
        deferred(result, { "workflow.cause": "CallerConditionsLost" })
        expect(result.seen).toHaveLength(7)
        expect(result.events).toHaveLength(0)
      }),
    ),
  )
  it.effect("sees a seal on the next call and continues without writing", () =>
    Effect.gen(function* () {
      const seals: boolean[] = []
      const result = yield* run(() =>
        Effect.gen(function* () {
          const latest = yield* History.readLatest(key, { consistentRead: true })
          seals.push(!!latest.seal)
          if (latest.seal) return ActivationHook.Continue()
          yield* History.append(key, [event], 0, { seal: true, snapshot: { value: event.value } })
          return ActivationHook.Continue({ writes: [append(1)] })
        }),
      )
      expect(result.outcome).toBe("advanced")
      expect(seals).toEqual([false, true])
      expect(result.events).toHaveLength(1)
    }),
  )
  it.effect("counts a simultaneous header and stream loss only as a claim conflict", () =>
    run(
      (a) =>
        Effect.succeed(ActivationHook.Continue({ writes: [append(a.resumeRequested ? 1 : 0)] })),
      {
        prepare: (env, id) =>
          Effect.gen(function* () {
            yield* stale()
            env.faults.beforeTransaction = () =>
              Effect.sync(() => {
                env.faults.beforeTransaction = undefined
                const h = env.run(id)
                h.revision = { N: String(n(h, "revision")! + 1) }
                h.pending = { S: "explicit" }
              })
          }),
      },
    ).pipe(
      verify((result) => {
        expect(result.seen.map((a) => a.resumeRequested)).toEqual([false, true])
        expect(result.events).toHaveLength(2)
        const outcomes = result.metrics
          .filter((m) => m.attributes?.operation === "Claim")
          .map((m) => m.attributes?.outcome)
        expect(outcomes).toContain("conflict")
        expect(outcomes).not.toContain("caller-loss")
      }),
    ),
  )
  it.effect("retries a transaction conflict at a nested position", () =>
    run(() => Effect.succeed(ActivationHook.Continue({ writes: [append()] })), {
      prepare: (env) =>
        Effect.sync(() => {
          env.faults.beforeTransaction = (input) => {
            env.faults.beforeTransaction = undefined
            return Effect.fail(
              classifyError("TransactWriteItems")(
                transactionCanceled(
                  input.TransactItems!.map((_, i) => ({
                    Code: i === 2 ? "TransactionConflict" : "None",
                  })),
                ),
              ),
            )
          }
        }),
    }).pipe(
      verify((result) => {
        expect(result.seen).toHaveLength(2)
        together(result, "running")
      }),
    ),
  )
  it.effect("reconsiders a nested loss before deferring a taken unique value", () =>
    run(
      () =>
        Effect.gen(function* () {
          const version = yield* History.currentVersion(key, { consistentRead: true })
          if (!version) yield* stale()
          return ActivationHook.Continue({
            writes: [Slot.create({ id: "new", slot: "taken" }), append(version)],
          })
        }),
      { prepare: () => Slot.put({ id: "prior", slot: "taken" }).asEffect() },
    ).pipe(
      verify((result) => {
        deferred(result, { "workflow.cause": "CallerItemsRefused" })
        expect(result.seen).toHaveLength(2)
        expect(result.events.map((e) => e.data.value)).toEqual(["prior"])
      }),
    ),
  )
  for (const [name, events] of [
    ["empty", []],
    ["invalid", [{ _tag: "Recorded", value: 42 } as unknown as Recorded]],
    ["oversized", Array.from({ length: 100 }, () => event)],
  ] as const) {
    it.effect(`defers an ${name} append`, () =>
      run(() =>
        Effect.succeed(ActivationHook.Continue({ writes: [History.appendOp(key, events, 0)] })),
      ).pipe(
        verify((result) => {
          deferred(result, { "workflow.cause": "CallerItemsRefused" })
          expect(result.events).toHaveLength(0)
          expect(result.seen).toHaveLength(1)
        }),
      ),
    )
  }
  for (const which of ["bound", "unbound", "store"] as const) {
    it.effect(
      `refuses writes outside the declared application tables for the ${which} stream`,
      () =>
        run(
          (_, env) =>
            Effect.gen(function* () {
              const stream =
                which === "store"
                  ? history(env.store.table)
                  : which === "bound"
                    ? yield* EventStore.bind(History)
                    : History
              return ActivationHook.Continue({ writes: [stream.appendOp(key, [event], 0)] })
            }),
          { undeclared: true },
        ).pipe(
          verify((result) =>
            deferred(result, { "workflow.problem": which === "store" ? "store" : "table" }),
          ),
        ),
    )
  }
  it.effect("keeps the append when a pending resume overrides a park", () =>
    run(() => Effect.succeed(ActivationHook.Park({ writes: [append()] })), {
      prepare: (env, id) =>
        Effect.sync(() => {
          env.run(id).pending = { S: "explicit" }
        }),
    }).pipe(
      verify((result) => {
        expect(result.seen[0]?.resumeRequested).toBe(true)
        together(result, "running")
      }),
    ),
  )

  const document = () => Documents.put({ id: "doc", data: new Uint8Array([1, 2, 3]) })
  const compressed = EventStore.makeStream({
    table: Files,
    streamName: "Compressed",
    events: [Recorded],
    streamId: { composite: ["id"] },
    storedAs: { data: DynamoModel.Packed({ format: "json", compression: { codec: "gzip" } }) },
  })
  it.effect(
    "sends the validated writes even if the hook changes its array during a service check",
    () =>
      Effect.gen(function* () {
        const checking = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const op = Archive.appendOp(key, [event], 0)
        const writes: ActivationHook.Write[] = [
          {
            ...op,
            _check: Effect.gen(function* () {
              yield* Deferred.succeed(checking, undefined)
              yield* Deferred.await(release)
              yield* op._check!
            }),
          },
          append(),
        ]
        const fiber = yield* run(() => Effect.succeed(ActivationHook.Continue({ writes })), {
          blobs: BlobStore.memory(),
        }).pipe(Effect.forkScoped)
        yield* Deferred.await(checking)
        writes.splice(1, 1, document())
        yield* Deferred.succeed(release, undefined)
        const result = yield* Fiber.join(fiber)
        together(result, "running")
        expect([...result.env.table.items.values()].some((row) => entity(row) === "Document")).toBe(
          false,
        )
      }).pipe(Effect.scoped),
  )

  for (const [shards, title] of [
    ["none", "defers an unbound item missing its shard layouts"],
    ["driver", "defers an unbound item when only the driver has shard layouts"],
    ["hook", "uses the hook layer's shard layouts for an unbound item"],
    ["bound", "uses a bound item's shard layouts without requiring them on the hook layer"],
  ] as const) {
    it.effect(title, () =>
      Effect.gen(function* () {
        const device = { id: "one", tenant: "a", group: "g" }
        const result = yield* run(
          () =>
            Effect.gen(function* () {
              const devices =
                shards === "bound"
                  ? (yield* DynamoClient.make({
                      entities: { Devices },
                      tables: { DeviceTable },
                    }).pipe(Effect.provide(layouts))).entities.Devices
                  : Devices
              return ActivationHook.Continue({ writes: [devices.put(device)] })
            }),
          { shards },
        )
        const rows = [...result.env.table.items.values()].filter((row) => entity(row) === "Device")
        if (shards === "none" || shards === "driver") {
          deferred(result, { "workflow.cause": "HookDefect", "workflow.defect": "EDD-9181" })
          expect(rows).toHaveLength(0)
          expect(result.requests.map((r) => r.command)).toEqual([
            "TransactGetItems",
            "TransactGetItems",
            "TransactWriteItems",
          ])
        } else {
          expect(result.outcome).toBe("advanced")
          expect(rows).toHaveLength(1)
          expect(rows[0]?.gsi1pk?.S).toBeDefined()
        }
      }),
    )
  }

  for (const decision of ["Continue", "Park"] as const) {
    it.effect(`keeps the engine's uploads in the workflow store on ${decision}`, () => {
      const engine = BlobStore.memory()
      const hookStore = BlobStore.memory()
      const caller = BlobStore.memory()
      const env = memory(options)
      const store = DynamoWorkflow.makeStore({ shards: 1, slices: 1, external: { threshold: 0 } })
      const hookServices = Layer.mergeAll(
        env.layer,
        Files.layer({ name: "files" }),
        BlobStore.layer(hookStore),
      )
      const hook = ActivationHook.layer(
        () =>
          Effect.succeed(
            ActivationHook[decision]({
              writes: [document(), Archive.appendOp(key, [event], 0)],
            }),
          ),
        { tables: [Files] },
      ).pipe(Layer.provide(hookServices))
      const backend = store
        .layer(options)
        .pipe(
          Layer.provide(hook),
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(DynamoClient, env.client),
              store.table.layer({ name: "workflow" }),
              BlobStore.layer(engine),
            ),
          ),
        )
      const live = Flow.toLayer(() => Effect.succeed("done")).pipe(Layer.provideMerge(backend))
      return Effect.gen(function* () {
        const driver = yield* WorkflowDriver
        const id = yield* Flow.execute({ id: "stores" }, { discard: true })
        const before = engine.inspect().calls.put
        const outcome = yield* driver
          .drive(env.ticket("run", id))
          .pipe(Effect.provideService(BlobStore, caller))
        expect(outcome).toBe("advanced")
        expect(env.run(id).state?.S).toBe(decision === "Continue" ? "terminal" : "parked")
        expect(engine.inspect().calls.put).toBeGreaterThan(before)
        expect(hookStore.inspect().calls.put).toBe(2)
        expect(caller.inspect().calls.put).toBe(0)
      }).pipe(Effect.provide(live, { local: true }))
    })
  }

  it.effect("uses the hook's store for unbound items and binding in the handler", () =>
    Effect.gen(function* () {
      const blobs = BlobStore.memory()
      const result = yield* run(
        () =>
          Effect.gen(function* () {
            const bound = yield* EventStore.bind(Archive)
            return ActivationHook.Continue({
              writes: [
                Archive.appendOp(key, [event], 0),
                document(),
                bound.appendOp({ id: "bound" }, [event], 0),
              ],
            })
          }),
        { blobs },
      )
      expect(result.outcome).toBe("advanced")
      expect(blobs.inspect().versions).toHaveLength(3)
      expect(result.other.inspect().calls.put).toBe(0)
    }),
  )
  it.effect("respects a stream and a client bound with a different store", () =>
    Effect.gen(function* () {
      const captured = BlobStore.memory()
      const blobs = BlobStore.memory()
      const result = yield* run(
        () =>
          Effect.gen(function* () {
            const bound = yield* EventStore.bind(Archive).pipe(
              Effect.provideService(BlobStore, captured),
            )
            const db = yield* DynamoClient.make({
              entities: { Documents },
              tables: { Files },
              blobStore: captured,
            })
            return ActivationHook.Continue({
              writes: [
                bound.appendOp(key, [event], 0),
                db.entities.Documents.put({ id: "bound", data: new Uint8Array([1]) }),
                document(),
              ],
            })
          }),
        { blobs },
      )
      expect(result.outcome).toBe("advanced")
      expect(captured.inspect().versions).toHaveLength(2)
      expect(blobs.inspect().versions).toHaveLength(1)
      expect(result.other.inspect().calls.put).toBe(0)
    }),
  )

  for (const stream of [Archive, compressed]) {
    for (const bind of [false, true]) {
      it.effect(
        `defers a missing ${stream === Archive ? "store" : "compressor"} on ${bind ? "binding" : "first use"} despite the driver's services`,
        () =>
          run(() =>
            Effect.gen(function* () {
              const target = bind
                ? stream === Archive
                  ? yield* EventStore.bind(Archive)
                  : yield* EventStore.bind(compressed)
                : stream
              return ActivationHook.Continue({ writes: [target.appendOp(key, [event], 0)] })
            }),
          ).pipe(
            verify((result) => {
              deferred(result, {
                "workflow.cause": "HookDefect",
                "workflow.defect": stream === Archive ? "EDD-9115" : "EDD-9078",
              })
              expect(result.other.inspect().calls.put).toBe(0)
              expect(result.requests.map((r) => r.command)).toEqual([
                "TransactGetItems",
                "TransactGetItems",
                "TransactWriteItems",
              ])
            }),
          ),
      )
    }
  }
  it.effect("fails acquisition before any request when the hook layer binds without a store", () =>
    Effect.gen(function* () {
      const env = memory(options)
      const hook = Layer.unwrap(
        Effect.gen(function* () {
          const archive = yield* EventStore.bind(Archive)
          return ActivationHook.layer(
            () =>
              Effect.succeed(
                ActivationHook.Continue({ writes: [archive.appendOp(key, [event], 0)] }),
              ),
            { tables: [Files] },
          )
        }),
      ).pipe(Layer.provide(Layer.merge(env.layer, Files.layer({ name: "files" }))))
      const exit = yield* WorkflowDriver.pipe(
        Effect.provide(
          env.store.layer(options).pipe(Layer.provide(hook), Layer.provide(env.layer)),
        ),
        Effect.exit,
      )
      if (exit._tag === "Success") expect.fail("missing store")
      expect(Cause.pretty(exit.cause)).toContain("EDD-9115")
      expect(env.table.requests).toHaveLength(0)
    }),
  )
  it.effect("defers a missing store for a document without borrowing the driver's services", () =>
    run(() =>
      Effect.gen(function* () {
        const layouts = yield* Effect.serviceOption(ShardLayouts.ShardLayouts)
        if (Option.isSome(layouts)) return yield* Effect.die("unexpected layouts")
        return ActivationHook.Continue({ writes: [document()] })
      }),
    ).pipe(
      verify((result) => {
        deferred(result, { "workflow.cause": "CallerItemsRefused" })
        expect(result.other.inspect().calls.put).toBe(0)
      }),
    ),
  )
  it.effect("keeps a throttled upload retryable", () =>
    run(() => Effect.succeed(ActivationHook.Continue({ writes: [document()] })), {
      blobs: BlobStore.memory({ failures: () => ({ _tag: "Fail", reason: "Throttled" }) }),
    }).pipe(
      verify((result) =>
        expect(result.outcome).toMatchObject({ _tag: "WorkflowStorageError", retryable: true }),
      ),
    ),
  )
  for (const kind of ["entity", "stream"]) {
    it.effect(
      `rolls back ${kind === "entity" ? "an entity" : "a stream"} upload stopped by the claim budget`,
      () =>
        Effect.gen(function* () {
          const blobs = BlobStore.memory()
          const result = yield* run(
            () =>
              Effect.succeed(
                ActivationHook.Continue({
                  writes: [kind === "entity" ? document() : Archive.appendOp(key, [event], 0)],
                }),
              ),
            {
              blobs,
              remainingMillis: () => (blobs.inspect().calls.put ? 0 : 60000),
            },
          )
          expect(result.outcome).toMatchObject({ _tag: "WorkflowDeadline" })
          expect(result.requests.some((r) => r.command === "GetItem")).toBe(kind === "entity")
          expect(result.requests.some((r) => r.command === "TransactWriteItems")).toBe(false)
          expect(blobs.inspect().calls.put).toBe(1)
          expect(blobs.inspect().versions).toHaveLength(0)
          expect(result.unsettled).toEqual([])
        }),
    )
  }
  it.effect("keeps and reports an upload when the claim's reply is lost", () =>
    Effect.gen(function* () {
      const blobs = BlobStore.memory()
      const result = yield* run(
        () => Effect.succeed(ActivationHook.Continue({ writes: [document()] })),
        {
          blobs,
          prepare: (env) =>
            Effect.sync(() => {
              env.faults.afterWrite = () => true
            }),
        },
      )
      expect(result.outcome).toBe("advanced")
      expect(blobs.inspect().versions).toHaveLength(1)
      expect(result.unsettled).toMatchObject([{ reason: "inDoubt" }])
    }),
  )
  it.effect("logs only the failure kind and a leading defect code", () =>
    Effect.gen(function* () {
      const error = new Error("[EDD-9115] private message")
      for (const [effect, reason] of [
        [Effect.fail(error), { "workflow.cause": "HookFailure" }],
        [Effect.interrupt, { "workflow.cause": "HookInterrupted" }],
        [Effect.never, { "workflow.cause": "HookTimeout" }],
        [
          Effect.die({
            get message() {
              throw error
            },
          }),
          { "workflow.cause": "HookDefect" },
        ],
        [Effect.die(error), { "workflow.cause": "HookDefect", "workflow.defect": "EDD-9115" }],
        [Effect.die(new Error("private message [EDD-9115]")), { "workflow.cause": "HookDefect" }],
        [
          Effect.succeed(ActivationHook.Park({ reason: "private message".repeat(100) })),
          { "workflow.problem": "reason" },
        ],
      ] as const) {
        const result = yield* run(() => effect)
        deferred(result, reason)
        expect(JSON.stringify(result.logs)).not.toContain("private message")
      }
    }),
  )
})
