import { it } from "@effect/vitest"
import { Cause, Effect, Exit, Layer, Option } from "effect"
import { DurableDeferred } from "effect/workflow"
import { Table } from "effect-dynamodb"
import { expect } from "vitest"
import { DynamoWorkflow } from "../src/index.js"
import { workId } from "../src/internal/Protocol.js"
import { describeConnected, fixture, until } from "./helpers/Connected.js"
import { clientLayer, type Item, layout, timings } from "./helpers/ConnectedClient.js"
import { AppTable, accountId, appDb, History, type HookCall } from "./helpers/HookApp.js"
import { worker } from "./helpers/Processes.js"
import { Callback, Job, routes } from "./helpers/WorkerWorkflows.js"

type Process = Effect.Success<ReturnType<typeof worker>>

/** The workflow table, plus the application table the hook's items write (design #302 §14). */
const setup = () =>
  Effect.gen(function* () {
    const env = yield* fixture(DynamoWorkflow.makeStore(layout), { ...timings, routes })
    const appTable = `wf302-app-${crypto.randomUUID()}`
    yield* Effect.acquireRelease(
      env.raw.createTable({
        TableName: appTable,
        BillingMode: "PAY_PER_REQUEST",
        ...Table.definition(AppTable),
      }),
      () => env.raw.deleteTable({ TableName: appTable }).pipe(Effect.orDie),
    )
    const app = Layer.merge(clientLayer, AppTable.layer({ name: appTable }))
    /** Every application row, read raw, so a duplicate or a stray row shows. */
    const appRows = env.raw
      .scan({ TableName: appTable, ConsistentRead: true })
      .pipe(Effect.map((page) => (page.Items ?? []) as Item[]))
    /** One accounting row, read back through the application's own client. */
    const account = (executionId: string, kind: "account" | "park", epoch: number) =>
      appDb.pipe(
        Effect.flatMap((db) =>
          db.entities.Accounts.get({ id: accountId(executionId), kind, epoch }),
        ),
        Effect.provide(app),
      )
    const hooked = (command: Omit<Parameters<typeof worker>[1], "appTable">) =>
      worker(env.name, { ...command, appTable })
    const start = (id: string, mode: string) =>
      Effect.gen(function* () {
        const starter = yield* worker(env.name, { action: "start", id, mode, value: id })
        const executionId = String((yield* starter.wait("done")).value)
        yield* starter.kill
        return executionId
      })
    const expire = (header: Item) =>
      until(
        Effect.sync(() => Date.now()),
        (now) => now > Number(header.leaseUntil?.N) + timings.skewMs,
      )
    const events = (id: string) =>
      History.read({ id }, { consistentRead: true }).pipe(
        Effect.map((rows) => rows.map((row) => row.data.value)),
        Effect.provide(app),
      )
    return { ...env, appRows, account, hooked, start, expire, events }
  })

const hooks = (process: Process) =>
  process.events.filter(({ name }) => name === "hook").map(({ value }) => value as HookCall)
const handled = (process: Process) => process.events.filter(({ name }) => name === "handler")

