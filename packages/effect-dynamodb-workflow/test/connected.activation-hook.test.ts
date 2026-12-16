import { it } from "@effect/vitest"
import { Context, Deferred, Effect, Fiber, Layer, Metric, Option, Schema } from "effect"
import { Activity, DurableDeferred, Workflow } from "effect/workflow"
import { DynamoClient, DynamoSchema, Entity, Table } from "effect-dynamodb"
import { expect } from "vitest"
import { ActivationHook, DynamoWorkflow, type Options, WorkflowDriver } from "../src/index.js"
import { describeConnected, fixture } from "./helpers/Connected.js"
import { clientLayer, type Item, puts, route, timings } from "./helpers/ConnectedClient.js"
import { history, Recorded } from "./helpers/HookStreams.js"

const AppSchema = DynamoSchema.make({ name: "hookapp", version: 1 })

class Account extends Schema.Class<Account>("Account")({
  id: Schema.String,
  epoch: Schema.Number,
  owner: Schema.String,
}) {}
const Accounts = Entity.make({
  model: Account,
  entityType: "Account",
  primaryKey: {
    pk: { field: "pk", composite: ["id"] },
    sk: { field: "sk", composite: ["epoch"] },
  },
})

class Seat extends Schema.Class<Seat>("Seat")({ id: Schema.String, seat: Schema.String }) {}
const Seats = Entity.make({
  model: Seat,
  entityType: "Seat",
  primaryKey: { pk: { field: "pk", composite: ["id"] }, sk: { field: "sk", composite: [] } },
  unique: { seat: ["seat"] },
})

const AppTable = Table.make({ schema: AppSchema, entities: { Accounts, Seats } })
const appDb = DynamoClient.make({ entities: { Accounts, Seats }, tables: { AppTable } })

const Hooked = Workflow.make("HookedJob", {
  payload: { id: Schema.String },
  success: Schema.String,
  idempotencyKey: ({ id }) => id,
})
const gate = DurableDeferred.make("gate")

/** A store with a hook, plus an application table the hook writes on, on DynamoDB Local. */
const hooked = (
  onActivation: (
    activation: ActivationHook.Activation,
  ) => Effect.Effect<ActivationHook.Decision, unknown, DynamoClient | Table.TableConfig>,
  overrides: Partial<Options> = {},
) =>
  Effect.gen(function* () {
    const env = yield* fixture(DynamoWorkflow.makeStore(), {
      ...timings,
      routes: { HookedJob: route },
      activation: { retryMs: 60_000 },
      ...overrides,
    })
    const appName = `wf302-app-${crypto.randomUUID()}`
    yield* Effect.acquireRelease(
      env.raw.createTable({
        TableName: appName,
        BillingMode: "PAY_PER_REQUEST",
        ...Table.definition(AppTable),
      }),
      () => env.raw.deleteTable({ TableName: appName }).pipe(Effect.orDie),
    )
    const app = Layer.merge(clientLayer, AppTable.layer({ name: appName }))
    const hook = ActivationHook.layer(onActivation, { tables: [AppTable] }).pipe(Layer.provide(app))
    const appRows = (type: string) =>
      env.raw
        .scan({
          TableName: appName,
          ConsistentRead: true,
          FilterExpression: "#e = :e",
          ExpressionAttributeNames: { "#e": "__edd_e__" },
          ExpressionAttributeValues: { ":e": { S: type } },
        })
        .pipe(Effect.map((page) => (page.Items ?? []) as Item[]))
    const services = yield* Layer.build(app)
    return {
      ...env,
      backend: () => env.backend().pipe(Layer.provide(hook)),
      appRows,
      app: <A, E>(effect: Effect.Effect<A, E, DynamoClient | Table.TableConfig>) =>
        Effect.provide(effect, Context.merge(services, Context.empty())),
    }
  })

