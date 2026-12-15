import { Effect, Option } from "effect"
import type { ActiveHeader } from "./Definitions.js"
import { checkedInt } from "./Protocol.js"

/** How the previous activation of an execution ended (design #302 §4). */
export type PredecessorDisposition =
  | "ownerDeath"
  | "timedYield"
  | "interrupt"
  | "suspended"
  | "parked"
  | "blocked"

/** The endings a release stores in `lastEnd`. Owner death is read from the image instead. */
export type Ending = Exclude<PredecessorDisposition, "ownerDeath">

const endings: ReadonlySet<string> = new Set<Ending>([
  "timedYield",
  "interrupt",
  "suspended",
  "parked",
  "blocked",
])

// `lastEnd` is plain text, so a value a later release adds decodes; it reads as no predecessor.
const isEnding = (value: string | undefined): value is Ending =>
  value !== undefined && endings.has(value)

export type Predecessor = {
  readonly owner: string
  readonly epoch: number
  readonly disposition: PredecessorDisposition
  /** The journal marker when the predecessor was claimed. */
  readonly journal: number
}

export type Stalls = { readonly deaths: number; readonly idleYields: number }

/** What a claim learns from the image it read, and writes back (design #302 §4, §5, §5.1). */
export type Lineage = {
  /** The journal marker as of this claim. */
  readonly journal: number
  readonly predecessor: Option.Option<Predecessor>
  /** Owner deaths and idle yields since the last progress, counting this claim's predecessor. */
  readonly stalls: Stalls
}

/** The predecessor the image describes, or none for a first run, a release by an earlier version or an unknown ending. */
export function predecessorOf(h: ActiveHeader): Option.Option<Predecessor> {
  const journal = h.claimJournal ?? 0
  if (h.state === "running" && h.owner !== undefined)
    return Option.some({ owner: h.owner, epoch: h.epoch, disposition: "ownerDeath", journal })
  if (h.state === "ready" && h.lastOwner !== undefined && isEnding(h.lastEnd))
    return Option.some({ owner: h.lastOwner, epoch: h.epoch, disposition: h.lastEnd, journal })
  return Option.none()
}

const reset: Stalls = { deaths: 0, idleYields: 0 }

export const lineageOf = Effect.fnUntraced(function* (h: ActiveHeader) {
  const journal = h.journal ?? 0
  const predecessor = predecessorOf(h)
  const deaths = h.stallDeaths ?? 0
  const idleYields = h.stallYields ?? 0
  let stalls = reset
  if (Option.isSome(predecessor)) {
    const progressed = journal > predecessor.value.journal
    switch (predecessor.value.disposition) {
      // The marker lags on death, and repeated deaths count as no progress by themselves.
      // Progress it does show still ends the run of idle yields.
      case "ownerDeath":
        stalls = {
          deaths: yield* checkedInt(deaths + 1, "stallDeaths"),
          idleYields: progressed ? 0 : idleYields,
        }
        break
      case "timedYield":
        if (!progressed)
          stalls = { deaths, idleYields: yield* checkedInt(idleYields + 1, "stallYields") }
        break
      // A withdrawal, a shutdown or a starved deadline handoff says nothing about the body
      // unless it wrote to the journal first.
      case "interrupt":
        if (!progressed) stalls = { deaths, idleYields }
        break
    }
  }
  return { journal, predecessor, stalls } satisfies Lineage
})

/** The header fields every claim writes: its marker, the counts, and no stale ending. */
export const claimedFields = (lineage: Lineage) => ({
  claimJournal: lineage.journal,
  lastOwner: undefined,
  lastEnd: undefined,
  stallDeaths: lineage.stalls.deaths,
  stallYields: lineage.stalls.idleYields,
})

/**
 * The live run's count of journal writes it saw commit, shared by reference by
 * every source and activity flight of the activation (design #302 §5).
 */
export type JournalCell = { readonly claim: number; count: number }

export const marker = (cell: JournalCell) => cell.claim + cell.count
