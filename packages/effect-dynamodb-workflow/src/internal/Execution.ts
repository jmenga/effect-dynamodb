import { Clock, Effect, Exit, Option, type Schema, Scope } from "effect"
import { Expression, Transaction } from "effect-dynamodb"
import {
  type DriverError,
  type ExecutionKey,
  type WorkflowDeadline,
  WorkflowExpired,
} from "../Errors.js"
import type { Disposition } from "../WorkflowDriver.js"
import type { ActiveHeader, Header, Ticket, TraceContext } from "./Definitions.js"
import { claimedFields, type Ending, type Lineage, lineageOf } from "./Predecessor.js"
import { checkedInt, component, keyOf, runLane, uuid, wire, workId } from "./Protocol.js"
import { claimCheck, claimUseMargin, currentClaim, currentClaimGuard } from "./QueueClaim.js"
import {
  activeHeader,
  conflicts,
  digestTarget,
  hasOwner,
  lost,
  type Owner,
  observeDelivery,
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
  /** The predecessor, marker and counts derived from the image this claim replaced (#302). */
  readonly lineage: Lineage
  /** Monotonic time sampled right after the claim committed: where body time starts (#302 §9). */
  readonly committed: bigint
}

/** How an owner releases its activation, and the ending the next claim reads (#302 §4). */
export type Release =
  | { readonly kind: "yield"; readonly ending: Extract<Ending, "timedYield" | "interrupt"> }
  | { readonly kind: "suspend"; readonly failed: boolean; readonly data: Schema.Json }
  | { readonly kind: "block"; readonly data: Schema.Json }

export function execution(storage: Storage) {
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

  const claim = Effect.fnUntraced(function* (
    candidate: Ticket,
    key: ExecutionKey,
    registered: (revision: string) => Effect.Effect<void, DriverError>,
    requireBudget: Effect.Effect<void, WorkflowDeadline>,
    snapshotBudget: Effect.Effect<number>,
    activate: (claim: Claim) => Effect.Effect<Disposition, DriverError>,
  ) {
    const scope = yield* Effect.scope
    const driverContext = yield* Effect.context()
    const id = target(key)
    const digest = yield* digestTarget(id)
    const attempt = Effect.gen(function* () {
      const [row, current] = yield* readRun("Claim", key)
      const sampled = yield* sampleTime
      const now = sampled.wall
      if (
        current?.generation !== candidate.generation ||
        current.kind !== "run" ||
        current.due > now
      )
        return Option.none()
      if (!row || (row.state !== "ready" && row.state !== "running"))
        return yield* badWire("Claim", "Execution")
      const h = yield* activeHeader(row, "Claim")
      yield* requireWire(h.wire, "Execution")
      if (candidate.lane !== runLane(key.workflowName, h.handlerRevision)) {
        return yield* badWire("Claim", "DueWork")
      }
      const expired = h.state === "running" ? now - settings.skewMs : undefined
      if (expired !== undefined && h.leaseUntil! > expired) return Option.none()
      yield* registered(h.handlerRevision)
      const lineage = yield* lineageOf(h)
      const epoch = yield* checkedInt(h.epoch + 1, "epoch")
      const leaseUntil = yield* checkedInt(now + settings.leaseMs, "leaseUntil")
      const due = yield* checkedInt(leaseUntil + settings.skewMs, "recoveryDue")
      const owner: Owner = {
        key,
        epoch,
        owner: uuid(),
        runId: uuid(),
        open: true,
        safeUntil: leaseUntil - settings.skewMs,
        clockAnchor: sampled,
        journal: { claim: lineage.journal, count: 0 },
      }
      const recovery = storage.ticket("run", key, due, { revision: h.handlerRevision })
      const reason =
        expired !== undefined
          ? "takeover"
          : h.cancel !== "none"
            ? "cleanup"
            : (current.readyReason ?? (h.epoch === 0 ? "run" : "handoff"))
      const activationScope = yield* Scope.fork(scope)
      const span = yield* makeActivationSpan(
        driverContext,
        digest,
        h,
        epoch,
        reason,
        current,
        expired === undefined ? current.due : h.leaseUntil! + settings.skewMs,
      ).pipe(Effect.provideService(Scope.Scope, activationScope))
      return yield* operationSpan(
        "Claim",
        digest,
        Effect.gen(function* () {
          const trace = traceContextOf(span)
          const next = {
            ...withoutRevision(h),
            state: "running",
            owner: owner.owner,
            epoch,
            leaseUntil,
            pending: "none",
            pendingTrace: undefined,
            failedPark: false,
            activationTrace: trace,
            ...claimedFields(lineage),
          } as const
          yield* requireBudget
          const committed = yield* commit(
            "Claim",
            id,
            [
              storage.hreplace(
                h,
                next,
                undefined,
                undefined,
                expired === undefined ? undefined : { expired },
              ),
              storage.tmove(current, recovery, now),
            ],
            {
              requireBudget,
              reconciled: readRun("Claim", key).pipe(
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
            },
          )
          if (!committed) return undefined
          const committedAt = yield* Clock.monotonicTimeNanos
          yield* confirmOwner(owner, "Claim")
          if (expired !== undefined) yield* signalMetrics("TakeOver", "claimed")
          return Option.some({
            span,
            claim: {
              owner,
              recovery,
              revision: h.handlerRevision,
              trace,
              lineage,
              committed: committedAt,
            },
          })
        }).pipe(Effect.catchTag("WorkflowOwnershipLost", () => Effect.succeed(Option.none()))),
      ).pipe(
        Effect.withParentSpan(span, { captureStackTrace: false }),
        Effect.onExit((exit) =>
          Exit.isSuccess(exit) && exit.value && Option.isSome(exit.value)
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
    return yield* activate(claimed.value.claim).pipe(
      Effect.withParentSpan(claimed.value.span, { captureStackTrace: false }),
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
    const lastEnd: Ending =
      release.kind === "yield" ? release.ending : block ? "blocked" : "suspended"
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
                  pending: "none",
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
