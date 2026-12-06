import { Clock, Context, Duration, Effect, Fiber, Metric, Option, Schedule } from "effect"
import {
  ConsumedCapacity,
  DynamoClient,
  Expression,
  type TableConfig,
  Transaction,
  type TypedClient,
} from "effect-dynamodb"
import {
  type DriverError,
  type ExecutionKey,
  WorkflowOwnershipLost,
  WorkflowPayloadTooLarge,
  WorkflowStorageError,
} from "../Errors.js"
import type { Hint } from "../WorkflowDriver.js"
import type { ActiveHeader, definitions, Header, Ticket } from "./Definitions.js"
import {
  checkedInt,
  maintenanceLane,
  runLane,
  type Settings,
  sliceOf,
  type TicketKind,
  uuid,
  type WorkKind,
  workId,
} from "./Protocol.js"
import { badWire, requireWire } from "./Wire.js"

export type StoreTable = ReturnType<typeof definitions>
export type Write = Transaction.TransactWriteOp | Transaction.TransactWriteUpdateOp
type Get = Parameters<typeof Transaction.transactGet>[0][number]
type PayloadField = { readonly entity: string; readonly field: string }

export type Owner = {
  readonly key: ExecutionKey
  readonly owner: string
  readonly epoch: number
  readonly runId: string
  open: boolean
  safeUntil: number
  clockAnchor: TimeSample
}

type TimeSample = { readonly wall: number; readonly mono: bigint; readonly wallNanos: bigint }

export const wallMillis = Clock.currentTimeMillis.pipe(Effect.map((time) => Math.floor(time)))

export const sampleTime = Clock.clockWith((clock) =>
  Effect.sync(() => ({
    wall: Math.floor(clock.currentTimeMillisUnsafe()),
    wallNanos: clock.currentTimeNanosUnsafe(),
    mono: clock.monotonicTimeNanosUnsafe(),
  })),
)

export function leaseRemaining(
  owner: Pick<Owner, "clockAnchor" | "safeUntil">,
  sample: TimeSample,
  skewMs: number,
) {
  const elapsed = Number(sample.mono - owner.clockAnchor.mono) / 1_000_000
  const wallDelta = sample.wall - owner.clockAnchor.wall
  // Account for sampling and rounding the wall clock to whole milliseconds.
  if (elapsed < 0 || Math.abs(wallDelta - elapsed) > skewMs + 1) return 0
  return Math.min(owner.safeUntil - sample.wall, owner.safeUntil - owner.clockAnchor.wall - elapsed)
}

// User-provided dispatch may mask interruption. Await the fiber, with a
// timeout on the wait, so a sender cannot hold the invocation open.
export function awaitDispatch<A, E, R>(send: Effect.Effect<A, E, R>, timeoutMs: number) {
  return Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const worker = yield* Effect.forkDetach(
        Effect.interruptible(send.pipe(Effect.updateContext<R, R>(ConsumedCapacity.detachContext))),
      )
      const outcome = yield* restore(
        Fiber.await(worker).pipe(Effect.timeoutOption(timeoutMs)),
      ).pipe(Effect.onInterrupt(() => Effect.sync(() => worker.interruptUnsafe())))
      if (Option.isSome(outcome)) return Option.some(yield* outcome.value)
      worker.interruptUnsafe()
      return Option.none<A>()
    }),
  )
}

export const sameKey = (left: ExecutionKey, right: ExecutionKey) =>
  left.workflowName === right.workflowName && left.executionId === right.executionId

export const target = (key: ExecutionKey) => workId("run", key)

export function operation<A, E, R>(name: string, target: string, effect: Effect.Effect<A, E, R>) {
  return effect.pipe(
    ConsumedCapacity.withOperation(`Workflow.${name}`, { target }),
    Effect.withSpan(
      `Workflow.${name}`,
      { attributes: { "workflow.target": target } },
      { captureStackTrace: false },
    ),
  )
}

const transitions = Metric.counter("effect_dynamodb.workflow.events")
const timing = Metric.histogram("effect_dynamodb.workflow.milliseconds", {
  boundaries: [1, 10, 50, 100, 500, 1000, 5000, 10000, 30000, 60000, 300000],
})

export const observeMillis = (operation: string, elapsed: number, kind?: TicketKind) =>
  Metric.update(
    Metric.withAttributes(timing, { operation, ...(kind && { kind }) }),
    Math.max(0, elapsed),
  )

