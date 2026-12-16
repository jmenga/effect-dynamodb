import { Data, Effect, Option, Schema } from "effect"
import { DynamoClient, DynamoSchema, Entity, Table } from "effect-dynamodb"
import { ActivationHook } from "../../src/index.js"
import { history, Recorded } from "./HookStreams.js"

/**
 * The application side of the connected activation hook scenarios (design
 * #302 §14): a table of its own, keyed with `escapeKeys` on, which the hook's
 * items write in the same transaction as the claim or park.
 */
export const AppSchema = DynamoSchema.make({ name: "hookapp", version: 1, escapeKeys: true })

export class Account extends Schema.Class<Account>("Account")({
  id: Schema.String,
  kind: Schema.Literals(["account", "park"]),
  epoch: Schema.Number,
  owner: Schema.String,
  disposition: Schema.String,
}) {}

export const Accounts = Entity.make({
  model: Account,
  entityType: "Account",
  primaryKey: {
    pk: { field: "pk", composite: ["id"] },
    sk: { field: "sk", composite: ["kind", "epoch"] },
  },
})

export const AppTable = Table.make({ schema: AppSchema, entities: { Accounts } })
export const appDb = DynamoClient.make({ entities: { Accounts }, tables: { AppTable } })

/** The row key of an execution's accounting: holds a space and a `#`, which only escaped keys keep apart. */
export const accountId = (executionId: string) => `run #${executionId}`

export const History = history(AppTable)
export type HookMode = "account" | "park" | "fail" | "append"

/** One hook call as the coordinator sees it over IPC. */
export type HookCall = {
  readonly reason: ActivationHook.Reason
  readonly owner: string
  readonly epoch: number
  readonly cancelling: boolean
  readonly journal: number
  readonly stalls: readonly [number, number]
  readonly predecessor: {
    readonly owner: string
    readonly epoch: number
    readonly disposition: ActivationHook.PredecessorDisposition
  } | null
}

export const hookCall = (a: ActivationHook.Activation): HookCall => ({
  reason: a.reason,
  owner: a.owner,
  epoch: a.epoch,
  cancelling: a.cancelling,
  journal: a.journal,
  stalls: [a.stalls.deaths, a.stalls.idleYields],
  predecessor: Option.match(a.predecessor, {
    onNone: () => null,
    onSome: ({ owner, epoch, disposition }) => ({ owner, epoch, disposition }),
  }),
})

class HookBroken extends Data.TaggedError("HookBroken") {}

/**
 * `account` continues, accounting for the predecessor once, keyed by its epoch
 * and created only if absent. `park` parks, recording the park keyed by this
 * claim's epoch. `append` records the first claim or the predecessor's loss. `fail` fails.
 */
export const decide = (mode: HookMode, a: ActivationHook.Activation) =>
  Effect.gen(function* () {
    if (mode === "fail") return yield* new HookBroken()
    if (mode === "append") {
      const key = { id: a.executionId }
      const version = yield* History.currentVersion(key, { consistentRead: true })
      const value = Option.match(a.predecessor, {
        onNone: () => `claim:${a.owner}`,
        onSome: (p) => `${p.disposition}:${p.owner}`,
      })
      return ActivationHook.Continue({
        writes: [History.appendOp(key, [new Recorded({ value })], version)],
      })
    }
    const db = yield* appDb
    const id = accountId(a.executionId)
    if (mode === "park")
      return ActivationHook.Park({
        reason: "held",
        writes: [
          db.entities.Accounts.create({
            id,
            kind: "park",
            epoch: a.epoch,
            owner: a.owner,
            disposition: "parked",
          }),
        ],
      })
    return ActivationHook.Continue({
      writes: Option.match(a.predecessor, {
        onNone: () => [],
        onSome: (p) => [
          db.entities.Accounts.create({
            id,
            kind: "account",
            epoch: p.epoch,
            owner: p.owner,
            disposition: p.disposition,
          }),
        ],
      }),
    })
  })
