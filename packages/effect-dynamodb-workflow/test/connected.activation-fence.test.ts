import { type ConditionCheck, TransactionCanceledException } from "@aws-sdk/client-dynamodb"
import { it } from "@effect/vitest"
import { Clock, Deferred, Effect, Fiber, Layer, Option, Schedule } from "effect"
import { DynamoClient, DynamoError, Table } from "effect-dynamodb"
import { expect } from "vitest"
import { DynamoWorkflow, WorkflowDriver } from "../src/index.js"
import {
  App,
  expectRefused,
  Job,
  readPaths,
  save,
  takeover,
  writePaths,
} from "./helpers/ActivationFence.js"
import { describeConnected, fixture, until } from "./helpers/Connected.js"
import { intercept, puts, route, timings } from "./helpers/ConnectedClient.js"

const setup = Effect.gen(function* () {
  const env = yield* fixture(DynamoWorkflow.makeStore(), {
    ...timings,
    routes: { FencedJob: route },
    leaseMs: 30_000,
    renewMs: 10_000,
    watchMs: 10_000,
  })
  const name = `wf306-app-${crypto.randomUUID()}`
  yield* Effect.acquireRelease(
    env.raw.createTable({
      TableName: name,
      BillingMode: "PAY_PER_REQUEST",
      ...Table.definition(App),
    }),
    () => env.raw.deleteTable({ TableName: name }).pipe(Effect.orDie),
  )
  const app = Layer.merge(Layer.succeed(DynamoClient, env.raw), App.layer({ name }))
  const reports = env.raw
    .scan({ TableName: name, ConsistentRead: true })
    .pipe(Effect.map((page) => (page.Items ?? []).map((row) => row.id!.S!).sort()))
  const ticket = (id: string) => env.run(Job._tag, id)
  return { ...env, app, appName: name, reports, ticket }
})

