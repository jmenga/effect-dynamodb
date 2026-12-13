import { Option, Tracer } from "effect"

export const spanContext = ({ traceId, spanId, sampled }: Tracer.AnySpan) => ({
  traceId,
  spanId,
  sampled,
})

export const recordedSpan = (span: Tracer.Span) => ({
  name: span.name,
  ...spanContext(span),
  attributes: Object.fromEntries(span.attributes),
  parent: Option.map(span.parent, (parent) => spanContext(parent)).pipe(Option.getOrUndefined),
  links: span.links.map(({ span, attributes }) => ({
    ...spanContext(span),
    external: span._tag === "ExternalSpan",
    role: attributes["workflow.link"],
  })),
})

export function recordingTracer() {
  const spans: Tracer.Span[] = []
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options)
      spans.push(span)
      return span
    },
  })
  return {
    tracer,
    spans,
    latest: (name: string) => spans.filter((span) => span.name === name).at(-1)!,
  }
}
