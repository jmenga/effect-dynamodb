import { Cause, Data, Effect, Exit, Option, References, Schema } from "effect"
import { Workflow, WorkflowEngine } from "effect/workflow"
import { WorkflowExpired, WorkflowRevisionError } from "../Errors.js"
import type { Execution } from "./Execution.js"
import {
  ActivityBodyFailure,
  cleanWorkerContext,
  currentActivation,
  currentSource,
  hook,
  isHookFailure,
  nextSignalId,
  observeDeferred,
  runActivity,
  writing,
} from "./Live.js"
import { keyOf, validateKey } from "./Protocol.js"
import { jsonValue, type Registrations } from "./Registration.js"
import type { Results } from "./Results.js"
import type { Signals } from "./Signals.js"
import { digestTarget, type Storage, sameKey, target } from "./Storage.js"
import type { Supervisor } from "./Supervisor.js"
import { currentTrace } from "./Tracing.js"
import { badWire, encodeExit } from "./Wire.js"

class DurableDeferredInterrupted extends Data.TaggedError("DurableDeferredInterrupted")<{}> {
  override readonly message = "A durable deferred completed with interruption"
}

export function makeEngine(
  storage: Storage,
  execution: Execution,
  signals: Signals,
  registrations: Registrations,
  results: Results,
  supervisor: Supervisor,
) {
  const encoded: WorkflowEngine.Encoded = {
    register: registrations.register,
    execute: <const Discard extends boolean>(
      workflow: Workflow.Any,
      options: {
        readonly executionId: string
        readonly payload: object
        readonly discard: Discard
        readonly parent?: WorkflowEngine.WorkflowInstance["Service"] | undefined
        readonly detached?: boolean | undefined
      },
    ) =>
      hook(
        Effect.gen(function* () {
          const key = keyOf(workflow._tag, options.executionId)
          yield* validateKey(key)
          const source = yield* currentSource
          if (options.parent && !source) return yield* badWire("StartJoin", "Execution")
          const linked = options.parent !== undefined && !options.detached
          const run = yield* currentActivation
          const originTrace = (yield* References.TracerEnabled)
            ? run
              ? run.trace
              : yield* currentTrace
            : undefined
          const admission = execution.admit(
            key,
            source,
            linked,
            originTrace,
            Effect.gen(function* () {
              const revision = storage.settings.routes.get(key.workflowName)?.current
              if (revision === undefined)
                return yield* new WorkflowRevisionError({
                  operation: "Start",
                  target: yield* digestTarget(target(key)),
                })
              const registration = yield* registrations.require(key.workflowName, revision)
              const encoded = yield* registration.payload.encode(options.payload)
              return { handlerRevision: revision, payload: yield* jsonValue(encoded, "Invocation") }
            }),
          )
          if (source && linked && !sameKey(source.key, key)) {
            yield* admission.pipe(
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  run?.interruptedAdmissions.add(target(key))
                }),
              ),
            )
          } else {
            yield* admission
          }
          if (options.discard)
            return undefined as Discard extends true ? undefined : Workflow.Result<unknown, unknown>
          const observation = yield* results.get(key)
          if (observation.kind === "forgotten")
            return yield* new WorkflowExpired({
              operation: "StartJoin",
              target: yield* digestTarget(target(key)),
            })
          if (observation.kind === "fault") return yield* Effect.die(observation.cause)
          let result =
            observation.kind === "result" ? observation.result : new Workflow.Suspended({})
          if (options.parent && result._tag === "Suspended") {
            result = new Workflow.Suspended({ cause: result.cause })
          }
          return result as Discard extends true ? undefined : Workflow.Result<unknown, unknown>
        }),
      ),
    poll: (workflow, id) =>
      hook(
        Effect.gen(function* () {
          const key = keyOf(workflow._tag, id)
          yield* validateKey(key)
          return yield* results.read(key)
        }),
      ),
    awaitComplete: (workflow, id) =>
      hook(
        Effect.gen(function* () {
          const key = keyOf(workflow._tag, id)
          yield* validateKey(key)
          return yield* results.awaitComplete(key)
        }),
      ),
    interrupt: (workflow, id) => signal("Interrupt", workflow, id),
    interruptUnsafe: (workflow, id) => signal("HardInterrupt", workflow, id),
    resume: (workflow, id) => signal("Resume", workflow, id),
    activityExecute: (activity, attempt) =>
      hook(
        Effect.gen(function* () {
          const instance = yield* WorkflowEngine.WorkflowInstance
          const active = yield* currentActivation
          if (!active) return yield* badWire("Activity", "Execution")
          return yield* runActivity(active, execution, instance, activity, attempt)
        }),
        (_, error) => error.operation === "RecordActivity",
      ),
    deferredResult: (deferred) =>
      hook(
        Effect.gen(function* () {
          const instance = yield* WorkflowEngine.WorkflowInstance
          const active = yield* currentActivation
          if (!active) return yield* badWire("ReadDeferred", "Execution")
          return yield* observeDeferred(signals, active, instance, deferred.name)
        }),
      ),
    deferredDone: (options) =>
      hook(
        Effect.withFiber((fiber) =>
          Effect.gen(function* () {
            const key = keyOf(options.workflowName, options.executionId)
            yield* validateKey(key)
            const active = yield* currentActivation
            const done = signals.complete(
              key,
              options.deferredName,
              encodeExit(options.exit, "DeferredExit"),
              yield* currentSource,
              active ? fiber.id : undefined,
            )
            const committed = yield* active ? writing(active, fiber.id, done) : done
            if (committed) yield* supervisor.deferredChanged(key)
          }),
        ),
        (run) =>
          run.owner.key.executionId === options.executionId &&
          run.owner.key.workflowName === options.workflowName,
      ),
    scheduleClock: (workflow, options) =>
      hook(
        Effect.gen(function* () {
          const source = yield* currentSource
          if (
            !source ||
            source.key.workflowName !== workflow._tag ||
            source.key.executionId !== options.executionId
          ) {
            return yield* badWire("ScheduleClock", "Execution")
          }
          yield* signals.schedule(source, options.clock)
        }),
      ),
  }

  function signal(
    name: "Interrupt" | "HardInterrupt" | "Resume",
    workflow: Workflow.Any,
    id: string,
  ) {
    return hook(
      Effect.gen(function* () {
        const key = keyOf(workflow._tag, id)
        yield* validateKey(key)
        const source = yield* currentSource
        const run = yield* currentActivation
        // makeUnsafe installs its linked-child finalizer before admission.
        // For interrupted admissions, the outbound job can cancel a child
        // only if its link actually committed.
        if (
          name === "Interrupt" &&
          source?.closing &&
          run?.instance.interrupted &&
          run.interruptedAdmissions.has(target(key))
        )
          return
        const signalId =
          run && source && !source.closing ? yield* nextSignalId(run, name, target(key)) : undefined
        const changed = yield* execution.signal(name, key, source, signalId)
        if (changed !== true) {
          if (changed.displaced) yield* supervisor.revoked(key, changed.displaced)
          yield* storage.notify(changed.ticket)
        }
      }),
    )
  }

  const service = WorkflowEngine.makeUnsafe(encoded)

  // makeUnsafe owns the wrappers and the schema invocation. Its 4.2 deferred
  // encoder can fail with a schema error despite the erased Encoded signature.
  function codecBoundary<A, R>(entity: string, effect: Effect.Effect<A, never, R>) {
    return effect.pipe(
      Effect.catchCause((cause) => {
        for (const reason of cause.reasons) {
          const problem =
            reason._tag === "Die"
              ? reason.defect
              : reason._tag === "Fail"
                ? reason.error
                : undefined
          if (isHookFailure(problem)) return Effect.failCause(cause)
          if (problem instanceof ActivityBodyFailure) return Effect.failCause(problem.cause)
          if (Schema.isSchemaError(problem))
            return hook(Effect.fail(badWire("Codec", entity, problem)))
        }
        if (Cause.hasDies(cause))
          return hook(Effect.fail(badWire("Codec", entity, { _tag: "CodecDefect" })))
        return Effect.failCause(cause)
      }),
    )
  }

  const engine: WorkflowEngine.WorkflowEngine["Service"] = {
    ...service,
    register: (workflow, handler) =>
      service
        .register(workflow, handler)
        .pipe(Effect.updateContext((context) => cleanWorkerContext(context))),
    activityExecute: (activity, attempt) =>
      codecBoundary("ActivityExit", service.activityExecute(activity, attempt)),
    deferredResult: (deferred) =>
      codecBoundary("DeferredExit", service.deferredResult(deferred)).pipe(
        Effect.map((result) =>
          Option.map(result, (exit) =>
            Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
              ? Exit.die(new DurableDeferredInterrupted())
              : exit,
          ),
        ),
      ),
    deferredDone: (deferred, options) =>
      codecBoundary("DeferredExit", service.deferredDone(deferred, options)),
  }
  supervisor.attach(engine)
  return engine
}
