import type { Context, Effect } from "effect"
import type { Activation } from "../ActivationHook.js"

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
  /** The declared tables' services, provided when the claim transaction is sent. */
  readonly tables: Context.Context<never>
  /** The keys of the declared tables' tags. */
  readonly tableKeys: ReadonlySet<string>
}

/** A handler that failed or died. Its cause is kept out of logs and spans. */
export class HandlerFailed {
  readonly _tag = "HandlerFailed"
  readonly kind: "failure" | "defect" | "interrupt"
  constructor(kind: "failure" | "defect" | "interrupt") {
    this.kind = kind
  }
}

const internals = new WeakMap<object, HookInternals>()

/** Marks `service` as built by `ActivationHook.layer`. */
export const registerHook = (service: object, hook: HookInternals) => {
  internals.set(service, hook)
}

/** The internals of a hook built by `ActivationHook.layer`, or undefined for any other value. */
export const internalsOf = (service: unknown): HookInternals | undefined =>
  typeof service === "object" && service !== null ? internals.get(service) : undefined
