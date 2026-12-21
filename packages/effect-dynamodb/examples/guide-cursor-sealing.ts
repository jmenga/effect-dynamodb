/**
 * Sealed cursors. Run with DYNAMODB_ENDPOINT set to your DynamoDB Local endpoint.
 * This example uses two disposable keys and deletes its table on exit.
 */
import { Config, ConfigProvider, Console, Effect, Layer, Option, Schema } from "effect"
import { CursorSealing, DynamoClient, DynamoSchema, Entity, Table } from "../src/index.js"

const Devices = Entity.make({
  model: Schema.Struct({
    accountId: Schema.String,
    deviceId: Schema.String,
    fleet: Schema.String,
  }),
  entityType: "Device",
  primaryKey: {
    pk: { field: "pk", composite: ["deviceId"] },
    sk: { field: "sk", composite: [] },
  },
  indexes: {
    byAccount: {
      name: "gsi1",
      pk: { field: "gsi1pk", composite: ["accountId"] },
      sk: { field: "gsi1sk", composite: ["deviceId"] },
    },
  },
})
const MainTable = Table.make({
  schema: DynamoSchema.make({ name: "paging", version: 1 }),
  entities: { Devices },
})
const tableName = `guide-cursor-sealing-${Date.now()}`
const clientOptions = {
  region: "us-east-1",
  endpoint: Effect.runSync(
    Config.String("DYNAMODB_ENDPOINT").pipe(Config.withDefault("http://localhost:8000")),
  ),
  credentials: { accessKeyId: "local", secretAccessKey: "local" },
}

// #region layer
const bind = DynamoClient.make({
  entities: { Devices },
  tables: { MainTable },
  requireSealedCursors: true,
})

const Sealing = CursorSealing.layerConfig({
  keys: { k1: Config.Redacted("CURSOR_KEY_1") },
  seal: Config.String("CURSOR_SEAL_KEY"),
})

const AppLayer = Layer.mergeAll(
  DynamoClient.layer(clientOptions),
  MainTable.layer({ name: tableName }),
  Sealing,
)
// #endregion

// #region record
const RotationConfig = CursorSealing.layerConfig({
  keys: Config.Record(Schema.String, Schema.RedactedFromValue(Schema.String), "CURSOR_KEYS"),
  seal: Config.String("CURSOR_SEAL_KEY"),
  acceptUnsealed: Config.Boolean("CURSOR_ACCEPT_UNSEALED"),
})
// #endregion

const check = (ok: boolean, message: string) => {
  if (!ok) throw new Error(message)
}