describeConnected("The activation hook on DynamoDB Local", () => {
  const History = history(AppTable)
  const key = { id: "hook" }
  const consistent = { consistentRead: true }
  for (const park of [false, true]) {
    it.live(
      `commits events, inline snapshot and seal with the ${park ? "park" : "claim"} just like append`,
      () =>
        Effect.gen(function* () {
          const events = [new Recorded({ value: "first" }), new Recorded({ value: "last" })]
          const options = { seal: true, snapshot: { value: "last" } }
          const env = yield* hooked(() =>
            Effect.succeed(
              (park ? ActivationHook.Park : ActivationHook.Continue)({
                writes: [History.appendOp(key, events, 0, options)],
              }),
            ),
          )
          const live = Hooked.toLayer(() => Effect.succeed("done")).pipe(
            Layer.provideMerge(env.backend()),
          )
          yield* Effect.gen(function* () {
            const id = yield* Hooked.execute({ id: "seal" }, { discard: true })
            expect(yield* (yield* WorkflowDriver).drive(yield* env.run(Hooked._tag, id))).toBe(
              "advanced",
            )
            const state = park ? "parked" : "running"
            const claim = env.faults.commits.find((input) =>
              puts(input, "Execution").some((row) => row.state?.S === state),
            )
            expect(
              claim?.TransactItems?.filter(({ Put }) => Put && Put.TableName !== env.name),
            ).toHaveLength(3)
            expect((yield* env.header(id)).state?.S).toBe(park ? "parked" : "terminal")
          }).pipe(Effect.provide(live, { local: true }))
          const reference = { id: "reference" }
          yield* env.app(History.append(reference, events, 0, options))
          const read = (stream: typeof key) =>
            env.app(
              Effect.gen(function* () {
                const rows = yield* History.read(stream, consistent)
                const version = yield* History.currentVersion(stream, consistent)
                const latest = yield* History.readLatest(stream, consistent)
                const snapshot = Option.getOrThrow(latest.snapshot)
                return {
                  events: rows.map(({ version, data, sealed }) => ({ version, data, sealed })),
                  version,
                  snapshot: { version: snapshot.asOfVersion, state: snapshot.state },
                  head: latest.version,
                  tail: latest.events,
                  seal: latest.seal?.data,
                }
              }),
            )
          const actual = yield* read(key)
          expect(actual).toEqual(yield* read(reference))
          expect(actual).toMatchObject({
            version: 2,
            head: 2,
            tail: [],
            snapshot: { version: 2, state: options.snapshot },
            seal: events[1],
          })
        }).pipe(Effect.scoped),
    )
  }

  for (const moveHeader of [false, true]) {
    it.live(
      moveHeader
        ? "attributes simultaneous header and stream failures to the claim"
        : "rereads a concurrent append before committing the second decision",
      () =>
        Effect.gen(function* () {
          const calls: ActivationHook.Activation[] = []
          const env = yield* hooked((a) =>
            Effect.gen(function* () {
              calls.push(a)
              const version = yield* History.currentVersion(key, consistent)
              return ActivationHook.Continue({
                writes: [History.appendOp(key, [new Recorded({ value: a.owner })], version)],
              })
            }),
          )
          const live = Hooked.toLayer(() => Effect.succeed("done")).pipe(
            Layer.provideMerge(env.backend()),
          )
          yield* Effect.gen(function* () {
            const id = yield* Hooked.execute({ id: "race" }, { discard: true })
            env.faults.hook = (phase, input) =>
              Effect.gen(function* () {
                const h = puts(input, "Execution")[0]
                if (phase !== "before" || h?.state?.S !== "running") return
                env.faults.hook = undefined
                yield* env
                  .app(History.append(key, [new Recorded({ value: "other" })], 0))
                  .pipe(Effect.orDie)
                if (moveHeader)
                  yield* env.raw.updateItem({
                    TableName: env.name,
                    Key: { pk: h.pk!, sk: h.sk! },
                    UpdateExpression: "ADD #revision :one",
                    ExpressionAttributeNames: { "#revision": "revision" },
                    ExpressionAttributeValues: { ":one": { N: "1" } },
                  })
              })
            expect(yield* (yield* WorkflowDriver).drive(yield* env.run(Hooked._tag, id))).toBe(
              "advanced",
            )
            expect(calls).toHaveLength(2)
            expect(
              (yield* env.app(History.read(key, consistent))).map((e) => e.data.value),
            ).toEqual(["other", calls[1]!.owner])
            expect(env.faults.failures).toMatchObject([
              {
                CancellationReasons: [
                  { Code: moveHeader ? "ConditionalCheckFailed" : "None" },
                  { Code: "None" },
                  { Code: "ConditionalCheckFailed" },
                ],
              },
            ])
            const outcomes = (yield* Metric.snapshot)
              .filter((m) => m.attributes?.operation === "Claim")
              .map((m) => m.attributes?.outcome)
            expect(outcomes).toContain(moveHeader ? "conflict" : "caller-loss")
            if (moveHeader) expect(outcomes).not.toContain("caller-loss")
          }).pipe(
            Effect.provide(live, { local: true }),
            Effect.provideService(Metric.MetricRegistry, new Map()),
          )
        }).pipe(Effect.scoped),
    )
  }

  it.live("commits the hook's items with the claim, once per committed activation", () =>
    Effect.gen(function* () {
      const env = yield* hooked((a) =>
        appDb.pipe(
          Effect.map((db) =>
            ActivationHook.Continue({
              writes: [
                db.entities.Accounts.create({ id: a.executionId, epoch: a.epoch, owner: a.owner }),
              ],
            }),
          ),
        ),
      )
      const live = Hooked.toLayer(() =>
        Effect.gen(function* () {
          yield* Activity.make({ name: "a", execute: Effect.void })
          yield* DurableDeferred.await(gate)
          return "done"
        }),
      ).pipe(Layer.provideMerge(env.backend()))
      yield* Effect.gen(function* () {
        const driver = yield* WorkflowDriver
        const id = yield* Hooked.execute({ id: "account" }, { discard: true })
        expect(yield* driver.drive(yield* env.run(Hooked._tag, id))).toBe("advanced")
        yield* DurableDeferred.succeed(gate, {
          token: DurableDeferred.tokenFromExecutionId(gate, { workflow: Hooked, executionId: id }),
          value: undefined,
        })
        expect(yield* driver.drive(yield* env.run(Hooked._tag, id))).toBe("advanced")
        const accounts = yield* env.appRows("Account")
        const header = yield* env.header(id)
        expect(header.state?.S).toBe("terminal")
        expect(header.terminalKind?.S).toBe("complete")
        expect(accounts.map((row) => Number(row.epoch?.N)).sort()).toEqual([1, 2])
        expect(new Set(accounts.map((row) => row.owner?.S)).size).toBe(2)
      }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
    }).pipe(Effect.scoped),
  )

  it.live("defers on a caller's taken unique value, reading DynamoDB's own reasons", () =>
    Effect.gen(function* () {
      let calls = 0
      const env = yield* hooked((a) =>
        appDb.pipe(
          Effect.map((db) => {
            calls++
            return ActivationHook.Continue({
              writes: [db.entities.Seats.create({ id: a.executionId, seat: "front" })],
            })
          }),
        ),
      )
      yield* env.app(
        appDb.pipe(
          Effect.flatMap((db) => db.entities.Seats.put({ id: "holder", seat: "front" }).asEffect()),
        ),
      )
      const live = Hooked.toLayer(() => Effect.succeed("done")).pipe(
        Layer.provideMerge(env.backend()),
      )
      yield* Effect.gen(function* () {
        const driver = yield* WorkflowDriver
        const id = yield* Hooked.execute({ id: "seat" }, { discard: true })
        const before = yield* env.header(id)
        const hint = yield* env.run(Hooked._tag, id)
        expect(yield* driver.drive(hint)).toBe("yielded")
        expect(calls).toBe(1)
        const after = yield* env.header(id)
        expect(after.state?.S).toBe("ready")
        expect(after.revision?.N).toBe(before.revision?.N)
        const ticket = (yield* env.rows("DueWork")).find((row) => row.workId?.S === hint.workId)
        expect(Number(ticket?.due?.N) - Date.now()).toBeGreaterThan(30_000)
        expect(yield* env.appRows("Seat")).toHaveLength(1)
      }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
    }).pipe(Effect.scoped),
  )

  it.live("parks an execution, leaving it waiting for an explicit resume", () =>
    Effect.gen(function* () {
      const env = yield* hooked(() => Effect.succeed(ActivationHook.Park({ reason: "held" })))
      const live = Hooked.toLayer(() => Effect.succeed("done")).pipe(
        Layer.provideMerge(env.backend()),
      )
      yield* Effect.gen(function* () {
        const driver = yield* WorkflowDriver
        const id = yield* Hooked.execute({ id: "park" }, { discard: true })
        const hint = yield* env.run(Hooked._tag, id)
        expect(yield* driver.drive(hint)).toBe("advanced")
        const header = yield* env.header(id)
        expect(header.state?.S).toBe("parked")
        expect(header.lastEnd?.S).toBe("parked")
        expect(header.owner).toBeUndefined()
        expect(
          (yield* env.rows("DueWork")).filter((row) => row.workId?.S === hint.workId),
        ).toHaveLength(0)
      }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
    }).pipe(Effect.scoped),
  )
  it.live("reports idle timed yields to the hook, and the progress that resets the count", () =>
    Effect.gen(function* () {
      const seen: Array<{
        readonly disposition: string | undefined
        readonly journal: number
        readonly predecessorJournal: number | undefined
        readonly stalls: readonly [number, number]
      }> = []
      const env = yield* hooked(
        (a) =>
          Effect.sync(() => {
            seen.push({
              disposition: Option.getOrUndefined(a.predecessor)?.disposition,
              journal: a.journal,
              predecessorJournal: Option.getOrUndefined(a.predecessor)?.journal,
              stalls: [a.stalls.deaths, a.stalls.idleYields],
            })
            return ActivationHook.Continue()
          }),
        { activationSliceMs: 1400, handoffReserveMs: 250, activation: {} },
      )
      const started = Array.from({ length: 5 }, () => Deferred.makeUnsafe<void>())
      let activation = 0
      const live = Hooked.toLayer(() =>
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
        const id = yield* Hooked.execute({ id: "yields" }, { discard: true })
        for (const index of [0, 1, 2, 3, 4]) {
          const fiber = yield* driver.drive(yield* env.run(Hooked._tag, id)).pipe(Effect.forkScoped)
          yield* Deferred.await(started[index]!)
          expect(yield* Fiber.join(fiber)).toBe("yielded")
        }
        expect(seen).toEqual([
          { disposition: undefined, journal: 0, predecessorJournal: undefined, stalls: [0, 0] },
          // The first activation recorded "a": progress.
          { disposition: "timedYield", journal: 1, predecessorJournal: 0, stalls: [0, 0] },
          // Replay only: an idle timed yield, then a second.
          { disposition: "timedYield", journal: 1, predecessorJournal: 1, stalls: [0, 1] },
          { disposition: "timedYield", journal: 1, predecessorJournal: 1, stalls: [0, 2] },
          // The fourth activation recorded "b": progress resets the count.
          { disposition: "timedYield", journal: 2, predecessorJournal: 1, stalls: [0, 0] },
        ])
      }).pipe(Effect.scoped, Effect.provide(live, { local: true }))
    }).pipe(Effect.scoped),
  )
})
