import {
  Cause,
  Clock,
  Context,
  Data,
  Deferred,
  Effect,
  type Fiber,
  Latch,
  Option,
  References,
  Schema,
  Tracer,
} from "effect"
import { Activity, Workflow, WorkflowEngine } from "effect/workflow"
import { ConsumedCapacity } from "effect-dynamodb"
import type { DriverError, WorkflowPayloadTooLarge } from "../Errors.js"
import type { TraceContext } from "./Definitions.js"
import type { Execution } from "./Execution.js"
import { component, tuple } from "./Protocol.js"
import { QueueClaim } from "./QueueClaim.js"
import type { Signals } from "./Signals.js"
import {
  digestTarget,
  type Owner,
  operation,
  type Source,
  type Storage,
  signalMetrics,
  target,
} from "./Storage.js"
import { badWire, codecDefects, decodeExit, defectCodec, encodeExit, requireWire } from "./Wire.js"

type Instance = WorkflowEngine.WorkflowInstance["Service"]
type Result = Workflow.Result<unknown, unknown>

type Interest = {
  readonly waits: Instance["awaitedDeferreds"]
  readonly name: string
  readonly fiberId: number
  readonly body: boolean
  armed: boolean
}

type Flight = {
  readonly id: string
  readonly instance: Instance
  readonly exit: Deferred.Deferred<Result, DriverError>
  readonly signals: Map<string, number>
  fiber?: Fiber.Fiber<void>
  waiters: number
  open: boolean
}

export type Stop =
  | { readonly kind: "handoff"; readonly reason: "withdrawal" }
  // The body time from the claim's commit to this decision (#302 §9).
  | { readonly kind: "handoff"; readonly reason: "deadline"; readonly bodyMs: number }
  | { readonly kind: "revoked" }
  | { readonly kind: "problem"; readonly error: DriverError }
  | { readonly kind: "block"; readonly error: WorkflowPayloadTooLarge }

export type LiveRun = {
  readonly trace: TraceContext | undefined
  readonly owner: Owner
  readonly revision: string
  readonly fence: ReturnType<Storage["fence"]>
  readonly tableTag: Storage["table"]["Tag"]
  readonly instance: Instance
  readonly deferredState: WorkflowEngine.DeferredState
  readonly stop: Deferred.Deferred<Stop>
  readonly deferredChanged: Latch.Latch
  readonly interests: Set<Interest>
  readonly consumed: Set<string>
  readonly writing: Set<number>
  readonly flights: Map<string, Flight>
  readonly signals: Map<string, number>
  readonly interruptedAdmissions: Set<string>
  bodyFiber?: number | undefined
  activityProgress: "none" | "replayed" | "fresh"
  accepting: boolean
  closing: boolean
}

export class Activation extends Context.Service<Activation, LiveRun>()(
  "@effect-dynamodb/workflow/Activation",
) {}

// Keep an escaping application cause distinct from the upstream exit decoder.
export class ActivityBodyFailure extends Data.TaggedError("ActivityBodyFailure")<{
  readonly cause: Cause.Cause<never>
}> {}

export class ClosingScope extends Context.Service<ClosingScope, true>()(
  "@effect-dynamodb/workflow/ClosingScope",
) {}

class Producer extends Context.Service<Producer, Flight>()("@effect-dynamodb/workflow/Producer") {}

export const cleanWorkerContext = <R>(context: Context.Context<R>): Context.Context<R> => {
  // A child drive must not carry its parent's fence table into the hook.
  const run = Context.getOrUndefined(context, Activation)
  return Context.omit(
    Activation,
    ClosingScope,
    QueueClaim,
    Producer,
    WorkflowEngine.WorkflowInstance,
    Activity.CurrentAttempt,
    ...(run ? [run.tableTag] : []),
  )(ConsumedCapacity.detachContext(context)) as Context.Context<R>
}

// Live driver work keeps its caller's span when it drops inherited write state.
export const keepParentSpan = <R>(context: Context.Context<R>, detached: Context.Context<R>) =>
  Context.merge(detached, Context.pick(Tracer.ParentSpan)(context)) as Context.Context<R>

// Only runtime services supplied by the worker cross into a registered handler.
export const workerRuntimeContext = <R>(context: Context.Context<R>): Context.Context<never> =>
  Context.pick(
    Tracer.ParentSpan,
    References.TracerEnabled,
    References.TracerTimingEnabled,
    References.TracerSpanAnnotations,
    References.TracerSpanLinks,
    References.CurrentLoggers,
    References.CurrentLogAnnotations,
    References.CurrentLogSpans,
    References.MinimumLogLevel,
  )(context).pipe(
    Context.add(Clock.Clock, Context.get(context, Clock.Clock)),
    Context.add(Tracer.Tracer, Context.get(context, Tracer.Tracer)),
  ) as Context.Context<never>

