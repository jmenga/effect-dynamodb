import { it } from "@effect/vitest"
import * as Pure from "@effect-dynamodb/schema/Entity.js"
import { Effect, Layer, type Option, Schema } from "effect"
import ts from "typescript"
import { expect, expectTypeOf } from "vitest"
import { DynamoClient, DynamoModel, DynamoSchema, Entity, Table } from "../src/index.js"
import { makeRecordingTable } from "./helpers/RecordingTable.js"

const primaryKey = {
  pk: { field: "pk", composite: ["id"] },
  sk: { field: "sk", composite: [] },
} as const
class Team extends Schema.Class<Team>("Team")({ id: Schema.Number }) {}
const Teams = Entity.make({
  model: DynamoModel.configure(Team, { id: { identifier: true } }),
  entityType: "Team",
  primaryKey,
})
class User extends Schema.Class<User>("User")({
  id: Schema.String,
  email: Schema.optional(Schema.String),
  handle: Schema.String,
  team: DynamoModel.ref(Team),
}) {}
const config = {
  model: User,
  primaryKey,
  refs: { team: { entity: Teams } },
  unique: {
    mail: ["email"],
    alias: ["teamId", "handle"],
    hold: { fields: ["handle"], ttl: "1 hour" },
  },
} as const
const Users = Entity.make({ ...config, entityType: "User" })
const PureUsers = Pure.make({ ...config, entityType: "PureUser" })
const entities = { Users, PureUsers, Teams }
const Main = Table.make({ schema: DynamoSchema.make({ name: "types", version: 1 }), entities })
it.effect("checks both authoring styles", () =>
  Effect.gen(function* () {
    const db = yield* DynamoClient.make({ entities, tables: { Main } }).pipe(
      Effect.provide(Layer.merge(makeRecordingTable().layer, Main.layer({ name: "types" })), {
        local: true,
      }),
    )
    const legacy: Entity.BoundEntity<typeof User, typeof Users.indexes, typeof config.refs> =
      db.entities.Users
    expectTypeOf(legacy).not.toBeNever()
    for (const users of [db.entities.Users, db.entities.PureUsers]) {
      const result = yield* users.getByUnique("mail", { email: "a" })
      expectTypeOf(result).toEqualTypeOf<Option.Option<User>>()
      yield* users.getByUnique("alias", { teamId: 1, handle: "a" })
      yield* users.getByUnique("hold", { handle: "a" }, { consistentRead: false })
      // @ts-expect-error undeclared
      yield* Effect.flip(users.getByUnique("email", { email: "a" }))
      // @ts-expect-error missing field
      yield* Effect.flip(users.getByUnique("alias", { handle: "a" }))
      // @ts-expect-error extra field
      yield* users.getByUnique("mail", { email: "a", id: "a" })
      // @ts-expect-error optional fields are required here
      yield* Effect.flip(users.getByUnique("mail", { email: undefined }))
      // @ts-expect-error null is not reserved
      yield* Effect.flip(users.getByUnique("mail", { email: null }))
      // @ts-expect-error ref id is numeric
      yield* Effect.flip(users.getByUnique("alias", { teamId: "1", handle: "a" }))
    }
    // @ts-expect-error no constraints
    yield* Effect.flip(db.entities.Teams.getByUnique("id", { id: 1 }))
  }),
)

it("completes constraint names and their fields", { timeout: 120000 }, () => {
  const file = ts.sys.resolvePath("test/GetByUnique.types.test.ts")
  const source = ts.sys.readFile(file)!.replace('{ teamId: 1, handle: "a" }', "{ }")
  const service = ts.createLanguageService({
    fileExists: ts.sys.fileExists,
    readFile: ts.sys.readFile,
    readDirectory: ts.sys.readDirectory,
    directoryExists: ts.sys.directoryExists,
    getCurrentDirectory: ts.sys.getCurrentDirectory,
    getScriptFileNames: () => [file],
    getScriptVersion: () => "1",
    getScriptSnapshot: (path) => {
      const text = ts.sys.readFile(path)
      return text === undefined
        ? undefined
        : ts.ScriptSnapshot.fromString(path === file ? source : text)
    },
    getCompilationSettings: () => ({
      strict: true,
      module: ts.ModuleKind.NodeNext,
      target: ts.ScriptTarget.ES2022,
    }),
    getDefaultLibFileName: (options) => ts.getDefaultLibFilePath(options),
  })
  const names = (prefix: string) =>
    service
      .getCompletionsAtPosition(file, source.indexOf(prefix) + prefix.length, {})
      ?.entries.map((e) => e.name)
      .sort()
  expect(names('users.getByUnique("')).toEqual(["alias", "hold", "mail"])
  expect(names('users.getByUnique("alias", {')).toEqual(["handle", "teamId"])
  service.dispose()
})