describeConnected("The activation hook across OS processes", () => {
  it.live("fences a stopped body's append after another process records its loss", () =>
    Effect.gen(function* () {
      const env = yield* setup()
      const id = yield* env.start("stopped", "plain")
      const a = yield* env.hooked({
        action: "drive",
        hook: "append",
        hint: yield* env.run(Job._tag, id),
        sink: true,
        frozenTime: Date.now(),
      })
      yield* a.wait("hold")
      const first = hooks(a)[0]!
      expect(first.epoch).toBe(1)
      const header = yield* env.header(id)
      expect(header.owner?.S).toBe(first.owner)
      yield* env.expire(header)
      const b = yield* env.hooked({
        action: "drive",
        hook: "append",
        hint: yield* env.run(Job._tag, id),
        sink: true,
      })
      yield* b.wait("hold")
      const second = hooks(b)[0]!
      expect(second).toMatchObject({
        epoch: 2,
        predecessor: { disposition: "ownerDeath", epoch: 1, owner: first.owner },
      })
      const claims = [`claim:${first.owner}`, `ownerDeath:${first.owner}`]
      expect(yield* env.events(id)).toEqual(claims)
      yield* a.release("hold")
      expect((yield* a.wait("fenced")).value).toEqual({
        epoch: 1,
        owner: first.owner,
        result: "AdditionalItemConditionFailed",
      })
      yield* b.release("hold")
      expect((yield* b.wait("fenced")).value).toEqual({
        epoch: 2,
        owner: second.owner,
        result: "committed",
      })
      expect((yield* b.wait("done")).value).toBe("advanced")
      expect(yield* env.events(id)).toEqual([...claims, `body:${second.owner}`])
    }).pipe(Effect.scoped),
  )

  it.live("keeps a claim append once when its process dies before receiving the reply", () =>
    Effect.gen(function* () {
      const env = yield* setup()
      const id = yield* env.start("lost-reply", "plain")
      const a = yield* env.hooked({
        action: "drive",
        hint: yield* env.run(Job._tag, id),
        hook: "append",
        barrier: { at: "after", transition: "claim" },
      })
      expect((yield* a.wait("barrier")).value).toBe(3)
      expect(yield* a.kill).toBe("SIGKILL")
      const owner = hooks(a)[0]!.owner
      const header = yield* env.header(id)
      expect(header.owner?.S).toBe(owner)
      expect(yield* env.events(id)).toEqual([`claim:${owner}`])
      yield* env.expire(header)
      const b = yield* env.hooked({
        action: "drive",
        hint: yield* env.run(Job._tag, id),
        hook: "append",
      })
      expect((yield* b.wait("done")).value).toBe("advanced")
      expect(hooks(b)).toMatchObject([
        {
          reason: "takeover",
          epoch: 2,
          predecessor: { owner, epoch: 1, disposition: "ownerDeath" },
        },
      ])
      expect(yield* env.events(id)).toEqual([
        `claim:${owner}`,
        `ownerDeath:${owner}`,
        `body:${hooks(b)[0]!.owner}`,
      ])
    }).pipe(Effect.scoped),
  )

  it.live(
    "accounts for each dead owner exactly once, through a claimer killed before its send and one killed after its claim",
    () =>
      Effect.gen(function* () {
        const env = yield* setup()
        const id = yield* env.start("dead-owners", "hold")

        // A runs its body to the hold and dies there.
        const a = yield* env.hooked({
          action: "drive",
          hint: yield* env.run(Job._tag, id),
          hook: "account",
          sink: true,
        })
        yield* a.wait("hold")
        expect(yield* a.kill).toBe("SIGKILL")
        expect(hooks(a)).toMatchObject([{ reason: "run", epoch: 1, predecessor: null }])
        const afterA = yield* env.header(id)
        const ownerA = afterA.owner?.S
        expect(ownerA).toBe(hooks(a)[0]!.owner)
        yield* env.expire(afterA)

        // B's hook has run and B dies before sending its claim.
        const b = yield* env.hooked({
          action: "drive",
          hint: yield* env.run(Job._tag, id),
          hook: "account",
          barrier: { at: "before", transition: "claim" },
        })
        // The engine's two items and the hook's one, not yet sent.
        expect((yield* b.wait("barrier")).value).toBe(3)
        expect(yield* b.kill).toBe("SIGKILL")
        const deadA = { owner: ownerA, epoch: 1, disposition: "ownerDeath" }
        expect(hooks(b)).toMatchObject([
          { reason: "takeover", epoch: 2, stalls: [1, 0], predecessor: deadA },
        ])
        expect(yield* env.appRows).toHaveLength(0)
        expect((yield* env.header(id)).revision?.N).toBe(afterA.revision?.N)

        // C reports A again, and its claim commits A's row with it; C dies after the claim.
        const c = yield* env.hooked({
          action: "drive",
          hint: yield* env.run(Job._tag, id),
          hook: "account",
          barrier: { at: "after", transition: "claim" },
        })
        expect((yield* c.wait("barrier")).value).toBe(3)
        const afterC = yield* env.header(id)
        expect(yield* c.kill).toBe("SIGKILL")
        // B committed nothing, so C sees the same count.
        expect(hooks(c)).toMatchObject([
          { reason: "takeover", epoch: 2, stalls: [1, 0], predecessor: deadA },
        ])
        expect(hooks(c)[0]!.owner).not.toBe(hooks(b)[0]!.owner)
        expect(afterC.owner?.S).toBe(hooks(c)[0]!.owner)
        expect(afterC.epoch?.N).toBe("2")
        expect(yield* env.appRows).toHaveLength(1)
        yield* env.expire(afterC)

        // D reports only C, runs the body to the end and accounts for C.
        const d = yield* env.hooked({
          action: "drive",
          hint: yield* env.run(Job._tag, id),
          hook: "account",
          sink: true,
        })
        yield* d.wait("hold")
        yield* d.release("hold")
        expect((yield* d.wait("done")).value).toBe("advanced")
        expect(hooks(d)).toMatchObject([
          {
            reason: "takeover",
            epoch: 3,
            stalls: [2, 0],
            predecessor: { owner: afterC.owner?.S, epoch: 2, disposition: "ownerDeath" },
          },
        ])
        expect((yield* env.header(id)).state?.S).toBe("terminal")

        const rows = yield* env.appRows
        expect(rows).toHaveLength(2)
        // The application table escapes its keys: the space and "#" in the id are kept apart.
        for (const row of rows) expect(row.pk?.S).toContain("run%20%23")
        expect(yield* env.account(id, "account", 1)).toMatchObject({
          owner: ownerA,
          disposition: "ownerDeath",
        })
        expect(yield* env.account(id, "account", 2)).toMatchObject({
          owner: afterC.owner?.S,
          disposition: "ownerDeath",
        })
      }).pipe(Effect.scoped),
  )

  it.live(
    "keeps a park through a stale hint, a scheduled sweep and a completed deferred until a resume",
    () =>
      Effect.gen(function* () {
        const env = yield* setup()
        const id = yield* env.start("parked", "wait")
        const hint = yield* env.run(Job._tag, id)
        const parker = yield* env.hooked({
          action: "drive",
          hint,
          hook: "park",
          barrier: { at: "after", transition: "parkClaim" },
        })
        // The header, the result and the ticket's delete, with the hook's row.
        expect((yield* parker.wait("barrier")).value).toBe(4)
        yield* parker.release("barrier")
        expect((yield* parker.wait("done")).value).toBe("advanced")
        expect(hooks(parker)).toMatchObject([{ reason: "run", epoch: 1, predecessor: null }])
        expect(handled(parker)).toHaveLength(0)
        const parked = yield* env.header(id)
        expect(parked).toMatchObject({
          state: { S: "parked" },
          failedPark: { BOOL: true },
          lastEnd: { S: "parked" },
          epoch: { N: "1" },
          cancel: { S: "none" },
        })
        expect(yield* env.account(id, "park", 1)).toMatchObject({
          owner: hooks(parker)[0]!.owner,
        })

        // Another process completes the deferred, drives the stale hint and sweeps.
        yield* DurableDeferred.succeed(Callback, {
          token: DurableDeferred.tokenFromExecutionId(Callback, { workflow: Job, executionId: id }),
          value: "answered",
        }).pipe(Effect.provide(env.backend()))
        const stale = yield* env.hooked({ action: "drive", hint, hook: "account" })
        expect((yield* stale.wait("done")).value).toBe("stale")
        const sweep = yield* env.hooked({ action: "scheduled", hook: "account" })
        yield* sweep.wait("done")
        for (const process of [stale, sweep]) {
          expect(hooks(process)).toHaveLength(0)
          expect(handled(process)).toHaveLength(0)
        }
        expect(yield* env.header(id)).toMatchObject({
          state: { S: "parked" },
          revision: { N: parked.revision?.N },
        })

        // A resume from a third process; the hook is consulted again and the body runs.
        yield* Job.resume(id).pipe(Effect.provide(env.backend()))
        const resumed = yield* env.hooked({
          action: "drive",
          hint: yield* env.run(Job._tag, id),
          hook: "account",
        })
        expect((yield* resumed.wait("done")).value).toBe("advanced")
        expect(hooks(resumed)).toMatchObject([
          {
            reason: "wake",
            epoch: 2,
            cancelling: false,
            predecessor: { owner: hooks(parker)[0]!.owner, epoch: 1, disposition: "parked" },
          },
        ])
        expect(handled(resumed)).toHaveLength(1)
        expect(yield* env.header(id)).toMatchObject({
          state: { S: "terminal" },
          terminalKind: { S: "complete" },
        })
        expect(resumed.events.find(({ name }) => name === "done")?.value).toBe("advanced")
        expect(yield* env.appRows).toHaveLength(2)
        expect(yield* env.account(id, "account", 1)).toMatchObject({ disposition: "parked" })
      }).pipe(Effect.scoped),
  )

  it.live(
    "parks again during a cooperative interrupt, keeping it pending, and runs compensation after a resume",
    () =>
      Effect.gen(function* () {
        const env = yield* setup()
        const id = yield* env.start("cancelled", "cleanup")
        const parker = yield* env.hooked({
          action: "drive",
          hint: yield* env.run(Job._tag, id),
          hook: "park",
        })
        expect((yield* parker.wait("done")).value).toBe("advanced")
        expect(handled(parker)).toHaveLength(0)
        expect((yield* env.header(id)).lastEnd?.S).toBe("parked")
        yield* Job.interrupt(id).pipe(Effect.provide(env.backend()))
        expect(yield* env.header(id)).toMatchObject({
          state: { S: "ready" },
          cancel: { S: "cooperative" },
        })

        // The cleanup claim's hook parks again: the cancellation stays pending, nothing runs.
        const again = yield* env.hooked({
          action: "drive",
          hint: yield* env.run(Job._tag, id),
          hook: "park",
        })
        expect((yield* again.wait("done")).value).toBe("advanced")
        expect(hooks(again)).toMatchObject([
          { reason: "cleanup", epoch: 2, cancelling: true, predecessor: { disposition: "parked" } },
        ])
        expect(handled(again)).toHaveLength(0)
        expect(yield* env.header(id)).toMatchObject({
          state: { S: "parked" },
          failedPark: { BOOL: true },
          cancel: { S: "cooperative" },
          epoch: { N: "2" },
        })

        // A resume leads to a cleanup claim; the hook continues and compensation runs.
        yield* Job.resume(id).pipe(Effect.provide(env.backend()))
        const cleaning = yield* env.hooked({
          action: "drive",
          hint: yield* env.run(Job._tag, id),
          hook: "account",
        })
        expect((yield* cleaning.wait("done")).value).toBe("advanced")
        expect(hooks(cleaning)).toMatchObject([
          { reason: "cleanup", epoch: 3, cancelling: true, predecessor: { disposition: "parked" } },
        ])
        expect(cleaning.events.filter(({ name }) => name === "cleanup")).toHaveLength(1)
        expect(cleaning.events.filter(({ name }) => name === "callback-body")).toHaveLength(0)
        expect((yield* env.header(id)).state?.S).toBe("terminal")
        expect(yield* env.appRows).toHaveLength(3)
      }).pipe(Effect.scoped),
  )

  it.live("settles a hard interrupt of a parked execution without calling the hook", () =>
    Effect.gen(function* () {
      const env = yield* setup()
      const id = yield* env.start("revoked", "wait")
      const parker = yield* env.hooked({
        action: "drive",
        hint: yield* env.run(Job._tag, id),
        hook: "park",
      })
      expect((yield* parker.wait("done")).value).toBe("advanced")
      expect(handled(parker)).toHaveLength(0)
      expect(yield* env.header(id)).toMatchObject({
        state: { S: "parked" },
        failedPark: { BOOL: true },
        lastEnd: { S: "parked" },
      })
      const revoke = yield* env.hooked({ action: "revoke", id, noHandler: true, hook: "account" })
      yield* revoke.wait("done")
      expect(hooks(revoke)).toHaveLength(0)
      expect((yield* env.header(id)).state?.S).toBe("hardStop")
      const settle = yield* env.hooked({
        action: "drive",
        hint: yield* env.ticket(workId("settle", { workflowName: Job._tag, executionId: id })),
        noHandler: true,
        hook: "account",
      })
      expect((yield* settle.wait("done")).value).toBe("advanced")
      expect(hooks(settle)).toHaveLength(0)
      expect((yield* env.header(id)).state?.S).toBe("terminal")
      yield* Effect.gen(function* () {
        const result = Option.getOrThrow(yield* Job.poll(id))
        expect(
          result._tag === "Complete" &&
            Exit.isFailure(result.exit) &&
            Cause.hasInterruptsOnly(result.exit.cause),
        ).toBe(true)
      }).pipe(Effect.provide(env.backend()))
      expect(yield* env.appRows).toHaveLength(1)
    }).pipe(Effect.scoped),
  )

  it.live(
    "calls the hook on the takeover replay after a kill past RecordActivity, the activity running once",
    () =>
      Effect.gen(function* () {
        const env = yield* setup()
        const id = yield* env.start("replayed", "apply")
        const first = yield* env.hooked({
          action: "drive",
          hint: yield* env.run(Job._tag, id),
          hook: "account",
          sink: true,
          barrier: { at: "after", transition: "record" },
        })
        const applied = yield* first.wait("apply")
        yield* first.release("apply")
        yield* first.wait("barrier")
        expect(yield* first.kill).toBe("SIGKILL")
        expect(hooks(first)).toMatchObject([{ reason: "run", epoch: 1, predecessor: null }])
        expect(yield* env.rows("ActivityExit")).toHaveLength(1)
        const stopped = yield* env.header(id)
        yield* env.expire(stopped)

        const second = yield* env.hooked({
          action: "drive",
          hint: yield* env.run(Job._tag, id),
          hook: "account",
          sink: true,
        })
        expect((yield* second.wait("done")).value).toBe("advanced")
        expect(hooks(second)).toMatchObject([
          {
            reason: "takeover",
            epoch: 2,
            predecessor: { owner: stopped.owner?.S, epoch: 1, disposition: "ownerDeath" },
          },
        ])
        // The external sink saw the activity once: the replay used the recorded exit.
        expect(second.events.filter(({ name }) => name === "apply")).toHaveLength(0)
        expect(applied.attempt).toBe(1)
        expect(handled(second)).toHaveLength(1)
        expect(yield* env.rows("ActivityExit")).toHaveLength(1)
        expect((yield* env.header(id)).state?.S).toBe("terminal")
        expect(yield* env.account(id, "account", 1)).toMatchObject({
          owner: stopped.owner?.S,
          disposition: "ownerDeath",
        })
      }).pipe(Effect.scoped),
  )

  it.live("defers a failing hook's ticket, which the due index returns only after retryMs", () =>
    Effect.gen(function* () {
      const env = yield* setup()
      const retryMs = 10_000
      const id = yield* env.start("deferred", "plain")
      const hint = yield* env.run(Job._tag, id)
      const before = yield* env.header(id)
      const failing = yield* env.hooked({ action: "drive", hint, hook: "fail", retryMs })
      expect((yield* failing.wait("done")).value).toBe("yielded")
      expect(hooks(failing)).toHaveLength(1)
      expect(handled(failing)).toHaveLength(0)
      expect(yield* env.header(id)).toMatchObject({
        state: { S: "ready" },
        revision: { N: before.revision?.N },
      })
      const ticket = (yield* env.rows("DueWork")).find((row) => row.kind?.S === "run")!
      const due = Number(ticket.due?.N)
      expect(ticket.generation?.S ?? ticket.generation?.N).not.toBe(String(hint.generation))

      // Not due yet: a sweep finds nothing and calls no hook.
      const early = yield* env.hooked({ action: "scheduled", hook: "account", retryMs })
      yield* early.wait("done")
      expect(Date.now()).toBeLessThan(due)
      expect(hooks(early)).toHaveLength(0)
      expect((yield* env.header(id)).state?.S).toBe("ready")

      // Once due, the index returns it and a sweep claims it.
      yield* until(
        Effect.sync(() => Date.now()),
        (now) => now > due + timings.skewMs,
        retryMs + 5_000,
      )
      const late = yield* env.hooked({ action: "scheduled", hook: "account", retryMs })
      yield* late.wait("done")
      expect(hooks(late)).toMatchObject([{ reason: "run", epoch: 1, predecessor: null }])
      expect(handled(late)).toHaveLength(1)
      expect((yield* env.header(id)).state?.S).toBe("terminal")
    }).pipe(Effect.scoped),
  )
})
