import { Effect, Option } from "effect"
import { Expression, Transaction } from "effect-dynamodb"
import { type ExecutionKey, WorkflowStorageError } from "../Errors.js"
import type { ActiveHeader, Ticket } from "./Definitions.js"
import type { Execution } from "./Execution.js"
import { checkedInt, keyOf, uuid, validateKey, workId } from "./Protocol.js"
import {
  activeHeader,
  conflicts,
  observeDelivery,
  observePins,
  operation,
  type Storage,
  sameKey,
  signalMetrics,
  storageCause,
  target,
  type Write,
  wallMillis,
  withoutRevision,
} from "./Storage.js"
import { currentTrace } from "./Tracing.js"
import { badWire } from "./Wire.js"

export function invalidCursor(error: unknown) {
  if (!(error instanceof WorkflowStorageError)) return false
  const cause = storageCause(error)
  if (!cause || typeof cause !== "object" || !("cause" in cause) || !("_tag" in cause)) return false
  if (
    cause._tag !== "ValidationError" ||
    !("operation" in cause) ||
    cause.operation !== "query.startFrom"
  )
    return false
  const detail = cause.cause
  const message =
    typeof detail === "string" ? detail : detail instanceof Error ? detail.message : undefined
  return message?.startsWith("[EDD-9094]") === true
}

type PageQuery<A, E> = {
  readonly startFrom: (cursor: string) => PageQuery<A, E>
  readonly fetch: () => Effect.Effect<
    { readonly items: readonly A[]; readonly cursor: Option.Option<string> },
    E
  >
}

