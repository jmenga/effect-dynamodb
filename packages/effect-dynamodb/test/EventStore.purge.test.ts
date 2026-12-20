import type { TransactWriteItem } from "@aws-sdk/client-dynamodb"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import type { DynamoClient } from "../src/DynamoClient.js"
import * as EventStore from "../src/EventStore.js"
import type { TableConfig } from "../src/Table.js"
import { InMemoryClient, resetStore } from "./helpers/InMemoryTables.js"
import { mockDynamoClientLayer } from "./helpers/MockDynamoClient.js"
import { makeRecordingTable } from "./helpers/RecordingTable.js"
import {
  at,
  cleared,
  command,
  consistent,
  empty,
  event,
  failTransaction,
  Inline,
  id,
  Main,
  Plain,
  partition,
  pause,
  phase,
  pk,
  seed,
  sk,
  snap,
  suite,
  withGate,
} from "./helpers/StreamPurge.js"

const run = <A, E>(effect: Effect.Effect<A, E, DynamoClient | TableConfig>) =>
  Effect.gen(function* () {
    resetStore()
    return yield* effect
  }).pipe(
    Effect.provide(Layer.merge(InMemoryClient, Main.layer({ name: "main" })), { local: true }),
  )

describe("stream purge", () => {
  suite((body) => run(body("main")), false)

  it.effect(
    "reads the ends oldest last, fences, drains ascending 99-row transactions, then closes",
    () =>
      run(
        Effect.gen(function* () {
          yield* seed(250, 12)
          const sequence: Array<string> = []
          const writes: Array<TransactWriteItem[]> = []
          const report = yield* withGate(Inline.purge(id), (op, input, send) => {
            if (op === "transactWriteItems") {
              writes.push(input.TransactItems)
              sequence.push(phase(input))
              return send
            }
            expect(input.ConsistentRead).toBe(true)
            if (op === "getItem") {
              expect(input.Key.sk.S).toBe(snap)
              sequence.push("snapshot")
            } else {
              expect(op).toBe("query")
              const values = input.ExpressionAttributeValues
              expect(values[":pk"].S).toBe(pk)
              if (values[":low"]) {
                expect([values[":low"].S, values[":high"].S]).toEqual([sk(2), sk(249)])
                expect(input.ScanIndexForward).toBe(true)
                expect(input.Limit).toBe(99)
                expect(input.ProjectionExpression).toBe("#pk, #sk, #type, #version, #data")
                sequence.push("middle")
              } else if (values[":prefix"]?.S === command) sequence.push("commands")
              else if (values[":prefix"]) {
                expect(input.Limit).toBe(1)
                sequence.push(input.ScanIndexForward ? "oldest" : "head")
              } else sequence.push("final")
            }
            return send
          })
          expect(report).toMatchObject(empty)
          expect(sequence).toEqual([
            "head",
            "snapshot",
            "oldest",
            "fence",
            "middle",
            "piece",
            "middle",
            "piece",
            "middle",
            "piece",
            "commands",
            "piece",
            "head",
            "snapshot",
            "oldest",
            "closing",
            "snapshot",
            "commands",
            "final",
          ])
          const key = (value: string) => ({
            TableName: "main",
            Key: { pk: { S: pk }, sk: { S: value } },
          })
          const mark = (value: string, seal: boolean) => ({
            Update: {
              ...key(value),
              UpdateExpression: seal
                ? "SET #sealed = :true"
                : "SET #sealed = if_not_exists(#sealed, :false)",
              ConditionExpression: "attribute_exists(#pk)",
              ExpressionAttributeNames: { "#pk": "pk", "#sealed": "__edd_sealed__" },
              ExpressionAttributeValues: { [seal ? ":true" : ":false"]: { BOOL: seal } },
            },
          })
          const above = {
            ConditionCheck: {
              ...key(sk(251)),
              ConditionExpression: "attribute_not_exists(#pk)",
              ExpressionAttributeNames: { "#pk": "pk" },
            },
          }
          expect(writes[0]).toEqual([
            mark(sk(250), true),
            above,
            mark(sk(1), false),
            mark(snap, true),
          ])
          const guarded = (n: number) => ({
            ...key(sk(n)),
            ConditionExpression: "#sealed = :mark",
            ExpressionAttributeNames: { "#sealed": "__edd_sealed__" },
            ExpressionAttributeValues: { ":mark": { BOOL: n === 250 } },
          })
          const batch = (keys: Array<string>) => [
            ...keys.map((value) => ({ Delete: key(value) })),
            { ConditionCheck: guarded(1) },
          ]
          expect(writes.slice(1, 4)).toEqual(
            [2, 101, 200].map((first) =>
              batch(Array.from({ length: Math.min(99, 250 - first) }, (_, i) => sk(first + i))),
            ),
          )
          expect(writes[4]).toEqual(
            batch(Array.from({ length: 12 }, (_, i) => `${command}write #${i}`).sort()),
          )
          expect(writes[5]).toEqual([
            { Delete: guarded(1) },
            { Delete: guarded(250) },
            {
              Delete: {
                ...key(snap),
                ConditionExpression:
                  "#asOfVersion = :version AND #timestamp = :time AND #sealed = :mark",
                ExpressionAttributeNames: {
                  "#asOfVersion": "asOfVersion",
                  "#timestamp": "timestamp",
                  "#sealed": "__edd_sealed__",
                },
                ExpressionAttributeValues: {
                  ":version": { N: "250" },
                  ":time": { S: "1970-01-01T00:00:00.000Z" },
                  ":mark": { BOOL: true },
                },
              },
            },
            above,
          ])
        }),
      ),
  )

  it.effect("refuses invalid options before the first request and names the option and value", () =>
    Effect.gen(function* () {
      for (const name of ["maxRows", "expectedVersion"] as const) {
        for (const value of [
          -1,
          1.5,
          NaN,
          Infinity,
          Number.MAX_SAFE_INTEGER + 1,
          "10",
          null,
          ...(name === "maxRows" ? [0] : []),
        ]) {
          const error = yield* Inline.purge(id, { [name]: value }).pipe(Effect.flip)
          expect(error._tag).toBe("ValidationError")
          if (error._tag !== "ValidationError") continue
          expect(String(error.cause)).toContain("[EDD-9196]")
          expect(String(error.cause)).toContain(name)
          expect(String(error.cause)).toContain(String(value))
        }
      }
    }).pipe(
      Effect.provide(Layer.merge(mockDynamoClientLayer({}), Main.layer({ name: "main" })), {
        local: true,
      }),
    ),
  )

  it.effect(
    "pages through filtered-out ends and sentinels, leaving every other member and range",
    () => {
      const table = makeRecordingTable()
      return Effect.gen(function* () {
        yield* seed(4, 2)
        const untouched = [
          [sk(0), "other"],
          [sk(6), "other"],
          [`${command}00`, "other"],
          ["unrelated", "totals.command"],
          ["another", "totals.event"],
          ["more", "totals.snapshot"],
        ] as const
        for (const [key, type] of untouched) {
          table.seed("main", { pk: { S: pk }, sk: { S: key }, __edd_e__: { S: type } })
        }
        const result = yield* Inline.purge(id, { maxRows: 4 })
        expect(result).toMatchObject({ ...empty, rows: { events: 4, snapshots: 1, commands: 2 } })
        expect((yield* partition("main")).map((r) => r.sk!.S).sort()).toEqual(
          untouched.map(([k]) => k).sort(),
        )
        expect(
          table.requests.filter((r) => r.input.Limit === 1 && r.input.ExclusiveStartKey).length,
        ).toBeGreaterThanOrEqual(4)
      }).pipe(
        Effect.provide(Layer.merge(table.layer, Main.layer({ name: "main" })), { local: true }),
      )
    },
  )

  it.effect(
    "uses the current composed partition, without comparing the stored spelling of the id",
    () =>
      run(
        Effect.gen(function* () {
          yield* seed(3)
          const alias = { id: id.id.toUpperCase() }
          expect(yield* Inline.purge(alias)).toMatchObject({ ...empty, rows: { events: 3 } })
          yield* cleared()
        }),
      ),
  )

  it.effect("guards and bounds strays even without any event or a matching expectedVersion", () =>
    run(
      Effect.gen(function* () {
        yield* seed(0, 4)
        yield* Inline.writeSnapshot(id, { n: 9, text: "stray" }, 9)
        const requests: Array<TransactWriteItem[]> = []
        const call = () =>
          withGate(Inline.purge(id, { expectedVersion: 10, maxRows: 2 }), (op, input, send) => {
            if (op === "transactWriteItems") requests.push(input.TransactItems)
            return send
          })
        expect(yield* call()).toMatchObject({
          complete: false,
          rows: { commands: 1, snapshots: 1 },
        })
        expect(yield* call()).toMatchObject({
          complete: false,
          rows: { commands: 2, snapshots: 0 },
        })
        expect(yield* call()).toMatchObject({ ...empty, rows: { commands: 1 } })
        expect(requests).toHaveLength(3)
        for (const tx of requests) {
          expect(tx.at(-1)?.ConditionCheck).toMatchObject({
            Key: { sk: { S: sk(1) } },
            ConditionExpression: "attribute_not_exists(#pk)",
          })
        }
        expect(requests[0]![0]?.Delete?.ConditionExpression).toContain(
          "attribute_not_exists(#sealed)",
        )
        yield* cleared()
      }),
    ),
  )

  it.effect(
    "the head moves before fencing, so a failed check re-reads and refuses the new version",
    () =>
      run(
        Effect.gen(function* () {
          yield* seed(3)
          const held = yield* pause(Inline.purge(id, { expectedVersion: 3 }), at("fence"))
          yield* Plain.append(id, [event(4)], 3)
          const error = yield* held.resume.pipe(Effect.flip)
          expect(error).toMatchObject({
            _tag: "VersionConflict",
            expectedVersion: 3,
            actualVersion: 4,
          })
          const events = yield* Plain.read(id, consistent)
          expect(events).toHaveLength(4)
          expect(events.every((e) => e.sealed === undefined)).toBe(true)
        }),
      ),
  )
})

