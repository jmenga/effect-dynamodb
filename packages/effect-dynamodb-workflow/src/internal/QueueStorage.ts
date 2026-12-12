import { Array, Duration, Effect, Fiber, Option, Semaphore } from "effect"
import type { PersistedQueue } from "effect/persistence"
import { Expression, Transaction } from "effect-dynamodb"
import type { DriverError, WorkflowDeadline } from "../Errors.js"
import type { Ticket } from "./Definitions.js"
import type { Execution } from "./Execution.js"
import { currentSource } from "./Live.js"
import {
  checkedInt,
  cleanupLane,
  itemId,
  type QueueKey,
  type QueueKind,
  queueKey,
  queueLane,
  sliceOf,
  uuid,
  validateQueueKey,
  wire,
} from "./Protocol.js"
import {
  type Claim,
  claimCheck,
  claimIdentity,
  claimLost,
  claimMargin,
  claimUseMargin,
  currentClaim,
} from "./QueueClaim.js"
import { jsonValue } from "./Registration.js"
import {
  conflicts,
  observeMillis,
  operation,
  type Storage,
  sampleTime,
  signalMetrics,
  type Write,
  wallMillis,
} from "./Storage.js"
import { badWire, requireWire } from "./Wire.js"

type QueueStore = PersistedQueue.PersistedQueueStore["Service"]
type Restore = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
type Item = Effect.Success<ReturnType<Storage["entities"]["QueueItem"]["get"]>>
type Order = {
  readonly queueName: string
  readonly seq: number
  readonly itemId: string
  readonly incarnation: string
}
type Final = { readonly state: "completed" | "failed"; readonly reason?: "decode" | "exhausted" }
type Release = {
  readonly state: "pending"
  readonly refund: boolean
  readonly delay: Duration.Duration
}
export type Claimed = { readonly claim: Claim; readonly attempts: number }
const stripRevision = ({ revision: _, ...row }: Item) => row
const orderOf = ({ queueName, seq, itemId, incarnation }: Order) => ({
  queueName,
  seq,
  itemId,
  incarnation,
})
const settled = (state: Item["state"]) => state === "completed" || state === "failed"
const available = (row: Item | undefined, claim: Claim, margin: number) =>
  row?.state === "processing" &&
  row.incarnation === claim.incarnation &&
  row.claimEpoch === claim.epoch &&
  row.owner === claim.owner &&
  row.leaseUntil !== undefined &&
  row.leaseUntil > margin

function visibility(sample: Effect.Success<typeof sampleTime>, delay: Duration.Duration) {
  const at = Duration.isPositive(delay)
    ? Number((sample.wallNanos + Duration.toNanosUnsafe(delay) + 999999n) / 1000000n)
    : sample.wall
  return checkedInt(at, "queueVisibility")
}

