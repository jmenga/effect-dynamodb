import {
  Cause,
  Clock,
  Context,
  Effect,
  Exit,
  Fiber,
  Option,
  type Schema,
  Scope,
  Tracer,
} from "effect"
import { ConsumedCapacity, Entity, type EventStore, Expression, Transaction } from "effect-dynamodb"
import type { Activation } from "../ActivationHook.js"
import {
  type DriverError,
  type ExecutionKey,
  WorkflowDeadline,
  WorkflowExpired,
} from "../Errors.js"
import type { Disposition } from "../WorkflowDriver.js"
import {
  type FailureCause,
  type RefusalProblem,
  WorkflowActivationFailed,
  WorkflowActivationRefused,
} from "./ActivationErrors.js"
import type { ActiveHeader, Header, Ticket, TraceContext } from "./Definitions.js"
import { defectCode, type HandlerFailed, type HookInternals } from "./HookInternals.js"
import { claimedFields, type Ending, lineageOf } from "./Predecessor.js"
import { checkedInt, component, keyOf, runLane, uuid, wire, workId } from "./Protocol.js"
import { claimCheck, claimUseMargin, currentClaim, currentClaimGuard } from "./QueueClaim.js"
import {
  activeHeader,
  type CallerLoss,
  conflictAttempts,
  conflictBackoffUpperMs,
  conflicts,
  digestTarget,
  hasOwner,
  lost,
  type Owner,
  observeDelivery,
  observeMillis,
  observePins,
  operation,
  operationCapacity,
  operationSpan,
  type ResultGuard,
  SnapshotBudget,
  type Source,
  type Storage,
  sameKey,
  sampleOwner,
  sampleTime,
  signalMetrics,
  target,
  type Write,
  wallMillis,
  withoutRevision,
} from "./Storage.js"
import { currentTrace, makeActivationSpan, traceContextOf } from "./Tracing.js"
import { badWire, hardStopExit, requireWire } from "./Wire.js"

type Wake = "automatic" | "explicit"
type Signal = "Resume" | "Interrupt" | "HardInterrupt"

export type Claim = {
  readonly owner: Owner
  readonly recovery: Ticket
  readonly revision: string
  readonly trace: TraceContext | undefined
  /** Monotonic time sampled right after the claim committed: where body time starts (#302 §9). */
  readonly committed: bigint
}

/** How an owner releases its activation, and the ending the next claim reads (#302 §4). */
export type Release =
  | { readonly kind: "yield"; readonly ending: Extract<Ending, "timedYield" | "interrupt"> }
  | { readonly kind: "suspend"; readonly failed: boolean; readonly data: Schema.Json }
  | { readonly kind: "block"; readonly data: Schema.Json }

/** What claim needs from the supervisor that drives it. */
export type ClaimRun = {
  readonly registered: (revision: string) => Effect.Effect<void, DriverError>
  /** The suspended result a hook park stores, encoded with the pinned registration's codec. */
  readonly parkData: (
    revision: string,
    reason: string | undefined,
  ) => Effect.Effect<Schema.Json, DriverError>
  /** Gates the claim's planner reads and its send. */
  readonly sendBudget: Effect.Effect<void, WorkflowDeadline>
  /** Gates a deferral's send, which runs no body, so it needs no `minBodyMs`. */
  readonly deferBudget: Effect.Effect<void, WorkflowDeadline>
  readonly snapshotBudget: Effect.Effect<number>
  /**
   * Restarts the drive's own cap at monotonic time `at`, so the old cap can't interrupt a committed
   * claim that runs a body: called as each of its requests is sent, since the claim may commit and
   * lose its reply, and again at the commit, before its ownership is read back (#302 §9).
   */
  readonly restartAt?: (at: bigint) => void
  readonly activate: (claim: Claim) => Effect.Effect<Disposition, DriverError>
  /** Publishes a hook park to local result listeners. */
  readonly parked: (key: ExecutionKey) => Effect.Effect<void>
}

/** How a failed claim carrying caller items is attributed (design #302 §7.3). */
type Loss = CallerLoss

type ClaimOutcome =
  | { readonly _tag: "claimed"; readonly span: Tracer.Span; readonly claim: Claim }
  | { readonly _tag: "parked" }
  | { readonly _tag: "deferred" }

type Decided = {
  readonly _tag: "Continue" | "Park"
  readonly writes: readonly Write[]
  readonly reason?: string
}

const maxReasonBytes = 1024
const utf8 = new TextEncoder()
const transientCodes = new Set([
  "ThrottlingError",
  "ProvisionedThroughputExceeded",
  "RequestLimitExceeded",
  "InternalServerError",
])

const tagOf = (error: unknown) =>
  typeof error === "object" && error !== null && "_tag" in error ? error._tag : undefined

const streamAppend = Symbol.for("effect-dynamodb/StreamAppendOp")
const isAppend = (write: object): write is EventStore.StreamAppendOp<unknown> =>
  streamAppend in write
const conditionCheck = Symbol.for("effect-dynamodb/ConditionCheck")

type DescribedEntity = { readonly _tableTag?: { readonly key: string } }

/** The table owner of a transaction descriptor, or undefined for anything else. */
function entityOf(write: unknown): DescribedEntity | undefined {
  if (typeof write !== "object" || write === null) return undefined
  if (isAppend(write)) return write
  if (conditionCheck in write) return (write as { readonly _entity?: DescribedEntity })._entity
  const info = Entity.extractTransactable(write)
  return info && info.opType !== "get" ? (info.entity as DescribedEntity) : undefined
}

const elapsedMillis = (start: bigint, now: bigint) => Number(now - start) / 1000000

/**
 * The driver's references a hook keeps over its captured context: the clock,
 * the tracer, the parent span and the current capacity operation, so its span
 * nests under the activation and its requests under the claim (design #302 §3).
 */
function driverReferences(context: Context.Context<never>): Context.Context<never> {
  const kept = ConsumedCapacity.detachContext(context)
  const perCall = new Map([...context.mapUnsafe].filter(([key]) => !kept.mapUnsafe.has(key)))
  return Context.makeUnsafe<never>(perCall).pipe(
    Context.add(Clock.Clock, Context.get(context, Clock.Clock)),
    Context.add(Tracer.Tracer, Context.get(context, Tracer.Tracer)),
  ) as Context.Context<never>
}

/**
 * Runs the hook in a detached fiber that keeps the caller's context, awaited
 * with a timeout, so an uninterruptible hook can't hold the invocation.
 */
function awaitHook<A>(effect: Effect.Effect<A, HandlerFailed>, timeoutMs: number) {
  return Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const worker = yield* Effect.forkDetach(Effect.interruptible(effect))
      const outcome = yield* restore(
        Fiber.await(worker).pipe(Effect.timeoutOption(timeoutMs)),
      ).pipe(Effect.onInterrupt(() => Effect.sync(() => worker.interruptUnsafe())))
      if (Option.isNone(outcome)) worker.interruptUnsafe()
      return outcome
    }),
  )
}