describe("purge cancellation reasons", () => {
  it.effect("gives each new piece its own three attempts", () =>
    run(
      Effect.gen(function* () {
        yield* seed(250, 12)
        let sends = 0
        const report = yield* withGate(Plain.purge(id), (op, input, send) => {
          if (op !== "transactWriteItems" || phase(input) !== "piece") return send
          return ++sends % 3 === 0
            ? send
            : failTransaction("TransactionConflict", "ThrottlingError")
        })
        expect(report).toMatchObject({
          ...empty,
          rows: { events: 250, commands: 12, snapshots: 1 },
        })
        expect(sends).toBe(12)
        yield* cleared()
      }),
    ),
  )

  for (const stage of ["fence", "piece", "closing", "strays"] as const) {
    it.effect(
      `a TransactionConflict at the ${stage} re-reads the ends and stops after three attempts`,
      () =>
        run(
          Effect.gen(function* () {
            if (stage === "strays") yield* seed(0, 2)
            else yield* seed(4)
            let sends = 0
            let reads = 0
            const result = yield* withGate(Inline.purge(id), (op, input, send) => {
              if (op === "query" && input.ScanIndexForward === false) reads++
              if (op !== "transactWriteItems" || phase(input) !== stage) return send
              sends++
              return failTransaction("None", "TransactionConflict")
            })
            expect(result).toMatchObject({ complete: false, recreated: false })
            expect(sends).toBe(3)
            expect(reads).toBe(stage === "closing" ? 6 : 3)
            expect(yield* Inline.purge(id)).toMatchObject(empty)
            yield* cleared()
          }),
        ),
    )
  }

  for (const codes of [[], ["None"], ["ThrottlingError", "ItemCollectionSizeLimitExceeded"]]) {
    it.effect(`propagates a non-race cancellation once (${codes.join(",") || "no reasons"})`, () =>
      run(
        Effect.gen(function* () {
          yield* seed(4)
          let attempts = 0
          const error = yield* withGate(Inline.purge(id), (op, _, send) => {
            if (op !== "transactWriteItems") return send
            attempts++
            return failTransaction(...codes)
          }).pipe(Effect.flip)
          expect(error).toMatchObject({
            _tag: "TransactionCancelled",
            reasons: codes.map((code) => ({ code })),
          })
          expect(attempts).toBe(1)
        }),
      ),
    )
  }
})

it.effect("a live command still folds each old and new event exactly once", () =>
  run(
    Effect.gen(function* () {
      yield* seed(3)
      const folded: Array<number> = []
      const counter: EventStore.Decider<number, number, ReturnType<typeof event>, never> = {
        initialState: 0,
        decide: (n, total) => Effect.succeed([event(n + total)]),
        evolve: (s, e) => {
          folded.push(e.n)
          return s + e.n
        },
      }
      yield* EventStore.commandHandler(counter, Plain)(id, 1)
      expect(folded).toEqual([1, 2, 3, 7])
    }),
  ),
)