describeConnected("Activation fence on DynamoDB Local", () => {
  it.live("commits the live owner's transaction, append and both command forms", () =>
    Effect.gen(function* () {
      const env = yield* setup
      const live = Job.toLayer(() => Effect.asVoid(writePaths)).pipe(
        Layer.provideMerge(Layer.merge(env.backend(), env.app)),
      )
      yield* Effect.gen(function* () {
        const id = yield* Job.execute({ id: "live" }, { discard: true })
        expect(yield* (yield* WorkflowDriver).drive(yield* env.ticket(id))).toBe("advanced")
        expect(yield* readPaths).toEqual(["report", 1, 1, 1])
      }).pipe(Effect.provide(live, { local: true }))
    }).pipe(Effect.scoped),
  )

  it.live(
    "commits a held transaction after lease expiry and refuses a newly built fence",
    () =>
      Effect.gen(function* () {
        const env = yield* setup
        const sending = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const held = DynamoClient.of({
          ...env.raw,
          transactWriteItems: (input) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(sending, undefined)
              yield* Deferred.await(release)
              return yield* env.raw.transactWriteItems(input)
            }),
        })
        const finished = yield* Deferred.make<unknown>()
        const live = Job.toLayer(() =>
          Effect.gen(function* () {
            // The detached write survives the driver stopping its heartbeat.
            yield* Effect.forkDetach(
              Effect.gen(function* () {
                yield* save("early").pipe(Effect.provideService(DynamoClient, held))
                return yield* save("late").pipe(Effect.flip)
              }).pipe(
                Effect.exit,
                Effect.flatMap((exit) => Deferred.succeed(finished, exit)),
              ),
            )
            return yield* Effect.never
          }),
        ).pipe(Layer.provideMerge(Layer.merge(env.backend(timings), env.app)))
        yield* Effect.gen(function* () {
          const driver = yield* WorkflowDriver
          const id = yield* Job.execute({ id: "expiry" }, { discard: true })
          const drive = yield* Effect.forkScoped(driver.drive(yield* env.ticket(id)))
          yield* Deferred.await(sending)
          yield* Fiber.interrupt(drive)
          const h = yield* env.header(id)
          expect(h.state?.S).toBe("running")
          yield* until(Clock.currentTimeMillis, (now) => now > Number(h.leaseUntil!.N))
          yield* Deferred.succeed(release, undefined)
          expect(yield* Deferred.await(finished)).toMatchObject({
            _tag: "Success",
            value: {
              _tag: "TransactionCancelled",
              reasons: [{ code: "ConditionalCheckFailed" }, { code: "None" }],
            },
          })
          expect(yield* env.reports).toEqual(["early"])
        }).pipe(
          Effect.scoped,
          Effect.provide(live, { local: true }),
          Effect.ensuring(Deferred.succeed(release, undefined)),
        )
      }).pipe(Effect.scoped),
    20000,
  )

  it.live(
    "refuses a held transaction and each append path after another driver takes over",
    () =>
      Effect.gen(function* () {
        const env = yield* setup
        let refused: Effect.Success<typeof writePaths> | undefined
        yield* takeover(
          env.raw,
          env.appName,
          () => env.backend(),
          env.ticket,
          Effect.gen(function* () {
            if (Option.getOrThrow(yield* DynamoWorkflow.currentActivation).epoch === 1)
              refused = yield* writePaths
          }),
          Effect.gen(function* () {
            expectRefused(refused)
            expect(yield* readPaths.pipe(Effect.provide(env.app))).toEqual([undefined, 0, 0, 0])
          }),
        )
      }).pipe(Effect.scoped),
    15000,
  )

  it.live(
    "retries conflicts with fresh fences and commits each write once across renewals",
    () =>
      Effect.gen(function* () {
        const env = yield* setup
        const ids = Array.from({ length: 24 }, (_, i) => String(i))
        const checks: ConditionCheck[] = []
        // Local renewals can complete without ever conflicting with a report.
        const client = intercept(env.raw, (phase, { TransactItems = [] }) =>
          Effect.suspend(() => {
            if (phase !== "before" || TransactItems[1]?.Put?.Item?.id?.S !== ids[0])
              return Effect.void
            checks.push(TransactItems[0]!.ConditionCheck!)
            if (checks.length > 1) return Effect.void
            return Effect.fail(
              new DynamoError({
                operation: "TransactWriteItems",
                cause: new TransactionCanceledException({
                  $metadata: { httpStatusCode: 400 },
                  message: "Transaction cancelled",
                  CancellationReasons: [{ Code: "TransactionConflict" }, { Code: "None" }],
                }),
              }),
            )
          }),
        )
        const owners = new Set<string>()
        let completed = 0
        const live = Job.toLayer(() =>
          Effect.forEach(
            ids,
            (id) =>
              Effect.gen(function* () {
                owners.add(Option.getOrThrow(yield* DynamoWorkflow.currentActivation).owner)
                yield* save(id).pipe(
                  Effect.provideService(DynamoClient, client),
                  Effect.retry({
                    while: (error) =>
                      error._tag === "TransactionCancelled" &&
                      error.reasons.some((reason) => reason.code === "TransactionConflict"),
                    schedule: Schedule.exponential("20 millis").pipe(Schedule.jittered),
                    times: 4,
                  }),
                  Effect.orDie,
                )
                completed++
                yield* Effect.sleep(25)
              }),
            { discard: true, concurrency: 2 },
          ),
        ).pipe(Layer.provideMerge(Layer.merge(env.backend({ ...timings, renewMs: 75 }), env.app)))
        yield* Effect.gen(function* () {
          const id = yield* Job.execute({ id: "renew" }, { discard: true })
          expect(yield* (yield* WorkflowDriver).drive(yield* env.ticket(id))).toBe("advanced")
          const running = env.faults.commits
            .flatMap((input) => puts(input, "Execution"))
            .filter((row) => row.state?.S === "running")
          expect(running.length).toBeGreaterThan(1)
          expect(owners).toEqual(new Set([running[0]!.owner!.S]))
          expect((yield* env.header(id)).epoch?.N).toBe("1")
          expect(checks.length).toBeGreaterThanOrEqual(2)
          expect(checks[1]!.ExpressionAttributeValues).not.toEqual(
            checks[0]!.ExpressionAttributeValues,
          )
          expect(completed).toBe(ids.length)
          expect(yield* env.reports).toEqual(ids.sort())
        }).pipe(Effect.provide(live, { local: true }))
      }).pipe(Effect.scoped),
    15000,
  )
})