const program = Effect.gen(function* () {
  const db = yield* bind
  // #region status
  const status = yield* CursorSealing.status
  if (Option.isNone(status.sealsWith)) {
    return yield* Effect.die(new Error("This service requires sealed cursors"))
  }
  // #endregion
  check(status.sealsWith.value === "k1" && !status.acceptsUnsealed, "Expected strict sealing")

  const raw = yield* DynamoClient
  yield* Effect.acquireRelease(
    db.tables.MainTable.create(),
    () => raw.deleteTable({ TableName: tableName }).pipe(Effect.orDie),
  )
  for (let i = 0; i < 12; i++) {
    yield* db.entities.Devices.put({
      accountId: "a-1",
      deviceId: `d-${String(i).padStart(2, "0")}`,
      fleet: i < 6 ? "f-2" : "f-1",
    })
  }

  // #region empty-page
  const query = db.entities.Devices.byAccount({ accountId: "a-1" })
    .filter({ fleet: "f-1" })
    .pageSize(4)
    .maxPages(1)

  const first = yield* query.fetch()
  const cursor = Option.getOrThrow(first.cursor)
  check(first.items.length === 0, "The first four devices are in a different fleet")
  check(cursor.startsWith("s1."), "Expected a sealed cursor")

  const second = yield* query.startFrom(cursor).fetch()
  const count = yield* query.startFrom(cursor).count()
  check(count === second.items.length, "Expected the same matches after the empty page")
  // #endregion
  check(second.items.map((d) => d.deviceId).join() === "d-06,d-07", "Expected the first matches")
  yield* Console.log("Empty page resumed at the first two matching devices.")

  // #region refusal
  const resume = (token: string) =>
    query.startFrom(token).fetch().pipe(
      Effect.map((page) => ({ status: 200, body: page } as const)),
      Effect.catchTag("ValidationError", (error) =>
        error.operation === "query.startFrom" &&
        typeof error.cause === "string" &&
        error.cause.startsWith("[EDD-9094]")
          ? Effect.succeed({ status: 400, body: "Restart from the first page." } as const)
          : Effect.fail(error),
      ),
    )
  // #endregion
  check((yield* resume(cursor)).status === 200, "Expected a valid continuation")
  check((yield* resume(`${cursor}!`)).status === 400, "Expected refusal after editing the cursor")

  // #region modes
  const keys = { k1: yield* Config.Redacted("CURSOR_KEY_1") }
  const off = CursorSealing.disabled
  const openOnly = CursorSealing.layer({ keys })
  const window = CursorSealing.layer({ keys, seal: "k1", acceptUnsealed: true })
  const strict = CursorSealing.layer({ keys, seal: "k1" })
  // #endregion

  const optional = DynamoClient.make({ entities: { Devices } })
  const read = <E>(setting: Layer.Layer<never, E>, requireSealing: boolean) =>
    Effect.gen(function* () {
      const client = requireSealing ? yield* bind : yield* optional
      return client.entities.Devices.byAccount({ accountId: "a-1" }).limit(2)
    }).pipe(Effect.provide(setting, { local: true }))

  const initial = yield* read(off, false)
  const reader = yield* read(openOnly, false)
  const migrating = yield* read(window, true)
  const writer = yield* read(strict, true)
  const oldCursor = Option.getOrThrow((yield* initial.fetch()).cursor)
  const readerCursor = Option.getOrThrow((yield* reader.startFrom(oldCursor).fetch()).cursor)
  check(!readerCursor.startsWith("s1."), "Open-only clients still emit unsealed cursors")
  const sealed = Option.getOrThrow((yield* migrating.startFrom(oldCursor).fetch()).cursor)
  check(sealed.startsWith("s1.k1."), "The migration window seals every cursor")
  yield* reader.startFrom(sealed).fetch()
  yield* writer.startFrom(sealed).fetch()
  const refused = yield* Effect.flip(writer.startFrom(oldCursor).fetch())
  check(refused._tag === "ValidationError", "Strict readers refuse unsealed cursors")

  // #region compression
  // Leave compression off if caller-chosen and hidden keys can share a cursor.
  const compressed = CursorSealing.layer({ keys, seal: "k1", compress: true })
  const compressedFromConfig = CursorSealing.layerConfig({
    keys: { k1: Config.Redacted("CURSOR_KEY_1") },
    seal: Config.String("CURSOR_SEAL_KEY"),
    compress: Config.Boolean("CURSOR_COMPRESS").pipe(Config.withDefault(false)),
  })
  // #endregion

  const original = Option.getOrThrow((yield* writer.fetch()).cursor)
  for (const setting of [compressed, compressedFromConfig]) {
    const query = yield* read(setting, true)
    const shorter = Option.getOrThrow((yield* query.fetch()).cursor)
    check(shorter.startsWith("s1.k1.") && shorter.length < original.length, "Expected a shorter seal")
    const resumed = yield* writer.startFrom(shorter).fetch()
    check(resumed.items.map((d) => d.deviceId).join() === "d-02,d-03", "Expected the same next page")
  }
  yield* Console.log("Resumed compressed cursors with compression off.")

  // #region rotation
  const both = { ...keys, k2: yield* Config.Redacted("CURSOR_KEY_2") }
  const distribute = CursorSealing.layer({ keys: both, seal: "k1" })
  const switchKey = CursorSealing.layer({ keys: both, seal: "k2" })
  const retire = CursorSealing.layer({ keys: { k2: both.k2 }, seal: "k2" })
  // #endregion

  const ready = yield* read(distribute, true)
  const switched = yield* read(switchKey, true)
  const retired = yield* read(retire, true)
  const fresh = Option.getOrThrow((yield* switched.startFrom(sealed).fetch()).cursor)
  check(fresh.startsWith("s1.k2."), "Expected the new key")
  yield* ready.startFrom(fresh).fetch()
  const configured = yield* bind.pipe(Effect.provide(RotationConfig))
  yield* configured.entities.Devices.byAccount({ accountId: "a-1" }).startFrom(fresh).fetch()
  yield* retired.startFrom(fresh).fetch()
  const expired = yield* Effect.flip(retired.startFrom(sealed).fetch())
  check(expired._tag === "ValidationError", "Cursors under the retired key no longer open")
  yield* Console.log("Verified read-first rollout, refusal, key rotation and retirement.")
})

// Only this local demo makes fresh keys per run. Servers share stable keys from configuration.
const demoKey = () => btoa(String.fromCharCode(...globalThis.crypto.getRandomValues(new Uint8Array(32))))
const demoKeys = { k1: demoKey(), k2: demoKey() }
const demoConfig = ConfigProvider.layer(
  ConfigProvider.fromUnknown({
    CURSOR_KEY_1: demoKeys.k1,
    CURSOR_KEY_2: demoKeys.k2,
    CURSOR_SEAL_KEY: "k1",
    CURSOR_KEYS: demoKeys,
    CURSOR_ACCEPT_UNSEALED: "false",
    CURSOR_COMPRESS: "true",
  }),
)

await Effect.runPromise(
  program.pipe(Effect.scoped, Effect.provide(AppLayer), Effect.provide(demoConfig)),
)