export function signalMetrics(name: string, outcome: string) {
  // Keep work IDs and values out of metric labels.
  return Metric.update(Metric.withAttributes(transitions, { operation: name, outcome }), 1).pipe(
    Effect.andThen(
      Effect.annotateCurrentSpan({ "workflow.operation": name, "workflow.outcome": outcome }),
    ),
  )
}

const tagOf = (error: unknown) =>
  typeof error === "object" && error !== null && "_tag" in error ? error._tag : undefined

function isConflict(error: unknown) {
  switch (tagOf(error)) {
    case "ConditionalCheckFailed":
    case "ItemAlreadyExists":
    case "OptimisticLockError":
    case "ConcurrentModification":
      return true
    case "TransactionCancelled": {
      const { reasons } = error as { readonly reasons: readonly { readonly code?: string }[] }
      return (
        reasons.length > 0 &&
        reasons.every(
          ({ code }) =>
            code === "None" || code === "ConditionalCheckFailed" || code === "TransactionConflict",
        )
      )
    }
    default:
      return false
  }
}

function nestedCause(error: unknown) {
  return typeof error === "object" && error !== null && "cause" in error ? error.cause : undefined
}

export function isSizeRefusal(error: unknown, entity: string) {
  if (tagOf(error) !== "ValidationError") return false
  const validation = error as {
    readonly entityType: string
    readonly operation: string
    readonly cause: unknown
  }
  if (validation.entityType !== `Wf1${entity}` || validation.operation !== "transactWrite")
    return false
  const diagnosis = validation.cause
  return (
    diagnosis instanceof Error &&
    diagnosis.message.startsWith(
      "transactWrite: DynamoDB rejected the write because an item exceeds its limit of 409600 bytes (400 KB) for one item — the item of ",
    ) &&
    Number(
      /, ([1-9][0-9]*) bytes by DynamoDB's item-size rules\. Nothing was written\.$/.exec(
        diagnosis.message,
      )?.[1],
    ) > 409600 &&
    (tagOf(nestedCause(diagnosis)) === "DynamoValidationError" ||
      tagOf(nestedCause(diagnosis)) === "TransactionCancelled")
  )
}

function storageError(operation: string, target: string, cause: unknown, write = false) {
  const tag = tagOf(cause)
  const retryable =
    tag === "DynamoError" ||
    tag === "ThrottlingError" ||
    tag === "InternalServerError" ||
    tag === "TransactionCancelled" ||
    tag === "BlobStoreError"
  const uncertain = write && (tag === "DynamoError" || tag === "InternalServerError")
  return new WorkflowStorageError({ operation, target, cause, retryable, uncertain })
}

