import { Effect } from "effect"
import {
  type ExecutionKey,
  WorkflowConfigError,
  WorkflowInputError,
  WorkflowLimitError,
} from "../Errors.js"
import type { Dispatcher, Hint } from "../WorkflowDriver.js"

export type Layout = {
  readonly shards?: number
  readonly slices?: number
}

export type Route = {
  readonly current: string
  readonly supported: readonly string[]
}

/** Maximum UTF-8 bytes of each JSON wire payload, before packing or upload. */
export type PayloadLimits = Readonly<
  Partial<Record<"invocation" | "result" | "activity" | "deferred" | "queue", number>>
>

const offloadLimits = {
  invocation: 1024 * 1024,
  result: 1024 * 1024,
  activity: 1024 * 1024,
  deferred: 256 * 1024,
  queue: 256 * 1024,
} satisfies PayloadLimits

export type Options = {
  readonly routes: Readonly<Record<string, Route>>
  readonly leaseMs?: number
  readonly renewMs?: number
  readonly skewMs?: number
  readonly watchMs?: number
  readonly activationSliceMs?: number
  readonly handoffReserveMs?: number
  readonly retentionMs?: number
  readonly payloadLimits?: PayloadLimits
  readonly dispatcher?: Dispatcher
  /**
   * Configures the activation hook (design #302). Setting it puts
   * `ActivationHook.Hook` in the store layer's requirements, and acquisition
   * fails when no hook built by `ActivationHook.layer` is provided.
   */
  readonly activation?: ActivationOptions
}

export type ActivationOptions = {
  /** Upper bound on one hook call. Default min(5,000 ms, ⌊(activationSliceMs - handoffReserveMs - minBodyMs) / 2⌋). */
  readonly timeoutMs?: number
  /**
   * Least time the body must have left after the hook for the claim to be sent,
   * and the least body time for a deadline handoff to count as a timed yield.
   * Default min(1,000 ms, ⌊(activationSliceMs - handoffReserveMs) / 4⌋).
   */
  readonly minBodyMs?: number
  /** How far a failed or refused hook call pushes the ticket out. Default 30,000 ms. */
  readonly retryMs?: number
}

export const indexName = "workflowDue"
export const sliceHash = "murmur3-x86-32"
export const wire = 1

function integer(value: number, min: number, max = Number.MAX_SAFE_INTEGER) {
  return Number.isSafeInteger(value) && value >= min && value <= max
}

export function layoutOf(layout: Layout) {
  const shards = layout.shards ?? 4
  const slices = layout.slices ?? 4
  for (const [setting, count] of Object.entries({ shards, slices })) {
    if (!integer(count, 1, 16)) throw new WorkflowConfigError({ operation: "makeStore", setting })
  }
  return { shards, slices }
}

