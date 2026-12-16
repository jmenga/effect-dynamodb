import { type Cause, Context, Data, type Effect } from "effect"
import { BlobStore, Compression, ShardLayouts } from "effect-dynamodb"
import type { Activation } from "../ActivationHook.js"

// A driver's storage services must never fill gaps in the hook layer's context.
const storage = [BlobStore, Compression, ShardLayouts.ShardLayouts] as const
export const hookStorage = Context.pick(...storage)
export const withoutDriverStorage = Context.omit(...storage)

/** Keep only a leading library code, even for a defect supplied by the handler. */
export function defectCode(cause: Cause.Cause<unknown>): string | undefined {
  const defect = cause.reasons.find((reason) => reason._tag === "Die")?.defect
  try {
    if (typeof defect !== "object" || defect === null || !("message" in defect)) return
    const message = defect.message
    return typeof message === "string" ? /^\[(EDD-\d{4})\]/.exec(message)?.[1] : undefined
  } catch {
    // Reading the handler's error can itself throw.
    return undefined
  }
}

/** What the engine reads from a hook built by `ActivationHook.layer`. */
export type HookInternals = {
  /**
   * Runs the handler with its captured context, overridden by `driver`'s
   * clock, tracer, parent span and capacity operation. A typed failure or a
   * defect fails with `HandlerFailed`, whose cause stays private.
   */
  readonly invoke: (
    activation: Activation,
    driver: Context.Context<never>,
  ) => Effect.Effect<unknown, HandlerFailed>
  /** Declared tables and storage services for the hook's transaction items. */
  readonly services: Context.Context<never>
  /** The keys of the declared tables' tags. */
  readonly tableKeys: ReadonlySet<string>
}

/** A handler that failed or died. Its cause is kept out of logs and spans. */
export class HandlerFailed extends Data.TaggedError("HandlerFailed")<{
  readonly code?: string
  readonly kind: "failure" | "defect" | "interrupt"
}> {}

const internals = new WeakMap<object, HookInternals>()

/** Marks `service` as built by `ActivationHook.layer`. */
export const registerHook = (service: object, hook: HookInternals) => {
  internals.set(service, hook)
}

/** The internals of a hook built by `ActivationHook.layer`, or undefined for any other value. */
export const internalsOf = (service: unknown): HookInternals | undefined =>
  typeof service === "object" && service !== null ? internals.get(service) : undefined
