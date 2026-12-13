import { Context, Effect, Option, References, type Scope, Tracer } from "effect"
import type { ActiveHeader, TraceContext } from "./Definitions.js"

const hasTraceIds = (trace: TraceContext | undefined): trace is TraceContext =>
  trace !== undefined && trace.traceId !== "noop" && trace.spanId !== "noop"

export function traceContextOf(span: Tracer.AnySpan | undefined): TraceContext | undefined {
  if (!hasTraceIds(span) || Context.get(span.annotations, Tracer.DisablePropagation))
    return undefined
  return { traceId: span.traceId, spanId: span.spanId, sampled: span.sampled }
}

export const currentTrace = Effect.gen(function* () {
  if (!(yield* References.TracerEnabled)) return undefined
  return traceContextOf(Option.getOrUndefined(yield* Effect.serviceOption(Tracer.ParentSpan)))
})

type ActivationReason = "run" | "wake" | "takeover" | "handoff" | "cleanup"

export const makeActivationSpan = (
  driverContext: Context.Context<never>,
  digest: string,
  header: ActiveHeader,
  epoch: number,
  reason: ActivationReason,
  signal: TraceContext | undefined,
) => {
  const links: Tracer.SpanLink[] = []
  for (const [role, trace] of [
    ["origin", header.originTrace],
    ["previous", header.activationTrace],
    ["signal", signal],
  ] as const) {
    if (hasTraceIds(trace))
      links.push({ span: Tracer.externalSpan(trace), attributes: { "workflow.link": role } })
  }
  return Effect.makeSpanScoped("Workflow.Activate", {
    attributes: {
      "workflow.name": header.workflowName,
      "workflow.target": digest,
      "workflow.revision": header.handlerRevision,
      "workflow.reason": reason,
      "workflow.epoch": epoch,
    },
    links,
  }).pipe(
    // Capacity reporting may have installed a planning span. Parent the activation to the driver.
    Effect.updateContext<Scope.Scope, Scope.Scope>((context) =>
      Context.merge(
        Context.omit(Tracer.ParentSpan)(context),
        Context.pick(Tracer.ParentSpan)(driverContext),
      ),
    ),
  )
}
