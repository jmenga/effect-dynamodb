/**
 * Entity Z-order ranges over `Schema.optional` of a number stored as text (#305 §19, I11): up to
 * 1.50.1 `Entity.make` refused them (`EDD-9088`), the optional's union with `undefined` making the
 * field's key form its stored text. They bind to the number the field holds, as an aggregate
 * list's do, and answer every bound as the `Schema.optionalKey` twin does. A codec of its own (a
 * number stored as ten times its text) is read through the field, never parsed. Shared by the unit
 * suite (recording table) and the connected suite (DynamoDB Local).
 */

import { expect } from "@effect/vitest"
import * as DynamoSchema from "@effect-dynamodb/schema/DynamoSchema.js"
import { Effect, Schema, SchemaTransformation } from "effect"
import { DynamoClient } from "../../src/DynamoClient.js"
import * as Entity from "../../src/Entity.js"
import * as Table from "../../src/Table.js"

/** A number stored as the text of ten times it: `5` is stored `"50"`. */
export const Scaled = Schema.String.pipe(
  Schema.decodeTo(
    Schema.Number,
    SchemaTransformation.transform({
      decode: (text: string) => Number(text) / 10,
      encode: (n: number) => String(n * 10),
    }),
  ),
)

const primaryKey = {
  pk: { field: "pk", composite: ["id"] },
  sk: { field: "sk", composite: [] },
} as const

const byN = {
  byN: {
    name: "gsi1",
    pk: { field: "gsi1pk", composite: ["t"] },
    sk: { field: "gsi1sk", zorder: [{ field: "n", min: 0, max: 10 }] },
  },
} as const

export const OptionalNumbers = Entity.make({
  model: Schema.Struct({
    id: Schema.String,
    t: Schema.String,
    n: Schema.optional(Schema.NumberFromString),
  }),
  entityType: "OptionalNumber",
  primaryKey,
  indexes: byN,
})

export const OptionalBigInts = Entity.make({
  model: Schema.Struct({
    id: Schema.String,
    t: Schema.String,
    n: Schema.optional(Schema.BigIntFromString),
  }),
  entityType: "OptionalBigInt",
  primaryKey,
  indexes: byN,
})

export const OptionalScaled = Entity.make({
  model: Schema.Struct({ id: Schema.String, t: Schema.String, n: Schema.optional(Scaled) }),
  entityType: "OptionalScaled",
  primaryKey,
  indexes: byN,
})

/** The twin every answer is compared with: its key form was the number already on 1.50.1. */
export const KeyedNumbers = Entity.make({
  model: Schema.Struct({
    id: Schema.String,
    t: Schema.String,
    n: Schema.optionalKey(Schema.NumberFromString),
  }),
  entityType: "KeyedNumber",
  primaryKey,
  indexes: byN,
})

/** The four entities on one table under `escape`. */
export const optionalNumbersTable = (escape: "off" | "on") =>
  Table.make({
    schema: DynamoSchema.make({ name: "zon", version: 1, escapeKeys: escape === "on" }),
    entities: { OptionalNumbers, OptionalBigInts, OptionalScaled, KeyedNumbers },
  })

export const optionalNumbersClient = (MainTable: ReturnType<typeof optionalNumbersTable>) =>
  DynamoClient.make({
    entities: { OptionalNumbers, OptionalBigInts, OptionalScaled, KeyedNumbers },
    tables: { MainTable },
  })

type Db = Effect.Success<ReturnType<typeof optionalNumbersClient>>
type Name = "OptionalNumbers" | "OptionalBigInts" | "OptionalScaled" | "KeyedNumbers"

/** A value of each entity's `n`, and its stored form. */
const valueOf = (name: Name, n: number): { readonly value: unknown; readonly stored: string } =>
  name === "OptionalBigInts"
    ? { value: BigInt(n), stored: String(n) }
    : name === "OptionalScaled"
      ? { value: n, stored: String(n * 10) }
      : { value: n, stored: String(n) }

const ids = (items: ReadonlyArray<{ readonly id: string }>) => items.map((item) => item.id).sort()

/**
 * Write `a` (5), `b` (no value) and `c` (7) in partition `t` of each entity, give `b` 7, and check
 * the index and every bound kind answer as the `Schema.optionalKey` twin does, whether a bound is
 * given as the value or its stored form, under the same plan.
 */
export const expectOptionalNumberRanges = (db: Db, t: string) =>
  Effect.gen(function* () {
    const names: ReadonlyArray<Name> = [
      "OptionalNumbers",
      "OptionalBigInts",
      "OptionalScaled",
      "KeyedNumbers",
    ]
    const answers: Record<string, unknown> = {}
    for (const name of names) {
      // The four accessors differ only in `n`'s type; the types are checked in Entity.types.test.ts.
      const entity = db.entities[name] as unknown as {
        readonly put: (item: object) => Effect.Effect<unknown, unknown>
        readonly update: (key: object) => {
          readonly set: (values: object) => Effect.Effect<unknown, unknown>
        }
        readonly byN: (key: object) => {
          readonly collect: () => Effect.Effect<ReadonlyArray<{ readonly id: string }>, unknown>
          readonly within: (bounds: object) => {
            readonly collect: () => Effect.Effect<ReadonlyArray<{ readonly id: string }>, unknown>
            readonly explain: () => Effect.Effect<{
              readonly plan: string
              readonly rowChecks: unknown
            }>
          }
        }
      }
      const [three, five, six, seven] = [3, 5, 6, 7].map((n) => valueOf(name, n))
      yield* entity.put({ id: "a", t, n: five!.value })
      yield* entity.put({ id: "b", t })
      yield* entity.put({ id: "c", t, n: seven!.value })
      const within = (bounds: object) => entity.byN({ t }).within(bounds)
      const answer = {
        all: ids(yield* entity.byN({ t }).collect()),
        gte: ids(yield* within({ n: { gte: three!.value } }).collect()),
        gt: ids(yield* within({ n: { gt: five!.value } }).collect()),
        eq: ids(yield* within({ n: { eq: five!.value } }).collect()),
        between: ids(
          yield* within({ n: { between: [valueOf(name, 4).value, six!.value] } }).collect(),
        ),
        stored: ids(yield* within({ n: { eq: five!.stored } }).collect()),
        plan: yield* within({ n: { gt: five!.value } }).explain(),
      }
      yield* entity.update({ id: "b" }).set({ t, n: seven!.value })
      const moved = ids(yield* within({ n: { gt: five!.value } }).collect())
      answers[name] = {
        ...answer,
        plan: { plan: answer.plan.plan, rowChecks: answer.plan.rowChecks },
        moved,
      }
    }
    expect(answers.KeyedNumbers).toStrictEqual({
      all: ["a", "c"],
      gte: ["a", "c"],
      gt: ["c"],
      eq: ["a"],
      between: ["a"],
      stored: ["a"],
      plan: (answers.KeyedNumbers as { readonly plan: unknown }).plan,
      moved: ["b", "c"],
    })
    for (const name of names) expect(answers[name], name).toStrictEqual(answers.KeyedNumbers)
  })