export const currentActivation = Effect.serviceOption(Activation).pipe(
  Effect.map(Option.getOrUndefined),
)

function workflowOwner(run: LiveRun, closing: boolean, producer?: Flight): Source {
  return {
    ...run.owner,
    closing,
    get open() {
      return run.owner.open && run.accepting && producer?.open !== false
    },
    get safeUntil() {
      return run.owner.safeUntil
    },
    get clockAnchor() {
      return run.owner.clockAnchor
    },
  }
}

export const currentSource = Effect.gen(function* () {
  const run = yield* currentActivation
  const producer = Option.getOrUndefined(yield* Effect.serviceOption(Producer))
  const closing = run?.closing === true && Option.isSome(yield* Effect.serviceOption(ClosingScope))
  return run ? workflowOwner(run, closing, producer) : undefined
})

export const nextSignalId = Effect.fnUntraced(function* (
  run: LiveRun,
  name: string,
  target: string,
) {
  const producer = Option.getOrUndefined(yield* Effect.serviceOption(Producer))
  const signals = producer?.signals ?? run.signals
  const key = tuple(name, target)
  const occurrence = (signals.get(key) ?? 0) + 1
  signals.set(key, occurrence)
  return yield* digestTarget(
    tuple("signal", producer?.id ?? "body", key, String(occurrence)),
    "signal",
  )
})

export function markAbandoned(run: LiveRun, current?: Instance) {
  run.accepting = false
  run.instance.abandoned = true
  if (current) current.abandoned = true
  for (const flight of run.flights.values()) flight.instance.abandoned = true
}

export const currentInstance = Effect.serviceOption(WorkflowEngine.WorkflowInstance).pipe(
  Effect.map((instance) => Option.getOrUndefined(instance)),
)

export function requestStop(run: LiveRun, stop: Stop, current?: Instance) {
  markAbandoned(run, current)
  Deferred.doneUnsafe(run.stop, Effect.succeed(stop))
}

// Remember errors translated to defects at the public engine boundary so
// the upstream schema wrapper can pass the original driver diagnostic through.
const hookFailures = new WeakSet<object>()
export const isHookFailure = (value: unknown) =>
  typeof value === "object" && value !== null && hookFailures.has(value)

export function hook<A, R>(
  effect: Effect.Effect<A, DriverError, R>,
  shouldBlock?: (run: LiveRun, error: WorkflowPayloadTooLarge) => boolean,
) {
  return Effect.gen(function* () {
    const run = yield* currentActivation
    const producer = yield* Effect.serviceOption(Producer)
    const instance = yield* currentInstance
    if (run && (!run.accepting || (Option.isSome(producer) && !producer.value.open))) {
      return yield* Effect.interrupt
    }
    return yield* effect.pipe(
      Effect.catch((error) => {
        if (!run) {
          hookFailures.add(error)
          return Effect.die(error)
        }
        if (!run.accepting || (Option.isSome(producer) && !producer.value.open))
          return Effect.interrupt
        return Effect.sync(() =>
          requestStop(
            run,
            error._tag === "WorkflowPayloadTooLarge" && shouldBlock?.(run, error)
              ? { kind: "block", error }
              : { kind: "problem", error },
            instance,
          ),
        ).pipe(Effect.andThen(Effect.interrupt))
      }),
    )
  })
}

export function makeLive(
  owner: Owner,
  revision: string,
  instance: Instance,
  trace: LiveRun["trace"],
  storage: Storage,
): LiveRun {
  return {
    trace,
    owner,
    revision,
    fence: storage.fence(owner),
    tableTag: storage.table.Tag,
    instance,
    deferredState: WorkflowEngine.makeDeferredState(),
    stop: Deferred.makeUnsafe(),
    deferredChanged: Latch.makeUnsafe(),
    interests: new Set(),
    consumed: new Set(),
    writing: new Set(),
    flights: new Map(),
    signals: new Map(),
    interruptedAdmissions: new Set(),
    activityProgress: "none",
    accepting: true,
    closing: false,
  }
}

