import { it } from "@effect/vitest"
import { BigDecimal, DateTime, Duration, Effect, Layer, Option, Schema } from "effect"
import { TestClock } from "effect/testing"
import { expect } from "vitest"
import {
  BlobStore,
  DynamoClient,
  DynamoModel,
  DynamoSchema,
  Entity,
  Offload,
  Table,
} from "../src/index.js"
import { gatedLayer } from "./helpers/GatedClient.js"
import { keyText, makeRecordingTable } from "./helpers/RecordingTable.js"

const primaryKey = {
  pk: { field: "pk", composite: ["id"] },
  sk: { field: "sk", composite: [] },
} as const
type Recording = ReturnType<typeof makeRecordingTable>
const reads = (table: Recording, count: number, consistent = true) => {
  const requests = table.take()
  expect(requests.map((r) => [r.command, r.input.ConsistentRead])).toEqual(
    Array.from({ length: count }, () => ["GetItem", consistent || undefined]),
  )
  return requests.map((r) => r.input.Key)
}
const schema = (escapeKeys = true) => DynamoSchema.make({ name: "lookup", version: 1, escapeKeys })

class Team extends Schema.Class<Team>("Team")({ id: Schema.String }) {}
class Member extends Schema.Class<Member>("Member")({
  id: Schema.String,
  team: DynamoModel.ref(Team),
  email: Schema.String,
  score: Schema.NumberFromString,
  rank: Schema.Number,
  joined: Schema.Date,
  delay: Schema.Duration,
}) {}
for (const escapeKeys of [false, true]) {
  it.effect(
    `reads the keys written for encoded fields and ref ids (escapeKeys=${escapeKeys})`,
    () =>
      Effect.gen(function* () {
        const Teams = Entity.make({
          entityType: "Team",
          model: DynamoModel.configure(Team, { id: { identifier: true } }),
          primaryKey,
        })
        const Members = Entity.make({
          entityType: "Member",
          primaryKey,
          model: DynamoModel.configure(Member, { email: { field: "mail" } }),
          refs: { team: { entity: Teams } },
          unique: {
            address: ["email"],
            pair: ["teamId", "email"],
            team: ["teamId"],
            score: ["score"],
            rank: ["rank"],
            joined: ["joined"],
            delay: ["delay"],
          },
        })
        const entities = { Teams, Members }
        const Main = Table.make({ schema: schema(escapeKeys), entities })
        const table = makeRecordingTable()
        const {
          entities: { Teams: teams, Members: members },
        } = yield* DynamoClient.make({ entities, tables: { Main } }).pipe(
          Effect.provide(Layer.merge(table.layer, Main.layer({ name: "test" })), { local: true }),
        )
        yield* teams.create({ id: "T#1" })
        const input = {
          id: "m",
          email: "A# B@x",
          teamId: "T#1",
          score: 15,
          rank: 5,
          joined: new Date(1000),
          delay: Duration.seconds(5),
        }
        const member = yield* members.create(input)
        table.take()
        // The wire form of a transformed value is not a lookup input.
        expect(
          yield* Effect.flip(members.getByUnique("score", { score: "15" as never })),
        ).toMatchObject({ _tag: "ValidationError", operation: "getByUnique" })
        reads(table, 0)
        const email = "a# b@X"
        for (const lookup of [
          members.getByUnique("address", { email }),
          members.getByUnique("pair", { email, teamId: "T#1" }),
          members.getByUnique("team", { teamId: "T#1" }),
          members.getByUnique("score", { score: 15 }),
          members.getByUnique("rank", { rank: 5 }),
          members.getByUnique("joined", { joined: input.joined }),
          members.getByUnique("delay", { delay: input.delay }),
        ]) {
          expect(yield* lookup).toEqual(Option.some(member))
          const [reservation, owner] = reads(table, 2)
          expect(owner).toEqual({
            pk: table.items.get(keyText(reservation.pk.S, reservation.sk.S))!._entity_pk,
            sk: table.items.get(keyText(reservation.pk.S, reservation.sk.S))!._entity_sk,
          })
        }
        expect(yield* members.getByUnique("address", { email }, { consistentRead: false })).toEqual(
          Option.some(member),
        )
        reads(table, 2, false)
      }),
  )
}

