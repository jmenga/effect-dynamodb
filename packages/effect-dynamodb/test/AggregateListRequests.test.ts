/**
 * Every `Aggregate.list` call that plans nothing sends exactly the requests the published 1.50.1
 * sent (#305 design §9): each request whole (list index reads and each root's partition read, every
 * input key, an explicit `undefined` kept apart from an absent key), the cursor returned and the
 * aggregates returned, under `escapeKeys` off and on. The fixture was recorded once at the 1.50.1
 * source by `fixtures/record-aggregate-list-requests.ts` and is never regenerated: a change that
 * makes this fail is a regression.
 */

import { readFileSync } from "node:fs"
import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import type { QueryRequestEvent } from "../src/Query.js"
import { type Recorded, run, SCENARIOS } from "./helpers/AggregateListRequestScenarios.js"

const fixture = JSON.parse(
  readFileSync(new URL("./fixtures/aggregate-list-requests-1.50.1.json", import.meta.url), "utf8"),
) as { readonly cases: Record<string, ReadonlyArray<Recorded>> }

describe("Aggregate.list sends 1.50.1's requests", () => {
  for (const escape of ["off", "on"] as const) {
    for (const scenario of SCENARIOS) {
      const name = `escapeKeys ${escape}: ${scenario.name}`
      it.effect(name, () =>
        Effect.gen(function* () {
          const expected = fixture.cases[name]
          expect(expected).toBeDefined()
          expect(yield* run(escape, scenario)).toStrictEqual(expected)
        }),
      )
    }
  }

  // Options that plan nothing (#305 §9): `within` with no defined key, `maxSkips` and an observer
  // leave every request as it was.
  const observed: Array<QueryRequestEvent> = []
  const variants: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
    ["within: {}", { within: {} }],
    ["within: { seq: undefined }", { within: { seq: undefined, region: undefined } }],
    ["maxSkips: 8", { maxSkips: 8 }],
    [
      "onRequest",
      { onRequest: (event: QueryRequestEvent) => Effect.sync(() => observed.push(event)) },
    ],
  ]
  for (const [label, extra] of variants) {
    for (const escape of ["off", "on"] as const) {
      for (const scenario of SCENARIOS) {
        const name = `escapeKeys ${escape}: ${scenario.name}`
        it.effect(`${name}, with ${label}`, () =>
          Effect.gen(function* () {
            observed.length = 0
            const recorded = yield* run(escape, scenario, extra)
            expect(recorded).toStrictEqual(fixture.cases[name])
            if (label === "onRequest") {
              // One event per list index request, each numbered in send order within its call.
              const indexReads = recorded.flatMap((step) =>
                step.requests.filter(
                  (request) =>
                    typeof (request.input as { IndexName?: unknown }).IndexName === "string",
                ),
              )
              expect(observed.length).toBe(indexReads.length)
              expect(observed.every((event) => event.kind === "read" && !event.discarded)).toBe(
                true,
              )
            }
          }),
        )
      }
    }
  }

  it.effect("the comparison sees an explicit undefined dropped", () =>
    Effect.gen(function* () {
      const name = "escapeKeys off: limit"
      const recorded = yield* run("off", SCENARIOS.find((s) => s.name === "limit")!)
      expect(recorded).toStrictEqual(fixture.cases[name])
      const first = recorded[0]!.requests[0]!.input as Record<string, unknown>
      expect(first.ExclusiveStartKey).toStrictEqual({ $undefined: true })
      const { ExclusiveStartKey: _dropped, ...rest } = first
      const changed = [
        {
          ...recorded[0]!,
          requests: [
            { ...recorded[0]!.requests[0]!, input: rest },
            ...recorded[0]!.requests.slice(1),
          ],
        },
        ...recorded.slice(1),
      ]
      expect(() => expect(changed).toStrictEqual(fixture.cases[name])).toThrow()
    }),
  )
})
