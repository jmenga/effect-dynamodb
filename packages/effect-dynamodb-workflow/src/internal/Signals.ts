import { Duration, Effect, Option, type Schema } from "effect"
import type { DurableClock } from "effect/workflow"
import { Expression, Transaction } from "effect-dynamodb"
import type { ExecutionKey } from "../Errors.js"
import type { ClockRow, Ticket } from "./Definitions.js"
import type { Execution } from "./Execution.js"
import { checkedInt, component, uuid, wire } from "./Protocol.js"
import {
  claimCheck,
  claimLost,
  claimUseMargin,
  currentClaim,
  currentClaimGuard,
} from "./QueueClaim.js"
import {
  activeHeader,
  conflicts,
  deadlineMillis,
  type Owner,
  operation,
  type Source,
  type Storage,
  sameKey,
  target,
  wallMillis,
} from "./Storage.js"
import { currentTrace } from "./Tracing.js"
import { badWire, clockExit, requireWire } from "./Wire.js"

export function signals(storage: Storage, execution: Execution) {
  const { entities: e, settings, snapshot, commit } = storage
  const complete = Effect.fnUntraced(function* (
    key: ExecutionKey,
    deferredName: string,
    encode: Effect.Effect<Schema.Json, import("../Errors.js").WorkflowWireError>,
    source?: Source,
    writerFiber?: number,
  ) {
    yield* component(deferredName, 256, "deferredName")
    const name = "CompleteDeferred"
    const dKey = { ...key, deferredName }
    const completionId = uuid()
    const claim = yield* currentClaim
    let exit: Schema.Json | undefined
    const read = snapshot(
      name,
      target(key),
      e.Execution.get(key),
      e.DeferredExit.get(dKey).offloaded("lazy"),
    )
    return yield* operation(
      name,
      target(key),
      conflicts(
        name,
        target(key),
        Effect.gen(function* () {
          if (source) yield* execution.confirmOwner(source, name)
          const [row, existing] = yield* read
          if (existing) yield* requireWire(existing.wire, "DeferredExit")
          if (
            existing ||
            row?.state === "terminal" ||
            row?.state === "forgotten" ||
            row?.state === "hardStop"
          ) {
            if (claim) {
              const margin = yield* claimUseMargin(claim, storage, name)
              if (!(yield* commit(name, target(key), [claimCheck(storage, claim, margin)])))
                return yield* claimLost(claim, name)
            }
            return false
          }
          const margin = yield* execution.admissionMargin(source, name)
          const bodyAdmission = execution.bodyAdmission(source)
          exit ??= yield* encode
          const now = margin === undefined ? yield* wallMillis : margin - settings.skewMs
          const own = source && sameKey(source.key, key) ? source : undefined
          const plan = row
            ? execution.wake(yield* activeHeader(row, name), now, "automatic", {
                ...(own && { owner: own, margin: margin!, bodyAdmission }),
                signalTrace: yield* currentTrace,
              })
            : { actions: [execution.missingHeader(key)] }
          const queueGuard = claim
            ? [claimCheck(storage, claim, yield* claimUseMargin(claim, storage, name))]
            : []
          const committed = yield* commit(
            name,
            target(key),
            [
              ...queueGuard,
              ...(!own ? execution.guard(source, margin, bodyAdmission) : []),
              e.DeferredExit.create({
                ...dKey,
                wire,
                exit,
                completionId,
                writerRun: source?.runId,
                writerFiber,
              }),
              ...plan.actions,
            ],
            {
              resultGuard: plan.resultGuard,
              payload: { entity: "DeferredExit", field: "exit", value: exit },
              // Only the body's own deferreds are its journal (#302 §5, D7).
              progress: own,
              reconciled: read.pipe(Effect.map(([, d]) => d?.completionId === completionId)),
            },
          )
          if (!committed) {
            if (claim) {
              const margin = yield* claimUseMargin(claim, storage, name)
              if (!(yield* commit(name, target(key), [claimCheck(storage, claim, margin)])))
                return yield* claimLost(claim, name)
            }
            return undefined
          }
          if (source) yield* execution.confirmOwner(source, name)
          if (plan.hint) yield* storage.notify(plan.hint)
          return true
        }),
      ),
    )
  })

  const fetchDeferred = (owner: Owner, deferredName: string) =>
    snapshot(
      "ReadDeferred",
      target(owner.key),
      e.DeferredExit.get({ ...owner.key, deferredName }),
    ).pipe(Effect.map(([row]) => Option.fromUndefinedOr(row)))

  const schedule = Effect.fnUntraced(function* (owner: Source, clock: DurableClock.DurableClock) {
    yield* component(clock.name, 256, "clockName")
    yield* component(clock.deferred.name, 256, "deferredName")
    const name = "ScheduleClock"
    const key = { ...owner.key, clockName: clock.name }
    const read = snapshot(
      name,
      target(owner.key),
      e.Execution.get(owner.key),
      e.ClockEntry.get(key),
    )
    const clockId = uuid()
    let planned: { readonly row: ClockRow; readonly ticket?: Ticket } | undefined
    yield* operation(
      name,
      target(owner.key),
      conflicts(
        name,
        target(owner.key),
        Effect.gen(function* () {
          yield* execution.confirmOwner(owner, name)
          const [, stored] = yield* read
          const claimGuard = yield* currentClaimGuard(storage, name)
          if (stored) {
            if (stored.deferredName !== clock.deferred.name)
              return yield* badWire(name, "ClockEntry")
            return true
          }
          const margin = (yield* execution.admissionMargin(owner, name))!
          if (!planned) {
            const deadline = Duration.isFinite(clock.duration)
              ? yield* checkedInt(
                  deadlineMillis(yield* wallMillis, clock.duration),
                  "clockDeadline",
                )
              : undefined
            const row = {
              ...key,
              state: "pending",
              deferredName: clock.deferred.name,
              clockId,
              deadline,
            } as const
            planned =
              deadline === undefined
                ? { row }
                : {
                    row,
                    ticket: storage.ticket(
                      "clock",
                      owner.key,
                      yield* checkedInt(deadline + settings.skewMs, "clockDue"),
                      { clockName: clock.name },
                    ),
                  }
          }
          const { row, ticket } = planned
          const committed = yield* commit(
            name,
            target(owner.key),
            [
              ...claimGuard,
              storage.scheck(owner, margin, execution.bodyAdmission(owner)),
              e.ClockEntry.create(row),
              ...(ticket ? [e.DueWork.create(ticket)] : []),
            ],
            {
              progress: owner,
              reconciled: read.pipe(Effect.map(([, actual]) => actual?.clockId === row.clockId)),
            },
          )
          if (!committed) {
            yield* currentClaimGuard(storage, name)
            return undefined
          }
          if (ticket && ticket.due <= (yield* wallMillis)) yield* storage.notify(ticket)
          return true
        }),
      ),
    )
  })

  const fire = (key: ExecutionKey, candidate: Ticket) => {
    const name = "FireClock"
    return operation(
      name,
      target(key),
      conflicts(
        name,
        target(key),
        Effect.gen(function* () {
          if (candidate.clockName === undefined) return yield* badWire(name, "DueWork")
          const cKey = { ...key, clockName: candidate.clockName }
          const tKey = { workId: candidate.workId }
          const [clock, initial] = yield* snapshot(
            name,
            target(key),
            e.ClockEntry.get(cKey),
            e.DueWork.get(tKey),
          )
          if (initial?.generation !== candidate.generation) return false
          if (!clock || clock.deadline === undefined || clock.state !== "pending")
            return yield* badWire(name, "ClockEntry")
          const dKey = { ...key, deferredName: clock.deferredName }
          const [row, liveClock, ticket, prior] = yield* snapshot(
            name,
            target(key),
            e.Execution.get(key),
            e.ClockEntry.get(cKey),
            e.DueWork.get(tKey),
            e.DeferredExit.get(dKey).offloaded("lazy"),
          )
          if (ticket?.generation !== candidate.generation) return false
          if (!row || liveClock?.clockId !== clock.clockId || liveClock.state !== "pending")
            return yield* badWire(name, "ClockEntry")
          const now = yield* wallMillis
          if (ticket.due > now || clock.deadline > now - settings.skewMs) return false
          const retired =
            row.state === "hardStop" || row.state === "terminal" || row.state === "forgotten"
          const plan =
            retired || prior
              ? { actions: [storage.hcheck(row)] }
              : execution.wake(yield* activeHeader(row, name), now, "automatic", {
                  signalTrace: yield* currentTrace,
                })
          const completionId = uuid()
          if (prior) yield* requireWire(prior.wire, "DeferredExit")
          const changed = yield* commit(
            name,
            target(key),
            [
              e.ClockEntry.put({ ...clock, state: retired ? "retired" : "fired" }).condition(
                (t, op) =>
                  op.and(
                    op.eq(t.clockId, clock.clockId),
                    op.eq(t.state, "pending"),
                    op.lte(t.deadline, now - settings.skewMs),
                  ),
              ),
              storage.tdelete(ticket, now),
              ...plan.actions,
              ...(retired
                ? []
                : prior
                  ? [
                      Transaction.check(
                        e.DeferredExit.get(dKey),
                        Expression.condition({ eq: { completionId: prior.completionId } }),
                      ),
                    ]
                  : [e.DeferredExit.create({ ...dKey, wire, completionId, exit: clockExit })]),
            ],
            {
              resultGuard: plan.resultGuard,
              reconciled: snapshot(
                name,
                target(key),
                e.ClockEntry.get(cKey),
                e.DueWork.get(tKey),
              ).pipe(
                Effect.map(
                  ([current, work]) =>
                    current?.clockId === clock.clockId &&
                    current.state !== "pending" &&
                    work?.generation !== ticket.generation,
                ),
              ),
            },
          )
          if (!changed) return undefined
          if (plan.hint) yield* storage.notify(plan.hint)
          return true
        }),
      ),
    )
  }

  return { complete, fetchDeferred, schedule, fire }
}

export type Signals = ReturnType<typeof signals>
