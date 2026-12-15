import { Cause, Clock, Context, Deferred, Duration, Effect, Exit, Fiber, Option } from "effect"
import { DurableClock, Workflow, WorkflowEngine } from "effect/workflow"
import { ConsumedCapacity } from "effect-dynamodb"
import { type DriverError, type ExecutionKey, WorkflowDeadline } from "../Errors.js"
import type { Disposition, DriveOptions } from "../WorkflowDriver.js"
import type { Ticket } from "./Definitions.js"
import type { Claim, Execution } from "./Execution.js"
import {
  Activation,
  abandon,
  ClosingScope,
  keepParentSpan,
  makeLive,
  markAbandoned,
  monitorMisses,
  requestStop,
  retireFlights,
  type Stop,
  workerRuntimeContext,
} from "./Live.js"
import { jsonValue, type Registrations } from "./Registration.js"
import type { Results } from "./Results.js"
import type { Signals } from "./Signals.js"
import {
  digestTarget,
  leaseRemaining,
  observeMillis,
  operation,
  SnapshotBudget,
  type Storage,
  sampleTime,
  signalMetrics,
  target,
} from "./Storage.js"
import { badWire, defectCodec, encodeExit, requireWire } from "./Wire.js"

export const elapsedMs = (start: bigint, now: bigint) => Number(now - start) / 1000000

