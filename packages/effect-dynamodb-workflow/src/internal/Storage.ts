import {
  Clock,
  Context,
  Data,
  Duration,
  Effect,
  Fiber,
  Metric,
  Option,
  Random,
  Result,
  Schedule,
} from "effect"
import {
  ConsumedCapacity,
  CursorSealing,
  DynamoClient,
  DynamoError,
  Expression,
  type TableConfig,
  Transaction,
  TransactionCancelled,
  type TypedClient,
} from "effect-dynamodb"
import type { Write } from "../ActivationHook.js"
import {
  type DriverError,
  type ExecutionKey,
  WorkflowConfigError,
  type WorkflowDeadline,
  WorkflowOwnershipLost,
  WorkflowPayloadTooLarge,
  WorkflowStorageError,
} from "../Errors.js"
import type { Hint } from "../WorkflowDriver.js"
import type { ActiveHeader, definitions, Header, Ticket } from "./Definitions.js"
import { withoutDriverStorage } from "./HookInternals.js"
import { type JournalCell, marker } from "./Predecessor.js"
import {
  checkedInt,
  keyOf,
  maintenanceLane,
  runLane,
  type Settings,
  sliceOf,
  type TicketKind,
  uuid,
  type WorkKind,
  wire,
  workId,
} from "./Protocol.js"
import { badWire, requireWire } from "./Wire.js"

export type StoreTable = ReturnType<typeof definitions>
export type { Write }
type Get = Parameters<typeof Transaction.transactGet>[0][number]
const payloadClass = {
  Invocation: "invocation",
  RunResult: "result",
  ActivityExit: "activity",
  DeferredExit: "deferred",
  QueueValue: "queue",
} as const

type PayloadField = {
  readonly entity: keyof typeof payloadClass
  readonly field: string
  readonly value: unknown
  readonly internal?: boolean
}

class ClaimNotSent extends Data.TaggedError("WorkflowClaimNotSent")<{
  readonly deadline: WorkflowDeadline
}> {}

export type Owner = {
  readonly key: ExecutionKey
  readonly owner: string
  readonly epoch: number
  readonly runId: string
  open: boolean
  safeUntil: number
  clockAnchor: TimeSample
  /** Shared by reference with every Source of the activation (#302 §5). */
  readonly journal: JournalCell
}

// The phase is captured when the workflow hook is invoked. A body request
// already in flight must still satisfy the body predicate after scope closure starts.
export type Source = Owner & { readonly closing: boolean }

type TimeSample = { readonly wall: number; readonly mono: bigint }

export const wallMillis = Clock.currentTimeMillis.pipe(Effect.map((time) => Math.floor(time)))

export const deadlineMillis = (wall: number, duration: Duration.Duration) =>
  wall + Number((Duration.toNanosUnsafe(duration) + 999_999n) / 1_000_000n)