export function abandon(instance: Instance) {
  instance.abandoned = true
  // intoResult marks the scope as abandoned for finalizers installed by
  // upstream race copies that share it.
  const synthetic = WorkflowEngine.WorkflowInstance.initial(
    instance.workflow,
    instance.executionId,
    {
      scope: instance.scope,
    },
  )
  synthetic.abandoned = true
  return Workflow.intoResult(Effect.interrupt).pipe(
    Effect.provideService(WorkflowEngine.WorkflowInstance, synthetic),
    Effect.exit,
    Effect.asVoid,
  )
}

export function observeDeferred(signals: Signals, run: LiveRun, instance: Instance, name: string) {
  return operation(
    "ReadDeferred",
    target(run.owner.key),
    Effect.withFiber((fiber) =>
      Effect.gen(function* () {
        yield* component(name, 256, "deferredName")
        const waits = instance.awaitedDeferreds
        const interest: Interest | undefined = waits.has(name)
          ? {
              waits,
              name,
              fiberId: fiber.id,
              body: waits === run.instance.awaitedDeferreds,
              armed: false,
            }
          : undefined
        if (interest) run.interests.add(interest)
        const fetch = signals.fetchDeferred(run.owner, name)
        const first = yield* fetch
        if (Option.isSome(first)) {
          if (interest) run.interests.delete(interest)
          yield* requireWire(first.value.wire, "DeferredExit")
          return Option.some(yield* decodeExit(first.value.exit, "DeferredExit"))
        }
        if (!interest) return Option.none()
        const check = yield* fetch
        if (Option.isSome(check)) {
          run.interests.delete(interest)
          yield* requireWire(check.value.wire, "DeferredExit")
          return Option.some(yield* decodeExit(check.value.exit, "DeferredExit"))
        }
        interest.armed = true
        return Option.none()
      }),
    ),
  )
}

export function monitorMisses(signals: Signals, run: LiveRun) {
  return Effect.gen(function* () {
    for (const interest of run.interests) {
      if (!run.accepting || run.closing) return
      if (!interest.waits.has(interest.name)) {
        run.interests.delete(interest)
        continue
      }
      if (!interest.armed) continue
      const result = yield* signals.fetchDeferred(run.owner, interest.name)
      if (Option.isNone(result)) continue
      const row = result.value
      if (
        row.writerRun === run.owner.runId &&
        row.writerFiber !== undefined &&
        run.writing.has(row.writerFiber)
      )
        continue
      if (
        !run.accepting ||
        run.closing ||
        !run.interests.delete(interest) ||
        !interest.waits.has(interest.name) ||
        !interest.body
      )
        continue
      if (
        row.writerRun === run.owner.runId &&
        (row.writerFiber === interest.fiberId || row.writerFiber === run.bodyFiber)
      )
        continue
      const completion = tuple("miss", interest.name, row.completionId)
      if (run.consumed.has(completion)) continue
      yield* requireWire(row.wire, "DeferredExit")
      // No yield between checking membership and asking Effect to recheck it.
      if (run.accepting && !run.closing && interest.waits.has(interest.name)) {
        run.consumed.add(completion)
        yield* run.deferredState.deferredDone(run.owner.key.executionId, interest.name)
      }
    }
  })
}

export function writing<A, E, R>(run: LiveRun, fiberId: number, effect: Effect.Effect<A, E, R>) {
  return Effect.acquireUseRelease(
    Effect.sync(() => run.writing.add(fiberId)),
    () => effect,
    () =>
      Effect.sync(() => {
        run.writing.delete(fiberId)
      }),
  )
}