export function supervisor(
  storage: Storage,
  execution: Execution,
  signals: Signals,
  registrations: Registrations,
  results: Results,
) {
  const { settings, entities: e } = storage
  const local = new Map<string, ReturnType<typeof makeLive>>()
  // Fibers left running past a bounded retirement: an activation's closing
  // fiber (its body, in-flight activities and abandonment) or a finite queue
  // consumer. Their handler authority is closed before they are held here. The
  // worker refuses new work until every one has exited, then admits again.
  const outstanding = new Set<Fiber.Fiber<unknown, unknown>>()
  const holdUntilExit = (fiber: Fiber.Fiber<unknown, unknown>) => {
    if (fiber.pollUnsafe() !== undefined || outstanding.has(fiber)) return
    outstanding.add(fiber)
    fiber.addObserver(() => {
      outstanding.delete(fiber)
    })
  }
  const checkHealth = () =>
    Effect.suspend(() =>
      outstanding.size > 0
        ? Effect.fail(new WorkflowDeadline({ operation: "WorkerHealth", handoffKnown: false }))
        : Effect.void,
    )

  const revoked = (
    key: ExecutionKey,
    displaced: Pick<import("./Storage.js").Owner, "owner" | "epoch">,
  ) =>
    Effect.sync(() => {
      const run = local.get(target(key))
      if (!run || run.owner.owner !== displaced.owner || run.owner.epoch !== displaced.epoch) return
      run.owner.open = false
      requestStop(run, { kind: "revoked" })
    })

  const deferredChanged = (key: ExecutionKey) =>
    Effect.sync(() => {
      local.get(target(key))?.deferredChanged.openUnsafe()
    })

  const activate = Effect.fnUntraced(function* (
    key: ExecutionKey,
    ticket: Ticket,
    options: DriveOptions & {
      /** Restarts the driver's own cap at the claim's commit (design #302 §9). */
      readonly restartAt?: (at: bigint) => void
    },
  ) {
    const id = target(key)
    yield* checkHealth()
    const began = yield* Clock.monotonicTimeNanos
    const availableFrom = (start: bigint) =>
      Clock.monotonicTimeNanos.pipe(
        Effect.map((time) =>
          Math.min(
            settings.activationSliceMs - elapsedMs(start, time),
            options.remainingMillis?.() ?? Infinity,
          ),
        ),
      )
    const available = availableFrom(began)
    const sliceBudget = available.pipe(Effect.map((left) => left - settings.handoffReserveMs))
    // With a hook, the claim leaves the body at least minBodyMs (#302 §9).
    const floor = settings.activation ? settings.minBodyMs : 0
    const budgetAbove = (least: number, strict: boolean) =>
      Effect.gen(function* () {
        const left = yield* sliceBudget
        if (strict ? left <= least : left < least)
          return yield* new WorkflowDeadline({
            operation: "Activate",
            target: yield* digestTarget(id),
            handoffKnown: false,
          })
      })
    const requireBudget = budgetAbove(floor, true)
    const sendBudget = settings.activation ? budgetAbove(floor, false) : requireBudget
    // A deferral runs no body: any budget left before the reserve sends it (#302 §9).
    const deferBudget = budgetAbove(0, true)
    yield* requireBudget
    return yield* execution.claim(ticket, key, {
      registered: (revision) =>
        registrations.require(key.workflowName, revision).pipe(Effect.asVoid),
      parkData: (revision, reason) =>
        Effect.gen(function* () {
          const registration = yield* registrations.require(key.workflowName, revision)
          const suspension = new Workflow.Suspended({
            failed: true,
            cause: Cause.die({ _tag: "ActivationParked", ...(reason !== undefined && { reason }) }),
          })
          const value = yield* registration.result.encode(suspension)
          return yield* jsonValue(value, "RunResult")
        }),
      sendBudget,
      deferBudget,
      snapshotBudget: sliceBudget,
      // With a hook, the driver's own cap restarts at the commit, before ownership is read
      // back; the caller's budget still binds (#302 §9).
      ...(settings.activation && options.restartAt && { restartAt: options.restartAt }),
      // With a hook, the body's slice starts at the commit, so neither the
      // snapshot nor the hook comes out of it (#302 §9).
      activate: (claim) =>
        settings.activation
          ? runClaimed(claim, began, availableFrom(claim.committed))
          : runClaimed(claim, began, available),
      parked: (parkedKey) => results.published(parkedKey),
    })
  })

  const runClaimed = Effect.fnUntraced(function* (
    claim: Claim,
    began: bigint,
    available: Effect.Effect<number>,
  ): Effect.fn.Return<Disposition, DriverError> {
    const sliceBudget = available.pipe(Effect.map((left) => left - settings.handoffReserveMs))
    const { owner, revision, trace } = claim
    const { key } = owner
    const id = target(key)
    let recovery = claim.recovery
    const ownerSnapshotBudget = Effect.gen(function* () {
      if (!owner.open) return 0
      return Math.min(leaseRemaining(owner, yield* sampleTime, settings.skewMs), yield* sliceBudget)
    })
    const registration = registrations.get(key.workflowName, revision)
    if (!registration) {
      yield* execution
        .pause(owner, recovery, { kind: "yield", ending: "interrupt" })
        .pipe(Effect.provideService(SnapshotBudget, ownerSnapshotBudget))
      return "yielded" as const
    }
    const instance = WorkflowEngine.WorkflowInstance.initial(registration.workflow, key.executionId)
    const run = makeLive(owner, revision, instance, trace, storage)
    const superseded = local.get(id)
    if (superseded) {
      superseded.owner.open = false
      requestStop(superseded, { kind: "revoked" })
    }
    local.set(id, run)
    const withdraw = () => requestStop(run, { kind: "handoff", reason: "withdrawal" })
    registration.withdraw.add(withdraw)

    const snapshotBudget = Effect.suspend(() =>
      run.accepting ? ownerSnapshotBudget : Effect.succeed(0),
    )
    const monitor = (effect: Effect.Effect<void, DriverError>) =>
      effect.pipe(
        Effect.catch((error) =>
          Effect.sync(() =>
            requestStop(
              run,
              error._tag === "WorkflowOwnershipLost"
                ? { kind: "revoked" }
                : { kind: "problem", error },
            ),
          ),
        ),
        Effect.updateContext<never, never>((context) =>
          keepParentSpan(context, ConsumedCapacity.detachContext(context)),
        ),
        Effect.provideService(SnapshotBudget, snapshotBudget),
      )

    const watchdog = Effect.gen(function* () {
      while (run.accepting) {
        const sample = yield* sampleTime
        const leaseLeft = leaseRemaining(owner, sample, settings.skewMs)
        const budget = (yield* available) - settings.handoffReserveMs
        if (leaseLeft <= 0) {
          // A wall-clock jump may invalidate request timestamps even if the
          // last lease still appears usable on that clock.
          owner.open = false
          requestStop(run, { kind: "revoked" })
          return
        }
        if (budget <= 0) {
          const bodyMs = elapsedMs(claim.committed, sample.mono)
          requestStop(run, { kind: "handoff", reason: "deadline", bodyMs })
          return
        }
        yield* Effect.sleep(Math.max(1, Math.min(leaseLeft, budget, settings.watchMs, 250)))
      }
    })
    const heartbeat = monitor(
      Effect.gen(function* () {
        while (true) {
          yield* Effect.sleep(settings.renewMs)
          if (!run.accepting) return
          recovery = yield* execution.renew(owner, recovery)
        }
      }),
    )
    const watch = monitor(
      Effect.gen(function* () {
        while (run.accepting) {
          yield* Effect.raceFirst(Effect.sleep(settings.watchMs), run.deferredChanged.await)
          run.deferredChanged.closeUnsafe()
          if (!run.accepting) return
          yield* execution.confirmOwner(owner, "Watch")
          yield* monitorMisses(signals, run)
        }
      }),
    )

    const boundary = (exit: Exit.Exit<unknown, unknown>) =>
      Effect.gen(function* () {
        if (instance.abandoned) {
          yield* abandon(instance)
          return
        }
        if (!run.accepting) return
        const suspending =
          instance.suspended ||
          (Exit.isFailure(exit) &&
            Context.get(registration.workflow.annotations, Workflow.SuspendOnFailure))
        const checked = yield* Effect.result(execution.enterCleanup(owner, suspending))
        if (checked._tag === "Failure") {
          requestStop(run, { kind: "problem", error: checked.failure })
          return yield* Effect.interrupt
        }
        if (!run.accepting || instance.abandoned) return
        if (checked.success) {
          run.closing = true
          instance.suspended = false
          instance.interrupted = true
          return yield* Effect.withFiber((fiber) => Effect.interruptible(Fiber.interrupt(fiber)))
        }
        if (suspending) return
        if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) {
          markAbandoned(run)
          yield* abandon(instance)
          return
        }
        run.closing = true
      })

    const load = Effect.gen(function* () {
      const [invocation] = yield* storage.snapshot("Replay", id, e.Invocation.get(key))
      if (!invocation || invocation.handlerRevision !== revision)
        return yield* badWire("Replay", "Invocation")
      yield* requireWire(invocation.wire, "Invocation")
      const payload = yield* registration.payload.decode(invocation.payload)
      if (typeof payload !== "object" || payload === null)
        return yield* badWire("Replay", "Invocation")
      return payload
    })
    const replay = Effect.gen(function* () {
      const loaded = yield* Effect.exit(load)
      if (Exit.isFailure(loaded)) {
        if (Cause.hasInterruptsOnly(loaded.cause)) {
          return yield* Effect.failCause(
            Cause.fromReasons(loaded.cause.reasons.filter(Cause.isInterruptReason)),
          )
        }
        const error = Option.getOrElse(Cause.findErrorOption(loaded.cause), () =>
          badWire("Replay", "Invocation", { _tag: "WireFailure" }),
        )
        return { kind: "problem", error } as const
      }
      const payload = loaded.value
      const body = Effect.withFiber((fiber) => {
        run.bodyFiber = fiber.id
        return run.deferredState.trackRun(
          instance,
          Effect.suspend(() => registration.run(payload, key.executionId)).pipe(
            Effect.onExit(boundary),
          ),
        )
      })
      // intoResult runs the body in a child and closes the workflow scope in
      // this fiber. Only work started by that closure inherits its authority.
      const result = yield* Workflow.intoResult(
        body.pipe(
          Effect.updateContext<WorkflowEngine.WorkflowEngine, WorkflowEngine.WorkflowEngine>(
            (context) => Context.omit(ClosingScope)(context),
          ),
        ),
      ).pipe(Effect.provideService(ClosingScope, true))
      return { kind: "result", result } as const
    }).pipe(
      Effect.provideService(Activation, run),
      Effect.provide(storage.tableContext),
      Effect.provideService(SnapshotBudget, snapshotBudget),
      Effect.provideService(WorkflowEngine.WorkflowInstance, instance),
      Effect.provideService(DurableClock.InMemoryThreshold, Duration.zero),
      // Supplied by the assembly function below. This value is also captured
      // in the registered handler's context.
      Effect.provideService(WorkflowEngine.WorkflowEngine, engine!),
      Effect.updateContext<never, never>((context) => workerRuntimeContext(context)),
    )

    const supervise = Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const body = yield* Effect.forkDetach(Effect.interruptible(operation("Replay", id, replay)))
        const renewing = yield* Effect.forkDetach(Effect.interruptible(heartbeat))
        const watching = yield* Effect.forkDetach(Effect.interruptible(watch))
        const deadline = yield* Effect.forkDetach(Effect.interruptible(watchdog))
        const workers = [renewing, watching, deadline]
        let retiring = false
        const abandoned = (closing: Fiber.Fiber<unknown, unknown>) =>
          Effect.suspend(() => {
            if (closing.pollUnsafe() !== undefined) return Effect.void
            holdUntilExit(closing)
            return signalMetrics("Activate", "abandoned")
          })
        // Everything from `retiring = true` to the bounded join runs
        // uninterruptibly, so an interrupt lands only in that join, whose
        // interrupt holds the closing fiber, as does a failing time sample. Landing earlier, it would leave
        // cleanup's call to return at once with nothing held while the body
        // still runs. The join is as interruptible as the caller: cleanup's is
        // not, and its timeout holds the closing fiber instead.
        const stopBody = Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            if (retiring) return
            retiring = true
            markAbandoned(run)
            const producers = retireFlights(run)
            body.interruptUnsafe()
            const fibers: readonly Fiber.Fiber<unknown, unknown>[] = [body, ...producers]
            const closing = yield* Effect.forkDetach(
              Effect.interruptible(
                Effect.forEach(fibers, (fiber) => Fiber.await(fiber), {
                  concurrency: "unbounded",
                  discard: true,
                }).pipe(Effect.andThen(abandon(instance))),
              ),
            )
            // A budget callback that throws here would end the retirement with
            // the body still running and cleanup's call returning at once.
            const left = yield* available.pipe(
              Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : abandoned(closing))),
            )
            const joined = yield* restore(
              Effect.interruptible(Fiber.await(closing)).pipe(
                Effect.timeoutOption(
                  Math.max(1, Math.min(left / 2, settings.handoffReserveMs / 2)),
                ),
              ),
            ).pipe(Effect.onInterrupt(() => abandoned(closing)))
            if (Option.isNone(joined)) yield* abandoned(closing)
          }),
        )
        const cleanup = Effect.gen(function* () {
          run.accepting = false
          for (const worker of workers) worker.interruptUnsafe()
          if (!body.pollUnsafe() || instance.suspended || run.flights.size > 0) yield* stopBody
          else run.interests.clear()
        })
        return yield* restore(
          Effect.gen(function* () {
            const event = yield* Effect.raceFirst(
              Fiber.await(body).pipe(Effect.map((exit) => ({ kind: "body" as const, exit }))),
              Deferred.await(run.stop),
            )
            run.accepting = false
            for (const worker of workers) worker.interruptUnsafe()
            if (event.kind !== "body" || Deferred.isDoneUnsafe(run.stop)) yield* stopBody
            // A renewal that was already sent may win. Do not start another owner
            // transition until its fiber has returned or the budget is exhausted.
            const joined = yield* Fiber.await(renewing).pipe(
              Effect.timeoutOption(Math.max(1, (yield* available) / 4)),
            )
            if (Option.isNone(joined))
              return yield* new WorkflowDeadline({
                operation: "Renew",
                target: yield* digestTarget(id),
                handoffKnown: false,
              })
            const [actual] = yield* storage.snapshot(
              "Handoff",
              id,
              e.DueWork.get({ workId: recovery.workId }),
            )
            if (actual?.kind === "run" && actual.generation !== recovery.generation) {
              const h = yield* execution.confirmOwner(owner, "Handoff")
              if (h.leaseUntil! + settings.skewMs === actual.due) recovery = actual
            }
            if (event.kind !== "body") {
              yield* stopBody
              return yield* stop(event)
            }
            const exit = event.exit
            if (Deferred.isDoneUnsafe(run.stop)) {
              yield* stopBody
              return yield* stop(yield* Deferred.await(run.stop))
            }
            return yield* Effect.gen(function* () {
              if (Exit.isFailure(exit)) {
                if (Cause.hasInterruptsOnly(exit.cause)) {
                  yield* execution.pause(owner, recovery, { kind: "yield", ending: "interrupt" })
                  return "yielded" as const
                }
                const data = yield* encodeExit(Exit.failCause(exit.cause), "RunResult", {
                  die: defectCodec,
                  fail: registration.error,
                })
                yield* execution.finish(key, recovery, "fault", data, {
                  owner,
                  interrupted: instance.interrupted,
                })
              } else {
                if (exit.value.kind === "problem") {
                  yield* stopBody
                  return yield* stop(exit.value)
                }
                const { result } = exit.value
                const data = yield* registration.result
                  .encode(result)
                  .pipe(Effect.flatMap((value) => jsonValue(value, "RunResult")))
                if (result._tag === "Suspended") {
                  yield* execution.pause(owner, recovery, {
                    kind: "suspend",
                    failed: result.failed === true,
                    data,
                  })
                } else {
                  yield* execution.finish(key, recovery, "complete", data, {
                    owner,
                    interrupted: instance.interrupted,
                  })
                }
              }
              yield* results.published(key)
              return "advanced" as const
            }).pipe(
              Effect.catchTag("WorkflowPayloadTooLarge", (error) => stop({ kind: "block", error })),
            )
          }),
        ).pipe(Effect.ensuring(cleanup))
      }),
    )

    function stop(event: Stop): Effect.Effect<Disposition, DriverError> {
      switch (event.kind) {
        case "revoked":
          return Effect.succeed("stale")
        case "handoff":
          return execution
            .pause(owner, recovery, {
              kind: "yield",
              // A starved deadline handoff says nothing about the body (#302 §9).
              ending:
                event.reason === "deadline" && event.bodyMs >= settings.minBodyMs
                  ? "timedYield"
                  : "interrupt",
            })
            .pipe(
              Effect.andThen(() =>
                event.reason === "deadline" && run.activityProgress === "replayed"
                  ? signalMetrics("Activate", "replay-only-handoff")
                  : Effect.void,
              ),
              Effect.as("yielded"),
            )
        case "problem":
          return event.error._tag === "WorkflowOwnershipLost"
            ? Effect.succeed("stale")
            : Effect.fail(event.error)
        case "block": {
          const error = event.error
          const diagnostic = {
            code: error.code,
            operation: error.operation,
            entity: error.entity,
            field: error.field,
          }
          const suspension = new Workflow.Suspended({ failed: true, cause: Cause.die(diagnostic) })
          return registration!.result.encode(suspension).pipe(
            Effect.flatMap((value) => jsonValue(value, "RunResult")),
            Effect.flatMap((data) => execution.pause(owner, recovery, { kind: "block", data })),
            Effect.tap(() => signalMetrics("Block", "oversize")),
            Effect.andThen(Effect.fail(error)),
          )
        }
      }
    }

    return yield* supervise.pipe(
      Effect.provideService(SnapshotBudget, ownerSnapshotBudget),
      Effect.catchTag("WorkflowOwnershipLost", () => Effect.succeed("stale" as const)),
      Effect.ensuring(
        Effect.sync(() => {
          owner.open = false
          registration.withdraw.delete(withdraw)
          if (local.get(id) === run) local.delete(id)
        }),
      ),
      Effect.ensuring(
        Clock.monotonicTimeNanos.pipe(
          Effect.flatMap((now) => observeMillis("Activation", elapsedMs(began, now))),
        ),
      ),
    )
  })

  let engine: WorkflowEngine.WorkflowEngine["Service"] | undefined
  return {
    activate,
    checkHealth,
    holdUntilExit,
    revoked,
    deferredChanged,
    attach: (service: WorkflowEngine.WorkflowEngine["Service"]) => {
      engine = service
    },
  }
}

export type Supervisor = ReturnType<typeof supervisor>
