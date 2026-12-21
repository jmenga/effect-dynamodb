/** The sealing layer and the option leave the existing terminals' channels alone (#309). */
import { describe, it } from "@effect/vitest"
import { Config, Effect, Layer, Redacted, type Stream } from "effect"
import { expectTypeOf } from "vitest"
import {
  type AggregateAssemblyError,
  CursorSealing,
  DynamoClient,
  type DynamoClientError,
  type ValidationError,
} from "../src/index.js"
import {
  account,
  aggregates,
  entities,
  gateway,
  MainTable,
  recording,
} from "./helpers/CursorPages.js"

const keys = { a: Redacted.make(new Uint8Array(32)), b: Redacted.make(btoa("b".repeat(32))) }
const sealing = CursorSealing.layer({ keys, seal: "a" })

describe("CursorSealing types", () => {
  it("infers the sealing id only from the key record", () => {
    expectTypeOf(sealing).toEqualTypeOf<Layer.Layer<never>>()
    expectTypeOf(CursorSealing.layer({ keys, seal: "b" })).toEqualTypeOf<Layer.Layer<never>>()
    // @ts-expect-error — a misspelt id cannot widen the keys
    CursorSealing.layer({ keys, seal: "c" })
    // @ts-expect-error — bare key text is not accepted
    CursorSealing.layer({ keys: { a: "plain" } })
    // @ts-expect-error — byte arrays must also be redacted
    CursorSealing.layer({ keys: { a: new Uint8Array(32) } })
    expectTypeOf(CursorSealing.layerConfig({ keys: { a: Config.Redacted("KEY") } })).toEqualTypeOf<
      Layer.Layer<never, Config.ConfigError>
    >()
    expectTypeOf(CursorSealing.disabled).toEqualTypeOf<Layer.Layer<never>>()
    expectTypeOf(CursorSealing.status).toEqualTypeOf<Effect.Effect<CursorSealing.Status>>()
  })

  it("types compression as an optional boolean or boolean configuration", () => {
    expectTypeOf<CursorSealing.Options["compress"]>().toEqualTypeOf<boolean | undefined>()
    expectTypeOf<CursorSealing.ConfigOptions["compress"]>().toEqualTypeOf<
      Config.Config<boolean> | undefined
    >()
    expectTypeOf(CursorSealing.layer({ keys, seal: "b", compress: true })).toEqualTypeOf<
      Layer.Layer<never>
    >()
    const ring = { a: Config.Redacted("KEY") }
    expectTypeOf(
      CursorSealing.layerConfig({ keys: ring, compress: Config.Boolean("COMPRESS") }),
    ).toEqualTypeOf<Layer.Layer<never, Config.ConfigError>>()
    // @ts-expect-error — the direct option takes a boolean
    CursorSealing.layer({ keys, compress: "true" })
    // @ts-expect-error — the configuration must produce a boolean
    CursorSealing.layerConfig({ keys: ring, compress: Config.String("COMPRESS") })
    // @ts-expect-error — compression cannot widen the key IDs
    CursorSealing.layer({ keys, seal: "c", compress: true })
  })

  it.effect("accepts the boolean option on every overload and keeps bound R and E", () => {
    const { layer } = recording()
    return Effect.gen(function* () {
      const requireSealedCursors: boolean = true
      yield* DynamoClient.make({ entities, requireSealedCursors })
      yield* DynamoClient.make({ entities, aggregates, requireSealedCursors })
      yield* DynamoClient.make({ entities, tables: { MainTable }, requireSealedCursors })
      const db = yield* DynamoClient.make({ ...gateway, requireSealedCursors })
      expectTypeOf<Parameters<typeof DynamoClient.make>[0]["requireSealedCursors"]>().toEqualTypeOf<
        boolean | undefined
      >()
      const q = db.entities.Devices.byAccount(account)
      const collection = db.collections.activity!(account)
      type Errors = DynamoClientError | ValidationError
      type Channels<T> = [Effect.Services<T>, Effect.Error<T>]
      type StreamChannels<T> = [Stream.Services<T>, Stream.Error<T>]
      expectTypeOf<Channels<ReturnType<typeof q.fetch>>>().toEqualTypeOf<[never, Errors]>()
      expectTypeOf<Channels<ReturnType<typeof q.collect>>>().toEqualTypeOf<[never, Errors]>()
      expectTypeOf<StreamChannels<ReturnType<typeof q.paginate>>>().toEqualTypeOf<[never, Errors]>()
      expectTypeOf<Channels<ReturnType<typeof q.count>>>().toEqualTypeOf<[never, Errors]>()
      expectTypeOf<Channels<ReturnType<typeof collection.fetch>>>().toEqualTypeOf<[never, Errors]>()
      expectTypeOf<Channels<ReturnType<typeof collection.collect>>>().toEqualTypeOf<
        [never, Errors]
      >()
      expectTypeOf<StreamChannels<ReturnType<typeof collection.paginate>>>().toEqualTypeOf<
        [never, Errors]
      >()
      expectTypeOf<Channels<ReturnType<typeof collection.count>>>().toEqualTypeOf<[never, Errors]>()
      expectTypeOf<Channels<ReturnType<typeof db.aggregates.Fleets.list>>>().toEqualTypeOf<
        [never, Errors | AggregateAssemblyError]
      >()
    }).pipe(Effect.provide(Layer.merge(layer, sealing), { local: true }))
  })
})