export function runActivity(
  run: LiveRun,
  execution: Execution,
  caller: Instance,
  activity: Activity.Any,
  attempt: number,
): Effect.Effect<Result, DriverError> {
  return operation(
    "Activity",
    target(run.owner.key),
    Effect.gen(function* () {
      const source = (yield* currentSource)!
      const { h, cached } = yield* execution.readActivity(source, activity.name, attempt)
      if (cached) {
        if (run.activityProgress === "none") run.activityProgress = "replayed"
        yield* signalMetrics("Activity", "replay")
        yield* Effect.annotateCurrentSpan({ attempt })
        return new Workflow.Complete({
          exit: yield* decodeExit(cached.exit, "ActivityExit", { die: defectCodec }),
        })
      }
      if (h.cancel !== "none" && !source.closing) return new Workflow.Suspended({})
      const id = tuple("activity", activity.name, String(attempt))
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          let flight = run.flights.get(id)
          if (flight && !flight.open) {
            // A canceled producer may be unwinding an uninterruptible SDK
            // call. It still owns this local slot until its exit is observed.
            yield* restore(Deferred.await(flight.exit).pipe(Effect.exit))
            return yield* restore(runActivity(run, execution, caller, activity, attempt))
          }
          if (!flight) {
            const instance = WorkflowEngine.WorkflowInstance.initial(
              caller.workflow,
              caller.executionId,
            )
            instance.interrupted = source.closing && run.instance.interrupted
            const created: Flight = {
              id,
              instance,
              exit: Deferred.makeUnsafe(),
              signals: new Map(),
              waiters: 0,
              open: true,
            }
            flight = created
            run.flights.set(id, created)
            const work = Effect.gen(function* () {
              // A producer can have been installed while the earlier cache read was
              // in flight. Recheck before starting any external work.
              const producerSource = workflowOwner(run, source.closing, created)
              const { h, cached } = yield* execution.readActivity(
                producerSource,
                activity.name,
                attempt,
              )
              if (cached) {
                if (run.activityProgress === "none") run.activityProgress = "replayed"
                yield* signalMetrics("Activity", "replay")
                return new Workflow.Complete({
                  exit: yield* decodeExit(cached.exit, "ActivityExit", { die: defectCodec }),
                })
              }
              if (h.cancel !== "none" && !source.closing) return new Workflow.Suspended({})
              run.activityProgress = "fresh"
              // Activity.execute keeps Effect's interruption retry. Encode only
              // its returned success or typed failure at a separate boundary.
              const executable = activity as Activity.Activity<Schema.Top, Schema.Top, never>
              const encode = (schema: Schema.Top, value: unknown) =>
                hook(
                  (
                    Schema.encodeUnknownEffect(Schema.toCodecJson(schema))(value) as Effect.Effect<
                      unknown,
                      Schema.SchemaError
                    >
                  ).pipe(
                    Effect.mapError((error) => badWire("Encode", "ActivityExit", error)),
                    (effect) => codecDefects("Encode", "ActivityExit", effect),
                  ),
                )
              const result = yield* Workflow.intoResult(
                (executable.execute as Effect.Effect<unknown, unknown>).pipe(
                  Effect.matchEffect({
                    onFailure: (error) =>
                      encode(executable.errorSchema, error).pipe(
                        Effect.flatMap((encoded) => Effect.fail(encoded)),
                      ),
                    onSuccess: (value) => encode(executable.successSchema, value),
                  }),
                ),
              ).pipe(
                Effect.catchCause((cause) =>
                  Cause.hasDies(cause)
                    ? Effect.die(new ActivityBodyFailure({ cause }))
                    : Effect.failCause(cause),
                ),
              )
              if (!created.open || !run.accepting) return yield* Effect.interrupt
              if (result._tag === "Suspended") return result
              const encoded = yield* encodeExit(result.exit, "ActivityExit", { die: defectCodec })
              if (!created.open || !run.accepting) return yield* Effect.interrupt
              const winner = yield* execution.recordActivity(
                producerSource,
                activity.name,
                attempt,
                encoded,
              )
              return new Workflow.Complete({
                exit: yield* decodeExit(winner, "ActivityExit", { die: defectCodec }),
              })
            }).pipe(
              Effect.provideService(WorkflowEngine.WorkflowInstance, instance),
              Effect.provideService(Activity.CurrentAttempt, attempt),
              Effect.provideService(Producer, created),
              Effect.ensuring(
                Effect.suspend(() =>
                  instance.suspended || instance.abandoned ? abandon(instance) : Effect.void,
                ),
              ),
              Effect.onExit((exit) =>
                Effect.sync(() => {
                  created.open = false
                  if (run.flights.get(id) === created) run.flights.delete(id)
                  Deferred.doneUnsafe(created.exit, exit)
                }),
              ),
              Effect.asVoid,
              Effect.catchCause(() => Effect.void),
            )
            created.fiber = yield* Effect.forkDetach(Effect.interruptible(work))
          }
          const joined = flight
          joined.waiters++
          return yield* restore(Deferred.await(joined.exit)).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                joined.waiters--
                if (joined.open && joined.waiters === 0) {
                  joined.open = false
                  joined.instance.abandoned = true
                  joined.fiber?.interruptUnsafe()
                }
              }),
            ),
          )
        }),
      )
    }),
  )
}

export function retireFlights(run: LiveRun) {
  run.interests.clear()
  const fibers: Fiber.Fiber<void>[] = []
  for (const flight of run.flights.values()) {
    flight.open = false
    flight.instance.abandoned = true
    if (flight.fiber) {
      flight.fiber.interruptUnsafe()
      fibers.push(flight.fiber)
    }
  }
  return fibers
}
