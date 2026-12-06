import { it } from "@effect/vitest"
import { Clock, Effect, Layer, Schema } from "effect"
import { expect, vi } from "vitest"
import { DynamoWorkflow, type Hint, Lambda, WorkflowDriver } from "../src/index.js"
import { sliceOf, workId } from "../src/internal/Protocol.js"
import { describeConnected, fixture, until } from "./helpers/Connected.js"
import { type Item, puts, timings } from "./helpers/ConnectedClient.js"
import { frozenAt } from "./helpers/ControlledClock.js"
import { worker } from "./helpers/Processes.js"
import { handler, Job, routes } from "./helpers/WorkerWorkflows.js"

const layout = { shards: 1, slices: 2 }
const savedHints = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      M: Schema.Struct({
        workId: Schema.Struct({ S: Schema.String }),
        generation: Schema.Struct({ S: Schema.String }),
      }),
    }),
  ),
)
const runCursor = (rows: readonly Item[]) =>
  rows.find((row) => row.lane?.S?.startsWith("run.") && row.offset?.N === "0")

describeConnected("Cold sweep of the real due index", () => {
  it.live(
    "drains tied deadlines after a cold restart, skips a stale buffered hint, and wraps for a late insertion",
    () =>
      Effect.gen(function* () {
        const env = yield* fixture(DynamoWorkflow.makeStore(layout), { ...timings, routes })
        const live = handler(
          () => Effect.void,
          () => Effect.void,
        ).pipe(Layer.provideMerge(env.backend()))
        const clock = yield* Clock.Clock
        const due = Date.now() - 500
        const start = (id: string, at: number) =>
          Job.execute({ id, mode: "plain", value: id }, { discard: true }).pipe(
            Effect.provideService(Clock.Clock, frozenAt(clock, at)),
          )
        const ids = yield* Effect.forEach(
          Array.from({ length: 16 }, (_, i) => `tied-${i}`),
          (id) => start(id, due).pipe(Effect.provide(live)),
        )
        const initial = yield* env.rows("DueWork")
        expect(new Set(initial.map((row) => row.due?.N))).toEqual(new Set([String(due)]))
        expect(new Set(initial.map((row) => row.slice?.N)).size).toBe(2)
        const partitions = [...new Set(initial.map((row) => row.duePk!.S!))]
        const indexCount = Effect.forEach(partitions, (pk) =>
          env.raw.query({
            TableName: env.name,
            IndexName: "workflowDue",
            KeyConditionExpression: "duePk = :pk",
            ExpressionAttributeValues: { ":pk": { S: pk } },
          }),
        ).pipe(Effect.map((pages) => pages.reduce((count, page) => count + (page.Count ?? 0), 0)))
        yield* until(indexCount, (count) => count === ids.length)
        let remaining = 10_000
        env.faults.hook = (at, request) =>
          Effect.sync(() => {
            if (
              at === "after" &&
              puts(request, "SweepCursor").some(
                (row) => row.lane?.S?.startsWith("run.") && row.buffer?.L?.length,
              )
            )
              remaining = 1
          })
        yield* Lambda.scheduled(
          {},
          { getRemainingTimeInMillis: () => remaining },
          {
            maxPages: 14,
            maxClaims: 8,
            pageSize: 2,
            concurrency: 1,
          },
        ).pipe(Effect.provide(live))
        env.faults.hook = undefined
        const cursors = yield* env.rows("SweepCursor")
        const saved = runCursor(cursors)
        expect(saved?.pageEnd?.S).toBeTruthy()
        const buffer = yield* savedHints(saved?.buffer?.L)
        expect(buffer).toHaveLength(2)
        const [first] = buffer.map(
          ({ M }) =>
            ({
              v: 1,
              workId: M.workId.S,
              generation: M.generation.S,
            }) satisfies Hint,
        )
        yield* WorkflowDriver.use((driver) => driver.drive(first!)).pipe(Effect.provide(live))
        const candidates = yield* Effect.forEach(
          Array.from({ length: 24 }, (_, i) => `behind-${i}`),
          (id) =>
            Job.executionId({ id, mode: "plain", value: id }).pipe(
              Effect.map((executionId) => ({ id, executionId })),
            ),
        )
        const matching = candidates.find(
          ({ executionId }) =>
            sliceOf(workId("run", { workflowName: Job._tag, executionId }), layout.slices) ===
            Number(saved?.slice?.N),
        )
        expect(matching).toBeDefined()
        const behind = yield* start(matching!.id, due - 1000).pipe(Effect.provide(live))
        const ticket = yield* env.run(Job._tag, behind)
        const behindRow = (yield* env.rows("DueWork")).find(
          (row) => row.workId?.S === ticket.workId,
        )
        expect(behindRow?.slice?.N).toBe(saved?.slice?.N)
        expect(Number(behindRow?.due?.N)).toBeLessThan(due)
        let stale = 0
        let oldest = 0
        for (let pass = 0; pass < 12; pass++) {
          const next = yield* worker(env.name, {
            action: "scheduled",
            layout,
            sweep: { maxPages: 12, maxClaims: 8, pageSize: 2, concurrency: 1 },
          })
          const summary = (yield* next.wait("done")).value
          expect(summary).toMatchObject({ errors: 0 })
          const stats = summary as { stale: number; oldestDueMs: number; examined: number }
          stale += stats.stale
          oldest = Math.max(oldest, stats.oldestDueMs)
          expect(stats.examined).toBeLessThanOrEqual(8)
          yield* next.kill
          if ((yield* env.rows("Execution")).every((row) => row.state?.S === "terminal")) break
        }
        expect(stale).toBeGreaterThan(0)
        expect(oldest).toBeGreaterThan(0)
        expect((yield* env.rows("Execution")).map((row) => row.state?.S)).toEqual(
          Array(ids.length + 1).fill("terminal"),
        )
        expect((yield* env.header(behind)).state?.S).toBe("terminal")
      }).pipe(Effect.scoped),
  )
})