class User extends Schema.Class<User>("User")({
  id: Schema.String,
  email: Schema.String.check(Schema.isMinLength(2)),
  n: Schema.optional(Schema.Number),
}) {}
const bind = (
  table: Recording,
  ttl = false,
  softDelete: false | { preserveUnique: boolean } = false,
  escapeKeys = true,
) => {
  const Users = Entity.make({
    entityType: "User",
    primaryKey,
    model: User,
    unique: { address: { fields: ["email"], ttl: ttl ? "10 seconds" : undefined }, number: ["n"] },
    ...(softDelete ? { softDelete } : {}),
  })
  const entities = { Users }
  const Main = Table.make({ schema: schema(escapeKeys), entities })
  return DynamoClient.make({ entities, tables: { Main } }).pipe(
    Effect.map((db) => db.entities.Users),
    Effect.provide(
      Layer.merge(table.layer, Main.layer({ name: "test", ttlAttributeName: "expires" })),
      { local: true },
    ),
  )
}
const email = "a@x"
const first = { id: "a", email }
const setup = Effect.gen(function* () {
  const table = makeRecordingTable()
  const users = yield* bind(table)
  yield* users.create(first)
  table.take()
  const rows = [...table.items.entries()]
  const [pointerKey, pointer] = rows.find(([, r]) => r._entity_pk)!
  const [itemKey, item] = rows.find(([, r]) => r.id)!
  return { table, users, pointerKey, pointer, itemKey, item }
})

it.effect("rejects invalid input before reading", () =>
  Effect.gen(function* () {
    const table = makeRecordingTable()
    const users = yield* bind(table)
    for (const [name, values] of [
      ["undeclared", {}],
      ["address", {}],
      ["address", { email: null }],
      ["address", { email: undefined }],
      ["number", { n: NaN }],
      ["address", { email: "a" }],
    ] as const) {
      expect(yield* Effect.flip(users.getByUnique(name as never, values as never))).toMatchObject({
        _tag: "ValidationError",
        operation: "getByUnique",
      })
    }
    reads(table, 0)
  }),
)

it.effect("uses the stored expiry even after removing or adding ttl", () =>
  Effect.gen(function* () {
    const table = makeRecordingTable()
    const timed = yield* bind(table, true)
    const permanent = yield* bind(table)
    yield* timed.create(first)
    yield* permanent.create({ id: "b", email: "b@x" })
    table.take()
    for (const seconds of [9, 10, 11]) {
      yield* TestClock.setTime(seconds * 1000)
      for (const users of [timed, permanent]) {
        expect(Option.isSome(yield* users.getByUnique("address", { email }))).toBe(seconds <= 10)
        reads(table, seconds <= 10 ? 2 : 1)
      }
    }
    expect(Option.isSome(yield* timed.getByUnique("address", { email: "b@x" }))).toBe(true)
    reads(table, 2)
  }),
)

it.effect("does not fall back to the previous key text", () =>
  Effect.gen(function* () {
    const table = makeRecordingTable()
    const old = yield* bind(table, false, false, false)
    const users = yield* bind(table)
    const email = "a# b@x"
    yield* old.create({ id: "a", email })
    table.take()
    expect(yield* users.getByUnique("address", { email })).toEqual(Option.none())
    reads(table, 1)
  }),
)

for (const preserveUnique of [false, true]) {
  it.effect(`hides soft deletes (preserveUnique=${preserveUnique})`, () =>
    Effect.gen(function* () {
      const table = makeRecordingTable()
      const users = yield* bind(table, false, { preserveUnique })
      yield* users.create(first)
      yield* users.delete({ id: first.id })
      table.take()
      expect(yield* users.getByUnique("address", { email })).toEqual(Option.none())
      reads(table, preserveUnique ? 3 : 1)
    }),
  )
}
for (const state of [
  "missing",
  "swept",
  "predates constraint",
  "no pointer",
  "gone",
  "stale",
  "default",
  "projection tombstone",
]) {
  it.effect(`returns None for ${state}`, () =>
    Effect.gen(function* () {
      const { table, users, pointerKey, pointer, itemKey, item } = yield* setup
      switch (state) {
        case "missing":
          table.items.clear()
          break
        case "swept":
        case "predates constraint":
          table.items.delete(pointerKey)
          break
        case "no pointer":
          delete pointer._entity_sk
          break
        case "gone":
          table.items.delete(itemKey)
          break
        case "stale":
          item.email = { S: "other" }
          break
        case "default":
          item.__edd_d__ = { SS: ["email"] }
          break
        case "projection tombstone":
          item.__edd_e__ = { S: "User#tombstone" }
          break
      }
      expect(yield* users.getByUnique("address", { email })).toEqual(Option.none())
      const keys = reads(table, table.items.has(pointerKey) && pointer._entity_sk ? 3 : 1)
      if (keys.length === 3) expect(keys[2]).toEqual(keys[0])
    }),
  )
}

