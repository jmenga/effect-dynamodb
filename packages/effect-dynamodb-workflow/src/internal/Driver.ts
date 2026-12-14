import {
  Cause,
  Clock,
  type Context,
  Duration,
  Effect,
  Exit,
  Fiber,
  Option,
  Schedule,
  Schema,
} from "effect"
import { Entity } from "effect-dynamodb"
import {
  type DriverError,
  WorkflowConfigError,
  WorkflowDeadline,
  WorkflowInputError,
  WorkflowRevisionError,
  WorkflowStorageError,
} from "../Errors.js"
import type {
  Disposition,
  DriveOptions,
  DriverService,
  Hint,
  SweepOptions,
  SweepStats,
} from "../WorkflowDriver.js"
import type { CursorRow } from "./Definitions.js"
import { type Delivery, invalidCursor } from "./Delivery.js"
import { bindDriver, type Consume, type StreamRecord } from "./DriverBridge.js"
import type { Execution } from "./Execution.js"
import { cleanWorkerContext, keepParentSpan } from "./Live.js"
import {
  component,
  indexName,
  keyOf,
  maintenance,
  maintenanceLane,
  parseHint,
  queueLane,
  runLane,
  sliceHash,
  sliceOf,
  validateKey,
  workId,
} from "./Protocol.js"
import { FiniteTake, type Queues, stopTake } from "./QueueStore.js"
import type { Results } from "./Results.js"
import type { Signals } from "./Signals.js"
import {
  conflicts,
  digestTarget,
  observeMillis,
  operation,
  type Storage,
  type StoreTable,
  signalMetrics,
  storageCause,
  target,
  wallMillis,
} from "./Storage.js"
import { elapsedMs, type Supervisor } from "./Supervisor.js"
import { badWire } from "./Wire.js"

type Slot = {
  readonly lane: string
  readonly slice: number
}

type Counters = { -readonly [K in keyof SweepStats]: SweepStats[K] }

const bounded = (value: number | undefined, defaultValue: number, max: number, setting: string) =>
  value === undefined
    ? Effect.succeed(defaultValue)
    : Number.isSafeInteger(value) && value >= 1
      ? Effect.succeed(Math.min(value, max))
      : Effect.fail(new WorkflowConfigError({ operation: "Sweep", setting }))

/** What is left of the caller's budget and the driver's own cap, the cap movable later. */
export type TimeBudget = (() => number) & {
  /** Restarts the driver's own cap at monotonic time `at`; the caller's budget still binds. */
  readonly restartAt: (at: bigint) => void
}

function timeBudget(options: DriveOptions, fallback: number, countdown: boolean) {
  return Clock.clockWith((clock) =>
    Effect.sync((): TimeBudget => {
      const began = clock.monotonicTimeNanosUnsafe()
      let start = began
      // With a hook, the cap restarts and the drive's deadline samples the caller's budget again,
      // so a budget that doesn't count down would be renewed. It's read as a countdown from its
      // first sample instead, which a live countdown never exceeds (#302 §9).
      const first = countdown ? (options.remainingMillis?.() ?? Infinity) : Infinity
      const remaining = () => {
        const caller = options.remainingMillis?.() ?? Infinity
        if (Number.isNaN(caller) || Number.isNaN(first)) return 0
        const now = clock.monotonicTimeNanosUnsafe()
        return Math.min(fallback - elapsedMs(start, now), caller, first - elapsedMs(began, now))
      }
      return Object.assign(remaining, {
        restartAt: (at: bigint) => {
          if (at > start) start = at
        },
      })
    }),
  )
}

const deadlineFor = Effect.fnUntraced(function* (operation: string, target: string) {
  return yield* new WorkflowDeadline({
    operation,
    target: yield* digestTarget(target),
    handoffKnown: false,
  })
})

const logSweepFailure = (message: string, digest: string, error: DriverError) =>
  Effect.logWarning(message).pipe(
    Effect.annotateLogs({ "workflow.target": digest, "workflow.error": error._tag }),
  )

