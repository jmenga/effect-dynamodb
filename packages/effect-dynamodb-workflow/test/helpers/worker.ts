import node from "node:process"
import { Cause, Clock, Effect, Exit, Layer, ManagedRuntime, Option, Tracer } from "effect"
import { DurableQueue, WorkflowEngine } from "effect/workflow"
import { DynamoClient } from "effect-dynamodb"
import {
  ActivationHook,
  DynamoWorkflow,
  type Hint,
  Lambda,
  type SweepOptions,
  WorkflowDriver,
} from "../../src/index.js"
import { clientLayer, intercept, layout, puts, type Request, timings } from "./ConnectedClient.js"
import { frozenAt } from "./ControlledClock.js"
import { AppTable, decide, History, type HookMode, hookCall } from "./HookApp.js"
import { Recorded } from "./HookStreams.js"
import { recordedSpan, recordingTracer } from "./RecordingTracer.js"
import { type Event, handler, Job, Jobs, routes } from "./WorkerWorkflows.js"

export type Barrier = {
  readonly executionId?: string
  readonly at: "before" | "after"
  readonly transition:
    | "start"
    | "claim"
    | "renew"
    | "record"
    | "park"
    | "parkClaim"
    | "finish"
    | "signal"
    | "hardStop"
    | "delivery"
    | "ack"
    | "collect"
}

export type Command = {
  readonly table: string
  readonly action: "start" | "drive" | "scheduled" | "revoke" | "queue"
  readonly id?: string
  readonly mode?: string
  readonly value?: string
  readonly hint?: Hint
  readonly barrier?: Barrier
  readonly sink?: boolean
  readonly retentionMs?: number
  readonly revision?: string
  readonly noHandler?: boolean
  readonly frozenTime?: number
  readonly layout?: DynamoWorkflow.Layout
  readonly sweep?: SweepOptions
  readonly trace?: boolean
  /** Configures `activation` with this hook, its items on the application table `appTable`. */
  readonly hook?: HookMode
  readonly appTable?: string
  readonly retryMs?: number
}

function matches(request: Request, transition: Barrier["transition"]) {
  switch (transition) {
    case "start":
      return puts(request, "Invocation").length > 0
    case "claim":
    case "renew":
      return puts(request, "Execution").some((row) => row.state?.S === "running")
    case "record":
      return puts(request, "ActivityExit").length > 0
    case "park":
      return puts(request, "Execution").some((row) => row.state?.S === "parked")
    case "parkClaim":
      // A hook park goes straight from the claim to parked (design #302 §6.2).
      return puts(request, "Execution").some(
        (row) => row.state?.S === "parked" && row.lastEnd?.S === "parked",
      )
    case "finish":
      return puts(request, "RunResult").some((row) => row.kind?.S === "complete")
    case "signal":
      return puts(request, "DeferredExit").length > 0
    case "hardStop":
      return puts(request, "Execution").some((row) => row.state?.S === "hardStop")
    case "delivery":
      return (
        puts(request, "DueWork").some((row) => ["in", "out"].includes(row.kind?.S ?? "")) ||
        puts(request, "Execution").some((row) => row.inDone?.BOOL || row.outDone?.BOOL)
      )
    case "ack":
      return puts(request, "QueueItem").some((row) => row.state?.S === "completed")
    case "collect":
      return (request.TransactItems ?? []).some(({ Delete }) => Delete !== undefined)
  }
}

// Node's IPC is treated as an external coordinator. A worker paused at a
// barrier can't release itself or mutate the coordinator's sink.
const releases = new Set<unknown>()
node.on("message", (message) => releases.add(message))
const command: Command = JSON.parse(node.argv[2] ?? "{}")
const traces = command.trace ? recordingTracer() : undefined
const postTraces = () => {
  if (traces) node.send?.({ name: "traces", value: traces.spans.map((span) => recordedSpan(span)) })
}
const post = (event: Event) => {
  if (event.name === "barrier") postTraces()
  node.send?.(event)
}
const report = (event: Event) => Effect.sync(() => post(event))
const pause = (event: Event) =>
  Effect.gen(function* () {
    yield* report(event)
    while (!releases.delete(event.name)) yield* Effect.sleep(10)
  })