export const settings = Effect.fnUntraced(function* (options: Options, external = false) {
  const {
    leaseMs = 45000,
    renewMs = 10000,
    skewMs = 2000,
    watchMs = 1000,
    activationSliceMs = 30000,
    handoffReserveMs = 5000,
    retentionMs,
    dispatcher,
  } = options
  for (const [setting, value] of Object.entries({
    leaseMs,
    renewMs,
    skewMs,
    watchMs,
    activationSliceMs,
    handoffReserveMs,
    retentionMs,
  })) {
    const min = setting === "retentionMs" || setting === "skewMs" ? 0 : 1
    if (value !== undefined && !integer(value, min)) return yield* configError(setting)
  }
  if (renewMs + 2 * skewMs >= leaseMs) return yield* configError("leaseMs")
  if (handoffReserveMs >= activationSliceMs) return yield* configError("handoffReserveMs")
  if (!options.routes || typeof options.routes !== "object" || Array.isArray(options.routes)) {
    return yield* configError("routes")
  }
  const payloadLimits = { ...(external ? offloadLimits : {}), ...options.payloadLimits }
  for (const [key, limit] of Object.entries(payloadLimits)) {
    if (!Object.hasOwn(offloadLimits, key) || !integer(limit, 1))
      return yield* configError(`payloadLimits.${key}`)
  }
  const routes = new Map<string, Route>()
  for (const [name, route] of Object.entries(options.routes)) {
    if (
      !validComponent(name, 128) ||
      !route ||
      !Array.isArray(route.supported) ||
      !route.supported.includes(route.current) ||
      new Set(route.supported).size !== route.supported.length ||
      route.supported.some((revision) => !validComponent(revision, 128))
    ) {
      return yield* configError("routes")
    }
    routes.set(name, { current: route.current, supported: [...route.supported] })
  }
  // The least body time for a deadline handoff to count as a timed yield (#302 §9).
  const usable = activationSliceMs - handoffReserveMs
  const defaultMinBodyMs = Math.min(1000, Math.floor(usable / 4))
  let minBodyMs = defaultMinBodyMs
  let activation: { readonly timeoutMs: number; readonly retryMs: number } | undefined
  if (options.activation !== undefined) {
    const given = options.activation
    if (typeof given !== "object" || given === null) return yield* configError("activation")
    for (const [setting, value] of Object.entries({
      timeoutMs: given.timeoutMs,
      minBodyMs: given.minBodyMs,
      retryMs: given.retryMs,
    })) {
      if (value !== undefined && !integer(value, 1))
        return yield* configError(`activation.${setting}`)
    }
    minBodyMs = given.minBodyMs ?? defaultMinBodyMs
    if (minBodyMs < 1) return yield* configError("activation")
    const timeoutMs = given.timeoutMs ?? Math.min(5000, Math.floor((usable - minBodyMs) / 2))
    if (timeoutMs < 1)
      return yield* configError(
        given.minBodyMs === undefined ? "activation" : "activation.minBodyMs",
      )
    // Only a value the application sets can fail the sum, and the error names it.
    if (timeoutMs + minBodyMs >= usable)
      return yield* configError(
        given.timeoutMs !== undefined ? "activation.timeoutMs" : "activation.minBodyMs",
      )
    activation = { timeoutMs, retryMs: given.retryMs ?? 30000 }
  }
  return {
    routes,
    minBodyMs,
    activation,
    leaseMs,
    renewMs,
    skewMs,
    watchMs,
    activationSliceMs,
    handoffReserveMs,
    retentionMs,
    dispatcher,
    payloadLimits,
  }
})

export type Settings = Effect.Success<ReturnType<typeof settings>>

export function configError(setting: string) {
  return new WorkflowConfigError({ operation: "layer", setting })
}

const encoder = new TextEncoder()
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

export function validComponent(value: unknown, max: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    !/[\uD800-\uDFFF]/u.test(value) &&
    encoder.encode(value).length <= max
  )
}

export function component(
  value: string,
  max: number,
  name: string,
): Effect.Effect<void, WorkflowLimitError> {
  return validComponent(value, max)
    ? Effect.void
    : Effect.fail(
        new WorkflowLimitError({
          operation: "identity",
          component: name,
        }),
      )
}

export const validateKey = (key: ExecutionKey) =>
  Effect.andThen(
    component(key.workflowName, 128, "workflowName"),
    component(key.executionId, 128, "executionId"),
  )

export const keyOf = (workflowName: string, executionId: string): ExecutionKey => ({
  workflowName,
  executionId,
})

export const checkedInt = (
  value: number,
  name: string,
  min = 0,
): Effect.Effect<number, WorkflowLimitError> =>
  integer(value, min)
    ? Effect.succeed(value)
    : Effect.fail(
        new WorkflowLimitError({
          operation: "integer",
          component: name,
        }),
      )

export function tuple(tag: string, ...parts: readonly string[]) {
  return [
    tag,
    ...parts.map((part) =>
      btoa(Array.from(encoder.encode(part), (byte) => String.fromCharCode(byte)).join(""))
        .replaceAll("+", "-")
        .replaceAll("/", "_")
        .replace(/=+$/, ""),
    ),
  ].join(".")
}

export type WorkKind = "run" | "clock" | "in" | "out" | "forget" | "collect" | "settle"