export function delivery(storage: Storage, execution: Execution) {
  const { entities: e, settings, snapshot, commit } = storage
  const readJob = (name: string, key: ExecutionKey, id: string) =>
    snapshot(name, target(key), e.Execution.get(key), e.DueWork.get({ workId: id }))

  const missing = (get: Parameters<typeof Transaction.check>[0]) =>
    Transaction.check(get, Expression.condition({ attributeNotExists: "pk" }))

  const page = <A, E>(name: string, ticket: Ticket, query: PageQuery<A, E>) =>
    storage
      .read(name, ticket.workId, (ticket.cursor ? query.startFrom(ticket.cursor) : query).fetch())
      .pipe(
        Effect.map(({ items, cursor }) => {
          const next = Option.getOrUndefined(cursor)
          return next !== undefined && next === ticket.cursor
            ? { row: undefined, next: undefined, reset: true }
            : { row: items[0], next, reset: false }
        }),
        Effect.catch((error) =>
          invalidCursor(error)
            ? Effect.succeed({ row: undefined, next: undefined, reset: true as const })
            : Effect.fail(error),
        ),
        Effect.tap((page) => (page.reset ? signalMetrics(name, "cursorReset") : Effect.void)),
      )

  const advance = (job: Ticket, next: string | undefined, stage = job.stage): Ticket => ({
    ...job,
    generation: uuid(),
    cursor: next,
    stage,
  })

  function reconcile(name: string, key: ExecutionKey, job: Ticket, flag?: "inDone" | "outDone") {
    return readJob(name, key, job.workId).pipe(
      Effect.map(([h, next]) =>
        next
          ? next.generation !== job.generation
          : flag
            ? h?.[flag] === true || h?.state === "forgotten"
            : h?.state === "forgotten",
      ),
    )
  }

  const inbound = Effect.fnUntraced(function* (h: ActiveHeader, job: Ticket, now: number) {
    const p = yield* page(
      "DeliverInbound",
      job,
      e.ParentOf.primary(keyOf(h.workflowName, h.executionId))
        .consistentRead()
        .limit(1)
        .pageSize(1),
    )
    const continuation = p.reset || p.next ? advance(job, p.next) : undefined
    if (!p.row) return { actions: [], continuation }
    const parentKey = keyOf(p.row.parentWorkflow, p.row.parentId)
    if (sameKey(h, parentKey)) return yield* badWire("DeliverInbound", "ParentOf")
    const link = e.ParentOf.get(p.row)
    const [parent, actual] = yield* snapshot(
      "DeliverInbound",
      job.workId,
      e.Execution.get(parentKey),
      link,
    )
    if (!actual) return { actions: [missing(link)], continuation }
    if (actual.linkId !== p.row.linkId) return yield* badWire("DeliverInbound", "ParentOf")
    if (!parent || parent.state === "forgotten")
      return yield* badWire("DeliverInbound", "Execution")
    const check = Transaction.check(link, Expression.condition({ eq: { linkId: actual.linkId } }))
    if (parent.state === "terminal" || parent.state === "hardStop") {
      return { actions: [check, storage.hcheck(parent)], continuation }
    }
    const plan = execution.wake(yield* activeHeader(parent, "DeliverInbound"), now, "automatic", {
      signalTrace: yield* currentTrace,
    })
    return { ...plan, actions: [check, ...plan.actions], continuation }
  })

  const outbound = Effect.fnUntraced(function* (h: ActiveHeader, job: Ticket, now: number) {
    const p = yield* page(
      "ReleaseOutbound",
      job,
      e.ChildOf.primary(keyOf(h.workflowName, h.executionId)).consistentRead().limit(1).pageSize(1),
    )
    const continuation = p.reset || p.next ? advance(job, p.next) : undefined
    if (!p.row) return { actions: [], continuation }
    const childKey = keyOf(p.row.childWorkflow, p.row.childId)
    if (sameKey(h, childKey)) return yield* badWire("ReleaseOutbound", "ChildOf")
    const pair = execution.pair(h, childKey)
    const inGet = e.ParentOf.get(pair.inbound)
    const outGet = e.ChildOf.get(pair.outbound)
    const [child, a, b] = yield* snapshot(
      "ReleaseOutbound",
      job.workId,
      e.Execution.get(childKey),
      inGet,
      outGet,
    )
    if (!a && !b) return { actions: [missing(inGet), missing(outGet)], continuation }
    if (a?.linkId !== p.row.linkId || b?.linkId !== p.row.linkId)
      return yield* badWire("ReleaseOutbound", "ChildOf")
    if (!child || child.state === "forgotten") return yield* badWire("ReleaseOutbound", "Execution")
    const c = yield* activeHeader(child, "ReleaseOutbound")
    if (c.pins === 0) return yield* badWire("ReleaseOutbound", "Execution")
    const plan =
      h.cancelChildren && c.state !== "terminal" && c.state !== "hardStop"
        ? execution.wake(c, now, "explicit", {
            cancel: true,
            releasePin: true,
            signalTrace: yield* currentTrace,
          })
        : {
            actions: [
              storage.hreplace(
                c,
                { ...withoutRevision(c), pins: c.pins - 1 },
                undefined,
                undefined,
                { pin: true },
              ),
            ],
          }
    return {
      ...plan,
      actions: [
        e.ParentOf.delete(pair.inbound).condition({ linkId: a.linkId }),
        e.ChildOf.delete(pair.outbound).condition({ linkId: b.linkId }),
        ...plan.actions,
      ],
      continuation,
      pins: c.pins - 1,
    }
  })

  const deliver = (key: ExecutionKey, candidate: Ticket) => {
    const flag = candidate.kind === "in" ? "inDone" : "outDone"
    const name = flag === "inDone" ? "DeliverInbound" : "ReleaseOutbound"
    return operation(
      name,
      target(key),
      conflicts(
        name,
        target(key),
        Effect.gen(function* () {
          const [row, job] = yield* readJob(name, key, candidate.workId)
          const now = yield* wallMillis
          if (job?.generation !== candidate.generation || job.due > now) return false
          if (row?.state !== "terminal" || row[flag]) return yield* badWire(name, "Execution")
          const h = yield* activeHeader(row, name)
          const backlog = Number(!h.inDone) + Number(!h.outDone)
          yield* observeDelivery("observe", backlog)
          yield* observePins("observe", h.pins)
          const plan = yield* flag === "inDone" ? inbound(h, job, now) : outbound(h, job, now)
          const outer: readonly Write[] = plan.continuation
            ? [storage.hcheck(h), storage.tmove(job, plan.continuation, now)]
            : [
                storage.hreplace(h, { ...withoutRevision(h), [flag]: true }),
                storage.tdelete(job, now),
              ]
          if (
            !(yield* commit(name, job.workId, [...outer, ...plan.actions], {
              resultGuard: "resultGuard" in plan ? plan.resultGuard : undefined,
              reconciled: reconcile(name, key, job, flag),
            }))
          )
            return undefined
          if ("pins" in plan && typeof plan.pins === "number")
            yield* observePins("release", plan.pins)
          if (!plan.continuation) yield* observeDelivery("complete", backlog - 1)
          if ("hint" in plan && plan.hint) yield* storage.notify(plan.hint)
          if (plan.continuation) yield* storage.notify(plan.continuation)
          return true
        }),
      ),
    )
  }

  const forget = (key: ExecutionKey, candidate?: Ticket) =>
    operation(
      "Forget",
      target(key),
      conflicts(
        "Forget",
        target(key),
        Effect.gen(function* () {
          yield* validateKey(key)
          const [row, job] = yield* readJob("Forget", key, workId("forget", key))
          if (!row) return "absent" as const
          if (row.state === "forgotten") return "forgotten" as const
          const now = yield* wallMillis
          if (candidate && (job?.generation !== candidate.generation || job.due > now))
            return "ineligible" as const
          if (
            row.state !== "terminal" ||
            row.forgetAt === undefined ||
            row.forgetAt > now - settings.skewMs
          ) {
            return "ineligible" as const
          }
          const h = yield* activeHeader(row, "Forget")
          if (!job || job.kind !== "forget") return yield* badWire("Forget", "DueWork")
          if (h.pins !== 0 || !h.inDone || !h.outDone) {
            if (!candidate) return "ineligible" as const
            const next = {
              ...job,
              generation: uuid(),
              due: yield* checkedInt(now + 60000, "forgetRevisit"),
            }
            if (
              !(yield* commit(
                "Forget",
                target(key),
                [storage.hcheck(h), storage.tmove(job, next, now)],
                { reconciled: reconcile("Forget", key, job) },
              ))
            )
              return undefined
            return "deferred" as const
          }
          const kind = h.terminalKind
          if (!kind) return yield* badWire("Forget", "RunResult")
          const collect = storage.ticket("collect", key, now, { stage: "invocation" })
          if (
            !(yield* commit(
              "Forget",
              target(key),
              [
                storage.hreplace(h, { ...key, state: "forgotten" }, undefined, undefined, {
                  forget: now - settings.skewMs,
                }),
                storage.deleteResult(key, kind),
                storage.tdelete(job, candidate ? now : undefined),
                e.DueWork.create(collect),
              ],
              {
                resultGuard: { header: h, expected: kind },
                reconciled: storage
                  .header("Forget", key)
                  .pipe(Effect.map((row) => Option.isSome(row) && row.value.state === "forgotten")),
              },
            ))
          )
            return undefined
          yield* storage.notify(collect)
          return "marked" as const
        }),
      ),
    )

  const collect = (key: ExecutionKey, candidate: Ticket) =>
    operation(
      "Collect",
      target(key),
      conflicts(
        "Collect",
        target(key),
        Effect.gen(function* () {
          const [row, job] = yield* readJob("Collect", key, candidate.workId)
          const now = yield* wallMillis
          if (job?.generation !== candidate.generation || job.due > now) return false
          if (row?.state !== "forgotten") return yield* badWire("Collect", "Execution")
          const actions: Write[] = [storage.hcheck(row)]
          let continuation: Ticket | undefined
          switch (job.stage) {
            case "invocation":
              actions.push(e.Invocation.delete(key))
              continuation = advance(job, undefined, "activity")
              break
            case "activity": {
              const p = yield* page(
                "Collect",
                job,
                e.ActivityExit.primary(key)
                  .consistentRead()
                  .limit(1)
                  .pageSize(1)
                  .select((t) => [t.activityName, t.attempt] as const),
              )
              if (!p.reset && p.row) {
                const { activityName, attempt } = p.row
                if (typeof activityName !== "string" || typeof attempt !== "number")
                  return yield* badWire("Collect", "ActivityExit")
                actions.push(e.ActivityExit.delete({ ...key, activityName, attempt }))
              }
              continuation = advance(job, p.next, p.reset || p.next ? "activity" : "signal")
              break
            }
            case "signal": {
              const p = yield* page(
                "Collect",
                job,
                e.SignalReceipt.primary(key)
                  .consistentRead()
                  .limit(1)
                  .pageSize(1)
                  .select((t) => [t.signalId] as const),
              )
              if (!p.reset && p.row) {
                const { signalId } = p.row
                if (typeof signalId !== "string") return yield* badWire("Collect", "SignalReceipt")
                actions.push(e.SignalReceipt.delete({ ...key, signalId }))
              }
              continuation = advance(job, p.next, p.reset || p.next ? "signal" : "deferred")
              break
            }
            case "deferred": {
              const p = yield* page(
                "Collect",
                job,
                e.DeferredExit.primary(key)
                  .consistentRead()
                  .limit(1)
                  .pageSize(1)
                  .select((t) => [t.deferredName] as const),
              )
              if (!p.reset && p.row) {
                const { deferredName } = p.row
                if (typeof deferredName !== "string")
                  return yield* badWire("Collect", "DeferredExit")
                actions.push(e.DeferredExit.delete({ ...key, deferredName }))
              }
              continuation = advance(job, p.next, p.reset || p.next ? "deferred" : "clock")
              break
            }
            case "clock": {
              const p = yield* page(
                "Collect",
                job,
                e.ClockEntry.primary(key).consistentRead().limit(1).pageSize(1),
              )
              if (!p.reset && p.row) {
                const ticketKey = { workId: workId("clock", key, p.row.clockName) }
                const [clockTicket] = yield* snapshot(
                  "Collect",
                  job.workId,
                  e.DueWork.get(ticketKey),
                )
                actions.push(
                  e.ClockEntry.delete(p.row),
                  clockTicket ? storage.tdelete(clockTicket) : missing(e.DueWork.get(ticketKey)),
                )
              }
              continuation = advance(job, p.next, p.reset || p.next ? "clock" : "in")
              break
            }
            case "in":
            case "out": {
              const p =
                job.stage === "in"
                  ? yield* page(
                      "Collect",
                      job,
                      e.ParentOf.primary(key).consistentRead().limit(1).pageSize(1),
                    )
                  : yield* page(
                      "Collect",
                      job,
                      e.ChildOf.primary(key).consistentRead().limit(1).pageSize(1),
                    )
              if (p.row)
                return yield* badWire("Collect", job.stage === "in" ? "ParentOf" : "ChildOf")
              if (p.next || p.reset) continuation = advance(job, p.next)
              else if (job.stage === "in") continuation = advance(job, undefined, "out")
              break
            }
            default:
              return yield* badWire("Collect", "DueWork")
          }
          actions.push(
            continuation ? storage.tmove(job, continuation, now) : storage.tdelete(job, now),
          )
          if (
            !(yield* commit("Collect", job.workId, actions, {
              reconciled: reconcile("Collect", key, job),
            }))
          )
            return undefined
          if (continuation) yield* storage.notify(continuation)
          return true
        }),
      ),
    )

  return { deliver, forget, collect }
}

export type Delivery = ReturnType<typeof delivery>
