import { Cause, Context, Effect, Exit, Option, Schema } from "effect"
import { Workflow } from "effect/workflow"
import {
  type DriverError,
  type ExecutionKey,
  WorkflowExpired,
  WorkflowRevisionError,
} from "../Errors.js"
import type { Header, ResultRow } from "./Definitions.js"
import type { Execution } from "./Execution.js"
import { codec, type Registrations } from "./Registration.js"
import { activeHeader, digestTarget, operation, target } from "./Storage.js"
import { badWire, decodeExit, defectCodec, requireWire } from "./Wire.js"

type Result = Workflow.Result<unknown, unknown>
type Observation =
  | { readonly kind: "empty" | "forgotten" }
  | { readonly kind: "result"; readonly result: Result }
  | { readonly kind: "fault"; readonly cause: Cause.Cause<unknown> }

const structuralResult = codec(
  Workflow.Result({ success: Schema.Unknown, error: Schema.Unknown }),
  Context.empty(),
  "RunResult",
)

export function results(execution: Execution, registrations: Registrations, watchMs: number) {
  const decode = Effect.fnUntraced(function* (
    h: Header | undefined,
    row: ResultRow | undefined,
  ): Effect.fn.Return<Observation, DriverError> {
    if (h?.state === "forgotten") return { kind: "forgotten" }
    if (h) yield* requireWire(h.wire, "Execution")
    if (!h || (h.state !== "parked" && h.state !== "terminal")) {
      if (row) return yield* badWire("ReadResult", "RunResult")
      return { kind: "empty" }
    }
    if (!row) return yield* badWire("ReadResult", "RunResult")
    yield* requireWire(row.wire, "RunResult")
    if (h.state === "parked" ? row.kind !== "suspended" : row.kind !== h.terminalKind)
      return yield* badWire("ReadResult", "RunResult")
    const active = yield* activeHeader(h, "ReadResult")
    if (row.kind === "interruptedHard") {
      const restored = yield* decodeExit(row.data, "RunResult")
      if (
        Exit.isSuccess(restored) ||
        restored.cause.reasons.length !== 1 ||
        !Cause.isInterruptReason(restored.cause.reasons[0]!) ||
        restored.cause.reasons[0].fiberId !== undefined
      ) {
        return yield* badWire("ReadResult", "RunResult")
      }
      return { kind: "result", result: new Workflow.Complete({ exit: Exit.interrupt() }) }
    }
    const registration = registrations.get(h.workflowName, active.handlerRevision)
    const unavailable = Effect.gen(function* () {
      return yield* new WorkflowRevisionError({
        operation: "ReadResult",
        target: yield* digestTarget(target(h)),
      })
    })
    if (row.kind === "fault") {
      const exit = yield* decodeExit(row.data, "RunResult", {
        die: defectCodec,
        ...(registration && { fail: registration.error }),
      })
      if (Exit.isSuccess(exit)) return yield* badWire("ReadResult", "RunResult")
      if (!registration && Cause.hasFails(exit.cause)) return yield* unavailable
      return { kind: "fault", cause: exit.cause }
    }
    const result = yield* (registration?.result ?? structuralResult).decode(row.data)
    if (row.kind === "suspended") {
      if (
        !(result instanceof Workflow.Suspended) ||
        active.failedPark !== (result.failed === true)
      ) {
        return yield* badWire("ReadResult", "RunResult")
      }
      return { kind: "result", result }
    }
    if (!(result instanceof Workflow.Complete)) return yield* badWire("ReadResult", "RunResult")
    if (!registration && (Exit.isSuccess(result.exit) || Cause.hasFails(result.exit.cause))) {
      return yield* unavailable
    }
    return { kind: "result", result }
  })

  const get = (key: ExecutionKey) =>
    operation(
      "ReadResult",
      target(key),
      execution.readResult("ReadResult", key).pipe(Effect.flatMap(([h, row]) => decode(h, row))),
    )

  const awaitComplete = (key: ExecutionKey) =>
    Effect.gen(function* () {
      // Register before the first read so a local publication between the read
      // and sleep is retained. A polling fallback discovers remote commits.
      const channel = yield* Effect.acquireRelease(
        Effect.sync(() => subscribe(key)),
        (subscription) => Effect.sync(subscription.close),
      )
      while (true) {
        const observation = yield* get(key)
        if (observation.kind === "forgotten")
          return yield* new WorkflowExpired({
            operation: "AwaitComplete",
            target: yield* digestTarget(target(key)),
          })
        if (
          observation.kind === "fault" ||
          (observation.kind === "result" && observation.result._tag === "Complete")
        )
          return
        yield* Effect.raceFirst(channel.wait, Effect.sleep(watchMs))
      }
    }).pipe(Effect.scoped)

  // Each observer has its own bounded, coalescing notification slot.
  const listeners = new Map<string, Set<() => void>>()
  function subscribe(key: ExecutionKey) {
    const id = target(key)
    let pending = false
    let wake: (() => void) | undefined
    const notify = () => {
      if (wake) wake()
      else pending = true
    }
    const set = listeners.get(id) ?? new Set()
    set.add(notify)
    listeners.set(id, set)
    return {
      wait: Effect.callback<void>((resume) => {
        if (pending) {
          pending = false
          resume(Effect.void)
          return
        }
        wake = () => resume(Effect.void)
        return Effect.sync(() => {
          wake = undefined
        })
      }),
      close: () => {
        set.delete(notify)
        if (set.size === 0) listeners.delete(id)
      },
    }
  }

  const published = (key: ExecutionKey) =>
    Effect.sync(() => {
      for (const listener of listeners.get(target(key)) ?? []) listener()
    })

  const read = (key: ExecutionKey) =>
    get(key).pipe(
      Effect.flatMap((observation): Effect.Effect<Option.Option<Result>, DriverError> => {
        if (observation.kind === "fault") return Effect.die(observation.cause)
        return Effect.succeed(
          observation.kind === "result" ? Option.some(observation.result) : Option.none(),
        )
      }),
    )

  return { get, read, awaitComplete, published }
}

export type Results = ReturnType<typeof results>
