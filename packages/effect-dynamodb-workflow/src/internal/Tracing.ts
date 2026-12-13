import { Context, Effect, Option, References, Tracer } from "effect"
import type { ActiveHeader, TraceContext } from "./Definitions.js"
import { digestTarget, target } from "./Storage.js"

export const currentTrace = Effect.gen(function* () {
  if (!(yield* References.TracerEnabled)) return undefined
  const span = Option.getOrUndefined(yield* Effect.serviceOption(Tracer.ParentSpan))
  if (!span || Context.get(span.annotations, Tracer.DisablePropagation)) return undefined
  return { traceId: span.traceId, spanId: span.spanId, sampled: span.sampled }
})

type ActivationReason = "run" | "wake" | "takeover" | "handoff" | "cleanup"

export const withActivation = <A, E, R>(
  header: ActiveHeader,
  epoch: number,
  reason: ActivationReason,
  signal: TraceContext | undefined,
  run: (trace: TraceContext | undefined) => Effect.Effect<A, E, R>,
) =>
  digestTarget(target(header)).pipe(
    Effect.flatMap((digest) => {
      const links: Tracer.SpanLink[] = []
      for (const [role, trace] of [
        ["origin", header.originTrace],
        ["previous", header.activationTrace],
        ["signal", signal],
      ] as const) {
        if (trace)
          links.push({ span: Tracer.externalSpan(trace), attributes: { "workflow.link": role } })
      }
      return currentTrace.pipe(
        Effect.flatMap((trace) => run(trace)),
        Effect.withSpan(
          "Workflow.Activate",
          {
            attributes: {
              "workflow.name": header.workflowName,
              "workflow.target": digest,
              "workflow.revision": header.handlerRevision,
              "workflow.reason": reason,
              "workflow.epoch": epoch,
            },
            links,
          },
          { captureStackTrace: false },
        ),
      )
    }),
  )
