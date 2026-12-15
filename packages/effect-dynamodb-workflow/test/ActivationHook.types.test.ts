import { Effect, Layer } from "effect"
import { EventStore, Transaction } from "effect-dynamodb"
import { describe, expect, expectTypeOf, it } from "vitest"
import { ActivationHook, DynamoWorkflow, type Options } from "../src/index.js"
import { Archive, Files, history, Recorded } from "./helpers/HookStreams.js"

const store = DynamoWorkflow.makeStore()

type Requires<L> =
  L extends Layer.Layer<infer _Out, infer _E, infer R>
    ? ActivationHook.Hook extends R
      ? true
      : false
    : never
const requires = <L>(_layer: L): Requires<L> => undefined as never

describe("the store layer's requirements", () => {
  it("requires ActivationHook.Hook exactly when activation is configured", () => {
    const hooked: true = requires(store.layer({ routes: {}, activation: {} }))
    const timed: true = requires(store.layer({ routes: {}, activation: { timeoutMs: 100 } }))
    const plain: false = requires(store.layer({ routes: {} }))
    // Options typed as plain Options don't show it: acquisition refuses instead (EDD-9187).
    const options: Options = { routes: {}, activation: {} }
    const widened: false = requires(store.layer(options))
    // @ts-expect-error a store without activation doesn't require the hook
    const wrong: true = requires(store.layer({ routes: {} }))
    expect([hooked, timed, plain, widened, wrong]).toHaveLength(5)
  })

  it("refuses a misspelled option rather than silently dropping the hook", () => {
    // @ts-expect-error a typo in activation's name is an excess property
    const misspelled = store.layer({ routes: {}, activaton: {} })
    // @ts-expect-error a typo inside activation is an excess property too
    const inner = store.layer({ routes: {}, activation: { timeoutMs: 100, minBdyMs: 10 } })
    // @ts-expect-error and so is one beside no activation at all
    const plain = store.layer({ routes: {}, leasMs: 1000 })
    expect([misspelled, inner, plain]).toHaveLength(3)
  })

  it("builds a hook only through ActivationHook.layer", () => {
    // @ts-expect-error the service is opaque
    const forged = Layer.succeed(ActivationHook.Hook, {})
    const built = ActivationHook.layer(() => Effect.succeed(ActivationHook.Continue()))
    const typed: Layer.Layer<ActivationHook.Hook, unknown> = built
    expect([forged, typed]).toHaveLength(2)
  })

  it("types a decision's tag", () => {
    const park: ActivationHook.Decision = ActivationHook.Park({ reason: "stalled" })
    // @ts-expect-error a decision is Continue or Park
    const other: ActivationHook.Decision = { _tag: "Skip" }
    expect([park, other]).toHaveLength(2)
  })
})

it("accepts stream appends in both decisions and refuses them in public transactWrite", () => {
  const History = history(Files)
  const key = { id: "a" }
  const events = [new Recorded({ value: "event" })]
  const bound = EventStore.bind(History)
  const decisions = (stream: Effect.Success<typeof bound>, write: ActivationHook.Write) => {
    const op = stream.appendOp(key, events, 0)
    const writes = [op, History.appendOp(key, events, 0), Archive.appendOp(key, events, 0)]
    const claim = ActivationHook.Continue({ writes })
    const park = ActivationHook.Park({ writes })
    // @ts-expect-error A hook's Write may include a nested append.
    const general = Transaction.transactWrite([write])
    // @ts-expect-error Public transactWrite refuses StreamAppendOp.
    const append = Transaction.transactWrite([op])
    return [claim, park, general, append]
  }
  expectTypeOf(decisions).toBeFunction()
})