const store = DynamoWorkflow.makeStore(command.layout ?? layout)
let reached = false
const hooked = Layer.effect(
  DynamoClient,
  Effect.gen(function* () {
    const raw = yield* DynamoClient
    let claimed = false
    const held = (at: "before" | "after", request: Request) => {
      if (reached || command.barrier?.at !== at || !matches(request, command.barrier.transition))
        return false
      const id = command.barrier.executionId
      if (id !== undefined && !puts(request, "Execution").some((row) => row.executionId?.S === id))
        return false
      return command.barrier.transition !== "renew" || claimed
    }
    const client = intercept(raw, (at, request) =>
      Effect.gen(function* () {
        if (held(at, request)) {
          reached = true
          yield* pause({ name: "barrier", value: request.TransactItems?.length })
        } else if (
          command.frozenTime !== undefined &&
          claimed &&
          at === "before" &&
          matches(request, "renew")
        ) {
          return yield* Effect.never
        }
        if (at === "after" && matches(request, "claim")) claimed = true
      }),
    )
    return DynamoClient.of({
      ...client,
      transactWriteItems: (request) =>
        Effect.suspend(() => {
          if (command.frozenTime === undefined || !held("before", request))
            return client.transactWriteItems(request)
          return Effect.uninterruptible(
            client.transactWriteItems(request).pipe(
              Effect.tap(() => report({ name: "sent", value: "committed" })),
              Effect.tapError((error) =>
                report({
                  name: "sent",
                  value: error.cause instanceof Error ? error.cause.name : error._tag,
                }),
              ),
            ),
          )
        }),
    })
  }),
).pipe(Layer.provide(clientLayer))
const activation =
  command.hook === undefined
    ? Layer.empty
    : ActivationHook.layer(
        (a) =>
          report({ name: "hook", value: hookCall(a) }).pipe(
            Effect.andThen(decide(command.hook!, a)),
          ),
        { tables: [AppTable] },
      ).pipe(Layer.provide(Layer.merge(clientLayer, AppTable.layer({ name: command.appTable! }))))
const backend = store
  .layer({
    ...timings,
    ...(command.frozenTime !== undefined && { watchMs: 4000 }),
    routes:
      command.revision === undefined
        ? routes
        : { Job: { current: command.revision, supported: ["1", "2"] } },
    dispatcher: { notify: () => report({ name: "dropped-hint" }) },
    ...(command.retentionMs !== undefined && { retentionMs: command.retentionMs }),
    ...(command.hook !== undefined && { activation: { retryMs: command.retryMs ?? 60_000 } }),
  })
  .pipe(
    Layer.provide(Layer.mergeAll(hooked, store.table.layer({ name: command.table }), activation)),
  )
// Keep the old body in flight over takeover, including its report of the fence result.
const fenced = Job.toLayer(() =>
  Effect.gen(function* () {
    if (command.sink) yield* pause({ name: "hold" })
    const { executionId, epoch, owner } = Option.getOrThrow(yield* DynamoWorkflow.currentActivation)
    const key = { id: executionId }
    const version = yield* History.currentVersion(key, { consistentRead: true }).pipe(Effect.orDie)
    const result = yield* History.append(key, [new Recorded({ value: `body:${owner}` })], version, {
      additionalItems: [yield* DynamoWorkflow.activationFence],
    }).pipe(Effect.match({ onFailure: (error) => error._tag, onSuccess: () => "committed" }))
    yield* report({ name: "fenced", value: { epoch, owner, result } })
    return result
  }).pipe(Effect.uninterruptible),
)

const live = command.noHandler
  ? backend
  : command.hook === "append"
    ? fenced.pipe(
        Layer.provide(Layer.merge(clientLayer, AppTable.layer({ name: command.appTable! }))),
        Layer.provideMerge(backend),
      )
    : handler(report, (event) => (command.sink ? pause(event) : report(event))).pipe(
        Layer.provideMerge(backend),
      )
const runtime = ManagedRuntime.make(live)
const task = Effect.gen(function* () {
  const driver = yield* WorkflowDriver
  switch (command.action) {
    case "start":
      return yield* Job.execute(
        {
          id: command.id!,
          mode: command.mode!,
          value: command.value!,
        },
        { discard: true },
      )
    case "drive":
      return yield* driver.drive(command.hint!)
    case "scheduled":
      return yield* Lambda.scheduled({}, { getRemainingTimeInMillis: () => 20_000 }, command.sweep)
    case "revoke": {
      const engine = yield* WorkflowEngine.WorkflowEngine
      return yield* engine.interruptUnsafe(Job, command.id!)
    }
    case "queue":
      return yield* DurableQueue.makeWorker(Jobs, ({ id }) =>
        report({ name: "queue-call" }).pipe(Effect.as(id)),
      )
  }
})

const outcome = await runtime.runPromiseExit(
  Effect.gen(function* () {
    const clock = yield* Clock.Clock
    const invocation = traces
      ? task.pipe(
          Effect.withSpan(`Process.${command.action}`),
          Effect.provideService(Tracer.Tracer, traces.tracer),
        )
      : task
    return yield* command.frozenTime === undefined
      ? invocation
      : invocation.pipe(Effect.provideService(Clock.Clock, frozenAt(clock, command.frozenTime)))
  }),
)
await runtime.dispose()
postTraces()
if (Exit.isSuccess(outcome)) node.send?.({ name: "done", value: outcome.value })
else node.send?.({ name: "error", value: Cause.pretty(outcome.cause) })

// Keep the process alive until its coordinator observes the result or kills it.