export function execution(storage: Storage, hook?: HookInternals) {
  const { entities: e, settings, snapshot, commit } = storage
  const run = (key: ExecutionKey) => e.DueWork.get({ workId: workId("run", key) })
  const readRun = (name: string, key: ExecutionKey) =>
    snapshot(name, target(key), e.Execution.get(key), run(key))

  const readResult = (name: string, key: ExecutionKey) =>
    snapshot(name, target(key), e.Execution.get(key), e.RunResult.get(key))

  const missingHeader = (key: ExecutionKey) =>
    Transaction.check(e.Execution.get(key), Expression.condition({ attributeNotExists: "pk" }))

  const guard = (
    owner: Owner | undefined,
    margin: number | undefined,
    bodyAdmission = false,
  ): readonly Write[] =>
    owner && margin !== undefined ? [storage.scheck(owner, margin, bodyAdmission)] : []

  const sourceMargin = (owner: Owner | undefined, name: string) =>
    owner
      ? sampleOwner(owner, settings, name).pipe(Effect.map(Option.some))
      : Effect.succeed(Option.none<number>())

  const checkOwner = Effect.fnUntraced(function* (
    row: Header | undefined,
    owner: Owner,
    name: string,
  ) {
    const margin = yield* sampleOwner(owner, settings, name)
    if (!hasOwner(row, owner, margin, settings.skewMs)) return yield* lost(owner, name)
    return yield* activeHeader(row!, name)
  })

  const confirmOwner = Effect.fnUntraced(function* (owner: Owner, name: string) {
    const row = Option.getOrUndefined(yield* storage.header(name, owner.key))
    return yield* checkOwner(row, owner, name)
  })

  const bodyAdmission = (source: Source | undefined) => source !== undefined && !source.closing

  const admissionMargin = Effect.fnUntraced(function* (source: Source | undefined, name: string) {
    if (source && bodyAdmission(source)) {
      const h = yield* confirmOwner(source, name)
      if (h.cancel === "delivering") return yield* Effect.interrupt
    }
    return Option.getOrUndefined(yield* sourceMargin(source, name))
  })

  function wake(
    h: ActiveHeader,
    now: number,
    mode: Wake,
    options?: {
      readonly cancel?: boolean
      readonly owner?: Owner
      readonly margin?: number
      readonly releasePin?: boolean
      readonly bodyAdmission?: boolean
      readonly signalTrace?: TraceContext | undefined
    },
  ): {
    readonly actions: readonly Write[]
    readonly hint?: Ticket
    readonly resultGuard?: ResultGuard
  } {
    const next = withoutRevision(h)
    const cancel = options?.cancel && h.cancel !== "delivering" ? "cooperative" : h.cancel
    const pins = options?.releasePin ? h.pins - 1 : h.pins
    const replace = (fields: Partial<Header>) =>
      storage.hreplace(h, { ...next, ...fields, cancel, pins }, options?.owner, options?.margin, {
        pin: options?.releasePin === true,
        bodyAdmission: options?.bodyAdmission === true,
      })
    if (h.state === "running") {
      const pending = mode === "explicit" || h.pending === "explicit" ? "explicit" : "automatic"
      // Use the existing header replacement until replay can publish a wake ticket.
      const wins = options?.cancel || (h.cancel === "none" && mode === pending)
      return {
        actions: [replace({ pending, pendingTrace: wins ? options?.signalTrace : h.pendingTrace })],
      }
    }
    if (h.state === "parked" && (!h.failedPark || mode === "explicit")) {
      const hint = storage.ticket("run", h, now, {
        revision: h.handlerRevision,
        readyReason: "wake",
        signalTrace: options?.signalTrace,
      })
      return {
        actions: [
          replace({ state: "ready", failedPark: false, pending: "none", pendingTrace: undefined }),
          storage.deleteResult(h, "suspended"),
          e.DueWork.create(hint),
        ],
        hint,
        resultGuard: { header: h, expected: "suspended" },
      }
    }
    return {
      actions: [
        options?.releasePin || options?.cancel
          ? replace(options.cancel ? { pendingTrace: options.signalTrace } : {})
          : options?.owner && options.margin !== undefined
            ? storage.scheck(options.owner, options.margin, options.bodyAdmission)
            : storage.hcheck(h),
      ],
    }
  }

  const notify = (hint: Ticket | undefined) => (hint ? storage.notify(hint) : Effect.void)

  function pair(parent: ExecutionKey, child: ExecutionKey) {
    return {
      inbound: {
        ...keyOf(child.workflowName, child.executionId),
        parentWorkflow: parent.workflowName,
        parentId: parent.executionId,
      },
      outbound: {
        ...keyOf(parent.workflowName, parent.executionId),
        childWorkflow: child.workflowName,
        childId: child.executionId,
      },
    }
  }

  const admit = Effect.fnUntraced(function* (
    key: ExecutionKey,
    source: Source | undefined,
    linked: boolean,
    originTrace: TraceContext | undefined,
    invocation: Effect.Effect<
      { readonly handlerRevision: string; readonly payload: Schema.Json },
      import("../Errors.js").DriverError
    >,
  ) {
    const link = linked && source && !sameKey(source.key, key) ? pair(source.key, key) : undefined
    let prepared: Effect.Success<typeof invocation> | undefined
    const linkId = uuid()
    const name = "StartJoin"
    yield* operation(
      name,
      target(key),
      conflicts(
        name,
        target(key),
        Effect.gen(function* () {
          const found = Option.getOrUndefined(yield* storage.header(name, key))
          if (found?.state === "forgotten")
            return yield* new WorkflowExpired({
              operation: name,
              target: yield* digestTarget(target(key)),
            })
          if (found) {
            yield* requireWire(found.wire, "Execution")
            if (!link) {
              if (source) yield* confirmOwner(source, name)
              return true
            }
            const [parent, child, inbound, outbound] = yield* snapshot(
              name,
              target(key),
              e.Execution.get(source!.key),
              e.Execution.get(key),
              e.ParentOf.get(link.inbound),
              e.ChildOf.get(link.outbound),
            )
            if (child?.state === "forgotten")
              return yield* new WorkflowExpired({
                operation: name,
                target: yield* digestTarget(target(key)),
              })
            if (!child) return yield* badWire(name, "Execution")
            const h = yield* activeHeader(child, name)
            const margin = yield* sampleOwner(source!, settings, name)
            if (!hasOwner(parent, source!, margin, settings.skewMs))
              return yield* lost(source!, name)
            if (inbound?.linkId !== outbound?.linkId) return yield* badWire(name, "ParentOf")
            if (inbound) return true
            if (parent?.cancel === "delivering" && bodyAdmission(source))
              return yield* Effect.interrupt
            const pins = yield* checkedInt(h.pins + 1, "pins")
            const committed = yield* commit(
              name,
              target(key),
              [
                ...(yield* currentClaimGuard(storage, name)),
                storage.scheck(source!, margin, bodyAdmission(source)),
                storage.hreplace(h, { ...withoutRevision(h), pins }),
                e.ParentOf.create({ ...link.inbound, linkId }),
                e.ChildOf.create({ ...link.outbound, linkId }),
              ],
              {
                progress: source,
                reconciled: snapshot(
                  name,
                  target(key),
                  e.ParentOf.get(link.inbound),
                  e.ChildOf.get(link.outbound),
                ).pipe(Effect.map(([a, b]) => a?.linkId === linkId && b?.linkId === linkId)),
              },
            )
            if (!committed) return undefined
            yield* observePins("acquire", pins)
            return true
          }
          yield* admissionMargin(source, name)
          prepared ??= yield* invocation
          const margin = Option.getOrUndefined(yield* sourceMargin(source, name))
          const now = yield* wallMillis
          const h = {
            ...key,
            state: "ready",
            handlerRevision: prepared.handlerRevision,
            wire,
            epoch: 0,
            pending: "none",
            cancel: "none",
            failedPark: false,
            pins: link ? 1 : 0,
            inDone: false,
            outDone: false,
            cancelChildren: false,
            originTrace,
          } as const
          const ticket = storage.ticket("run", key, now, { revision: h.handlerRevision })
          const started = yield* commit(
            name,
            target(key),
            [
              ...(yield* currentClaimGuard(storage, name)),
              ...guard(source, margin, bodyAdmission(source)),
              e.Execution.create(h),
              e.Invocation.create({ ...key, wire, ...prepared }),
              e.DueWork.create(ticket),
              ...(link
                ? [
                    e.ParentOf.create({ ...link.inbound, linkId }),
                    e.ChildOf.create({ ...link.outbound, linkId }),
                  ]
                : []),
            ],
            {
              payload: { entity: "Invocation", field: "payload", value: prepared.payload },
              progress: source,
              reconciled: snapshot(
                name,
                target(key),
                e.Execution.get(key),
                e.Invocation.get(key).offloaded("lazy"),
                ...(link ? [e.ParentOf.get(link.inbound)] : []),
              ).pipe(
                Effect.map(
                  ([header, inv, inbound]) =>
                    header !== undefined &&
                    inv !== undefined &&
                    header.handlerRevision === inv.handlerRevision &&
                    (!link || inbound?.linkId === linkId),
                ),
              ),
            },
          )
          if (!started) return undefined
          if (link) yield* observePins("acquire", 1)
          yield* notify(ticket)
          return true
        }),
      ),
    )
  })

  const signal = (
    name: Signal,
    key: ExecutionKey,
    source: Source | undefined,
    signalId: string | undefined,
  ) => {
    const receipt =
      source && signalId ? { ...source.key, signalId, receiptId: uuid(), wire } : undefined
    const recorded = receipt
      ? snapshot(name, target(key), e.SignalReceipt.get(receipt)).pipe(
          Effect.map(([row]) => row?.receiptId === receipt.receiptId),
        )
      : undefined
    const record = receipt ? [e.SignalReceipt.create(receipt)] : []
    return operation(
      name,
      target(key),
      conflicts(
        name,
        target(key),
        Effect.gen(function* () {
          let sourceHeader: ActiveHeader | undefined
          if (source && receipt) {
            const [header, prior] = yield* snapshot(
              name,
              target(key),
              e.Execution.get(source.key),
              e.SignalReceipt.get(receipt),
            )
            sourceHeader = yield* checkOwner(header, source, name)
            if (prior) {
              yield* requireWire(prior.wire, "SignalReceipt")
              return true
            }
          } else if (source) {
            sourceHeader = yield* confirmOwner(source, name)
          }
          const [row, current] = yield* readRun(name, key)
          const noOp = Effect.gen(function* () {
            if (!receipt || !source || sourceHeader?.cancel === "delivering") return true as const
            const claim = yield* currentClaimGuard(storage, name)
            const margin = yield* sampleOwner(source, settings, name)
            const saved = yield* commit(
              name,
              target(key),
              [...claim, storage.scheck(source, margin, true), ...record],
              recorded ? { reconciled: recorded, progress: source } : undefined,
            )
            return saved ? (true as const) : undefined
          })
          if (
            !row ||
            row.state === "terminal" ||
            row.state === "hardStop" ||
            row.state === "forgotten"
          )
            return yield* noOp
          const h = yield* activeHeader(row, name)
          if (name === "Interrupt" && h.cancel !== "none") return yield* noOp
          if (name === "Resume" && h.state === "ready") return yield* noOp
          const fresh = bodyAdmission(source)
          if (fresh && sourceHeader?.cancel === "delivering") return yield* Effect.interrupt
          const now = yield* wallMillis
          const signalTrace = yield* currentTrace
          const margin = Option.getOrUndefined(yield* sourceMargin(source, name))
          const own = source && sameKey(source.key, key) ? source : undefined
          const extra = [
            ...(yield* currentClaimGuard(storage, name)),
            ...(own ? [] : guard(source, margin, fresh)),
            ...record,
          ]

          if (name === "HardInterrupt") {
            const epoch = yield* checkedInt(h.epoch + 1, "epoch")
            const ticket = storage.ticket("settle", key, now, {
              revocationEpoch: epoch,
              signalTrace,
            })
            if (!current && h.state !== "parked") return yield* badWire(name, "DueWork")
            const changed = yield* commit(
              name,
              target(key),
              [
                ...extra,
                storage.hreplace(
                  h,
                  {
                    ...withoutRevision(h),
                    state: "hardStop",
                    epoch,
                    owner: undefined,
                    leaseUntil: undefined,
                    pending: "none",
                    pendingTrace: undefined,
                    cancel: "none",
                    failedPark: false,
                  },
                  own,
                  margin,
                  { bodyAdmission: own !== undefined && fresh },
                ),
                current ? storage.tmove(current, ticket) : e.DueWork.create(ticket),
                ...(h.state === "parked" ? [storage.deleteResult(key, "suspended")] : []),
              ],
              {
                resultGuard:
                  h.state === "parked" ? { header: h, expected: "suspended" } : undefined,
                progress: receipt ? source : undefined,
                reconciled:
                  recorded ??
                  readRun(name, key).pipe(
                    Effect.map(
                      ([next, due]) =>
                        next?.epoch === epoch &&
                        ((next.state === "hardStop" && due?.generation === ticket.generation) ||
                          (next.state === "terminal" && next.terminalKind === "interruptedHard")),
                    ),
                  ),
              },
            )
            if (!changed) return undefined
            const displaced =
              h.state === "running" && h.owner !== undefined
                ? { owner: h.owner, epoch: h.epoch }
                : undefined
            return { ticket, displaced }
          }

          const plan = wake(h, now, "explicit", {
            cancel: name === "Interrupt",
            signalTrace,
            ...(own && { owner: own, margin: margin!, bodyAdmission: fresh }),
          })
          if (
            !(yield* commit(name, target(key), [...extra, ...plan.actions], {
              resultGuard: plan.resultGuard,
              progress: receipt ? source : undefined,
              reconciled:
                recorded ??
                readRun(name, key).pipe(
                  Effect.map(([next, due]) =>
                    plan.hint
                      ? due?.generation === plan.hint.generation
                      : next?.epoch === h.epoch &&
                        (name === "Interrupt"
                          ? next?.cancel !== "none"
                          : next?.pending === "explicit"),
                  ),
                ),
            }))
          )
            return undefined
          yield* notify(plan.hint)
          return true
        }),
      ),
    )
  }

  /** Classifies a failed claim transaction that carries caller items (design #302 §7.3). */
  const attribute =
    (engineItems: number) =>
    (error: unknown): Loss | undefined => {
      if (Transaction.isTooManyItems(error)) return "terminal"
      switch (tagOf(error)) {
        case "TransactionCancelled": {
          const { reasons } = error as { readonly reasons: readonly { readonly code?: string }[] }
          const codes = reasons.map(({ code }) => code ?? "None")
          if (codes.some((code) => transientCodes.has(code))) return undefined
          const lost = (code: string) =>
            code === "ConditionalCheckFailed" || code === "TransactionConflict"
          if (codes.slice(0, engineItems).some(lost)) return "conflict"
          const caller = codes.slice(engineItems).filter((code) => code !== "None")
          if (caller.length === 0) return undefined
          return caller.every(lost) ? "caller" : "terminal"
        }
        case "BlobStoreError":
          return (error as { readonly reason: string }).reason === "NotProvided"
            ? "terminal"
            : undefined
        case "OptimisticLockError":
        case "ConcurrentModification":
          return "ambiguous"
        case "UniqueConstraintViolation":
        case "ItemNotFound":
        case "ConditionalCheckFailed":
        case "RefNotFound":
        case "TransactionOverflow":
        // DynamoDB refused the request as written, or a caller's table is missing. The engine's
        // own items are well formed and the H re-read proves the store's table, so the cause is
        // the caller's items, and every resend would be refused the same way.
        case "DynamoValidationError":
        case "ResourceNotFoundError":
          return "terminal"
        case "ValidationError": {
          const { entityType, operation } = error as {
            readonly entityType?: string
            readonly operation?: string
          }
          return entityType === undefined ||
            !storeTypes.has(entityType) ||
            operation === "transactWrite"
            ? "terminal"
            : undefined
        }
        default:
          return undefined
      }
    }

  /** The decision a hook returned, checked against the library's own invariants (design #302 §7.4). */
  const checkDecision = (value: unknown, tables: ReadonlySet<string>): Decided | RefusalProblem => {
    if (typeof value !== "object" || value === null) return "decision"
    const decision = value as {
      readonly _tag?: unknown
      readonly writes?: unknown
      readonly reason?: unknown
    }
    if (decision._tag !== "Continue" && decision._tag !== "Park") return "decision"
    const supplied = decision.writes
    if (supplied !== undefined && !Array.isArray(supplied)) return "decision"
    // Service checks may suspend. Send exactly the entries validated here.
    const writes: readonly unknown[] = supplied === undefined ? [] : [...supplied]
    const reason = decision._tag === "Park" ? decision.reason : undefined
    if (
      reason !== undefined &&
      (typeof reason !== "string" || utf8.encode(reason).byteLength > maxReasonBytes)
    )
      return "reason"
    // A purge, restore or history read has a delete's or get's descriptor (EDD-9202 elsewhere).
    if (Entity.lifecycleRefusal(writes, "ActivationHook") !== undefined) return "write"
    for (const write of writes) {
      const owner = entityOf(write)
      if (owner === undefined) return "write"
      const tableKey = owner._tableTag?.key
      if (storeEntities.has(owner) || tableKey === storage.table.Tag.key) return "store"
      if (tableKey === undefined || !tables.has(tableKey)) return "table"
    }
    return {
      _tag: decision._tag,
      writes: writes as readonly Write[],
      ...(typeof reason === "string" && { reason }),
    }
  }
  const storeEntities: ReadonlySet<unknown> = new Set(Object.values(storage.table.entities))
  const storeTypes: ReadonlySet<string> = new Set(
    Object.values(storage.table.entities).map((entity) => entity.entityType),
  )

  const claim = Effect.fnUntraced(function* (candidate: Ticket, key: ExecutionKey, run: ClaimRun) {
    const { registered, sendBudget, deferBudget, snapshotBudget, activate } = run
    const scope = yield* Effect.scope
    const driverContext = yield* Effect.context()
    const id = target(key)
    const digest = yield* digestTarget(id)
    let attempts = 0
    const deadline = Effect.gen(function* () {
      return yield* new WorkflowDeadline({
        operation: "Activate",
        target: digest,
        handoffKnown: false,
      })
    })
    // Commits the deferral of a failed or refused hook (design #302 §9).
    const defer = Effect.fnUntraced(function* (
      h: ActiveHeader,
      current: Ticket,
      error: WorkflowActivationFailed | WorkflowActivationRefused,
    ) {
      const now = yield* wallMillis
      const due = yield* checkedInt(now + settings.activation!.retryMs, "deferDue")
      const next = storage.ticket("run", key, due, {
        revision: h.handlerRevision,
        readyReason: current.readyReason,
        signalTrace: current.signalTrace,
      })
      const sent = yield* operationCapacity(
        "ActivationDefer",
        digest,
        commit("ActivationDefer", id, [storage.hcheck(h), storage.tmove(current, next, now)], {
          requireBudget: deferBudget,
          reconciled: readRun("ActivationDefer", key).pipe(
            Effect.map(([, due]) => due?.generation === next.generation),
          ),
        }),
      )
      // H or T changed: there is nothing to defer, and the new state is driven normally.
      if (!sent) return undefined
      yield* signalMetrics("Activate", "hook-deferred")
      yield* Effect.logWarning("Workflow activation hook deferred").pipe(
        Effect.annotateLogs({
          "workflow.target": digest,
          "workflow.error": error._tag,
          "workflow.code": error.code,
          ...(error._tag === "WorkflowActivationRefused"
            ? { "workflow.problem": error.problem }
            : {
                "workflow.cause": error.cause._tag,
                ...(error.cause.code && { "workflow.defect": error.cause.code }),
              }),
        }),
      )
      return "deferred" as const
    })
    // Another attempt may wait out the backoff that retry takes, spend the hook's whole bound and
    // take as long again as the slowest attempt seen so far, its reads and claim transaction
    // without the hook. A loss retried without that room would run out of budget before it could
    // defer, leaving the ticket due for every redelivery to start over (design #302 §7.3).
    let slowestRoundTripMs = 0
    const affordsRetry = Effect.suspend(() => {
      const needed =
        conflictBackoffUpperMs(attempts) + settings.activation!.timeoutMs + slowestRoundTripMs
      return snapshotBudget.pipe(Effect.map((left) => left - settings.minBodyMs > needed))
    })
    const consult = (activation: Activation, span: Tracer.Span) =>
      Effect.gen(function* () {
        if (Option.isSome(activation.predecessor))
          yield* Effect.annotateCurrentSpan({
            "workflow.journal.progressed":
              activation.journal > activation.predecessor.value.journal,
          })
        const budget = yield* snapshotBudget
        const room = budget - settings.minBodyMs
        if (room <= 0) {
          yield* Effect.annotateCurrentSpan({ "workflow.hook.decision": "deadline" })
          return yield* deadline
        }
        const timeoutMs = settings.activation!.timeoutMs
        const bound = Math.min(timeoutMs, room)
        const started = yield* Clock.monotonicTimeNanos
        const context = yield* Effect.context<never>()
        const answered = yield* awaitHook(
          hook!.invoke(activation, driverReferences(context)),
          bound,
        )
        const hookMs = elapsedMillis(started, yield* Clock.monotonicTimeNanos)
        yield* observeMillis("ActivationHook", hookMs)
        // A synchronous hook holds the event loop, so the timer can't fire before it answers:
        // a decision that arrives past the bound is a timeout all the same.
        const outcome = Option.filter(answered, () => hookMs <= bound)
        const failed = (cause: FailureCause, code?: string) =>
          Effect.gen(function* () {
            yield* Effect.annotateCurrentSpan({ "workflow.hook.decision": "failed" })
            yield* signalMetrics("Activate", "hook-failed")
            return yield* new WorkflowActivationFailed({
              operation: "ActivationHook",
              target: digest,
              cause: { _tag: cause, ...(code && { code }) },
            })
          })
        if (Option.isNone(outcome)) {
          // Cut short by the invocation's budget: nothing is sent and the ticket stays due.
          if (room < timeoutMs) {
            yield* Effect.annotateCurrentSpan({ "workflow.hook.decision": "deadline" })
            return yield* deadline
          }
          return yield* failed("HookTimeout")
        }
        const exit = outcome.value
        if (Exit.isFailure(exit)) {
          const failure = Option.getOrUndefined(Cause.findErrorOption(exit.cause))
          return yield* failed(
            failure?.kind === "failure"
              ? "HookFailure"
              : failure?.kind === "defect"
                ? "HookDefect"
                : "HookInterrupted",
            failure?.code,
          )
        }
        // The decision is the application's value, so reading it can throw.
        const checked = yield* Effect.try({
          try: () => checkDecision(exit.value, hook!.tableKeys),
          catch: () => "decision" as const,
        }).pipe(Effect.catch((problem) => Effect.succeed(problem)))
        if (typeof checked === "string") {
          yield* Effect.annotateCurrentSpan({ "workflow.hook.decision": "refused" })
          yield* signalMetrics("Activate", "hook-refused")
          return yield* new WorkflowActivationRefused({
            operation: "ActivationHook",
            target: digest,
            problem: checked,
          })
        }
        if (checked.writes.length > 0) {
          const check = yield* Effect.gen(function* () {
            for (const write of checked.writes) {
              if (isAppend(write)) {
                if (write._check) yield* write._check
              } else {
                const info = Entity.extractTransactable(write)
                // A bound item uses the shard tables captured with its client.
                if (info && info.captured === undefined)
                  info.entity._requireShardTables?.("ActivationHook")
              }
            }
          }).pipe(
            Effect.updateContext<never, never>(() => hook!.services),
            Effect.exit,
          )
          if (Exit.isFailure(check)) return yield* failed("HookDefect", defectCode(check.cause))
        }
        const overridden = checked._tag === "Park" && activation.resumeRequested
        yield* Effect.annotateCurrentSpan({
          "workflow.hook.decision": overridden ? "overridden" : checked._tag.toLowerCase(),
          "workflow.hook.items": checked.writes.length,
        })
        if (overridden) {
          // A park would consume the operator's pending resume with no effect (design #302 §6.4).
          yield* signalMetrics("Activate", "park-overridden")
          return { _tag: "Continue", writes: checked.writes } satisfies Decided
        }
        yield* signalMetrics("Activate", checked._tag === "Park" ? "hook-park" : "hook-continue")
        return checked
      }).pipe(
        Effect.withSpan(
          "Workflow.ActivationHook",
          { attributes: { "workflow.target": digest }, parent: span },
          { captureStackTrace: false },
        ),
        (effect) => operationCapacity("ActivationHook", digest, effect),
      )

    const attempt = Effect.gen(function* () {
      attempts++
      const final = attempts >= conflictAttempts
      const attemptStarted = yield* Clock.monotonicTimeNanos
      const [row, current] = yield* readRun("Claim", key)
      const sampled = yield* sampleTime
      const now = sampled.wall
      if (
        current?.generation !== candidate.generation ||
        current.kind !== "run" ||
        current.due > now
      )
        return Option.none<ClaimOutcome>()
      if (!row || (row.state !== "ready" && row.state !== "running"))
        return yield* badWire("Claim", "Execution")
      const h = yield* activeHeader(row, "Claim")
      yield* requireWire(h.wire, "Execution")
      if (candidate.lane !== runLane(key.workflowName, h.handlerRevision)) {
        return yield* badWire("Claim", "DueWork")
      }
      const expired = h.state === "running" ? now - settings.skewMs : undefined
      if (expired !== undefined && h.leaseUntil! > expired) return Option.none<ClaimOutcome>()
      yield* registered(h.handlerRevision)
      const lineage = yield* lineageOf(h)
      const epoch = yield* checkedInt(h.epoch + 1, "epoch")
      const ownerId = uuid()
      const reason =
        expired !== undefined
          ? "takeover"
          : h.cancel !== "none"
            ? "cleanup"
            : (current.readyReason ?? (h.epoch === 0 ? "run" : "handoff"))
      const disposition = Option.getOrUndefined(lineage.predecessor)?.disposition
      const activationScope = yield* Scope.fork(scope)
      const span = yield* makeActivationSpan(
        driverContext,
        digest,
        h,
        epoch,
        reason,
        current,
        expired === undefined ? current.due : h.leaseUntil! + settings.skewMs,
        disposition,
      ).pipe(Effect.provideService(Scope.Scope, activationScope))
      return yield* operationSpan(
        "Claim",
        digest,
        Effect.gen(function* () {
          const trace = traceContextOf(span)
          let decided: Decided = { _tag: "Continue", writes: [] }
          let leaseSample = sampled
          let hookMs = 0
          if (hook) {
            const activation: Activation = {
              workflowName: key.workflowName,
              executionId: key.executionId,
              revision: h.handlerRevision,
              owner: ownerId,
              epoch,
              reason,
              cancelling: h.cancel !== "none",
              resumeRequested: h.pending === "explicit",
              journal: lineage.journal,
              stalls: lineage.stalls,
              predecessor: lineage.predecessor,
            }
            const consultStarted = yield* Clock.monotonicTimeNanos
            const consulted = yield* Effect.result(consult(activation, span))
            hookMs = elapsedMillis(consultStarted, yield* Clock.monotonicTimeNanos)
            if (consulted._tag === "Failure") {
              const error = consulted.failure
              if (
                error._tag !== "WorkflowActivationFailed" &&
                error._tag !== "WorkflowActivationRefused"
              )
                return yield* Effect.fail(error)
              const deferred = yield* defer(h, current, error)
              return deferred ? Option.some<ClaimOutcome>({ _tag: "deferred" }) : undefined
            }
            decided = consulted.success
            // Hook time doesn't eat the new owner's lease (design #302 §3, step 5).
            leaseSample = yield* sampleTime
          }
          const leaseUntil = yield* checkedInt(leaseSample.wall + settings.leaseMs, "leaseUntil")
          const due = yield* checkedInt(leaseUntil + settings.skewMs, "recoveryDue")
          const owner: Owner = {
            key,
            epoch,
            owner: ownerId,
            runId: uuid(),
            open: true,
            safeUntil: leaseUntil - settings.skewMs,
            clockAnchor: leaseSample,
            journal: { claim: lineage.journal, count: 0 },
          }
          const recovery = storage.ticket("run", key, due, { revision: h.handlerRevision })
          const park = decided._tag === "Park"
          const parkData = park ? yield* run.parkData(h.handlerRevision, decided.reason) : undefined
          const next = park
            ? ({
                ...withoutRevision(h),
                ...claimedFields(lineage),
                state: "parked",
                owner: undefined,
                epoch,
                leaseUntil: undefined,
                pending: "none",
                pendingTrace: undefined,
                failedPark: true,
                activationTrace: trace,
                lastOwner: ownerId,
                lastEnd: "parked",
              } as const)
            : ({
                ...withoutRevision(h),
                state: "running",
                owner: ownerId,
                epoch,
                leaseUntil,
                pending: "none",
                pendingTrace: undefined,
                failedPark: false,
                activationTrace: trace,
                ...claimedFields(lineage),
              } as const)
          const headerWrite = storage.hreplace(
            h,
            next,
            undefined,
            undefined,
            expired === undefined ? undefined : { expired },
          )
          const engine: readonly Write[] = park
            ? [
                headerWrite,
                e.RunResult.create({ ...key, wire, kind: "suspended", data: parkData! }),
                storage.tdelete(current, now),
              ]
            : [headerWrite, storage.tmove(current, recovery, now)]
          yield* sendBudget
          // A claim whose reply is lost has committed before `commit` returns, and is only found
          // out by a read, so the drive's cap restarts from the send.
          const restartCap = Effect.map(Clock.monotonicTimeNanos, (at) => run.restartAt?.(at))
          const attribution: { loss?: Exclude<Loss, "conflict"> } = {}
          const callers = decided.writes
          const committed = yield* commit("Claim", id, [...engine, ...callers], {
            requireBudget: park ? sendBudget : Effect.andThen(sendBudget, restartCap),
            ...(callers.length > 0 && {
              attribute: attribute(engine.length),
              attribution,
              context: hook!.services,
            }),
            ...(park && {
              resultGuard: { header: h, expected: undefined },
              payload: { entity: "RunResult", field: "data", value: parkData, internal: true },
            }),
            reconciled: park
              ? storage
                  .header("Claim", key)
                  .pipe(
                    Effect.map(
                      (actual) =>
                        Option.isSome(actual) &&
                        actual.value.state === "parked" &&
                        actual.value.epoch === epoch &&
                        actual.value.lastOwner === ownerId,
                    ),
                  )
              : readRun("Claim", key).pipe(
                  Effect.flatMap(([actual, due]) =>
                    wallMillis.pipe(
                      Effect.map(
                        (time) =>
                          hasOwner(actual, owner, time + settings.skewMs, settings.skewMs) &&
                          due?.generation === recovery.generation,
                      ),
                    ),
                  ),
                ),
          })
          if (!committed) {
            const lostAt = yield* Clock.monotonicTimeNanos
            slowestRoundTripMs = Math.max(
              slowestRoundTripMs,
              elapsedMillis(attemptStarted, lostAt) - hookMs,
            )
            const loss = attribution.loss
            if (loss === undefined) return undefined
            // Only the last attempt's loss decides; earlier ones rerun the hook on a fresh snapshot.
            // The last is the final one, or the first the remaining budget couldn't follow
            // with a backoff and another hook while keeping enough to send the deferral.
            const last = final || !(yield* affordsRetry)
            if ((loss === "caller" || loss === "ambiguous") && !last) return undefined
            if (loss !== "caller") {
              const [latest] = yield* snapshot("Claim", id, e.Execution.get(key))
              if (latest?.revision !== h.revision) return undefined
            }
            yield* Effect.annotateCurrentSpan({ "workflow.hook.decision": "failed" })
            yield* signalMetrics("Activate", "hook-failed")
            const error = new WorkflowActivationFailed({
              operation: "ActivationHook",
              target: digest,
              cause: { _tag: loss === "terminal" ? "CallerItemsRefused" : "CallerConditionsLost" },
            })
            const deferred = yield* defer(h, current, error)
            return deferred ? Option.some<ClaimOutcome>({ _tag: "deferred" }) : undefined
          }
          if (disposition) yield* signalMetrics("Activate", `predecessor-${disposition}`)
          if (park) return Option.some<ClaimOutcome>({ _tag: "parked" })
          const committedAt = yield* Clock.monotonicTimeNanos
          run.restartAt?.(committedAt)
          yield* confirmOwner(owner, "Claim")
          if (expired !== undefined) yield* signalMetrics("TakeOver", "claimed")
          return Option.some<ClaimOutcome>({
            _tag: "claimed",
            span,
            claim: {
              owner,
              recovery,
              revision: h.handlerRevision,
              trace,
              committed: committedAt,
            },
          })
        }).pipe(
          Effect.catchTag("WorkflowOwnershipLost", () =>
            Effect.succeed(Option.none<ClaimOutcome>()),
          ),
        ),
      ).pipe(
        Effect.withParentSpan(span, { captureStackTrace: false }),
        Effect.onExit((exit) =>
          Exit.isSuccess(exit) &&
          exit.value &&
          Option.isSome(exit.value) &&
          exit.value.value._tag === "claimed"
            ? Effect.void
            : Scope.close(activationScope, exit),
        ),
      )
    })
    // End capacity reporting before replay, while keeping the successful activation span open.
    const claimed = yield* operationCapacity("Claim", digest, conflicts("Claim", id, attempt)).pipe(
      Effect.provideService(SnapshotBudget, snapshotBudget),
    )
    if (Option.isNone(claimed)) return "stale" as const
    const outcome = claimed.value
    if (outcome._tag === "deferred") return "yielded" as const
    if (outcome._tag === "parked") {
      yield* run.parked(key)
      return "advanced" as const
    }
    return yield* activate(outcome.claim).pipe(
      Effect.withParentSpan(outcome.span, { captureStackTrace: false }),
    )
  }, Effect.scoped)

  const ownedSnapshot = Effect.fnUntraced(function* (name: string, owner: Owner, recovery: Ticket) {
    const [row, current] = yield* readRun(name, owner.key)
    const sampled = yield* sampleTime
    const margin = yield* sampleOwner(owner, settings, name, sampled)
    if (
      !hasOwner(row, owner, margin, settings.skewMs) ||
      current?.generation !== recovery.generation
    ) {
      return yield* lost(owner, name)
    }
    const h = yield* activeHeader(row!, name)
    return { h, current, margin, now: sampled.wall, sampled }
  })

  const renew = (owner: Owner, recovery: Ticket) =>
    operation(
      "Renew",
      target(owner.key),
      conflicts(
        "Renew",
        target(owner.key),
        Effect.gen(function* () {
          const { h, current, margin, now, sampled } = yield* ownedSnapshot(
            "Renew",
            owner,
            recovery,
          )
          const leaseUntil = yield* checkedInt(now + settings.leaseMs, "leaseUntil")
          const due = yield* checkedInt(leaseUntil + settings.skewMs, "recoveryDue")
          const next = storage.ticket("run", owner.key, due, { revision: h.handlerRevision })
          if (
            !(yield* commit(
              "Renew",
              target(owner.key),
              [
                storage.hreplace(h, { ...withoutRevision(h), leaseUntil }, owner, margin),
                storage.tmove(current, next),
              ],
              {
                reconciled: readRun("Renew", owner.key).pipe(
                  Effect.map(
                    ([actual, due]) =>
                      hasOwner(actual, owner, margin, settings.skewMs) &&
                      actual?.leaseUntil === leaseUntil &&
                      due?.generation === next.generation,
                  ),
                ),
              },
            ))
          )
            return undefined
          const confirmed = yield* sampleTime
          // A late renewal can still have moved recovery work. Retire this
          // supervisor if its previously confirmed lease already expired.
          yield* sampleOwner(owner, settings, "Renew", confirmed)
          owner.safeUntil = leaseUntil - settings.skewMs
          owner.clockAnchor = sampled
          return next
        }),
      ),
    )

  const pause = (owner: Owner, recovery: Ticket, release: Release) => {
    const block = release.kind === "block"
    const suspended =
      release.kind === "yield"
        ? undefined
        : { failed: release.kind === "block" || release.failed, data: release.data }
    const name = block ? "Block" : suspended ? "Park" : "Yield"
    return operation(
      name,
      target(owner.key),
      conflicts(
        name,
        target(owner.key),
        Effect.gen(function* () {
          const { h, current, margin, now } = yield* ownedSnapshot(name, owner, recovery)
          const park =
            suspended !== undefined &&
            h.cancel === "none" &&
            h.pending !== "explicit" &&
            (h.pending !== "automatic" || suspended.failed)
          // A block is recorded only when it parks; one requeued on a pending request is a
          // suspension like any other (design #302 §4).
          const lastEnd: Ending =
            release.kind === "yield" ? release.ending : block && park ? "blocked" : "suspended"
          const next = storage.ticket("run", owner.key, now, {
            revision: h.handlerRevision,
            readyReason: h.pending === "none" ? "handoff" : "wake",
            signalTrace: h.pendingTrace,
          })
          const committed = yield* commit(
            name,
            target(owner.key),
            [
              storage.hreplace(
                h,
                {
                  ...withoutRevision(h),
                  state: park ? "parked" : "ready",
                  owner: undefined,
                  leaseUntil: undefined,
                  // An explicit request stays for the next claim's hook, which can't park on it
                  // (design #302 §6.4). The claim clears it.
                  pending: h.pending === "explicit" ? "explicit" : "none",
                  pendingTrace: undefined,
                  failedPark: park && suspended.failed,
                  lastOwner: owner.owner,
                  lastEnd,
                },
                owner,
                margin,
              ),
              ...(park
                ? [
                    e.RunResult.create({
                      ...owner.key,
                      wire,
                      kind: "suspended",
                      data: suspended.data,
                    }),
                    storage.tdelete(current),
                  ]
                : [storage.tmove(current, next)]),
            ],
            {
              ...(park && {
                resultGuard: { header: h, expected: undefined },
                payload: {
                  entity: "RunResult",
                  field: "data",
                  value: suspended.data,
                  internal: block,
                },
              }),
              reconciled: readRun(name, owner.key).pipe(
                Effect.map(
                  ([actual, due]) =>
                    actual?.epoch === h.epoch &&
                    (park ? actual?.state === "parked" : due?.generation === next.generation),
                ),
              ),
            },
          )
          if (!committed) return undefined
          if (!park) yield* notify(next)
          return true
        }),
      ),
    )
  }

  const enterCleanup = (owner: Owner, suspending: boolean) =>
    operation(
      "EnterCooperativeCleanup",
      target(owner.key),
      conflicts(
        "EnterCooperativeCleanup",
        target(owner.key),
        Effect.gen(function* () {
          const h = yield* confirmOwner(owner, "EnterCooperativeCleanup")
          if (h.cancel === "delivering") return true
          if (!suspending || h.cancel !== "cooperative") return false
          const margin = yield* sampleOwner(owner, settings, "EnterCooperativeCleanup")
          if (
            !(yield* commit(
              "EnterCooperativeCleanup",
              target(owner.key),
              [storage.hreplace(h, { ...withoutRevision(h), cancel: "delivering" }, owner, margin)],
              {
                reconciled: storage
                  .header("EnterCooperativeCleanup", owner.key)
                  .pipe(
                    Effect.map(
                      (row) =>
                        Option.isSome(row) &&
                        row.value.cancel === "delivering" &&
                        hasOwner(row.value, owner, margin, settings.skewMs),
                    ),
                  ),
              },
            ))
          )
            return undefined
          return true
        }),
      ),
    )

  const finish = Effect.fnUntraced(function* (
    key: ExecutionKey,
    recovery: Ticket,
    kind: NonNullable<Header["terminalKind"]>,
    data: Schema.Json,
    ownership?: { readonly owner: Owner; readonly interrupted: boolean },
  ) {
    const name = ownership ? "Finish" : "SettleHardStop"
    const driverContext = yield* Effect.context()
    const digest = yield* digestTarget(target(key))
    const transition = conflicts(
      name,
      target(key),
      Effect.gen(function* () {
        const [row, current] = yield* readRun(name, key)
        if (current?.generation !== recovery.generation) {
          if (ownership) return yield* lost(ownership.owner, name)
          return false
        }
        const margin = Option.getOrUndefined(yield* sourceMargin(ownership?.owner, name))
        const now = margin === undefined ? yield* wallMillis : margin - settings.skewMs
        if (ownership) {
          if (!hasOwner(row, ownership.owner, margin!, settings.skewMs))
            return yield* lost(ownership.owner, name)
          if (row?.cancel === "delivering" && !ownership.interrupted)
            return yield* badWire(name, "Execution")
        } else {
          if (row?.state !== "hardStop" || row.epoch !== recovery.revocationEpoch)
            return yield* badWire(name, "Execution")
          if (current.due > now) return false
        }
        const h = yield* activeHeader(row!, name)
        const publish = Effect.fnUntraced(function* (activationTrace: TraceContext | undefined) {
          const forgetAt =
            settings.retentionMs === undefined
              ? undefined
              : yield* checkedInt(now + settings.retentionMs, "forgetAt")
          const inbound = storage.ticket("in", key, now)
          const outbound = storage.ticket("out", key, now)
          const forget =
            forgetAt === undefined
              ? undefined
              : storage.ticket(
                  "forget",
                  key,
                  yield* checkedInt(forgetAt + settings.skewMs, "forgetDue"),
                )
          const changed = yield* commit(
            name,
            target(key),
            [
              storage.hreplace(
                h,
                {
                  ...withoutRevision(h),
                  state: "terminal",
                  terminalKind: kind,
                  settledAt: now,
                  forgetAt,
                  owner: undefined,
                  leaseUntil: undefined,
                  pending: "none",
                  pendingTrace: undefined,
                  activationTrace,
                  cancel: "none",
                  failedPark: false,
                  inDone: false,
                  outDone: false,
                  cancelChildren: ownership?.interrupted ?? false,
                },
                ownership?.owner,
                margin,
                ownership ? undefined : { revocation: h.epoch },
              ),
              e.RunResult.create({ ...key, wire, kind, data }),
              storage.tdelete(current, ownership ? undefined : now),
              e.DueWork.create(inbound),
              e.DueWork.create(outbound),
              ...(forget ? [e.DueWork.create(forget)] : []),
            ],
            {
              resultGuard: { header: h, expected: undefined },
              payload: { entity: "RunResult", field: "data", value: data, internal: !ownership },
              reconciled: snapshot(
                name,
                target(key),
                e.Execution.get(key),
                e.RunResult.get(key).offloaded("lazy"),
              ).pipe(
                Effect.map(
                  ([actual, result]) =>
                    actual?.state === "terminal" &&
                    actual.epoch === h.epoch &&
                    actual.terminalKind === kind &&
                    result?.wire === wire &&
                    result.kind === kind,
                ),
              ),
            },
          )
          if (!changed) return undefined
          yield* observeDelivery("enqueue", 2)
          yield* notify(inbound)
          yield* notify(outbound)
          if (forget && forget.due <= now) yield* notify(forget)
          return true
        })
        if (ownership) return yield* publish(h.activationTrace)
        return yield* Effect.gen(function* () {
          const span = yield* makeActivationSpan(
            driverContext,
            digest,
            h,
            h.epoch,
            "cleanup",
            current,
            current.due,
          )
          return yield* operationSpan(name, digest, publish(traceContextOf(span))).pipe(
            Effect.withParentSpan(span, { captureStackTrace: false }),
          )
        }).pipe(Effect.scoped)
      }),
    )
    const capacity = operationCapacity(name, digest, transition)
    return yield* ownership ? operationSpan(name, digest, capacity) : capacity
  })

  const settle = (key: ExecutionKey, ticket: Ticket) =>
    finish(key, ticket, "interruptedHard", hardStopExit)

  const recordActivity = (
    owner: Owner,
    activityName: string,
    attempt: number,
    exit: Schema.Json,
  ) => {
    const key = { ...owner.key, activityName, attempt }
    return operation(
      "RecordActivity",
      target(owner.key),
      conflicts(
        "RecordActivity",
        target(owner.key),
        Effect.gen(function* () {
          const [row, recorded] = yield* snapshot(
            "RecordActivity",
            target(owner.key),
            e.Execution.get(owner.key),
            e.ActivityExit.get(key),
          )
          const claim = yield* currentClaim
          const claimGuard = claim
            ? [claimCheck(storage, claim, yield* claimUseMargin(claim, storage, "RecordActivity"))]
            : []
          const margin = yield* sampleOwner(owner, settings, "RecordActivity")
          if (!hasOwner(row, owner, margin, settings.skewMs))
            return yield* lost(owner, "RecordActivity")
          if (recorded) {
            yield* requireWire(recorded.wire, "ActivityExit")
            return recorded.exit
          }
          const created = yield* commit(
            "RecordActivity",
            target(owner.key),
            [
              ...claimGuard,
              storage.scheck(owner, margin),
              e.ActivityExit.create({ ...key, wire, exit }),
            ],
            {
              payload: { entity: "ActivityExit", field: "exit", value: exit },
              progress: owner,
              reconciled: snapshot(
                "RecordActivity",
                target(owner.key),
                e.Execution.get(owner.key),
                e.ActivityExit.get(key),
              ).pipe(
                Effect.map(
                  ([h, a]) => hasOwner(h, owner, margin, settings.skewMs) && a !== undefined,
                ),
              ),
            },
          )
          if (!created) {
            if (claim) yield* claimUseMargin(claim, storage, "RecordActivity")
            return undefined
          }
          const [committedHeader, winner] = yield* snapshot(
            "RecordActivity",
            target(owner.key),
            e.Execution.get(owner.key),
            e.ActivityExit.get(key),
          )
          if (
            !hasOwner(
              committedHeader,
              owner,
              yield* sampleOwner(owner, settings, "RecordActivity"),
              settings.skewMs,
            )
          ) {
            return yield* lost(owner, "RecordActivity")
          }
          if (claim) yield* claimUseMargin(claim, storage, "RecordActivity")
          if (!winner) return yield* badWire("RecordActivity", "ActivityExit")
          yield* requireWire(winner.wire, "ActivityExit")
          return winner.exit
        }),
      ),
    )
  }

  const readActivity = Effect.fnUntraced(function* (
    owner: Owner,
    activityName: string,
    attempt: number,
  ) {
    yield* component(activityName, 256, "activityName")
    yield* checkedInt(attempt, "attempt", 1)
    const [row, cached] = yield* snapshot(
      "Activity",
      target(owner.key),
      e.Execution.get(owner.key),
      e.ActivityExit.get({ ...owner.key, activityName, attempt }),
    )
    if (!hasOwner(row, owner, yield* sampleOwner(owner, settings, "Activity"), settings.skewMs))
      return yield* lost(owner, "Activity")
    const claim = yield* currentClaim
    if (claim) yield* claimUseMargin(claim, storage, "Activity")
    if (cached) yield* requireWire(cached.wire, "ActivityExit")
    return { h: yield* activeHeader(row!, "Activity"), cached }
  })

  return {
    admit,
    confirmOwner,
    readResult,
    wake,
    missingHeader,
    guard,
    bodyAdmission,
    admissionMargin,
    sourceMargin,
    signal,
    claim,
    renew,
    pause,
    enterCleanup,
    finish,
    settle,
    recordActivity,
    readActivity,
    pair,
  }
}

export type Execution = ReturnType<typeof execution>