export const sampleTime = Clock.clockWith((clock) =>
  Effect.sync(() => ({
    wall: Math.floor(clock.currentTimeMillisUnsafe()),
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

const utf8 = new TextEncoder()

export const digestTarget = (target: string, domain = "target") =>
  Effect.tryPromise({
    try: () =>
      globalThis.crypto.subtle.digest(
        "SHA-256",
        utf8.encode(`effect-dynamodb/workflow/v1/${domain}\0${target}`),
      ),
    catch: () => new WorkflowConfigError({ operation: "Telemetry", setting: "SHA-256" }),
  }).pipe(
    Effect.map((bytes) =>
      Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join(""),
    ),
    Effect.orDie,
  )

export function operation<A, E, R>(name: string, target: string, effect: Effect.Effect<A, E, R>) {
  return digestTarget(target).pipe(
    Effect.flatMap((digest) =>
      operationSpan(name, digest, operationCapacity(name, digest, effect)),
    ),
  )
}

export function operationCapacity<A, E, R>(
  name: string,
  digest: string,
  effect: Effect.Effect<A, E, R>,
) {
  return ConsumedCapacity.withOperation(effect, `Workflow.${name}`, { target: digest })
}

export function operationSpan<A, E, R>(
  name: string,
  digest: string,
  effect: Effect.Effect<A, E, R>,
) {
  return effect.pipe(
    Effect.withSpan(
      `Workflow.${name}`,
      { attributes: { "workflow.target": digest } },
      { captureStackTrace: false },
    ),
  )
}

const transitions = Metric.counter("effect_dynamodb.workflow.events")
const timing = Metric.histogram("effect_dynamodb.workflow.milliseconds", {
  boundaries: [1, 10, 50, 100, 500, 1000, 5000, 10000, 30000, 60000, 300000],
})

const openPins = Metric.histogram("effect_dynamodb.workflow.open_pins", {
  boundaries: [0, 1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1024],
})
const deliveryBacklog = Metric.histogram("effect_dynamodb.workflow.delivery_backlog", {
  boundaries: [0, 1, 2],
})

export const observePins = (transition: "acquire" | "release" | "observe", pins: number) =>
  Metric.update(Metric.withAttributes(openPins, { transition }), pins)

export const observeDelivery = (transition: "enqueue" | "complete" | "observe", pending: number) =>
  Metric.update(Metric.withAttributes(deliveryBacklog, { transition }), pending)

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

const transientReadReasons = new Set([
  "TransactionConflict",
  "ProvisionedThroughputExceeded",
  "ThrottlingError",
])

function isTransientReadConflict(error: unknown) {
  if (error instanceof TransactionCancelled) {
    const reasons = error.reasons.flatMap(({ code }) => (code && code !== "None" ? [code] : []))
    return reasons.length > 0 && reasons.every((code) => transientReadReasons.has(code))
  }
  const cause = nestedCause(error)
  return (
    error instanceof DynamoError &&
    typeof cause === "object" &&
    cause !== null &&
    "name" in cause &&
    (cause.name === "TransactionConflictException" ||
      cause.name === "TransactionInProgressException")
  )
}

export const SnapshotBudget = Context.Reference<Effect.Effect<number> | undefined>(
  "@effect-dynamodb/workflow/SnapshotBudget",
  { defaultValue: () => undefined },
)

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

// Internal classifiers can inspect the ORM error without exposing its keys,
// request text or service messages on the workflow error.
const rawCauses = new WeakMap<WorkflowStorageError, unknown>()
export const storageCause = (error: WorkflowStorageError) => rawCauses.get(error)

const storageError = Effect.fnUntraced(function* (
  operation: string,
  target: string,
  cause: unknown,
  write = false,
) {
  const tag = tagOf(cause)
  const retryable =
    tag === "DynamoError" ||
    tag === "ThrottlingError" ||
    tag === "InternalServerError" ||
    (tag === "TransactionCancelled" && (write || isTransientReadConflict(cause))) ||
    tag === "BlobStoreError"
  const uncertain = write && (tag === "DynamoError" || tag === "InternalServerError")
  const error = new WorkflowStorageError({
    operation,
    target: yield* digestTarget(target),
    cause: typeof tag === "string" ? { _tag: tag } : { _tag: "StorageFailure" },
    retryable,
    uncertain,
  })
  rawCauses.set(error, cause)
  return error
})

const storageDefects = <A, E, R>(
  name: string,
  target: string,
  effect: Effect.Effect<A, E, R>,
  write = false,
) =>
  effect.pipe(
    Effect.catchDefect(() =>
      Effect.gen(function* () {
        return yield* new WorkflowStorageError({
          operation: name,
          target: yield* digestTarget(target),
          cause: { _tag: "StorageDefect" },
          retryable: false,
          uncertain: write,
        })
      }),
    ),
  )

export const bindStorage: (
  table: StoreTable,
  settings: Settings,
  slices: number,
) => Effect.Effect<Storage, never, DynamoClient | TableConfig> = Effect.fnUntraced(function* (
  table: StoreTable,
  settings: Settings,
  slices: number,
): Effect.fn.Return<Storage, never, DynamoClient | TableConfig> {
  // Delivery, sweep and both queue walks compare server-held positions by text.
  const db = yield* DynamoClient.make({
    entities: table.entities,
    tables: { WorkflowTable: table },
  }).pipe(Effect.provide(CursorSealing.disabled))
  // The bound descriptors capture the table and any blob service. The transaction
  // terminals also require the public client and table context independently.
  const context = Context.pick(
    DynamoClient,
    table.Tag,
  )(yield* Effect.context<DynamoClient | TableConfig>())
  const entities: TypedClient<StoreTable["entities"]>["entities"] = db.entities
  function read<A, E>(name: string, target: string, effect: Effect.Effect<A, E>) {
    return effect.pipe(
      Effect.catch((cause) =>
        storageError(name, target, cause).pipe(Effect.flatMap((error) => Effect.fail(error))),
      ),
      (read) => storageDefects(name, target, read),
    )
  }

  function snapshot<const T extends readonly Get[]>(
    name: string,
    key: string,
    ...items: T
  ): Effect.Effect<
    Effect.Success<ReturnType<typeof Transaction.transactGet<T>>>,
    WorkflowStorageError
  > {
    const get = Transaction.transactGet(items).pipe(Effect.provide(context))
    return read(
      name,
      key,
      Effect.gen(function* () {
        const budget = yield* SnapshotBudget
        for (let attempt = 0; ; attempt++) {
          const result = yield* Effect.result(get)
          if (Result.isSuccess(result)) return result.success
          const error = result.failure
          if (attempt === 4 || !isTransientReadConflict(error)) return yield* Effect.fail(error)

          const delay = (yield* Random.nextBetween(10, 20)) * 2 ** attempt
          if (budget && (yield* budget) <= delay) return yield* Effect.fail(error)
          yield* Effect.sleep(delay)
          if (budget && (yield* budget) <= 0) return yield* Effect.fail(error)
          yield* signalMetrics(name, "snapshot-retry")
        }
      }),
    )
  }

  const checkResultGuard = Effect.fnUntraced(function* (
    name: string,
    { header, expected }: ResultGuard,
  ) {
    // Only inspect metadata. An older process may be unable to unpack the
    // result itself. If a concurrent transition changed H, replan normally.
    const { items } = yield* read(
      name,
      target(header),
      entities.RunResult.primary(keyOf(header.workflowName, header.executionId))
        .consistentRead()
        .select((row) => [row.wire, row.kind] as const)
        .limit(1)
        .fetch(),
    )
    const [current] = yield* snapshot(name, target(header), entities.Execution.get(header))
    if (current?.revision !== header.revision) return
    const result = items[0]
    if (result) {
      const version = typeof result.wire === "number" ? result.wire : undefined
      yield* requireWire(version, "RunResult")
    }
    if (result?.kind !== expected) return yield* badWire(name, "RunResult")
  })

  const deleteResult = (key: ExecutionKey, kind: ResultKind) =>
    entities.RunResult.delete(key).condition({ wire, kind })

  function commit(
    name: string,
    key: string,
    items: readonly Write[],
    options?: CommitOptions,
  ): Effect.Effect<boolean, DriverError> {
    const payload = options?.payload
    // The ORM owns planning, retries and instrumentation. Gate the client's
    // planner reads and each transaction send without replacing those paths.
    const budget = options?.requireBudget?.pipe(
      Effect.mapError((deadline) =>
        // Only a veto before calling the client guarantees an upload is unreferenced.
        Transaction.markNotSent(
          new DynamoError({
            operation: name,
            cause: new ClaimNotSent({ deadline }),
          }),
        ),
      ),
    )
    const write = Transaction.transactWriteAppends(items)
    const guarded = budget
      ? write.pipe(
          Effect.updateService(
            DynamoClient,
            (client) =>
              Object.create(client, {
                getItem: {
                  writable: true,
                  value: (input: Parameters<typeof client.getItem>[0]) =>
                    budget.pipe(Effect.andThen(() => client.getItem(input))),
                },
                transactWriteItems: {
                  writable: true,
                  value: (input: Parameters<typeof client.transactWriteItems>[0]) =>
                    budget.pipe(Effect.andThen(() => client.transactWriteItems(input))),
                },
                // A retain-versioned caller item's retained-history read (#302 §7.2).
                query: {
                  writable: true,
                  value: (input: Parameters<typeof client.query>[0]) =>
                    budget.pipe(Effect.andThen(() => client.query(input))),
                },
              }) as typeof client,
          ),
        )
      : write
    const limit =
      payload && !payload.internal
        ? settings.payloadLimits[payloadClass[payload.entity]]
        : undefined
    const validate =
      limit === undefined || !payload
        ? Effect.void
        : Effect.gen(function* () {
            const json = yield* Effect.try({
              try: () => JSON.stringify(payload.value),
              catch: () => badWire(name, payload.entity),
            })
            const bytes = json === undefined ? 0 : utf8.encode(json).byteLength
            if (bytes > limit) {
              return yield* new WorkflowPayloadTooLarge({
                operation: name,
                entity: payload.entity,
                field: payload.field,
                cause: { _tag: "EncodedPayloadLimit", bytes, limit },
              })
            }
          })
    // A journal write counts as soon as the transaction succeeds, before any
    // confirming read; one only reconciled after a lost reply, or interrupted
    // after DynamoDB applied it, isn't counted (#302 §5).
    const progress = options?.progress
    const counted = progress
      ? checkedInt(marker(progress.journal) + 1, "journal").pipe(
          Effect.andThen(guarded),
          Effect.tap(() =>
            Effect.sync(() => {
              progress.journal.count++
            }),
          ),
        )
      : guarded
    // Caller items resolve their tables here; the workflow's client and table tag win.
    const provided = options?.context
      ? counted.pipe(
          Effect.provide(Context.merge(options.context, context)),
          Effect.updateContext<never, never>((current) => withoutDriverStorage(current)),
        )
      : counted.pipe(Effect.provide(context))
    return validate.pipe(
      Effect.andThen(
        provided.pipe(
          Effect.as(true),
          Effect.catch(
            Effect.fnUntraced(function* (error): Effect.fn.Return<boolean, DriverError> {
              // A local veto never reached DynamoDB. An error from a sent
              // transaction still goes through ordinary reconciliation.
              if (error instanceof DynamoError && error.cause instanceof ClaimNotSent)
                return yield* error.cause.deadline
              const loss = options?.attribute?.(error)
              if (loss !== undefined && loss !== "conflict" && options?.attribution) {
                options.attribution.loss = loss
                yield* signalMetrics(name, "caller-loss")
                return false
              }
              if (loss === "conflict" || isConflict(error)) {
                yield* signalMetrics(name, "conflict")
                if (options?.resultGuard) yield* checkResultGuard(name, options.resultGuard)
                return false
              }
              const payload = options?.payload
              if (payload && isSizeRefusal(error, payload.entity)) {
                return yield* new WorkflowPayloadTooLarge({
                  operation: name,
                  entity: payload.entity,
                  field: payload.field,
                  cause: { _tag: "DynamoDBItemSizeRefusal" },
                })
              }
              const failure = yield* storageError(name, key, error, true)
              if (failure.uncertain && options?.reconciled) {
                return yield* options.reconciled.pipe(
                  Effect.orElseSucceed(() => false),
                  Effect.flatMap((committed) =>
                    committed
                      ? signalMetrics(name, "reconciled").pipe(Effect.as(true))
                      : Effect.fail(failure),
                  ),
                )
              }
              return yield* failure
            }),
          ),
        ),
      ),
      (effect) => storageDefects(name, key, effect, true),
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
    // Every fenced owner write restates the marker from memory, so a field
    // another writer dropped is restored (#302 §5).
    const row =
      owner && margin !== undefined
        ? { ...next, claimJournal: owner.journal.claim, journal: marker(owner.journal) }
        : next
    return entities.Execution.put(row).condition((t, op) =>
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
        ...(extra?.bodyAdmission ? [op.ne(t.cancel, "delivering")] : []),
        ...(extra?.revocation !== undefined ? [op.eq(t.epoch, extra.revocation)] : []),
      ),
    )
  }

  function scheck(
    owner: Owner,
    margin: number,
    bodyAdmission = false,
  ): Transaction.ConditionCheckOp {
    return Transaction.check(
      // A check exposes its key to the caller. Keep the live owner private.
      entities.Execution.get({ ...owner.key }),
      Expression.condition({
        eq: { state: "running", owner: owner.owner, epoch: owner.epoch },
        gt: { leaseUntil: margin },
        ...(bodyAdmission && { ne: { cancel: "delivering" } }),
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
      readyReason: options?.readyReason,
      signalTrace: options?.signalTrace,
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
    table,
    entities,
    read,
    snapshot,
    deleteResult,
    commit,
    header,
    hcheck,
    hreplace,
    scheck,
    fence: (owner) => Effect.map(sampleTime, ({ wall }) => scheck(owner, wall + settings.skewMs)),
    tableContext: Context.pick(table.Tag)(context),
    tmove,
    tdelete,
    ticket,
    notify,
    settings,
  }
})

export type Storage = {
  readonly table: StoreTable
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
  readonly deleteResult: (key: ExecutionKey, kind: ResultKind) => Write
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
  readonly scheck: (
    owner: Owner,
    margin: number,
    bodyAdmission?: boolean,
  ) => Transaction.ConditionCheckOp
  readonly fence: (owner: Owner) => Effect.Effect<Transaction.ConditionCheckOp>
  readonly tableContext: Context.Context<TableConfig>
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

type ResultKind = "suspended" | NonNullable<Header["terminalKind"]>

export type ResultGuard = {
  readonly header: Header
  readonly expected: ResultKind | undefined
}

type CommitOptions = {
  readonly resultGuard?: ResultGuard | undefined
  readonly payload?: PayloadField
  readonly reconciled?: Effect.Effect<boolean, DriverError>
  readonly requireBudget?: Effect.Effect<void, WorkflowDeadline> | undefined
  /** The activation whose journal this write adds to (#302 §5). */
  readonly progress?: Pick<Owner, "journal"> | undefined
  /**
   * Attributes a failure of a transaction carrying caller items (#302 §7.3):
   * "conflict" is the engine's, anything else is recorded in `attribution`
   * and returned as an uncommitted write.
   */
  readonly attribute?: (error: unknown) => CallerLoss | undefined
  readonly attribution?: { loss?: Exclude<CallerLoss, "conflict"> }
  /** Services the caller items' tables need, under the workflow's own. */
  readonly context?: Context.Context<never>
}

export type CallerLoss = "conflict" | "caller" | "ambiguous" | "terminal"

/** Every attempt `conflicts` makes: the first and its retries. */
export const conflictAttempts = 7

type HeaderGuard = {
  readonly bodyAdmission?: boolean
  readonly expired?: number
  readonly forget?: number
  readonly pin?: boolean
  readonly revocation?: number
}

type TicketOptions = {
  readonly revision?: string
  readonly clockName?: string
  readonly revocationEpoch?: number
  readonly readyReason?: Ticket["readyReason"]
  readonly signalTrace?: Ticket["signalTrace"]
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

export const lost = Effect.fnUntraced(function* (owner: Owner, operation: string) {
  return yield* new WorkflowOwnershipLost({
    operation,
    target: yield* digestTarget(target(owner.key)),
    epoch: owner.epoch,
  })
})

// A header read sent before a renewal can be answered after it commits, so
// the row may carry an older lease for this same owner and epoch. Such a row
// still counts while the lease this owner confirmed (`safeUntil + skewMs`) is
// ahead of the margin; another owner or epoch, or a row no longer running, is
// lost. This sets no ceiling of its own: the ceiling is sampleOwner's, which
// supplies the margin and refuses once the confirmed lease has run out.
export const hasOwner = (row: Header | undefined, owner: Owner, margin: number, skewMs: number) =>
  row?.state === "running" &&
  row.owner === owner.owner &&
  row.epoch === owner.epoch &&
  row.leaseUntil !== undefined &&
  Math.max(row.leaseUntil, owner.safeUntil + skewMs) > margin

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

class ConditionalConflict extends Data.TaggedError("WorkflowConditionalConflict") {}

/** The wait `conflicts` takes before its first retry; each later wait doubles. */
const conflictBackoffBaseMs = 50
/** The longest wait `conflicts` takes before another attempt. */
const conflictBackoffCapMs = 1000
/** How far `Schedule.jittered` can stretch a wait (Effect draws it from 0.8 to 1.2 times). */
const conflictJitterMax = 1.2

/** The waits `conflicts` takes between attempts. */
export const conflictBackoff = Schedule.exponential(Duration.millis(conflictBackoffBaseMs)).pipe(
  Schedule.jittered,
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.millis(conflictBackoffCapMs))),
  ),
)

/** The longest wait `conflicts` can take before retry number `retry` (1 for the first). */
export const conflictBackoffUpperMs = (retry: number) =>
  Math.min(conflictBackoffCapMs, conflictBackoffBaseMs * 2 ** (retry - 1) * conflictJitterMax)

export function conflicts<A, R>(
  name: string,
  target: string,
  attempt: Effect.Effect<A | undefined, DriverError, R>,
) {
  return Effect.gen(function* () {
    const metadata = yield* Schedule.CurrentMetadata
    if (metadata.attempt > 0) yield* signalMetrics(name, "conflict-retry")
    const value = yield* attempt
    if (value === undefined) return yield* new ConditionalConflict()
    return value
  }).pipe(
    Effect.retry({
      schedule: conflictBackoff,
      times: conflictAttempts - 1,
      while: (error) => error._tag === "WorkflowConditionalConflict",
    }),
    Effect.catchTag("WorkflowConditionalConflict", () =>
      Effect.gen(function* () {
        return yield* new WorkflowStorageError({
          operation: name,
          target: yield* digestTarget(target),
          cause: "Conditional conflict",
          retryable: true,
          uncertain: false,
        })
      }),
    ),
  )
}