export type QueueKind = "queue" | "queueCompleted" | "queueFailed"
export type TicketKind = WorkKind | QueueKind
export type QueueKey = { readonly queueName: string; readonly itemId: string }
export const queueKey = (queueName: string, itemId: string): QueueKey => ({ queueName, itemId })
export const itemId = (key: QueueKey) => tuple("item", key.queueName, key.itemId)
export const queueLane = (name: string) => tuple("queue", name)
export const cleanupLane = (kind: Exclude<QueueKind, "queue">) => tuple("maintenance", kind)
export const validateQueueKey = (key: QueueKey) =>
  component(key.queueName, 128, "queueName").pipe(
    Effect.andThen(component(key.itemId, 256, "itemId")),
  )

export const maintenance = ["clock", "in", "out", "forget", "collect", "settle"] as const

export function workId(kind: WorkKind, key: ExecutionKey, clockName?: string) {
  const tag = kind === "settle" ? "run" : kind
  return clockName === undefined
    ? tuple(tag, key.workflowName, key.executionId)
    : tuple(tag, key.workflowName, key.executionId, clockName)
}

export const runLane = (workflowName: string, revision: string) =>
  tuple("run", workflowName, revision)
export const maintenanceLane = (kind: Exclude<WorkKind, "run">) => tuple("maintenance", kind)

export function sliceOf(id: string, slices: number) {
  if (slices === 1) return 0
  // MurmurHash3 x86_32, seed zero. Its low bits are independent of the
  // case-folded FNV-1a used for the ORM's physical GSI shards.
  const bytes = encoder.encode(id)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const blocksEnd = bytes.length - (bytes.length % 4)
  let hash = 0
  const mix = (block: number) => {
    const multiplied = Math.imul(block, 0xcc9e2d51)
    return Math.imul((multiplied << 15) | (multiplied >>> 17), 0x1b873593)
  }
  for (let i = 0; i < blocksEnd; i += 4) {
    hash ^= mix(view.getUint32(i, true))
    hash = Math.imul((hash << 13) | (hash >>> 19), 5) + 0xe6546b64
  }
  let tail = 0
  for (let i = blocksEnd; i < bytes.length; i++) tail |= bytes[i]! << (8 * (i - blocksEnd))
  hash ^= mix(tail) ^ bytes.length
  hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b)
  hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35)
  hash ^= hash >>> 16
  return (hash >>> 0) % slices
}

export const uuid = () => globalThis.crypto.randomUUID()

function validWorkId(id: string) {
  if (
    !/^(?:run|in|out|forget|collect)\.[\w-]{2,171}\.[\w-]{2,171}$|^item\.[\w-]{2,171}\.[\w-]{2,342}$|^clock\.[\w-]{2,171}\.[\w-]{2,171}\.[\w-]{2,342}$/.test(
      id,
    )
  )
    return false
  const [tag, ...encoded] = id.split(".")
  try {
    const parts = encoded.map((part) =>
      decoder.decode(
        Uint8Array.from(atob(part.replaceAll("-", "+").replaceAll("_", "/")), (byte) =>
          byte.charCodeAt(0),
        ),
      ),
    )
    return (
      parts.every((part, index) =>
        validComponent(part, index === 2 || (tag === "item" && index === 1) ? 256 : 128),
      ) && tuple(tag!, ...parts) === id
    )
  } catch {
    return false
  }
}

export function parseHint(hint: unknown) {
  if (!hint || typeof hint !== "object" || !("v" in hint) || hint.v !== 1)
    return Effect.fail(new WorkflowInputError({ operation: "Drive", field: "v" }))
  if (!("workId" in hint) || typeof hint.workId !== "string" || !validWorkId(hint.workId)) {
    return Effect.fail(new WorkflowInputError({ operation: "Drive", field: "workId" }))
  }
  if (
    !("generation" in hint) ||
    typeof hint.generation !== "string" ||
    !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(hint.generation)
  ) {
    return Effect.fail(new WorkflowInputError({ operation: "Drive", field: "generation" }))
  }
  return Effect.succeed({ v: 1, workId: hint.workId, generation: hint.generation } satisfies Hint)
}
