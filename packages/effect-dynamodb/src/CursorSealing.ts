/**
 * Authenticated encryption for page cursors (#309). Provide the layer beside
 * the client where `DynamoClient.make` runs. A bound client keeps that setting
 * (including `disabled`), or uses the operation's setting if none was provided.
 *
 * @example
 * ```ts
 * const sealing = CursorSealing.layerConfig({
 *   keys: { k1: Config.Redacted("CURSOR_KEY") },
 *   seal: Config.String("CURSOR_SEAL_KEY"),
 * })
 * ```
 */
import { Config, Effect, Layer, Option, type Redacted } from "effect"
import * as CursorSeal from "./internal/CursorSeal.js"

/** Exactly 32 random bytes, supplied as bytes or as base64 / base64url text. */
export type KeyInput = Redacted.Redacted<string> | Redacted.Redacted<Uint8Array>

export type Options<K extends string = string> = {
  /** Every listed key can open cursors. Its id is visible on the wire. */
  readonly keys: { readonly [id in K]: KeyInput }
  /** Omit for a read-first rollout. Only this key seals outgoing cursors. */
  readonly seal?: NoInfer<K>
  /** Accept old cursors during migration. Defaults to false when sealing, true otherwise. */
  readonly acceptUnsealed?: boolean
  /**
   * Compress before sealing only when smaller. Off by default. Every reader
   * opens both forms. Leave off if a caller can choose key text alongside
   * hidden key text in the same cursor, including within one key. The sealed
   * length can reveal matches.
   */
  readonly compress?: boolean
}

export type ConfigOptions = {
  readonly keys:
    | Readonly<Record<string, Config.Config<Redacted.Redacted<string>>>>
    | Config.Config<Readonly<Record<string, Redacted.Redacted<string>>>>
  readonly seal?: Config.Config<string>
  readonly acceptUnsealed?: Config.Config<boolean>
  /** As in {@link Options.compress}. Omit to leave compression off. */
  readonly compress?: Config.Config<boolean>
}

/** The current fiber's setting, without key material. */
export type Status = {
  readonly sealsWith: Option.Option<string>
  readonly opens: ReadonlyArray<string>
  readonly acceptsUnsealed: boolean
}

/**
 * Import and test every key at layer build. An unusable setting or runtime
 * dies with `EDD-9197`. Use `requireSealedCursors: true` on `DynamoClient.make`
 * to require that a sealing key reached the bind.
 */
export const layer = <K extends string>(options: Options<K>): Layer.Layer<never> =>
  Layer.effect(CursorSeal.Setting, CursorSeal.make(options))

/** As {@link layer}, with a Config per key or one Config for the whole key ring. */
export const layerConfig = (options: ConfigOptions): Layer.Layer<never, Config.ConfigError> =>
  Layer.effect(
    CursorSeal.Setting,
    Effect.gen(function* () {
      const keys = Config.isConfig(options.keys)
        ? yield* options.keys
        : Object.fromEntries(
            yield* Effect.forEach(Object.entries(options.keys), ([id, config]) =>
              Effect.map(config, (value) => [id, value] as const),
            ),
          )
      return yield* CursorSeal.make({
        keys,
        ...(options.seal === undefined ? {} : { seal: yield* options.seal }),
        ...(options.acceptUnsealed === undefined
          ? {}
          : { acceptUnsealed: yield* options.acceptUnsealed }),
        ...(options.compress === undefined ? {} : { compress: yield* options.compress }),
      })
    }),
  )

/** Pin sealing off, even if an operation later runs with keys in context. */
export const disabled: Layer.Layer<never> = Layer.succeed(CursorSeal.Setting, CursorSeal.off)

/** Inspect the setting here (for example at bind time), without exposing keys. */
export const status: Effect.Effect<Status> = Effect.map(CursorSeal.Setting, (setting) => ({
  sealsWith: Option.fromNullishOr(setting.sealer?.id),
  opens: Array.from(setting.keys.keys()),
  acceptsUnsealed: setting.acceptsUnsealed,
}))