for (const move of ["release", "twice", "rekey"]) {
  it.effect(`follows a changed pointer only once (${move})`, () =>
    Effect.gen(function* () {
      const table = makeRecordingTable()
      const old = yield* bind(table, false, false, false)
      const id = "a#1"
      yield* old.create({ id, email })
      table.take()
      const Users = Entity.make({
        entityType: "User",
        primaryKey,
        model: User,
        unique: { address: ["email"], number: ["n"] },
      })
      const entities = { Users }
      const Main = Table.make({ schema: schema(), entities })
      const config = Main.layer({ name: "test", ttlAttributeName: "expires" })
      const client = DynamoClient.make({ entities, tables: { Main } })
      const writer = yield* client.pipe(
        Effect.provide(Layer.merge(table.layer, config), { local: true }),
      )
      const keys: string[] = []
      const gate = gatedLayer(table.client, (command, input, send) =>
        Effect.gen(function* () {
          expect(command).toBe("getItem")
          expect(input.ConsistentRead).toBe(true)
          keys.push(input.Key.pk.S)
          if (keys.length === 2) {
            if (move === "rekey") yield* writer.tables.Main.rekey()
            else {
              yield* old.delete({ id })
              yield* writer.entities.Users.create({ id: "b", email })
            }
          }
          if (move === "twice" && keys.length === 4) {
            yield* writer.entities.Users.delete({ id: "b" })
            yield* writer.entities.Users.create({ id: "c", email })
          }
          return yield* send
        }),
      )
      const reader = yield* client.pipe(Effect.provide(Layer.merge(gate, config), { local: true }))
      const found = yield* reader.entities.Users.getByUnique("address", { email })
      expect(Option.map(found, (u) => u.id)).toEqual(
        move === "twice" ? Option.none() : Option.some(move === "rekey" ? id : "b"),
      )
      expect(keys).toHaveLength(4)
      expect(keys[2]).toEqual(keys[0])
      expect(keys[3]).not.toEqual(keys[1])
    }),
  )
}

it.effect("loads overflow and leaves binary lazy", () =>
  Effect.gen(function* () {
    class Doc extends Schema.Class<Doc>("Doc")({
      id: Schema.String,
      email: Schema.String,
      body: Schema.Struct({ text: Schema.String }),
      file: Schema.Uint8Array,
    }) {}
    const Docs = Entity.make({
      entityType: "Doc",
      primaryKey,
      unique: { address: ["email"] },
      model: DynamoModel.configure(Doc, {
        body: { storedAs: DynamoModel.Packed({ format: "json", external: { threshold: 0 } }) },
        file: { storedAs: DynamoModel.External() },
      }),
    })
    const entities = { Docs }
    const Main = Table.make({ schema: schema(), entities })
    const table = makeRecordingTable()
    const db = yield* DynamoClient.make({ entities, tables: { Main } }).pipe(
      Effect.provide(
        Layer.mergeAll(table.layer, Main.layer({ name: "test" }), BlobStore.layerMemory()),
        { local: true },
      ),
    )
    yield* db.entities.Docs.create({
      ...first,
      body: { text: "content" },
      file: new Uint8Array([1]),
    })
    table.take()
    const doc = Option.getOrThrow(yield* db.entities.Docs.getByUnique("address", { email }))
    expect(doc.body.text).toBe("content")
    expect(Offload.isBlobHandle(doc.file)).toBe(true)
    reads(table, 2)
  }),
)

// A named zone's key text is the name it resolves to, whatever alias the caller gives.
it.effect("finds a zoned date and a zone given under an alias", () =>
  Effect.gen(function* () {
    const Events = Entity.make({
      entityType: "Event",
      primaryKey,
      model: Schema.Struct({
        id: Schema.String,
        when: Schema.DateTimeZoned,
        zone: Schema.TimeZoneNamed,
      }),
      unique: { byWhen: ["when"], byZone: ["zone"] },
    })
    const entities = { Events }
    const Main = Table.make({ schema: schema(), entities })
    const table = makeRecordingTable()
    const db = yield* DynamoClient.make({ entities, tables: { Main } }).pipe(
      Effect.provide(Layer.merge(table.layer, Main.layer({ name: "test" })), { local: true }),
    )
    const when = DateTime.makeZonedUnsafe(1700000000000, { timeZone: "Asia/Kolkata" })
    const zone = DateTime.zoneMakeNamedUnsafe("Asia/Kolkata")
    yield* db.entities.Events.create({ id: "e", when, zone })
    table.take()
    for (const lookup of [
      db.entities.Events.getByUnique("byWhen", { when }),
      db.entities.Events.getByUnique("byZone", { zone }),
    ]) {
      expect(Option.map(yield* lookup, (event) => event.id)).toEqual(Option.some("e"))
      reads(table, 2)
    }
  }),
)