describeConnected("Malformed due index candidates", () => {
  it.live("retains a malformed ticket and reaches valid work after cold restarts", () =>
    Effect.gen(function* () {
      const env = yield* fixture(DynamoWorkflow.makeStore({ shards: 1, slices: 1 }), {
        ...timings,
        routes,
      })
      const live = handler(
        () => Effect.void,
        () => Effect.void,
      ).pipe(Layer.provideMerge(env.backend()))
      const clock = yield* Clock.Clock
      const start = (id: string, due: number) =>
        Job.execute({ id, mode: "plain", value: id }, { discard: true }).pipe(
          Effect.provideService(Clock.Clock, frozenAt(clock, due)),
          Effect.provide(live, { local: true }),
        )
      const due = Date.now() - 100
      const poisoned = yield* start("poison", due - 100)
      const valid = yield* start("valid", due)
      const hint = yield* env.run(Job._tag, poisoned)
      const row = (yield* env.rows("DueWork")).find((row) => row.workId?.S === hint.workId)!
      yield* env.raw.putItem({ TableName: env.name, Item: { ...row, target: { S: "malformed" } } })
      yield* until(
        env.raw.query({
          TableName: env.name,
          IndexName: "workflowDue",
          KeyConditionExpression: "duePk = :pk",
          ExpressionAttributeValues: { ":pk": row.duePk! },
        }),
        (page) => page.Count === 2 && page.Items?.[0]?.target?.S === "malformed",
      )
      let errors = 0
      for (let pass = 0; pass < 24 && (yield* env.header(valid)).state?.S !== "terminal"; pass++) {
        const result = yield* WorkflowDriver.use((driver) =>
          driver.sweep({ maxPages: 1, maxClaims: 1, pageSize: 1, concurrency: 1 }),
        ).pipe(Effect.provide(live, { local: true }), Effect.result)
        if (result._tag === "Success") errors += result.success.errors
      }
      expect((yield* env.header(valid)).state?.S).toBe("terminal")
      expect((yield* env.header(poisoned)).state?.S).toBe("ready")
      expect(
        (yield* env.rows("DueWork")).find((row) => row.workId?.S === hint.workId)?.target,
      ).toEqual({ S: "malformed" })
      expect(errors).toBeGreaterThan(0)
    }).pipe(Effect.scoped),
  )
})

describeConnected("Importable workflow Lambda example", () => {
  it.live("imports and invokes all exported handlers against the configured table", () =>
    Effect.gen(function* () {
      const env = yield* fixture(DynamoWorkflow.makeStore(), { ...timings, routes })
      const example = yield* Effect.acquireUseRelease(
        Effect.sync(() => vi.stubEnv("WORKFLOW_TABLE_NAME", env.name)),
        () =>
          Effect.tryPromise(() => import("../examples/guide-workflow.js")).pipe(
            Effect.flatMap((handlers) =>
              Effect.tryPromise(async () => {
                const ctx = { getRemainingTimeInMillis: () => 15_000 }
                const scheduled = await handlers.scheduled({}, ctx)
                const streams = await handlers.streams({ Records: [] }, ctx)
                const sqs = await handlers.sqs({ Records: [] }, ctx)
                return { scheduled, streams, sqs }
              }),
            ),
          ),
        () => Effect.sync(() => vi.unstubAllEnvs()),
      )
      expect(example.scheduled.pages).toBeGreaterThan(0)
      expect(example.streams).toEqual({ batchItemFailures: [] })
      expect(example.sqs).toEqual({ batchItemFailures: [] })
      expect(yield* env.rows("SweepTurn")).toHaveLength(1)
    }).pipe(Effect.scoped),
  )
})
