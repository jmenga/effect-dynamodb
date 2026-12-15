/**
 * A list key over a date whose key text a write composes through the date's key encoder (#305): an
 * epoch under `storedAs`, a zoned date's own zone. Every list call composes that text too, from the
 * domain value or from the stored form: a plain pin, a value after a gap, `prefix`, a partition key
 * pin, and a planned call. Up to 1.50.1 a plain call composed the date's UTC ISO text, and every
 * call a partition key date, so each found no root (design §19, I10). Shared by the unit suite
 * (recording table) and the connected suite (DynamoDB Local).
 */

import { expect } from "@effect/vitest"
import * as DynamoModel from "@effect-dynamodb/schema/DynamoModel.js"
import { DateTime, Effect, Schema } from "effect"
import type { MiniAggregate } from "./AggregateListMini.js"

const AT = DateTime.makeUnsafe("2026-01-01T00:00:01.000Z")
const LATER = DateTime.makeUnsafe("2026-01-01T00:00:02.000Z")
const ZONE = { timeZone: "Europe/Paris" }

/** A date field, the value a root is created with, the forms a call gives it in, another date. */
export interface DateKeyScenario {
  readonly name: string
  readonly field: Schema.Top
  readonly created: unknown
  readonly values: ReadonlyArray<readonly [form: string, value: unknown]>
  readonly other: unknown
}

const epochScenarios = (
  unit: string,
  codec: typeof DynamoModel.DateEpochMs | typeof DynamoModel.DateEpochSeconds,
  stored: number,
): ReadonlyArray<DateKeyScenario> => {
  const values = [
    ["date", AT],
    ["stored", stored],
  ] as const
  return [
    {
      name: unit,
      field: Schema.DateTimeUtc.pipe(DynamoModel.storedAs(codec)),
      created: AT,
      values,
      other: LATER,
    },
    {
      name: `${unit} under Schema.optionalKey`,
      field: Schema.optionalKey(Schema.DateTimeUtc.pipe(DynamoModel.storedAs(codec))),
      created: AT,
      values,
      other: LATER,
    },
    {
      // Untyped: the types take `storedAs` on the date, not on its optional wrapper. Its stored
      // epoch seconds after a gap is matched against the row as a read takes it, in another unit,
      // as on 1.50.1: given as a date only there.
      name: `${unit} on a Schema.optional date`,
      field: (DynamoModel.storedAs(codec) as unknown as (field: Schema.Top) => Schema.Top)(
        Schema.optional(Schema.DateTimeUtc),
      ),
      created: AT,
      values: codec === DynamoModel.DateEpochSeconds ? [["date", AT]] : values,
      other: LATER,
    },
    {
      // `Schema.optional` hides the encoding from key text (B29): keyed as ISO text, as on 1.50.1,
      // so the date finds the root and its stored epoch doesn't.
      name: `${unit} inside Schema.optional`,
      field: Schema.optional(Schema.DateTimeUtc.pipe(DynamoModel.storedAs(codec))),
      created: AT,
      values: [["date", AT]],
      other: LATER,
    },
  ]
}

export const DATE_KEY_SCENARIOS: ReadonlyArray<DateKeyScenario> = [
  ...epochScenarios("DateEpochMs", DynamoModel.DateEpochMs, DateTime.toEpochMillis(AT)),
  ...epochScenarios(
    "DateEpochSeconds",
    DynamoModel.DateEpochSeconds,
    DateTime.toEpochMillis(AT) / 1000,
  ),
  {
    name: "DateTimeZoned",
    field: Schema.DateTimeZoned,
    created: DateTime.makeZonedUnsafe(AT, ZONE),
    values: [
      ["date", DateTime.makeZonedUnsafe(AT, ZONE)],
      ["stored", DateTime.formatIsoZoned(DateTime.makeZonedUnsafe(AT, ZONE))],
    ],
    other: DateTime.makeZonedUnsafe(LATER, ZONE),
  },
]

type Call = readonly [name: string, key: Record<string, unknown>, options?: object]

/** A list over the date `at`, and the calls that should find a root created with it. */
export interface DateKeyList {
  readonly name: string
  readonly list: object
  readonly calls: (value: unknown) => ReadonlyArray<Call>
}

export const DATE_KEY_LISTS: ReadonlyArray<DateKeyList> = [
  {
    name: "a sort key composite after another",
    list: {
      index: "gsi1",
      name: "dated",
      pk: { field: "gsi1pk", composite: ["t"] },
      sk: { field: "gsi1sk", composite: ["group", "at"] },
    },
    calls: (at) => [
      ["pin", { t: "x", group: "eu", at }],
      ["value after a gap", { t: "x", at }],
      ["prefix", { t: "x", group: "eu", at }, { prefix: true }],
      ["within", { t: "x", group: "eu" }, { within: { at: { eq: at } } }],
    ],
  },
  {
    name: "a leading sort key composite",
    list: {
      index: "gsi1",
      name: "dated",
      pk: { field: "gsi1pk", composite: ["t"] },
      sk: { field: "gsi1sk", composite: ["at", "group"] },
    },
    calls: (at) => [
      ["pin", { t: "x", at }],
      ["prefix", { t: "x", at }, { prefix: true }],
      ["complete key", { t: "x", at, group: "eu" }],
    ],
  },
  {
    name: "a partition key composite",
    list: {
      index: "gsi1",
      name: "dated",
      pk: { field: "gsi1pk", composite: ["at"] },
      sk: { field: "gsi1sk", composite: ["group"] },
    },
    calls: (at) => [
      ["pin", { at }],
      ["within", { at }, { within: { group: { gte: "a" } } }],
    ],
  },
]

/** The model each scenario's list is declared over. */
export const dateKeyModel = (scenario: DateKeyScenario) =>
  Schema.Struct({ id: Schema.String, t: Schema.String, group: Schema.String, at: scenario.field })

const ids = (result: { readonly data: ReadonlyArray<{ readonly id: string }> }) =>
  result.data.map((root) => root.id)

/**
 * Create one root over `scenario`'s date, then check every call of `list` finds it, for each form
 * the date is given in, and finds nothing for another date.
 */
export const expectDateKeys = (
  Minis: MiniAggregate,
  scenario: DateKeyScenario,
  list: DateKeyList,
) =>
  Effect.gen(function* () {
    yield* Minis.create({ id: "one", t: "x", group: "eu", at: scenario.created })
    for (const [form, value] of scenario.values) {
      for (const [call, key, options] of list.calls(value)) {
        const found = yield* Minis.list(key, options)
        expect(ids(found), `${form}: ${call}`).toStrictEqual(["one"])
      }
    }
    for (const [call, key, options] of list.calls(scenario.other)) {
      const found = yield* Minis.list(key, options)
      expect(ids(found), `another date: ${call}`).toStrictEqual([])
    }
  })
