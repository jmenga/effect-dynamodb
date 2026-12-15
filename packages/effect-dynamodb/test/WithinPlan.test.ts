/**
 * The composite `.within()` core over an unlabelled key (#305 design §5): an aggregate list's sort
 * key holds values with no label, so its ranges are bounded by `KEY_TOP` (an emoji-first value
 * outsorts `KEY_MAX`), its pins never take `pinCondition`, and a key can equal a skip tuple (an
 * empty last value), which reverse reads past a finished tuple keep out.
 */

import { describe, expect, it } from "@effect/vitest"
import * as DynamoSchema from "@effect-dynamodb/schema/DynamoSchema.js"
import {
  compareUtf8,
  KEY_MAX,
  KEY_TOP,
  type ProbeStep,
  type ReadStep,
  rangeContains,
} from "../src/internal/RangePlanner.js"
import * as WithinPlan from "../src/internal/WithinPlan.js"

const schema = DynamoSchema.make({ name: "wp", version: 1, escapeKeys: true })
const list = WithinPlan.listKeyShape(schema)
const P = "$wp#v1#orders#"

const site = (sk: ReadonlyArray<string>): WithinPlan.CompositeSite => ({
  refusalHead: 'list "orders" of aggregate "Order"',
  owner: "Order",
  index: "gsi1",
  pkField: "gsi1pk",
  pkValue: "$wp#v1#orders",
  skField: "gsi1sk",
  pkComposites: [],
  sk,
  shape: list,
  partitionComposite: (f) => `"${f}" is a partition key composite`,
  pinned: (f) => `"${f}" is given in the key`,
  notStored: () => undefined,
  keyForm: (_f, v) => v,
  reader: (f) => ({ attribute: f, read: (row) => row[f]?.S }),
  ineligible: () => undefined,
  fingerprint: (planned) => planned,
})

describe("listKeyShape", () => {
  it("spells a value with no label and bounds a prefix with KEY_TOP", () => {
    expect(list.segment("region", "EU West")).toBe("eu%20west")
    expect(list.label("region")).toBe("")
    expect(list.top).toBe(KEY_TOP)
    expect(
      WithinPlan.composeRangeUnder(list, false, P, "region", { gte: "b" }, { clampToPrefix: true }),
    ).toEqual({
      between: [`${P}b`, `${P}${KEY_TOP}`],
    })
    // An emoji-first value is inside the KEY_TOP bound, outside a KEY_MAX one.
    const emoji = `${P}🦀#x`
    expect(compareUtf8(emoji, `${P}${KEY_TOP}`)).toBeLessThan(0)
    expect(compareUtf8(emoji, `${P}${KEY_MAX}`)).toBeGreaterThan(0)
  })

  it("pins a value that isn't last by its subtree, never pinCondition", () => {
    expect(
      WithinPlan.composeRangeUnder(list, false, P, "region", { eq: "eu" }, { clampToPrefix: true }),
    ).toEqual({
      beginsWith: `${P}eu#`,
    })
    expect(
      WithinPlan.composeRangeUnder(list, false, P, "region", { gt: "eu" }, { clampToPrefix: true }),
    ).toEqual({
      between: [`${P}eu#${KEY_TOP}`, `${P}${KEY_TOP}`],
    })
  })

  it("lt an empty value admits nothing on an unlabelled key", () => {
    expect(
      WithinPlan.composeIntervalUnder(list, true, P, "name", undefined, { lt: "" }),
    ).toBeUndefined()
    expect(WithinPlan.composeIntervalUnder(list, true, P, "name", undefined, { lte: "" })).toEqual({
      between: [P, P],
    })
    const planned = WithinPlan.compositeWithinPlan(site(["region", "name"]), 0, P, {
      name: { lt: "" },
    })
    expect(planned?.planner({ reverse: false, maxSkips: 32 }).mode).toBe("empty")
  })
})

describe("a key equal to a skip tuple", () => {
  // Roots (a, p), (b, ""), (b, p): (b, "")'s key is the tuple `P b#` itself.
  const keys = [`${P}a#p`, `${P}b#`, `${P}b#p`]
  const planner = (reverse: boolean) =>
    WithinPlan.compositeWithinPlan(site(["region", "name"]), 0, P, { name: { lte: "z" } })!.planner(
      {
        reverse,
        maxSkips: 32,
      },
    )

  /** The plan run over `keys` as DynamoDB would answer it, each key once a read returns it. */
  const drive = (reverse: boolean) => {
    const plan = planner(reverse)
    const read: Array<string> = []
    let step = plan.start(undefined) as ReadStep | ProbeStep | { _tag: "Done" }
    for (let guard = 0; step._tag !== "Done" && guard < 20; guard++) {
      if (step._tag === "Probe") {
        const probe = step
        const inRange = keys.filter(
          (k) =>
            (probe.lower === undefined || compareUtf8(k, probe.lower) >= 0) &&
            (probe.upper === undefined || compareUtf8(k, probe.upper) <= 0),
        )
        const found = reverse ? inRange.at(-1) : inRange[0]
        step = plan.afterProbe(probe, found)
      } else {
        const r = step
        const rows = keys.filter((k) => rangeContains(r.range, k))
        read.push(...(reverse ? [...rows].reverse() : rows))
        step = plan.afterRead(r, undefined)
      }
    }
    return read
  }

  it("is read once, forward and reverse", () => {
    expect(drive(false)).toEqual(keys)
    expect(drive(true)).toEqual([...keys].reverse())
  })

  it("a reverse probe after the tuple ends strictly below it", () => {
    const plan = planner(true)
    const first = plan.start(undefined) as ProbeStep
    const tupleRead = plan.afterProbe(first, `${P}b#p`) as ReadStep
    const next = plan.afterRead(tupleRead, undefined) as ProbeStep
    expect(next._tag).toBe("Probe")
    expect(compareUtf8(next.upper!, `${P}b#`)).toBeLessThan(0)
    expect(compareUtf8(next.upper!, `${P}a#p`)).toBeGreaterThan(0)
  })

  it("an entity's labelled key keeps the tuple as the reverse probe's high end", () => {
    const shape = WithinPlan.entityKeyShape(schema, "lowercase", true)
    const plan = WithinPlan.compositeWithinPlan({ ...site(["region", "name"]), shape }, 0, P, {
      name: { lte: "z" },
    })!.planner({ reverse: true, maxSkips: 32 })
    const first = plan.start(undefined) as ProbeStep
    expect(first.upper).toBe(`${P}${KEY_MAX}`)
    const tupleRead = plan.afterProbe(first, `${P}region_b#name_p`) as ReadStep
    const next = plan.afterRead(tupleRead, undefined) as ProbeStep
    expect(next.upper).toBe(`${P}region_b#`)
  })
})
