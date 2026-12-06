import { it } from "@effect/vitest"
import { Clock, Effect, Layer, Schema } from "effect"
import { expect } from "vitest"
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