export const bindStorage: (
  table: StoreTable,
  settings: Settings,
  slices: number,
) => Effect.Effect<Storage, never, DynamoClient | TableConfig> = Effect.fnUntraced(function* (
  table: StoreTable,
  settings: Settings,
  slices: number,
): Effect.fn.Return<Storage, never, DynamoClient | TableConfig> {
  const db = yield* DynamoClient.make({
    entities: table.entities,
    tables: { WorkflowTable: table },
  })
  // The bound descriptors capture the table and any blob service. The transaction
  // terminals also require the public client and table context independently.
  const context = Context.pick(
    DynamoClient,
    table.Tag,
  )(yield* Effect.context<DynamoClient | TableConfig>())
  const entities: TypedClient<StoreTable["entities"]>["entities"] = db.entities
  function read<A, E>(name: string, target: string, effect: Effect.Effect<A, E>) {
    return effect.pipe(Effect.mapError((cause) => storageError(name, target, cause)))
  }

  function snapshot<const T extends readonly Get[]>(
    name: string,
    key: string,
    ...items: T
  ): Effect.Effect<
    Effect.Success<ReturnType<typeof Transaction.transactGet<T>>>,
    WorkflowStorageError
  > {
    return read(name, key, Transaction.transactGet(items).pipe(Effect.provide(context)))
  }

  function commit(
    name: string,
    key: string,
    items: readonly Write[],
    options?: CommitOptions,
  ): Effect.Effect<boolean, DriverError> {
    return Transaction.transactWrite(items).pipe(
      Effect.provide(context),
      Effect.as(true),
      Effect.catch((error): Effect.Effect<boolean, DriverError> => {
        if (isConflict(error)) return Effect.succeed(false)
        const payload = options?.payload
        if (payload && isSizeRefusal(error, payload.entity)) {
          return Effect.fail(
            new WorkflowPayloadTooLarge({ operation: name, ...payload, cause: error }),
          )
        }
        const failure = storageError(name, key, error, true)
        if (failure.uncertain && options?.reconciled) {
          return options.reconciled.pipe(
            Effect.orElseSucceed(() => false),
            Effect.flatMap((committed) =>
              committed
                ? signalMetrics(name, "reconciled").pipe(Effect.as(true))
                : Effect.fail(failure),
            ),
          )
        }
        return Effect.fail(failure)
      }),
    )
  }

  function header(name: string, key: ExecutionKey) {
    return snapshot(name, target(key), entities.Execution.get(key)).pipe(
      Effect.map(([row]) => Option.fromUndefinedOr(row)),
    )
  }

  function hcheck(seen: Header) {
    return Transaction.check(
      entities.Execution.get(seen),
      Expression.condition({
        eq: { state: seen.state, revision: seen.revision },
      }),
    )
  }

  function hreplace(
    seen: Header,
    next: Omit<Header, "revision">,
    owner?: Owner,
    margin?: number,
    extra?: HeaderGuard,
  ): Write {
    return entities.Execution.put(next).condition((t, op) =>
      op.and(
        op.eq(t.revision, seen.revision),
        op.eq(t.state, seen.state),
        ...(owner && margin !== undefined
          ? [op.eq(t.owner, owner.owner), op.eq(t.epoch, owner.epoch), op.gt(t.leaseUntil, margin)]
          : []),
        ...(extra?.expired !== undefined
          ? [
              op.eq(t.owner, seen.owner),
              op.eq(t.epoch, seen.epoch),
              op.lte(t.leaseUntil, extra.expired),
            ]
          : []),
        ...(extra?.forget !== undefined
          ? [
              op.lte(t.forgetAt, extra.forget),
              op.eq(t.pins, 0),
              op.eq(t.inDone, true),
              op.eq(t.outDone, true),
            ]
          : []),
        ...(extra?.pin ? [op.gt(t.pins, 0)] : []),
        ...(extra?.revocation !== undefined ? [op.eq(t.epoch, extra.revocation)] : []),
      ),
    )
  }

  function scheck(owner: Owner, margin: number) {
    return Transaction.check(
      entities.Execution.get(owner.key),
      Expression.condition({
        eq: { state: "running", owner: owner.owner, epoch: owner.epoch },
        gt: { leaseUntil: margin },
      }),
    )
  }

  function tmove(seen: Ticket, next: Ticket, now?: number): Write {
    return entities.DueWork.put(next).condition((t, op) =>
      op.and(
        op.eq(t.generation, seen.generation),
        op.eq(t.kind, seen.kind),
        ...(now !== undefined ? [op.lte(t.due, now)] : []),
        ...(seen.revocationEpoch !== undefined
          ? [op.eq(t.revocationEpoch, seen.revocationEpoch)]
          : []),
      ),
    )
  }

  function tdelete(seen: Ticket, now?: number): Write {
    return entities.DueWork.delete(seen).condition((t, op) =>
      op.and(
        op.eq(t.generation, seen.generation),
        op.eq(t.kind, seen.kind),
        ...(now !== undefined ? [op.lte(t.due, now)] : []),
        ...(seen.revocationEpoch !== undefined
          ? [op.eq(t.revocationEpoch, seen.revocationEpoch)]
          : []),
      ),
    )
  }

  function ticket(kind: WorkKind, key: ExecutionKey, due: number, options?: TicketOptions): Ticket {
    const id = workId(kind, key, options?.clockName)
    return {
      workId: id,
      generation: uuid(),
      kind,
      target: [key.workflowName, key.executionId],
      lane: kind === "run" ? runLane(key.workflowName, options!.revision!) : maintenanceLane(kind),
      slice: sliceOf(id, slices),
      due,
      clockName: options?.clockName,
      revocationEpoch: options?.revocationEpoch,
      stage: options?.stage,
    }
  }

  const notify = (ticket: Ticket) => {
    const hint = { v: 1, workId: ticket.workId, generation: ticket.generation } satisfies Hint
    return settings.dispatcher
      ? awaitDispatch(
          Effect.suspend(() => settings.dispatcher!.notify(hint)),
          1000,
        ).pipe(
          Effect.flatMap((result) =>
            Option.isNone(result) ? signalMetrics("Dispatch", "dropped") : Effect.void,
          ),
          Effect.catchCause(() => signalMetrics("Dispatch", "dropped")),
          Effect.asVoid,
        )
      : Effect.void
  }

  return {
    entities,
    read,
    snapshot,
    commit,
    header,
    hcheck,
    hreplace,
    scheck,
    tmove,
    tdelete,
    ticket,
    notify,
    settings,
  }
})

