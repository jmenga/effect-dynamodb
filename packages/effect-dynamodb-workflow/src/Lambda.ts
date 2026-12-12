import { Cause, Effect, Exit, Option } from "effect"
import { type DriverError, WorkflowDeadline, WorkflowInputError } from "./Errors.js"
import { bridgeOf, type StreamRecord } from "./internal/DriverBridge.js"
import { parseHint } from "./internal/Protocol.js"
import { awaitDispatch } from "./internal/Storage.js"
import { type Dispatcher, type SweepOptions, WorkflowDriver } from "./WorkflowDriver.js"

export type { StreamRecord } from "./internal/DriverBridge.js"

export type Deadline = { readonly getRemainingTimeInMillis: () => number }
export type BatchReply = {
  readonly batchItemFailures: { readonly itemIdentifier: string }[]
}
export type StreamsEvent = { readonly Records: readonly StreamRecord[] }
export type SqsRecord = { readonly messageId: string; readonly body: string }
export type SqsEvent = { readonly Records: readonly SqsRecord[] }

const remaining = (ctx: Deadline, caller?: () => number) => () => {
  const time = Math.min(ctx.getRemainingTimeInMillis(), caller?.() ?? Infinity)
  return Number.isNaN(time) ? 0 : time
}

const maxRecords = 10_000
const maxBodyBytes = 4096
const utf8 = new TextEncoder()

const input = (operation: string, field: string) => new WorkflowInputError({ operation, field })
const identifier = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0

export const scheduled = (_event: unknown, ctx: Deadline, options: SweepOptions = {}) =>
  Effect.scoped(
    WorkflowDriver.use((driver) =>
      driver.sweep({ ...options, remainingMillis: remaining(ctx, options.remainingMillis) }),
    ),
  )

export const streams = (event: StreamsEvent, ctx: Deadline, dispatcher?: Dispatcher) =>
  Effect.scoped(
    Effect.gen(function* (): Effect.fn.Return<BatchReply, DriverError, WorkflowDriver> {
      const driver = yield* WorkflowDriver
      const bound = yield* bridgeOf(driver, "Streams")
      yield* bound.checkHealth()
      const remainingMillis = remaining(ctx)
      if (!Array.isArray(event?.Records) || event.Records.length > maxRecords)
        return yield* input("Streams", "Records")
      const records: readonly StreamRecord[] = event.Records
      for (const record of records) {
        const id = record?.dynamodb?.SequenceNumber
        if (!identifier(id)) return yield* input("Streams", "SequenceNumber")
        const available = remainingMillis() - bound.reserveMs
        if (available <= 0) return { batchItemFailures: [{ itemIdentifier: id }] }
        const result = yield* Effect.exit(
          Effect.gen(function* () {
            const hint = yield* bound.streamHint(record)
            if (Option.isNone(hint)) return
            if (!dispatcher) {
              yield* bound.driveBatch(hint.value, { remainingMillis })
              return
            }
            const time = remainingMillis() - bound.reserveMs
            if (time <= 0)
              return yield* new WorkflowDeadline({ operation: "Streams", handoffKnown: false })
            const sent = yield* awaitDispatch(
              Effect.suspend(() => dispatcher.notify(hint.value)),
              Math.min(30000, time),
            )
            if (Option.isNone(sent))
              return yield* new WorkflowDeadline({ operation: "Streams", handoffKnown: false })
          }),
        )
        if (Exit.isFailure(result)) {
          if (Cause.hasInterruptsOnly(result.cause)) return yield* Effect.interrupt
          return { batchItemFailures: [{ itemIdentifier: id }] }
        }
      }
      return { batchItemFailures: [] }
    }),
  )

export const sqs = (event: SqsEvent, ctx: Deadline) =>
  Effect.scoped(
    Effect.gen(function* (): Effect.fn.Return<BatchReply, DriverError, WorkflowDriver> {
      const driver = yield* WorkflowDriver
      const bound = yield* bridgeOf(driver, "SQS")
      yield* bound.checkHealth()
      const remainingMillis = remaining(ctx)
      if (!Array.isArray(event?.Records) || event.Records.length > maxRecords)
        return yield* input("SQS", "Records")
      const records: readonly SqsRecord[] = event.Records
      for (const [offset, record] of records.entries()) {
        const result = yield* Effect.result(
          Effect.gen(function* () {
            if (!identifier(record?.messageId)) return yield* input("SQS", "messageId")
            if (remainingMillis() <= bound.reserveMs)
              return yield* new WorkflowDeadline({
                operation: "SQS",
                handoffKnown: false,
              })
            if (
              typeof record.body !== "string" ||
              record.body.length > maxBodyBytes ||
              utf8.encode(record.body).byteLength > maxBodyBytes
            )
              return yield* input("SQS", "body")
            const body: unknown = yield* Effect.try({
              try: () => JSON.parse(record.body) as unknown,
              catch: () => input("SQS", "body"),
            })
            const hint = yield* parseHint(body)
            yield* bound.driveBatch(hint, { remainingMillis })
          }),
        )
        if (result._tag === "Success") continue
        const batchItemFailures: { itemIdentifier: string }[] = []
        for (const pending of records.slice(offset)) {
          if (!identifier(pending?.messageId)) return yield* input("SQS", "messageId")
          batchItemFailures.push({ itemIdentifier: pending.messageId })
        }
        return { batchItemFailures }
      }
      return { batchItemFailures: [] }
    }),
  )
