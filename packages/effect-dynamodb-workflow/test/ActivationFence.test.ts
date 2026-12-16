import type { TransactWriteItem } from "@aws-sdk/client-dynamodb"
import { it } from "@effect/vitest"
import {
  Cause,
  Clock,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Schema,
  type Scope,
} from "effect"
import { TestClock } from "effect/testing"
import { Activity, DurableDeferred, Workflow, WorkflowEngine } from "effect/workflow"
import { DynamoClient, EventStore, type TableConfig, Transaction } from "effect-dynamodb"
import { describe, expect } from "vitest"
import { DynamoWorkflow, WorkflowDriver } from "../src/index.js"
import {
  App,
  Changes,
  decider,
  expectRefused,
  Job,
  Reports,
  readPaths,
  Saved,
  save,
  takeover,
  writePaths,
} from "./helpers/ActivationFence.js"
import { frozenAt } from "./helpers/ControlledClock.js"
import { config, entity, memory, route } from "./helpers/Memory.js"

const options = { ...config, skewMs: 10, routes: { FencedJob: route } }
function setup() {
  const env = memory(options)
  const app = Layer.merge(env.table.layer, App.layer({ name: "reports" }))
  const live = (
    body: Effect.Effect<
      void,
      never,
      | WorkflowEngine.WorkflowEngine
      | WorkflowEngine.WorkflowInstance
      | DynamoClient
      | TableConfig
      | Scope.Scope
    >,
  ) => Job.toLayer(() => body).pipe(Layer.provideMerge(Layer.merge(env.backend, app)))
  const run = (body: Parameters<typeof live>[0]) =>
    Effect.gen(function* () {
      const id = yield* Job.execute({ id: "fence" }, { discard: true })
      expect(yield* (yield* WorkflowDriver).drive(env.ticket("run", id))).toBe("advanced")
      const result = Option.getOrThrow(yield* Job.poll(id))
      if (result._tag === "Complete") yield* result.exit
      else expect.fail("expected completion")
    }).pipe(Effect.provide(live(body), { local: true }))
  const sends = () =>
    env.table.requests
      .filter((r) => r.command === "TransactWriteItems")
      .map((r) => r.input.TransactItems as TransactWriteItem[])
  const reports = () =>
    [...env.table.items.values()]
      .filter((row) => entity(row) === "Report")
      .map((row) => row.id!.S)
      .sort()
  const race = (body: Parameters<typeof takeover>[4], inspect: Effect.Effect<void>) =>
    takeover(
      env.table.client,
      "reports",
      () => env.store.layer(options).pipe(Layer.provide(env.layer)),
      (id) => Effect.sync(() => env.ticket("run", id)),
      body,
      inspect,
    )
  return { ...env, app, live, runJob: run, sends, reports, race }
}

const at = (wall: number) =>
  Effect.gen(function* () {
    const clock = yield* Clock.Clock
    return yield* DynamoWorkflow.activationFence.pipe(
      Effect.provideService(Clock.Clock, frozenAt(clock, wall)),
    )
  })
const write = (fence: Transaction.ConditionCheckOp, id: string) =>
  Transaction.transactWrite([fence, Reports.create({ id })])