export type Storage = {
  readonly entities: TypedClient<StoreTable["entities"]>["entities"]
  readonly read: <A, E>(
    name: string,
    target: string,
    effect: Effect.Effect<A, E>,
  ) => Effect.Effect<A, WorkflowStorageError>
  readonly snapshot: <const T extends readonly Get[]>(
    name: string,
    key: string,
    ...items: T
  ) => Effect.Effect<
    Effect.Success<ReturnType<typeof Transaction.transactGet<T>>>,
    WorkflowStorageError
  >
  readonly commit: (
    name: string,
    key: string,
    items: readonly Write[],
    options?: CommitOptions,
  ) => Effect.Effect<boolean, DriverError>
  readonly header: (
    name: string,
    key: ExecutionKey,
  ) => Effect.Effect<Option.Option<Header>, WorkflowStorageError>
  readonly hcheck: (seen: Header) => Write
  readonly hreplace: (
    seen: Header,
    next: Omit<Header, "revision">,
    owner?: Owner,
    margin?: number,
    extra?: HeaderGuard,
  ) => Write
  readonly scheck: (owner: Owner, margin: number) => Write
  readonly tmove: (seen: Ticket, next: Ticket, now?: number) => Write
  readonly tdelete: (seen: Ticket, now?: number) => Write
  readonly ticket: (
    kind: WorkKind,
    key: ExecutionKey,
    due: number,
    options?: TicketOptions,
  ) => Ticket
  readonly notify: (ticket: Ticket) => Effect.Effect<void>
  readonly settings: Settings
}

type CommitOptions = {
  readonly payload?: PayloadField
  readonly reconciled?: Effect.Effect<boolean, DriverError>
}

type HeaderGuard = {
  readonly expired?: number
  readonly forget?: number
  readonly pin?: boolean
  readonly revocation?: number
}

type TicketOptions = {
  readonly revision?: string
  readonly clockName?: string
  readonly revocationEpoch?: number
  readonly stage?: Ticket["stage"]
}

export const activeHeader = (
  row: Header,
  name: string,
): Effect.Effect<ActiveHeader, DriverError> =>
  row.state !== "forgotten" &&
  row.handlerRevision !== undefined &&
  row.wire !== undefined &&
  row.epoch !== undefined &&
  row.pending !== undefined &&
  row.cancel !== undefined &&
  row.failedPark !== undefined &&
  row.pins !== undefined &&
  row.inDone !== undefined &&
  row.outDone !== undefined &&
  row.cancelChildren !== undefined &&
  (row.state !== "running" || (row.owner !== undefined && row.leaseUntil !== undefined))
    ? requireWire(row.wire, "Execution").pipe(Effect.as(row as ActiveHeader))
    : Effect.fail(badWire(name, "Execution"))

export const withoutRevision = ({ revision: _, ...row }: Header) => row

export function lost(owner: Owner, operation: string) {
  return new WorkflowOwnershipLost({ operation, target: target(owner.key), epoch: owner.epoch })
}

export const hasOwner = (row: Header | undefined, owner: Owner, margin: number) =>
  row?.state === "running" &&
  row.owner === owner.owner &&
  row.epoch === owner.epoch &&
  row.leaseUntil !== undefined &&
  row.leaseUntil > margin

export const sampleOwner = Effect.fnUntraced(function* (
  owner: Owner,
  settings: Settings,
  name: string,
  time?: TimeSample,
) {
  const sample = time ?? (yield* sampleTime)
  if (!owner.open || leaseRemaining(owner, sample, settings.skewMs) <= 0)
    return yield* lost(owner, name)
  return yield* checkedInt(sample.wall + settings.skewMs, "leaseMargin")
})

export function conflicts<A, R>(
  name: string,
  target: string,
  attempt: Effect.Effect<A | undefined, DriverError, R>,
) {
  return attempt.pipe(
    Effect.flatMap((value) =>
      value === undefined
        ? Effect.fail(
            new WorkflowStorageError({
              operation: name,
              target,
              cause: "Conditional conflict",
              retryable: true,
              uncertain: false,
            }),
          )
        : Effect.succeed(value),
    ),
    Effect.retry({
      schedule: Schedule.exponential("50 millis").pipe(
        Schedule.jittered,
        Schedule.modifyDelay(({ duration }) =>
          Effect.succeed(Duration.min(duration, Duration.seconds(1))),
        ),
      ),
      times: 6,
      while: (error) =>
        error._tag === "WorkflowStorageError" && error.cause === "Conditional conflict",
    }),
  )
}
