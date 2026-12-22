import { it } from "@effect/vitest"
import * as Pure from "@effect-dynamodb/schema/Entity.js"
import { Config, Effect, Layer, Option, Schema } from "effect"
import { TestClock } from "effect/testing"
import { describe, expect } from "vitest"
import { DynamoClient, DynamoSchema, Entity, Table } from "../src/index.js"

const endpoint = Effect.runSync(
  Config.String("DYNAMODB_ENDPOINT").pipe(Config.withDefault("http://localhost:8000")),
)
const available = await fetch(endpoint, {
  method: "POST",
  signal: AbortSignal.timeout(1000),
}).catch(() => null)
const client = DynamoClient.layer({
  region: "us-east-1",
  endpoint,
  credentials: { accessKeyId: "local", secretAccessKey: "local" },
})
class User extends Schema.Class<User>("User")({ id: Schema.String, email: Schema.String }) {}
const base = {
  model: User,
  primaryKey: { pk: { field: "pk", composite: ["id"] }, sk: { field: "sk", composite: [] } },
  unique: { mail: ["email"] },
} as const
const entities = {
  Users: Entity.make({ ...base, entityType: "User" }),
  PureUsers: Pure.make({ ...base, entityType: "PureUser" }),
  Released: Entity.make({ ...base, entityType: "Released", softDelete: true }),
  Kept: Entity.make({ ...base, entityType: "Kept", softDelete: { preserveUnique: true } }),
  Timed: Entity.make({
    ...base,
    entityType: "Timed",
    unique: { mail: { fields: ["email"], ttl: "10 seconds" } },
  }),
}
const schema = DynamoSchema.make({ name: "unique", version: 1 })
const Main = Table.make({ schema, entities })
const name = `unique-read-${Date.now()}`
const email = "a@example.com"
const first = { id: "a", email }
const second = { id: "b", email }
describe.skipIf(!available)("getByUnique on DynamoDB Local", () => {
  it.effect(
    "follows claims, releases and soft deletes and ignores expired or dangling reservations",
    () =>
      Effect.gen(function* () {
        const db = yield* DynamoClient.make({ entities, tables: { Main } })
        yield* Effect.acquireRelease(db.tables.Main.create(), () =>
          Effect.ignore(db.tables.Main.delete()),
        )
        const { Users, PureUsers, Released, Kept, Timed } = db.entities
        for (const users of [Users, PureUsers]) {
          const a = yield* users.create(first)
          expect(yield* users.getByUnique("mail", { email })).toEqual(Option.some(a))
          yield* users.update({ id: "a" }).set({ email: "other@example.com" })
          const b = yield* users.create(second)
          expect(yield* users.getByUnique("mail", { email })).toEqual(Option.some(b))
          yield* users.delete({ id: "b" })
          expect(yield* users.getByUnique("mail", { email })).toEqual(Option.none())
        }
        for (const users of [Released, Kept]) {
          const a = yield* users.create(first)
          yield* users.delete({ id: "a" })
          expect(yield* users.getByUnique("mail", { email })).toEqual(Option.none())
          yield* users.restore({ id: "a" })
          expect(yield* users.getByUnique("mail", { email })).toEqual(Option.some(a))
          yield* users.purge({ id: "a" })
          expect(yield* users.getByUnique("mail", { email })).toEqual(Option.none())
        }
        yield* Timed.create(first)
        yield* TestClock.adjust("11 seconds")
        expect(yield* Timed.getByUnique("mail", { email })).toEqual(Option.none())
        expect(yield* Effect.flip(Timed.create(second).asEffect())).toMatchObject({
          _tag: "UniqueConstraintViolation",
        })
        const raw = yield* DynamoClient
        const rows = yield* raw.scan({ TableName: name, ConsistentRead: true })
        const row = rows.Items!.find((r) => r.__edd_e__?.S === "User" && r.id?.S === "a")!
        yield* raw.deleteItem({ TableName: name, Key: { pk: row.pk!, sk: row.sk! } })
        expect(yield* Users.getByUnique("mail", { email: "other@example.com" })).toEqual(
          Option.none(),
        )
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.merge(client, Main.layer({ name })), { local: true }),
      ),
    30000,
  )
})
