import { Context, Effect, Option } from "effect"
import { Expression, Transaction } from "effect-dynamodb"
import { WorkflowOwnershipLost } from "../Errors.js"
import { checkedInt, itemId, type QueueKey } from "./Protocol.js"
import { digestTarget, leaseRemaining, type Storage, sampleTime } from "./Storage.js"

export type Claim = {
  readonly key: QueueKey
  readonly incarnation: string
  readonly owner: string
  readonly epoch: number
  readonly gate: {
    open: boolean
    accepting: boolean
    safeUntil: number
    clockAnchor: Effect.Success<typeof sampleTime>
  }
}

export class QueueClaim extends Context.Service<QueueClaim, Claim>()(
  "@effect-dynamodb/workflow/QueueClaim",
) {}

export const currentClaim = Effect.serviceOption(QueueClaim).pipe(
  Effect.map((claim) => Option.getOrUndefined(claim)),
)

export const claimIdentity = (claim: Claim) => ({
  state: "processing" as const,
  incarnation: claim.incarnation,
  claimEpoch: claim.epoch,
  owner: claim.owner,
})

export const claimLost = Effect.fnUntraced(function* (claim: Claim, operation: string) {
  return yield* new WorkflowOwnershipLost({
    operation,
    target: yield* digestTarget(itemId(claim.key)),
    epoch: claim.epoch,
  })
})

export const claimMargin = Effect.fnUntraced(function* (
  claim: Claim,
  storage: Storage,
  name: string,
  sample?: Effect.Success<typeof sampleTime>,
) {
  const time = sample ?? (yield* sampleTime)
  if (!claim.gate.open || leaseRemaining(claim.gate, time, storage.settings.skewMs) <= 0)
    return yield* claimLost(claim, name)
  return yield* checkedInt(time.wall + storage.settings.skewMs, "queueLeaseMargin")
})

export function claimCheck(storage: Storage, claim: Claim, margin: number) {
  return Transaction.check(
    storage.entities.QueueItem.get(claim.key),
    Expression.condition({ eq: claimIdentity(claim), gt: { leaseUntil: margin } }),
  )
}

export const claimUseMargin = Effect.fnUntraced(function* (
  claim: Claim,
  storage: Storage,
  name: string,
) {
  if (!claim.gate.accepting) return yield* claimLost(claim, name)
  return yield* claimMargin(claim, storage, name)
})

export const currentClaimGuard = Effect.fnUntraced(function* (storage: Storage, name: string) {
  const claim = yield* currentClaim
  return claim ? [claimCheck(storage, claim, yield* claimUseMargin(claim, storage, name))] : []
})