export function queueStorage(
  storage: Storage,
  execution: Execution,
  slices: number,
  wake: (name: string) => Effect.Effect<void>,
) {
  const { entities: e, snapshot, commit, settings } = storage
  const read = (name: string, key: QueueKey) => {
    const id = itemId(key)
    return snapshot(name, id, e.QueueItem.get(key), e.DueWork.get({ workId: id }))
  }

  const ticketFor = (key: QueueKey, kind: QueueKind, due: number): Ticket => ({
    workId: itemId(key),
    generation: uuid(),
    kind,
    target: [key.queueName, key.itemId],
    lane: kind === "queue" ? queueLane(key.queueName) : cleanupLane(kind),
    slice: sliceOf(itemId(key), slices),
    due,
  })

  const validateTicket = Effect.fnUntraced(function* (ticket: Ticket) {
    const key = queueKey(...ticket.target)
    const kind = ticket.kind
    yield* validateQueueKey(key)
    if (
      (kind !== "queue" && kind !== "queueCompleted" && kind !== "queueFailed") ||
      ticket.workId !== itemId(key) ||
      ticket.slice !== sliceOf(ticket.workId, slices) ||
      ticket.lane !== (kind === "queue" ? queueLane(key.queueName) : cleanupLane(kind)) ||
      ticket.clockName !== undefined ||
      ticket.revocationEpoch !== undefined ||
      ticket.stage !== undefined ||
      ticket.cursor !== undefined
    )
      return yield* badWire("QueueTicket", "DueWork")
    return key
  })

  const checkTicket = Effect.fnUntraced(function* (row: Item, ticket: Ticket) {
    yield* requireWire(row.wire, "QueueItem")
    yield* validateTicket(ticket)
    const kind =
      row.state === "failed"
        ? "queueFailed"
        : row.state === "completed"
          ? "queueCompleted"
          : "queue"
    const time =
      row.state === "processing"
        ? row.leaseUntil
        : settled(row.state)
          ? row.settledAt
          : row.visibleAt
    if (
      ticket.kind !== kind ||
      ticket.workId !== itemId(row) ||
      time === undefined ||
      ticket.due < time ||
      (row.dueAt !== undefined && ticket.due !== row.dueAt) ||
      ((settled(row.state) || (row.delayed === false && row.state === "pending")) &&
        ticket.due !== time)
    )
      return yield* badWire("QueueTicket", "DueWork")
  })

  // A legacy immediate offer and a delayed offer written with zero skew
  // have the same evidence. Apply the reader margin to both.
  const pendingCutoff = (row: Item, wall: number) =>
    wall - (row.delayed === false ? 0 : settings.skewMs)

  const eligible = (row: Item, ticket: Ticket, wall: number) =>
    ticket.due <= wall &&
    (row.state === "processing"
      ? row.leaseUntil! <= wall - settings.skewMs
      : row.visibleAt! <= pendingCutoff(row, wall))

  const notification = (ticket: Ticket) =>
    Effect.gen(function* () {
      if (ticket.due > (yield* wallMillis)) return
      yield* wake(ticket.target[0])
      yield* storage.notify(ticket)
    })

  const sequence = Effect.fnUntraced(function* (name: string, key: QueueKey) {
    const seqKey = { queueName: key.queueName }
    const [prior] = yield* snapshot(name, itemId(key), e.QueueSequence.get(seqKey))
    const seq = yield* checkedInt((prior?.lastSequence ?? 0) + 1, "queueSequence", 1)
    const value = {
      ...seqKey,
      lastSequence: seq,
      walkAfter: prior?.walkAfter,
      walkThrough: prior?.walkThrough,
    }
    return {
      seq,
      write: prior
        ? e.QueueSequence.put(value).condition({ revision: prior.revision })
        : e.QueueSequence.create(value),
    }
  })

  const settleGuard = (row: Item) => ({
    revision: row.revision,
    incarnation: row.incarnation,
    state: row.state,
  })

  const offer = Effect.fnUntraced(function* (options: Parameters<QueueStore["offer"]>[0]) {
    const name = "QueueOffer"
    const key = queueKey(options.name, options.id)
    yield* validateQueueKey(key)
    const id = itemId(key)
    if (options.delay && !Duration.isFinite(options.delay)) return
    const source = yield* currentSource
    const caller = yield* currentClaim
    const incarnation = uuid()
    const delay = options.delay ?? Duration.zero
    const sample = yield* sampleTime
    const visibleAt = yield* visibility(sample, delay)
    const proposed = ticketFor(
      key,
      "queue",
      yield* checkedInt(visibleAt + (Duration.isPositive(delay) ? settings.skewMs : 0), "queueDue"),
    )
    let value: { readonly element: unknown } | undefined
    yield* operation(
      name,
      id,
      conflicts(
        name,
        id,
        Effect.gen(function* () {
          const [row, ticket] = yield* read(name, key)
          if (row) yield* requireWire(row.wire, "QueueItem")
          const guards: Write[] = []
          const margin = Option.getOrUndefined(yield* execution.sourceMargin(source, name))
          if (caller) {
            const claimTime = yield* claimUseMargin(caller, storage, name)
            // One transaction cannot check and modify the same control row.
            // The caller's own item is a duplicate while its claim is usable.
            guards.push(claimCheck(storage, caller, claimTime))
            if (itemId(caller.key) === id) {
              if (yield* commit(name, id, [...execution.guard(source, margin), ...guards]))
                return true
              return yield* claimLost(caller, name)
            }
          }
          if (row && (options.deduplicate !== "untilExecuted" || !settled(row.state))) {
            if (source || guards.length > 0) {
              const duplicate = Transaction.check(
                e.QueueItem.get(key),
                Expression.condition({ eq: settleGuard(row) }),
              )
              if (
                !(yield* commit(name, id, [
                  ...execution.guard(source, margin),
                  ...guards,
                  duplicate,
                ]))
              )
                return undefined
            }
            yield* signalMetrics(name, "deduplicated")
            return true
          }
          if (row && !ticket) return yield* badWire(name, "DueWork")
          if (row && ticket) yield* checkTicket(row, ticket)
          if (!row && ticket) return yield* badWire(name, "QueueItem")
          const admission = yield* execution.admissionMargin(source, name)
          value ??= {
            element:
              options.element === undefined
                ? undefined
                : yield* jsonValue(options.element, "QueueValue"),
          }
          const next = yield* sequence(name, key)
          const item = {
            ...key,
            incarnation,
            seq: next.seq,
            state: "pending" as const,
            claimEpoch: row?.claimEpoch ?? 0,
            attempts: 0,
            visibleAt,
            dueAt: proposed.due,
            delayed: Duration.isPositive(delay),
            sourceX: source?.key,
            wire,
          }
          const data = { ...key, incarnation, wire, ...value }
          const written = yield* commit(
            name,
            id,
            [
              ...execution.guard(source, admission, execution.bodyAdmission(source)),
              ...guards,
              next.write,
              row ? e.QueueItem.put(item).condition(settleGuard(row)) : e.QueueItem.create(item),
              row
                ? e.QueueValue.put(data).condition({ incarnation: row.incarnation })
                : e.QueueValue.create(data),
              e.QueueOrder.create(orderOf(item)),
              ticket ? storage.tmove(ticket, proposed) : e.DueWork.create(proposed),
            ],
            {
              payload: { entity: "QueueValue", field: "element", value: data.element },
              reconciled: read(name, key).pipe(
                Effect.map(
                  ([saved]) => saved?.incarnation === incarnation && saved.seq === next.seq,
                ),
              ),
            },
          )
          if (!written) return undefined
          yield* notification(proposed)
          return true
        }),
      ),
    )
  })

  const orderDelete = (row: Item) =>
    e.QueueOrder.delete({ queueName: row.queueName, seq: row.seq }).condition({
      incarnation: row.incarnation,
      itemId: row.itemId,
    })

  const applySettlement = Effect.fnUntraced(function* (
    row: Item,
    ticket: Ticket,
    outcome: Final | Release,
    authority:
      | { readonly claim: Claim; readonly margin: number }
      | { readonly wall: number; readonly cutoff: number },
    sample: Effect.Success<typeof sampleTime>,
    name: string,
    requireBudget?: Effect.Effect<void, WorkflowDeadline>,
  ) {
    const id = itemId(row)
    const base = { ...stripRevision(row), owner: undefined, leaseUntil: undefined }
    const release = outcome.state === "pending"
    const now = sample.wall
    const delay = release ? outcome.delay : Duration.zero
    const visibleAt =
      release && Duration.isFinite(delay) ? yield* visibility(sample, delay) : undefined
    const due =
      visibleAt === undefined
        ? undefined
        : yield* checkedInt(
            visibleAt + (Duration.isPositive(delay) ? settings.skewMs : 0),
            "queueDue",
          )
    const next = release
      ? {
          ...base,
          state: outcome.state,
          attempts: row.attempts - Number(outcome.refund),
          visibleAt,
          dueAt: due,
          delayed: visibleAt === undefined ? undefined : Duration.isPositive(delay),
        }
      : {
          ...base,
          state: outcome.state,
          visibleAt: undefined,
          settledAt: now,
          dueAt: now,
          delayed: undefined,
          lastFailureKind: outcome.reason,
        }
    const moved = release
      ? due === undefined
        ? undefined
        : ticketFor(row, "queue", due)
      : ticketFor(row, outcome.state === "completed" ? "queueCompleted" : "queueFailed", now)
    const at = "wall" in authority ? authority.wall : undefined
    const write = e.QueueItem.put(next).condition((t, op) =>
      op.and(
        op.eq(t.revision, row.revision),
        op.eq(t.state, row.state),
        op.eq(t.incarnation, row.incarnation),
        op.eq(t.claimEpoch, row.claimEpoch),
        ...("claim" in authority
          ? [op.eq(t.owner, authority.claim.owner), op.gt(t.leaseUntil, authority.margin)]
          : row.state === "processing"
            ? [op.eq(t.owner, row.owner), op.lte(t.leaseUntil, authority.cutoff)]
            : [op.lte(t.visibleAt, authority.cutoff)]),
      ),
    )
    const saved = yield* commit(
      name,
      id,
      [
        write,
        ...(release ? [] : [orderDelete(row)]),
        moved ? storage.tmove(ticket, moved, at) : storage.tdelete(ticket, at),
      ],
      {
        requireBudget,
        reconciled: read(name, row).pipe(
          Effect.map(
            ([current, actual]) =>
              current?.incarnation === row.incarnation &&
              current.claimEpoch === row.claimEpoch &&
              current.state === next.state &&
              current.revision === row.revision + 1 &&
              actual?.generation === moved?.generation,
          ),
        ),
      },
    )
    if (saved && moved?.kind === "queue") yield* notification(moved)
    return saved
  })

  const readCandidate = (order: Order) => {
    const key = queueKey(order.queueName, order.itemId)
    return validateQueueKey(key).pipe(Effect.andThen(read("QueueClaim", key)))
  }

  type Candidate = Effect.Success<ReturnType<typeof readCandidate>>

  const tryClaim = Effect.fnUntraced(function* (
    order: Order,
    maxAttempts: number,
    restore: Restore,
    requireBudget?: Effect.Effect<void, WorkflowDeadline>,
    observation?: Fiber.Fiber<Candidate, DriverError>,
  ) {
    const name = "QueueClaim"
    const key = queueKey(order.queueName, order.itemId)
    const id = itemId(key)
    const [row, ticket] = yield* restore(
      observation ? Fiber.join(observation) : readCandidate(order),
    )
    if (
      !row ||
      row.incarnation !== order.incarnation ||
      row.seq !== order.seq ||
      settled(row.state)
    )
      return false
    yield* requireWire(row.wire, "QueueItem")
    if (!ticket && row.state === "pending" && row.visibleAt === undefined) return false
    if (!ticket) return yield* badWire(name, "DueWork")
    yield* checkTicket(row, ticket)
    const sample = yield* sampleTime
    if (!eligible(row, ticket, sample.wall)) return false
    if (requireBudget) yield* requireBudget
    const cutoff =
      row.state === "processing" ? sample.wall - settings.skewMs : pendingCutoff(row, sample.wall)
    if (row.attempts >= maxAttempts) {
      const saved = yield* applySettlement(
        row,
        ticket,
        { state: "failed", reason: "exhausted" },
        { wall: sample.wall, cutoff },
        sample,
        "QueueExhausted",
        requireBudget,
      )
      return saved ? false : undefined
    }
    const epoch = yield* checkedInt(row.claimEpoch + 1, "queueEpoch", 1)
    const attempts = yield* checkedInt(row.attempts + 1, "queueAttempts", 1)
    const leaseUntil = yield* checkedInt(sample.wall + settings.leaseMs, "queueLease")
    const claim: Claim = {
      key,
      incarnation: row.incarnation,
      epoch,
      owner: uuid(),
      gate: {
        open: true,
        accepting: true,
        safeUntil: leaseUntil - settings.skewMs,
        clockAnchor: sample,
      },
    }
    const recovery = ticketFor(
      key,
      "queue",
      yield* checkedInt(leaseUntil + settings.skewMs, "queueDue"),
    )
    const saved = yield* commit(
      name,
      id,
      [
        Transaction.check(
          e.QueueOrder.get(order),
          Expression.condition({ eq: { incarnation: order.incarnation, itemId: order.itemId } }),
        ),
        e.QueueItem.put({
          ...stripRevision(row),
          ...claimIdentity(claim),
          attempts,
          visibleAt: undefined,
          leaseUntil,
          dueAt: recovery.due,
          delayed: undefined,
        }).condition((t, op) =>
          op.and(
            op.eq(t.revision, row.revision),
            op.eq(t.incarnation, row.incarnation),
            op.eq(t.claimEpoch, row.claimEpoch),
            op.eq(t.state, row.state),
            ...(row.state === "processing"
              ? [op.eq(t.owner, row.owner), op.lte(t.leaseUntil, cutoff)]
              : [op.lte(t.visibleAt, cutoff)]),
          ),
        ),
        storage.tmove(ticket, recovery, sample.wall),
      ],
      {
        requireBudget,
        reconciled: Effect.gen(function* () {
          const [current, actual] = yield* read(name, key)
          const margin = yield* claimMargin(claim, storage, name)
          return available(current, claim, margin) && actual?.generation === recovery.generation
        }),
      },
    )
    if (!saved) return
    yield* claimMargin(claim, storage, name)
    yield* observeMillis("QueueWait", sample.wall - ticket.due, "queue")
    return { claim, attempts } satisfies Claimed
  })

  const find = Effect.fnUntraced(function* (
    queueName: string,
    maxAttempts: number,
    restore: Restore,
    requireBudget?: Effect.Effect<void, WorkflowDeadline>,
  ) {
    const lane = queueLane(queueName)
    const name = "QueueOrder"
    const sequenceKey = { queueName }
    const readProgress = snapshot(name, lane, e.QueueSequence.get(sequenceKey))
    let [progress] = requireBudget ? yield* restore(readProgress) : []
    if (requireBudget && !progress) return

    const saveProgress = Effect.fnUntraced(function* (after?: number, through?: number) {
      const walkAfter = after === through ? undefined : after
      const walkThrough = walkAfter === undefined ? undefined : through
      if (!progress || (progress.walkAfter === walkAfter && progress.walkThrough === walkThrough))
        return
      const revision = progress.revision + 1
      const value = { queueName, lastSequence: progress.lastSequence, walkAfter, walkThrough }
      const saved = yield* operation(
        name,
        lane,
        commit(
          name,
          lane,
          [e.QueueSequence.put(value).condition({ revision: progress.revision })],
          {
            reconciled: readProgress.pipe(
              Effect.map(
                ([current]) =>
                  current?.revision === revision &&
                  current.walkAfter === walkAfter &&
                  current.walkThrough === walkThrough,
              ),
            ),
          },
        ),
      )
      // Another walk or offer won the CAS. Keep scanning locally, and let
      // the next invocation pick up the committed position.
      progress = saved ? { ...value, revision } : undefined
    })

    const walk = Effect.fnUntraced(function* (after: number, through?: number) {
      const visit = Effect.fnUntraced(function* (
        orders: readonly Order[],
        observations: readonly Fiber.Fiber<Candidate, DriverError>[] = [],
      ) {
        for (const [index, order] of orders.entries()) {
          yield* restore(Effect.void)
          let observation = observations[index]
          const id = itemId(order)
          const result = yield* operation(
            "QueueClaim",
            id,
            conflicts(
              "QueueClaim",
              id,
              Effect.suspend(() => {
                const attempt = tryClaim(order, maxAttempts, restore, requireBudget, observation)
                observation = undefined
                return attempt
              }),
            ),
          )
          const checkpoint = saveProgress(order.seq, through)
          // Advance on terminal settlement. A refunded claim keeps its place in line.
          if (result) return { ...result, checkpoint }
          yield* checkpoint
        }
      })

      let position: string | undefined
      do {
        const ordered = e.QueueOrder.primary(sequenceKey).consistentRead().limit(32)
        let query =
          through === undefined
            ? ordered
            : ordered.where((t, op) => op.between(t.seq, after + 1, through))
        if (position) query = query.startFrom(position)
        const page = yield* restore(operation(name, lane, storage.read(name, lane, query.fetch())))
        if (requireBudget) {
          // Overlap a small batch of strong reads. Decisions still follow
          // queue order, and a losing claim replans from a new snapshot.
          for (const orders of Array.chunksOf(page.items, 4)) {
            yield* requireBudget
            const observations = yield* Effect.forEach(orders, (order) =>
              Effect.forkScoped(
                restore(operation("QueueOrder", itemId(order), readCandidate(order))),
              ),
            )
            const result = yield* visit(orders, observations).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  for (const fiber of observations) fiber.interruptUnsafe()
                }),
              ),
            )
            if (result) return result
          }
        } else {
          const result = yield* visit(page.items)
          if (result) return result
        }
        const next = Option.getOrUndefined(page.cursor)
        if (next !== undefined && next === position) return yield* badWire(name, name)
        position = next
      } while (position !== undefined)
      yield* saveProgress()
    })

    if (!progress) return yield* walk(0)
    const { lastSequence, walkAfter, walkThrough } = progress
    const savedThrough = walkThrough ?? lastSequence
    const after =
      walkAfter !== undefined && walkAfter < savedThrough && savedThrough <= lastSequence
        ? walkAfter
        : 0
    const result = yield* walk(after, after === 0 ? lastSequence : savedThrough)
    if (result || after === 0) return result
    // Revisit the earlier rows and include offers seen in this take's snapshot.
    return yield* walk(0, lastSequence)
  })

  const renew = Effect.fnUntraced(function* (claim: Claim) {
    const name = "QueueRenew"
    const id = itemId(claim.key)
    return yield* operation(
      name,
      id,
      conflicts(
        name,
        id,
        Effect.gen(function* () {
          const [row, ticket] = yield* read(name, claim.key)
          const sample = yield* sampleTime
          const margin = yield* claimMargin(claim, storage, name, sample)
          if (!row || !available(row, claim, margin)) return yield* claimLost(claim, name)
          if (!ticket) return yield* badWire(name, "DueWork")
          yield* checkTicket(row, ticket)
          const leaseUntil = yield* checkedInt(sample.wall + settings.leaseMs, "queueLease")
          const moved = ticketFor(
            claim.key,
            "queue",
            yield* checkedInt(leaseUntil + settings.skewMs, "queueDue"),
          )
          if (
            !(yield* commit(
              name,
              id,
              [
                e.QueueItem.put({ ...stripRevision(row), leaseUntil, dueAt: moved.due }).condition(
                  (t, op) =>
                    op.and(
                      op.eq(t.revision, row.revision),
                      op.eq(t.state, "processing"),
                      op.eq(t.incarnation, claim.incarnation),
                      op.eq(t.claimEpoch, claim.epoch),
                      op.eq(t.owner, claim.owner),
                      op.gt(t.leaseUntil, margin),
                    ),
                ),
                storage.tmove(ticket, moved),
              ],
              {
                reconciled: read(name, claim.key).pipe(
                  Effect.map(
                    ([current, actual]) =>
                      available(current, claim, margin) && actual?.generation === moved.generation,
                  ),
                ),
              },
            ))
          )
            return undefined
          // A confirmed renewal cannot reopen a gate closed by a concurrent watchdog.
          yield* claimMargin(claim, storage, name)
          claim.gate.clockAnchor = sample
          claim.gate.safeUntil = leaseUntil - settings.skewMs
          return true
        }),
      ),
    )
  })

  const settle = (claim: Claim, outcome: Final | Release) => {
    const name =
      outcome.state === "completed"
        ? "QueueAck"
        : outcome.state === "failed"
          ? "QueueFail"
          : outcome.state === "pending" && outcome.refund
            ? "QueueRelease"
            : "QueueRetry"
    const id = itemId(claim.key)
    return operation(
      name,
      id,
      conflicts(
        name,
        id,
        Effect.gen(function* () {
          const [row, ticket] = yield* read(name, claim.key)
          const sample = yield* sampleTime
          const margin = yield* claimMargin(claim, storage, name, sample)
          if (!row || !available(row, claim, margin)) return yield* claimLost(claim, name)
          if (!ticket) return yield* badWire(name, "DueWork")
          yield* checkTicket(row, ticket)
          if (!(yield* applySettlement(row, ticket, outcome, { claim, margin }, sample, name))) {
            const [current] = yield* read(name, claim.key)
            if (!available(current, claim, yield* claimMargin(claim, storage, name)))
              return yield* claimLost(claim, name)
            return undefined
          }
          if (outcome.state === "failed" && outcome.reason === "decode")
            yield* signalMetrics(name, "dead-letter")
          return true
        }),
      ),
    )
  }

  const load = Effect.fnUntraced(function* (claim: Claim) {
    const [row] = yield* snapshot("QueueDecode", itemId(claim.key), e.QueueValue.get(claim.key))
    yield* claimMargin(claim, storage, "QueueDecode")
    if (!row || row.incarnation !== claim.incarnation)
      return yield* badWire("QueueDecode", "QueueValue")
    yield* requireWire(row.wire, "QueueValue")
    return row.element
  })

  const redrive = Effect.fnUntraced(function* (queueName: string, id: string) {
    const name = "QueueRedrive"
    const key = queueKey(queueName, id)
    yield* validateQueueKey(key)
    return yield* operation(
      name,
      itemId(key),
      Effect.gen(function* () {
        let selected: { incarnation: string; seq: number; generation: string } | undefined
        return yield* conflicts(
          name,
          itemId(key),
          Effect.gen(function* () {
            const [row, ticket] = yield* read(name, key)
            if (!row || row.state !== "failed") return "ineligible" as const
            if (
              selected &&
              (row.incarnation !== selected.incarnation ||
                row.seq !== selected.seq ||
                ticket?.generation !== selected.generation)
            )
              return "ineligible" as const
            yield* requireWire(row.wire, "QueueItem")
            if (!ticket) return yield* badWire(name, "DueWork")
            yield* checkTicket(row, ticket)
            selected ??= {
              incarnation: row.incarnation,
              seq: row.seq,
              generation: ticket.generation,
            }
            const next = yield* sequence(name, key)
            const now = yield* wallMillis
            const moved = ticketFor(key, "queue", now)
            const item = {
              ...stripRevision(row),
              seq: next.seq,
              state: "pending" as const,
              attempts: 0,
              visibleAt: now,
              dueAt: now,
              delayed: false,
              settledAt: undefined,
              lastFailureKind: undefined,
            }
            const written = yield* commit(
              name,
              itemId(key),
              [
                next.write,
                e.QueueItem.put(item).condition(settleGuard(row)),
                e.QueueOrder.create(orderOf(item)),
                storage.tmove(ticket, moved),
              ],
              {
                reconciled: read(name, key).pipe(
                  Effect.map(
                    ([saved]) => saved?.incarnation === row.incarnation && saved.seq === item.seq,
                  ),
                ),
              },
            )
            if (!written) return undefined
            yield* notification(moved)
            return "reopened" as const
          }),
        )
      }),
    )
  })

  const cleanupCandidate = Effect.fnUntraced(function* (hint: Ticket, cutoff: number) {
    const name = "QueueCleanup"
    const key = yield* validateTicket(hint)
    const [row, ticket] = yield* read(name, key)
    if (
      !row ||
      !ticket ||
      ticket.generation !== hint.generation ||
      ticket.due > cutoff ||
      !settled(row.state) ||
      row.settledAt === undefined ||
      row.settledAt > cutoff
    )
      return
    yield* requireWire(row.wire, "QueueItem")
    yield* checkTicket(row, ticket)
    const source = row.sourceX
    const guards: Write[] = []
    if (source) {
      const current = yield* storage.header(name, source)
      if (Option.isNone(current) || current.value.state !== "forgotten") return
      guards.push(storage.hcheck(current.value))
    }
    yield* commit(
      name,
      itemId(key),
      [
        ...guards,
        e.QueueItem.delete(key).condition((t, op) =>
          op.and(
            op.eq(t.revision, row.revision),
            op.eq(t.state, row.state),
            op.eq(t.incarnation, row.incarnation),
            op.lte(t.settledAt, cutoff),
          ),
        ),
        e.QueueValue.delete(key).condition({ incarnation: row.incarnation }),
        storage.tdelete(ticket, cutoff),
      ],
      {
        reconciled: read(name, key).pipe(
          Effect.map(([current]) => current?.incarnation !== row.incarnation),
        ),
      },
    )
  })

  // Keep one continuation per slot for repeated cleanup on this backend.
  // Cold starts revisit the oldest entries. All deletes still use their
  // original authority checks, even when two backends overlap.
  const cleanupTurns = new Map<
    string,
    { readonly ttlMs: number; readonly cutoff: number; readonly position: string }
  >()
  const cleanupLock = Semaphore.makeUnsafe(1)
  const cleanup = (options: Parameters<QueueStore["cleanup"]>[0]) =>
    cleanupLock.withPermit(
      Effect.gen(function* () {
        const now = yield* wallMillis
        const lanes = [
          ["queueCompleted", options.timeToLive],
          ["queueFailed", options.failedTimeToLive],
        ] as const
        for (const [kind, ttl] of lanes) {
          if (!ttl || !Duration.isFinite(ttl)) continue
          const ttlMs = Math.ceil(Duration.toMillis(ttl))
          const eligible = now - settings.skewMs - ttlMs
          if (eligible < 0) continue
          const lane = cleanupLane(kind)
          for (let slice = 0; slice < slices; slice++) {
            const slot = `${lane}:${slice}`
            const saved = cleanupTurns.get(slot)
            const compatible = saved?.ttlMs === ttlMs && saved.cutoff <= eligible
            const cutoff = compatible ? saved.cutoff : eligible
            const position = compatible ? saved.position : undefined
            if (!compatible) cleanupTurns.delete(slot)

            let query = e.DueWork.byDue({ lane, slice })
              .where((t, op) => op.lte(t.due, cutoff))
              .limit(32)
              .concurrency(2)
            if (position) query = query.startFrom(position)
            const page = yield* storage.read("QueueCleanup", lane, query.fetch())
            for (const ticket of page.items) yield* cleanupCandidate(ticket, cutoff)
            const next = Option.getOrUndefined(page.cursor)
            if (next === undefined || next === position) cleanupTurns.delete(slot)
            else cleanupTurns.set(slot, { ttlMs, cutoff, position: next })
            if (next !== undefined && next === position)
              return yield* badWire("QueueCleanup", "DueWork")
          }
        }
      }),
    )

  return {
    offer,
    find,
    renew,
    settle,
    load,
    redrive,
    cleanup,
    validateTicket,
    checkTicket,
    eligible,
    read,
  }
}