describe("activationFence", () => {
  it.effect("sends exactly the RecordActivity ownership check at the same time", () => {
    const env = setup()
    return Effect.gen(function* () {
      yield* env.runJob(
        Activity.make({ name: "write", execute: save("activity").pipe(Effect.orDie) }),
      )
      const sent = env.sends()
      const check = (name: string) =>
        sent.find((items) => items.some(({ Put }) => entity(Put?.Item) === name))?.[0]
          ?.ConditionCheck
      expect(check("Wf1ActivityExit")).toBeDefined()
      expect(check("Report")).toEqual(check("Wf1ActivityExit"))
    })
  })

  it.effect("builds without a request and exposes no shared owner key", () => {
    const env = setup()
    return env.runJob(
      Effect.gen(function* () {
        const before = env.table.requests.length
        const fence = yield* DynamoWorkflow.activationFence
        expect(env.table.requests).toHaveLength(before)
        fence._key.executionId = "changed"
        yield* save("fresh").pipe(Effect.orDie)
      }),
    )
  })

  it.effect("fails before sending a fence from a separate runtime", () => {
    const env = setup()
    return env.runJob(
      Effect.gen(function* () {
        const fence = yield* DynamoWorkflow.activationFence
        const before = env.table.requests.length
        const exit = yield* Effect.promise(() =>
          Effect.runPromiseExit(write(fence, "outside").pipe(Effect.provide(env.app))),
        )
        if (Exit.isSuccess(exit)) expect.fail("expected a missing workflow table")
        expect(Cause.hasDies(exit.cause)).toBe(true)
        expect(Cause.pretty(exit.cause)).toContain(env.store.table.Tag.key)
        expect(env.table.requests).toHaveLength(before)
        expect(env.reports()).toEqual([])
      }),
    )
  })

  it.effect("commits through transactWrite, bound append and both command item forms", () => {
    const env = setup()
    return Effect.gen(function* () {
      yield* env.runJob(
        Effect.gen(function* () {
          expect(yield* DynamoClient).toBe(env.table.client)
          const results = yield* writePaths
          expect(results.map((r) => r._tag)).toEqual(["Success", "Success", "Success", "Success"])
        }),
      )
      expect(yield* readPaths.pipe(Effect.provide(env.app), Effect.orDie)).toEqual([
        "report",
        1,
        1,
        1,
      ])
    })
  })

  it.effect("refuses every path after takeover, including a transaction held at the send", () => {
    const env = setup()
    let refused: Effect.Success<typeof writePaths> | undefined
    return env.race(
      Effect.gen(function* () {
        if (Option.getOrThrow(yield* DynamoWorkflow.currentActivation).epoch === 1)
          refused = yield* writePaths
      }),
      Effect.gen(function* () {
        expectRefused(refused)
        expect(yield* readPaths.pipe(Effect.provide(env.app), Effect.orDie)).toEqual([
          undefined,
          0,
          0,
          0,
        ])
      }),
    )
  })

  it.effect("a fence sampled before expiry still commits after expiry without a successor", () => {
    const env = setup()
    return env.runJob(
      Effect.gen(function* () {
        const early = yield* DynamoWorkflow.activationFence
        const clock = yield* Clock.Clock
        yield* Effect.gen(function* () {
          yield* write(early, "early").pipe(Effect.orDie)
          const error = yield* save("late").pipe(Effect.flip, Effect.orDie)
          expect(error).toMatchObject({ _tag: "TransactionCancelled" })
          expect(env.reports()).toEqual(["early"])
        }).pipe(Effect.provideService(Clock.Clock, frozenAt(clock, config.leaseMs + 1)))
      }),
    )
  })

  it.effect("passes one millisecond before leaseUntil minus skew and fails at equality", () => {
    const env = setup()
    return env.runJob(
      Effect.gen(function* () {
        const end = Number(env.rows("Execution")[0]!.leaseUntil!.N) - options.skewMs
        yield* write(yield* at(end - 1), "before").pipe(Effect.orDie)
        const error = yield* write(yield* at(end), "equal").pipe(Effect.flip, Effect.orDie)
        expect(error._tag).toBe("TransactionCancelled")
        expect(env.reports()).toEqual(["before"])
      }),
    )
  })

  it.effect("a renewal between building and sending leaves the fence valid", () => {
    const env = setup()
    const built = Deferred.makeUnsafe<void>()
    const send = Deferred.makeUnsafe<void>()
    const live = env.live(
      Effect.gen(function* () {
        const fence = yield* DynamoWorkflow.activationFence
        yield* Deferred.succeed(built, undefined)
        yield* Deferred.await(send)
        yield* write(fence, "renewed").pipe(Effect.orDie)
      }),
    )
    return Effect.gen(function* () {
      const id = yield* Job.execute({ id: "renew" }, { discard: true })
      const driver = yield* WorkflowDriver
      const drive = yield* Effect.forkScoped(driver.drive(env.ticket("run", id)))
      yield* Deferred.await(built)
      const prior = env.run(id).leaseUntil!.N
      yield* TestClock.adjust(config.renewMs)
      expect(Number(env.run(id).leaseUntil!.N)).toBeGreaterThan(Number(prior))
      yield* Deferred.succeed(send, undefined)
      yield* Fiber.join(drive)
      expect(env.reports()).toEqual(["renewed"])
    }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
  })

  it.effect("commits compensation and finalizer writes while cancellation is delivering", () => {
    const env = setup()
    const gate = DurableDeferred.make("gate")
    const states: string[] = []
    const cleanup = (id: string) =>
      Effect.gen(function* () {
        states.push(env.rows("Execution")[0]!.cancel!.S!)
        yield* save(id).pipe(Effect.orDie)
      })
    const live = env.live(
      Effect.gen(function* () {
        yield* Workflow.addFinalizer(() => cleanup("finalizer"))
        yield* Workflow.withCompensation(Effect.void, () => cleanup("compensation"))
        yield* DurableDeferred.await(gate)
      }),
    )
    return Effect.gen(function* () {
      const id = yield* Job.execute({ id: "cleanup" }, { discard: true })
      const driver = yield* WorkflowDriver
      yield* driver.drive(env.ticket("run", id))
      yield* Job.interrupt(id)
      yield* driver.drive(env.ticket("run", id))
      expect(states).toEqual(["delivering", "delivering"])
      expect(env.reports()).toEqual(["compensation", "finalizer"])
    }).pipe(Effect.provide(live, { local: true }))
  })

  it.effect("distinguishes the fence at position zero, another condition and both", () => {
    const env = setup()
    return env.runJob(
      Effect.gen(function* () {
        yield* Reports.create({ id: "taken" }).asEffect().pipe(Effect.orDie)
        for (const [stale, taken] of [
          [false, true],
          [true, false],
          [true, true],
        ] as const) {
          const fence = yield* at(stale ? config.leaseMs : 0)
          const item = Reports.create({ id: taken ? "taken" : "free" })
          const error = yield* Transaction.transactWrite([fence, item]).pipe(
            Effect.flip,
            Effect.orDie,
          )
          expect(error).toMatchObject({
            _tag: "TransactionCancelled",
            reasons: [
              { code: stale ? "ConditionalCheckFailed" : "None" },
              { code: taken ? "ConditionalCheckFailed" : "None" },
            ],
          })
          const append = yield* Changes.append({ id: "conditions" }, [new Saved()], 0, {
            additionalItems: [fence, item],
          }).pipe(Effect.flip, Effect.orDie)
          expect(append).toMatchObject({
            _tag: "AdditionalItemConditionFailed",
            indices: stale ? (taken ? [0, 1] : [0]) : [1],
          })
        }
        expect(env.reports()).toEqual(["taken"])
        expect(yield* Changes.read({ id: "conditions" }).pipe(Effect.orDie)).toEqual([])
      }),
    )
  })

  it.effect("builds a new command fence on retry after a competing append", () => {
    const env = setup()
    return env.runJob(
      Effect.gen(function* () {
        const id = { id: "retry" }
        const handle = EventStore.commandHandler(decider, Changes, { retry: 1 })
        let attempts = 0
        const error = yield* handle(id, "save", {
          additionalItems: () =>
            Effect.gen(function* () {
              const fence = yield* at(attempts++ === 0 ? 0 : config.leaseMs)
              if (attempts === 1) yield* Changes.append(id, [new Saved()], 0)
              return [fence]
            }),
        }).pipe(Effect.flip, Effect.orDie)
        expect(attempts).toBe(2)
        expect(error).toMatchObject({ _tag: "AdditionalItemConditionFailed", indices: [0] })
        expect(yield* Changes.read(id).pipe(Effect.orDie)).toHaveLength(1)
      }),
    )
  })

  it.effect("returns no identity and dies with EDD-9195 on the in-memory engine", () => {
    let defect: unknown
    let current: unknown
    const live = Job.toLayer(() =>
      Effect.gen(function* () {
        current = yield* DynamoWorkflow.currentActivation
        const exit = yield* Effect.exit(DynamoWorkflow.activationFence)
        if (Exit.isFailure(exit)) defect = Cause.squash(exit.cause)
      }),
    ).pipe(Layer.provideMerge(WorkflowEngine.layerMemory))
    return Effect.gen(function* () {
      yield* Job.execute({ id: "memory" })
      expect(current).toEqual(Option.none())
      expect(defect).toMatchObject({ code: "EDD-9195" })
      expect(String(defect)).toContain("EDD-9195")
    }).pipe(Effect.provide(live, { local: true }))
  })

  it.effect("diagnoses a repeated fence in one transaction", () => {
    const env = setup()
    return env.runJob(
      Effect.gen(function* () {
        const fence = yield* DynamoWorkflow.activationFence
        const error = yield* Transaction.transactWrite([
          fence,
          fence,
          Reports.put({ id: "twice" }),
        ]).pipe(Effect.flip, Effect.orDie)
        expect(error._tag).toBe("ValidationError")
        expect(String(error.cause)).toContain("touches one item more than once")
        expect(String(error.cause)).toContain(
          "operation 0 (Wf1Execution) and operation 1 (Wf1Execution)",
        )
        expect(env.reports()).toEqual([])
      }),
    )
  })

  it.effect(
    "records no activity result after a refused write and executes it again under the successor",
    () => {
      const env = setup()
      const attempts: number[] = []
      const errors: string[] = []
      const body = Activity.make({
        name: "save",
        error: Schema.String,
        execute: Effect.gen(function* () {
          attempts.push(Option.getOrThrow(yield* DynamoWorkflow.currentActivation).epoch)
          yield* save("activity").pipe(
            Effect.mapError((error) => {
              errors.push(error._tag)
              return error._tag
            }),
          )
        }),
      }).pipe(Effect.orDie)
      return Effect.gen(function* () {
        yield* env.race(
          body,
          Effect.sync(() => {
            expect(attempts).toEqual([1])
            expect(errors).toEqual(["TransactionCancelled"])
            expect(env.rows("ActivityExit")).toHaveLength(0)
            expect(env.reports()).toEqual([])
          }),
        )
        expect(attempts).toEqual([1, 2])
        expect(env.reports()).toEqual(["activity"])
        expect(env.rows("ActivityExit").map((row) => row.activityName?.S)).toEqual(["save"])
      })
    },
  )
})