function within<A>(
  name: string,
  target: string,
  remaining: number,
  effect: Effect.Effect<A, DriverError>,
) {
  const deadline = deadlineFor(name, target)
  if (remaining <= 0) return deadline
  return effect.pipe(
    Effect.timeoutOption(remaining),
    Effect.flatMap((answer) => (Option.isSome(answer) ? Effect.succeed(answer.value) : deadline)),
  )
}

/** As `within`, for a budget that can move later while the effect runs. */
function withinMoving<A>(
  name: string,
  target: string,
  remaining: () => number,
  effect: Effect.Effect<A, DriverError>,
) {
  const deadline = deadlineFor(name, target)
  const expiry: Effect.Effect<never, DriverError> = Effect.suspend(() => {
    const left = remaining()
    return left <= 0 ? deadline : Effect.sleep(left).pipe(Effect.andThen(expiry))
  })
  if (remaining() <= 0) return deadline
  return Effect.raceFirst(effect, expiry)
}

const driverContext = (context: Context.Context<never>) =>
  keepParentSpan(context, cleanWorkerContext(context))

export const driver = Effect.fnUntraced(function* (
  storage: Storage,
  execution: Execution,
  signals: Signals,
  delivery: Delivery,
  supervisor: Supervisor,
  results: Results,
  layout: { readonly shards: number; readonly slices: number },
  queue: Queues,
  table: StoreTable,
) {
  const { entities: e, settings, snapshot, commit } = storage
  const readTicket = (id: string) =>
    snapshot("Drive", id, e.DueWork.get({ workId: id })).pipe(
      Effect.map(([ticket]) => ticket),
      Effect.mapError((error) => {
        const cause = storageCause(error)
        return cause &&
          typeof cause === "object" &&
          "_tag" in cause &&
          cause._tag === "ValidationError"
          ? badWire("DecodeTicket", "DueWork")
          : error
      }),
    )
  const consumers = new Map<string, Consume>()
  const finiteWorkers = new Set<Fiber.Fiber<unknown, unknown>>()
  const register = Effect.fnUntraced(function* (queueName: string, consume: Consume) {
    yield* component(queueName, 128, "queueName")
    if (consumers.has(queueName)) {
      return yield* new WorkflowRevisionError({
        operation: "QueueConsumer",
        target: yield* digestTarget(queueLane(queueName)),
      })
    }
    consumers.set(queueName, consume)
    return () => {
      consumers.delete(queueName)
    }
  })

  const routing = Effect.fnUntraced(function* () {
    const lanes = [
      ...new Set([
        ...[...settings.routes].flatMap(([name, route]) =>
          route.supported.map((revision) => runLane(name, revision)),
        ),
        ...maintenance.map(maintenanceLane),
        ...[...consumers.keys()].map(queueLane),
      ]),
    ].sort()
    const digest = yield* Effect.tryPromise({
      try: () =>
        globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(lanes))),
      catch: () => new WorkflowConfigError({ operation: "Driver", setting: "SHA-256" }),
    })
    const group = Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("")
    const ring: readonly Slot[] = lanes.flatMap((lane) =>
      Array.from({ length: layout.slices }, (_, slice) => ({ lane, slice })),
    )
    return { group, ring }
  })

  const consumeOne = (
    consume: Consume,
    target: string,
    remainingMillis: () => number,
  ): Effect.Effect<Disposition, DriverError> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        yield* supervisor.checkHealth()
        const deadline = deadlineFor("QueueConsume", target)
        const total = Math.min(settings.activationSliceMs, remainingMillis())
        const active = total - settings.handoffReserveMs
        if (active <= 0) return yield* deadline
        const began = yield* Clock.monotonicTimeNanos
        const requireBudget = Effect.gen(function* () {
          const elapsed = elapsedMs(began, yield* Clock.monotonicTimeNanos)
          if (budget.expired || elapsed >= active || remainingMillis() <= settings.handoffReserveMs)
            return yield* deadline
        })
        const budget: FiniteTake["Service"] = { expired: false, claimed: false, requireBudget }
        const worker = yield* Effect.forkDetach(
          Effect.interruptible(consume.pipe(Effect.provideService(FiniteTake, budget))),
        )
        finiteWorkers.add(worker)
        worker.addObserver(() => finiteWorkers.delete(worker))

        const interruptWorker = Effect.sync(() => {
          stopTake(budget)
          worker.interruptUnsafe()
        })
        const awaitRetirement = Effect.gen(function* () {
          const joined = yield* Effect.interruptible(Fiber.await(worker)).pipe(
            Effect.timeoutOption(
              Math.max(1, Math.min(settings.handoffReserveMs, remainingMillis())),
            ),
          )
          if (finiteWorkers.has(worker)) {
            if (budget.active) budget.active.claim.gate.open = false
            supervisor.holdUntilExit(worker)
            yield* signalMetrics("QueueConsume", "abandoned")
          }
          return joined
        })
        // A cancelled drive stops waiting at once, but its consumer may run on
        // through the reserve: it counts against health from now until it
        // exits, so no other drive admits a handler beside it meanwhile. Its
        // claim gate stays open for that reserve to let it finish normally.
        const outcome = yield* restore(Fiber.await(worker).pipe(Effect.timeoutOption(active))).pipe(
          Effect.onInterrupt(() =>
            // Held before the interrupt: interrupting can run the handler's
            // finalizer at once, and that may wake a sibling drive's admission.
            Effect.sync(() => supervisor.holdUntilExit(worker)).pipe(
              Effect.andThen(interruptWorker),
              Effect.andThen(Effect.forkDetach(awaitRetirement)),
              Effect.asVoid,
            ),
          ),
        )
        const joined = Option.isSome(outcome)
          ? outcome
          : yield* interruptWorker.pipe(Effect.andThen(awaitRetirement))
        if (Option.isNone(joined)) return yield* deadline
        const exit = joined.value
        if (Exit.isSuccess(exit)) return exit.value ? "advanced" : "queue-notified"
        if (!Cause.hasInterruptsOnly(exit.cause)) return yield* Effect.failCause(exit.cause)
        if (!budget.claimed) return yield* deadline
        return "yielded"
      }),
    )

  const driveHint = (
    hint: Hint,
    options: DriveOptions = {},
    batch = false,
  ): Effect.Effect<Disposition, DriverError> =>
    Effect.gen(function* () {
      yield* parseHint(hint)
      yield* supervisor.checkHealth()
      const remainingMillis = yield* timeBudget(
        options,
        Math.max(30000, settings.activationSliceMs),
        settings.activation !== undefined,
      )
      const outOfTime = () =>
        batch ? deadlineFor("Drive", hint.workId) : Effect.succeed("yielded" as const)
      if (remainingMillis() <= settings.handoffReserveMs) return yield* outOfTime()
      const ticket = yield* within(
        "Drive",
        hint.workId,
        Math.min(30000, remainingMillis()),
        operation("Drive", hint.workId, readTicket(hint.workId)),
      )
      if (!ticket || ticket.generation !== hint.generation) return "stale"
      if (
        ticket.kind === "queue" ||
        ticket.kind === "queueCompleted" ||
        ticket.kind === "queueFailed"
      ) {
        const key = yield* queue.validateTicket(ticket)
        if (ticket.kind !== "queue") return "stale"
        const [row, current] = yield* within(
          "Drive",
          ticket.workId,
          Math.min(30000, remainingMillis()),
          queue.read("Drive", key),
        )
        if (!row || !current || current.generation !== ticket.generation) return "stale"
        yield* queue.checkTicket(row, current)
        const now = yield* wallMillis
        if (!queue.eligible(row, current, now)) return "early"
        if (remainingMillis() <= settings.handoffReserveMs) return yield* outOfTime()
        yield* observeMillis("DueAge", now - ticket.due, ticket.kind)
        yield* queue.wake(key.queueName)
        const consumer = consumers.get(key.queueName)
        return consumer
          ? yield* consumeOne(consumer, ticket.workId, remainingMillis)
          : "queue-notified"
      }
      const key = keyOf(...ticket.target)
      yield* validateKey(key).pipe(Effect.mapError(() => badWire("DecodeTicket", "DueWork")))
      if ((ticket.kind === "clock") !== (ticket.clockName !== undefined))
        return yield* badWire("Drive", "DueWork")
      if (ticket.clockName !== undefined) yield* component(ticket.clockName, 256, "clockName")
      if (
        ticket.workId !== workId(ticket.kind, key, ticket.clockName) ||
        ticket.slice !== sliceOf(ticket.workId, layout.slices) ||
        (ticket.kind !== "run" && ticket.lane !== maintenanceLane(ticket.kind))
      ) {
        return yield* badWire("Drive", "DueWork")
      }
      const now = yield* wallMillis
      if (ticket.due > now) return "early"
      if (remainingMillis() <= settings.handoffReserveMs) return yield* outOfTime()
      yield* observeMillis("DueAge", now - ticket.due, ticket.kind)
      if (ticket.kind === "run")
        // With a hook, the body's slice starts at the claim's commit, and so does the drive's
        // own cap: activate restarts it there (design #302 §9, D22).
        return yield* settings.activation
          ? withinMoving(
              "Activate",
              target(key),
              remainingMillis,
              supervisor.activate(key, ticket, {
                remainingMillis,
                restartAt: remainingMillis.restartAt,
              }),
            )
          : within(
              "Activate",
              target(key),
              remainingMillis(),
              supervisor.activate(key, ticket, { remainingMillis }),
            )
      const advance = Effect.gen(function* () {
        switch (ticket.kind) {
          case "clock": {
            const fired = yield* signals.fire(key, ticket)
            if (fired) yield* supervisor.deferredChanged(key)
            return fired
          }
          case "in":
          case "out":
            return yield* delivery.deliver(key, ticket)
          case "settle": {
            const settled = yield* execution.settle(key, ticket)
            if (settled) yield* results.published(key)
            return settled
          }
          case "forget": {
            const outcome = yield* delivery.forget(key, ticket)
            return outcome === "marked" || outcome === "deferred"
          }
          case "collect":
            return yield* delivery.collect(key, ticket)
          default:
            return false
        }
      })
      const outcome = yield* within(
        "Drive",
        target(key),
        Math.min(30000, remainingMillis()),
        advance,
      )
      return outcome ? "advanced" : "stale"
    }).pipe(Effect.updateContext<never, never>(driverContext))

  const streamHint = Effect.fnUntraced(function* (record: StreamRecord) {
    if (record?.eventName === "REMOVE") return Option.none<Hint>()
    if (record?.eventName !== "INSERT" && record?.eventName !== "MODIFY")
      return yield* new WorkflowInputError({ operation: "Streams", field: "eventName" })
    if (record.dynamodb?.StreamViewType !== "NEW_AND_OLD_IMAGES")
      return yield* new WorkflowInputError({ operation: "Streams", field: "StreamViewType" })
    const change = yield* Entity.decodeStreamRecord(table.entities.DueWork, record).pipe(
      Effect.mapError((error) => badWire("Streams", "DueWork", error)),
    )
    const item = Option.flatMap(change, (decoded) => decoded.newItem)
    if (Option.isNone(item)) return Option.none<Hint>()
    const ticket = item.value
    if (
      ticket.kind === "queueCompleted" ||
      ticket.kind === "queueFailed" ||
      ticket.due > (yield* wallMillis)
    )
      return Option.none<Hint>()
    const hint = yield* parseHint({ v: 1, workId: ticket.workId, generation: ticket.generation })
    return Option.some(hint)
  })

  const reserve = (group: string, ring: readonly Slot[], width: number) =>
    operation(
      "SweepTurn",
      group,
      conflicts(
        "SweepTurn",
        group,
        Effect.gen(function* () {
          const [previous] = yield* snapshot("SweepTurn", group, e.SweepTurn.get({ group }))
          const offset = Math.max(
            previous
              ? ring.findIndex(
                  (slot) => slot.lane === previous.nextLane && slot.slice === previous.nextSlice,
                )
              : 0,
            0,
          )
          const next = ring[(offset + width) % ring.length]!
          const value = { group, nextLane: next.lane, nextSlice: next.slice }
          const write = previous
            ? e.SweepTurn.put(value).condition({ revision: previous.revision })
            : e.SweepTurn.create(value)
          // An uncertain reply can skip this wave. Only visit a group after
          // confirming its reservation. Skipped slots recur on wrap.
          if (!(yield* commit("SweepTurn", group, [write]))) return undefined
          return Array.from({ length: width }, (_, i) => ring[(offset + i) % ring.length]!)
        }),
      ),
    )

  const readCursor = (slot: Slot) =>
    snapshot("SweepCursor", slot.lane, e.SweepCursor.get(slot)).pipe(
      Effect.map(([cursor]) => cursor),
    )

  const putCursor = (
    slot: Slot,
    seen: CursorRow | undefined,
    next: Omit<CursorRow, "revision">,
  ): Effect.Effect<CursorRow | undefined, import("../Errors.js").DriverError> =>
    operation(
      "SweepCursor",
      slot.lane,
      commit(
        "SweepCursor",
        slot.lane,
        [
          seen
            ? e.SweepCursor.put(next).condition({ revision: seen.revision })
            : e.SweepCursor.create(next),
        ],
        {
          reconciled: readCursor(slot).pipe(
            Effect.map(
              (current) =>
                current !== undefined &&
                current.revision === (seen?.revision ?? 0) + 1 &&
                current.fingerprint === next.fingerprint &&
                current.cutoff === next.cutoff &&
                current.position === next.position &&
                current.offset === next.offset &&
                current.pageEnd === next.pageEnd &&
                current.end === next.end &&
                JSON.stringify(current.buffer) === JSON.stringify(next.buffer),
            ),
          ),
        },
      ),
    ).pipe(
      Effect.map((saved) => (saved ? { ...next, revision: (seen?.revision ?? 0) + 1 } : undefined)),
    )

  const page = Effect.fnUntraced(function* (
    slot: Slot,
    size: number,
    stats: Counters,
    remainingMillis: () => number,
  ) {
    const fingerprint = JSON.stringify([
      1,
      layout.shards,
      layout.slices,
      sliceHash,
      indexName,
      slot.lane,
      slot.slice,
      "due<=",
      "ascending",
    ])
    const base = { ...slot, fingerprint }
    const seen = yield* readCursor(slot)
    let progress = seen?.fingerprint === fingerprint && seen.cutoff !== undefined ? seen : undefined
    const cutoff = progress?.cutoff ?? (yield* wallMillis)
    const position = progress?.position
    let buffer = progress?.buffer
    let pageEnd = progress?.pageEnd
    let offset = 0
    if (buffer) {
      const savedOffset = progress?.offset
      if (
        savedOffset === undefined ||
        savedOffset > buffer.length ||
        progress?.end !== (pageEnd === undefined)
      ) {
        yield* signalMetrics("SweepCursor", "reset")
        yield* putCursor(slot, seen, base)
        return
      }
      offset = savedOffset
    } else {
      const layoutChanged = seen !== undefined && seen.fingerprint !== fingerprint
      if (layoutChanged) yield* signalMetrics("SweepCursor", "reset")
      let query = e.DueWork.byDue(slot)
        .where((t, op) => op.lte(t.due, cutoff))
        .select(["pk", "sk", "workId", "generation", "due"])
        .limit(size)
        .concurrency(2)
      if (position) query = query.startFrom(position)
      const read = yield* within(
        "SweepPage",
        slot.lane,
        Math.min(30000, remainingMillis()),
        operation("SweepPage", slot.lane, storage.read("SweepPage", slot.lane, query.fetch())),
      ).pipe(
        Effect.map(Option.some),
        Effect.catch((error) =>
          invalidCursor(error) ? Effect.succeed(Option.none()) : Effect.fail(error),
        ),
      )
      pageEnd = Option.isSome(read) ? Option.getOrUndefined(read.value.cursor) : undefined
      if (Option.isNone(read) || (pageEnd !== undefined && pageEnd === position)) {
        yield* signalMetrics("SweepCursor", "reset")
        if (seen) yield* putCursor(slot, seen, base)
        return
      }
      if (read.value.items.length === 0) {
        if (pageEnd !== undefined)
          yield* putCursor(slot, seen, { ...base, cutoff, position: pageEnd })
        else if (progress || layoutChanged) yield* putCursor(slot, seen, base)
        return
      }
      const now = yield* wallMillis
      buffer = yield* Effect.forEach(read.value.items, (row) =>
        Effect.gen(function* () {
          const candidate = yield* parseHint({
            v: 1,
            workId: row.workId,
            generation: row.generation,
          }).pipe(Effect.result)
          const due = yield* Schema.decodeUnknownEffect(Schema.Int)(row.due).pipe(Effect.result)
          if (
            candidate._tag === "Success" &&
            due._tag === "Success" &&
            due.success >= 0 &&
            due.success <= cutoff
          ) {
            stats.oldestDueMs = Math.max(stats.oldestDueMs, now - due.success)
            return candidate.success
          }
          return { poison: yield* digestTarget(JSON.stringify([row.pk, row.sk]), "sweep-poison") }
        }),
      )
      // A single final candidate can be rediscovered from the same position.
      // Buffer longer pages and pages that must advance a continuation.
      if (pageEnd !== undefined || buffer.length > 1) {
        progress = yield* putCursor(slot, seen, {
          ...base,
          cutoff,
          position,
          buffer,
          offset,
          pageEnd,
          end: pageEnd === undefined,
        })
        if (!progress) return
      }
    }
    const reportPoison = (digest: string) =>
      signalMetrics("SweepTarget", "poison").pipe(
        Effect.andThen(
          Effect.logWarning("Malformed workflow due ticket").pipe(
            Effect.annotateLogs({ "workflow.target": digest }),
          ),
        ),
      )
    const stopAt = Math.min(offset + size, buffer.length)
    while (offset < stopAt) {
      if (remainingMillis() <= settings.handoffReserveMs) return
      stats.examined++
      const candidate = buffer[offset]!
      if ("poison" in candidate) {
        stats.errors++
        yield* reportPoison(candidate.poison)
      } else {
        const disposition = yield* driveHint(candidate, { remainingMillis }).pipe(
          Effect.catch((error) => {
            stats.errors++
            const report =
              error._tag === "WorkflowWireError" && error.entity === "DueWork"
                ? digestTarget(candidate.workId).pipe(
                    Effect.flatMap((digest) => reportPoison(digest)),
                  )
                : Effect.gen(function* () {
                    yield* signalMetrics("SweepTarget", error._tag)
                    yield* logSweepFailure(
                      "Workflow sweep target failed",
                      yield* digestTarget(candidate.workId),
                      error,
                    )
                  })
            return report.pipe(Effect.as("error" as const))
          }),
        )
        if (disposition !== "error") {
          const field = disposition === "queue-notified" ? "queueNotified" : disposition
          stats[field]++
          yield* signalMetrics("SweepTarget", disposition)
        }
      }
      // A known yielded claim has handed off durably. A candidate we could
      // not start will be found again on wrap.
      offset++
      if (offset < buffer.length && progress) {
        const { revision: _, ...cursor } = progress
        progress = yield* putCursor(slot, progress, { ...cursor, offset })
        if (!progress) return
      }
    }
    if (offset === buffer.length && progress)
      yield* putCursor(
        slot,
        progress,
        pageEnd === undefined ? base : { ...base, cutoff, position: pageEnd },
      )
  })

  const sweep: DriverService["sweep"] = (options: SweepOptions = {}) =>
    Effect.gen(function* () {
      yield* supervisor.checkHealth()
      const maxPages = yield* bounded(options.maxPages, 8, 64, "maxPages")
      const maxClaims = yield* bounded(options.maxClaims, 32, 128, "maxClaims")
      const pageSize = yield* bounded(options.pageSize, 8, 32, "pageSize")
      const concurrency = yield* bounded(options.concurrency, 2, 8, "concurrency")
      // A sweep's cap never restarts, so nothing renews its caller's budget (#302 §9).
      const remainingMillis = yield* timeBudget(
        options,
        Math.max(30000, settings.activationSliceMs),
        false,
      )
      const { group, ring } = yield* routing()
      const stats: Counters = {
        pages: 0,
        examined: 0,
        advanced: 0,
        stale: 0,
        early: 0,
        yielded: 0,
        queueNotified: 0,
        errors: 0,
        oldestDueMs: 0,
      }
      let reportedFailure: DriverError | undefined
      let completedVisits = 0
      while (
        stats.pages < maxPages &&
        stats.examined < maxClaims &&
        remainingMillis() > settings.handoffReserveMs
      ) {
        const width = Math.min(
          concurrency,
          maxPages - stats.pages,
          maxClaims - stats.examined,
          ring.length,
        )
        const size = Math.min(pageSize, Math.floor((maxClaims - stats.examined) / width))
        // Reserve only the slots this wave can attempt within its claim
        // budget. Whole-pass reservations could skip busy rings' tails.
        const slots = yield* within(
          "SweepTurn",
          group,
          Math.min(30000, remainingMillis()),
          reserve(group, ring, width),
        )
        stats.pages += slots.length
        const outcomes = yield* Effect.forEach(
          slots,
          (slot) =>
            page(slot, size, stats, remainingMillis).pipe(
              Effect.timeoutOption(Math.max(1, remainingMillis())),
              Effect.flatMap(
                Option.match({
                  onNone: () => deadlineFor("SweepPage", slot.lane),
                  onSome: () => Effect.succeed(undefined),
                }),
              ),
              Effect.catch((error) =>
                Effect.gen(function* () {
                  yield* logSweepFailure(
                    "Workflow sweep slot failed",
                    yield* digestTarget(JSON.stringify([slot.lane, slot.slice]), "sweep-slot"),
                    error,
                  )
                  return error
                }),
              ),
            ),
          { concurrency: width },
        )
        const failures = outcomes.filter((error) => error !== undefined)
        stats.errors += failures.length
        completedVisits += outcomes.length - failures.length
        reportedFailure ??= failures[0]
        yield* supervisor.checkHealth()
      }
      if (completedVisits === 0 && reportedFailure) return yield* reportedFailure
      return stats
    }).pipe(Effect.updateContext<never, never>(driverContext))

  const run: DriverService["run"] = (options = {}) =>
    Effect.gen(function* () {
      const interval = yield* bounded(
        options.intervalMs,
        1000,
        Number.MAX_SAFE_INTEGER,
        "intervalMs",
      )
      const maxIdleInterval = yield* bounded(
        options.maxIdleIntervalMs,
        Math.max(interval, 30_000),
        Number.MAX_SAFE_INTEGER,
        "maxIdleIntervalMs",
      )
      if (maxIdleInterval < interval)
        return yield* new WorkflowConfigError({ operation: "Sweep", setting: "maxIdleIntervalMs" })
      const retry = Schedule.exponential("1 second").pipe(
        Schedule.jittered,
        Schedule.modifyDelay(({ duration }) =>
          Effect.succeed(Duration.min(Duration.seconds(30), duration)),
        ),
      )
      let idleInterval = interval
      while (true) {
        const stats = yield* sweep(options).pipe(
          Effect.tapError((error) => signalMetrics("Run", error._tag)),
          Effect.retry({
            schedule: retry,
            while: (error) =>
              !(error instanceof WorkflowConfigError) &&
              !(error instanceof WorkflowDeadline && error.operation === "WorkerHealth") &&
              (!(error instanceof WorkflowStorageError) || error.retryable),
          }),
        )
        if (stats.errors > 0) yield* signalMetrics("Run", "partial-sweep")
        const idle = stats.pages > 0 && stats.examined === 0 && stats.errors === 0
        if (!idle) idleInterval = interval
        yield* Effect.sleep(idleInterval)
        if (idle) idleInterval = Math.min(idleInterval * 2, maxIdleInterval)
      }
    }).pipe(Effect.scoped, Effect.updateContext<never, never>(driverContext))

  return bindDriver(
    {
      drive: (hint, options) => driveHint(hint, options),
      redrive: queue.redrive,
      sweep,
      run,
      forget: (key) =>
        delivery
          .forget(key)
          .pipe(Effect.map((result) => (result === "deferred" ? "ineligible" : result))),
    },
    {
      reserveMs: settings.handoffReserveMs,
      checkHealth: supervisor.checkHealth,
      streamHint,
      driveBatch: (hint, options) => driveHint(hint, options, true),
      register,
    },
  )
})