// Unescaped key text joins values with "#", so two compound values can share one reservation.
for (const escapeKeys of [false, true]) {
  it.effect(`never returns the holder of other values (escapeKeys=${escapeKeys})`, () =>
    Effect.gen(function* () {
      const Accounts = Entity.make({
        entityType: "Account",
        primaryKey,
        model: Schema.Struct({
          id: Schema.String,
          tenantId: Schema.String,
          handle: Schema.String,
          hold: Schema.Duration,
        }),
        unique: { handle: ["tenantId", "handle"], held: ["tenantId", "handle", "hold"] },
      })
      const entities = { Accounts }
      const Main = Table.make({ schema: schema(escapeKeys), entities })
      const table = makeRecordingTable()
      const db = yield* DynamoClient.make({ entities, tables: { Main } }).pipe(
        Effect.provide(Layer.merge(table.layer, Main.layer({ name: "test" })), { local: true }),
      )
      const accounts = db.entities.Accounts
      const hold = Duration.seconds(5)
      yield* accounts.create({ id: "1", tenantId: "a#b", handle: "c", hold })
      const other = { tenantId: "a", handle: "b#c" }
      expect(yield* accounts.getByUnique("handle", other)).toEqual(Option.none())
      expect(yield* accounts.getByUnique("held", { ...other, hold })).toEqual(Option.none())
      const own = { tenantId: "A#b", handle: "C" }
      expect(Option.isSome(yield* accounts.getByUnique("handle", own))).toBe(true)
      expect(Option.isSome(yield* accounts.getByUnique("held", { ...own, hold }))).toBe(true)
    }),
  )
}

// Values the row holds in another form than the one the reservation was composed from.
it.effect("finds values a row reads back in another form", () =>
  Effect.gen(function* () {
    class Numbered extends Schema.Class<Numbered>("Numbered")({ id: Schema.NumberFromString }) {}
    const Teams = Entity.make({
      entityType: "Team",
      primaryKey,
      model: DynamoModel.configure(Numbered, { id: { identifier: true } }),
    })
    class Badge extends Schema.Class<Badge>("Badge")({
      id: Schema.String,
      team: Schema.optional(Numbered).pipe(DynamoModel.ref),
      big: Schema.BigInt,
      hold: Schema.Duration,
      price: Schema.BigDecimal,
      nick: Schema.OptionFromOptional(Schema.String),
    }) {}
    const Badges = Entity.make({
      entityType: "Badge",
      primaryKey,
      model: Badge,
      refs: { team: { entity: Teams } },
      unique: {
        team: ["teamId"],
        big: ["big"],
        hold: ["hold"],
        price: ["price"],
        nick: ["nick"],
      },
    })
    const entities = { Teams, Badges }
    const Main = Table.make({ schema: schema(), entities })
    const table = makeRecordingTable()
    const db = yield* DynamoClient.make({ entities, tables: { Main } }).pipe(
      Effect.provide(Layer.merge(table.layer, Main.layer({ name: "test" })), { local: true }),
    )
    const values = {
      big: 5n,
      hold: Duration.seconds(5),
      price: BigDecimal.fromStringUnsafe("1.50"),
      nick: Option.some("Al"),
    }
    yield* db.entities.Teams.create({ id: 5 })
    yield* db.entities.Badges.create({ id: "b", teamId: 5, ...values })
    table.take()
    const { getByUnique } = db.entities.Badges
    for (const [name, lookup] of [
      ["team", getByUnique("team", { teamId: 5 })],
      ["big", getByUnique("big", { big: values.big })],
      ["hold", getByUnique("hold", { hold: values.hold })],
      ["price", getByUnique("price", { price: values.price })],
      ["nick", getByUnique("nick", { nick: values.nick })],
    ] as const) {
      const found = Option.map(yield* lookup, (badge) => badge.id)
      expect([name, found]).toEqual([name, Option.some("b")])
      reads(table, 2)
    }
  }),
)
