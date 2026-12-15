/**
 * The composite `.within()` planner core, shared by an entity accessor's `.within()` and
 * `Aggregate.list`'s `within` (#305, `docs/designs/aggregate-list-ranges.md` §5): one validation,
 * one key-condition composer, one plan choice, given the shape of the key they read.
 *
 * An entity's sort key is labelled (`<cased name>_<value>` after each delimiter); a list's is not
 * (`<value>` only). {@link KeyShape} carries what differs: how a composite's segment is spelled,
 * the label a tuple parse checks, the sentinel above every key under a prefix, whether a row may be
 * truncated at a value (an entity's secondary index), and whether a key can equal a skip tuple (a
 * list key whose last value is empty). {@link entityKeyShape} reproduces every operand entities sent
 * before the core was shared.
 *
 * @internal
 */

import type { AttributeValue } from "@aws-sdk/client-dynamodb"
import * as DynamoSchema from "@effect-dynamodb/schema/DynamoSchema.js"
import * as KeyComposer from "@effect-dynamodb/schema/KeyComposer.js"
import type * as Query from "../Query.js"
import type { RawSortKeyCondition } from "./BoundQuery.js"
import {
  compareUtf8,
  compositePlanner,
  KEY_MAX,
  KEY_TOP,
  type KeyRange,
  keyJustBelow,
  type PlannerFactory,
  type RowCheck,
  type TupleSpace,
} from "./RangePlanner.js"

// ---------------------------------------------------------------------------
// Key shapes
// ---------------------------------------------------------------------------

/** How the sort key a plan reads is spelled (§5.2). */
export interface KeyShape {
  readonly schema: DynamoSchema.DynamoSchema
  readonly casing: DynamoSchema.Casing
  /** A composite's text in the key: `<name>_<value>` (an entity), `<value>` (a list). */
  readonly segment: (field: string, keyForm: unknown) => string
  /** What precedes a value in the key: `<cased name>_` (an entity), `""` (a list). */
  readonly label: (field: string) => string
  /** Above every key under a prefix ending in the delimiter: `KEY_MAX` (labelled), `KEY_TOP` (not). */
  readonly top: string
  /** A row may be truncated at a value (an entity's secondary index): pins use `pinCondition`. */
  readonly truncates: boolean
  /**
   * A key may equal a skip tuple `T` exactly (an unlabelled key whose last value is `""`):
   * reverse probes, the reverse filter fallback and a resumed finished tuple then read strictly
   * below `T`.
   */
  readonly keyCanEqualTuple: boolean
}

/** A composite value's key text as key composition writes it: serialized, cased and escaped. */
export const valueText = (
  schema: DynamoSchema.DynamoSchema,
  casing: DynamoSchema.Casing,
  keyForm: unknown,
): string => KeyComposer.keyValueText(schema, keyForm, casing)

/** A labelled sort key composite's segment as key composition writes it: `<name>_<value>`, cased. */
export const compositeSegment = (
  schema: DynamoSchema.DynamoSchema,
  casing: DynamoSchema.Casing,
  field: string,
  keyForm: unknown,
): string => `${DynamoSchema.applyCasing(field, casing)}_${valueText(schema, casing, keyForm)}`

/** An entity's sort key: labelled, bounded by `KEY_MAX`; a secondary index's rows may be truncated. */
export const entityKeyShape = (
  schema: DynamoSchema.DynamoSchema,
  casing: DynamoSchema.Casing,
  secondary: boolean,
): KeyShape => ({
  schema,
  casing,
  segment: (field, keyForm) => compositeSegment(schema, casing, field, keyForm),
  label: (field) => `${DynamoSchema.applyCasing(field, casing)}_`,
  top: KEY_MAX,
  truncates: secondary,
  keyCanEqualTuple: false,
})

/**
 * An aggregate list's sort key (`composeCollectionKey`): unlabelled values under the schema's
 * casing, bounded by `KEY_TOP` (a value's first character can be an emoji, which outsorts
 * `KEY_MAX`), never truncated (written whole or not at all), and able to equal a skip tuple.
 */
export const listKeyShape = (schema: DynamoSchema.DynamoSchema): KeyShape => ({
  schema,
  casing: schema.casing,
  segment: (_field, keyForm) => valueText(schema, schema.casing, keyForm),
  label: () => "",
  top: KEY_TOP,
  truncates: false,
  keyCanEqualTuple: true,
})

// ---------------------------------------------------------------------------
// Bounds as key conditions
// ---------------------------------------------------------------------------

/**
 * Does a composite's value satisfy `bound`, compared as key text? Key forms. Escaped key text
 * sorts as the cased value, so this is the order the key condition reads in.
 */
export const boundHolds = (
  schema: DynamoSchema.DynamoSchema,
  casing: DynamoSchema.Casing,
  bound: RawSortKeyCondition,
  keyForm: unknown,
): boolean => {
  const text = valueText(schema, casing, keyForm)
  const against = (operand: unknown) => compareUtf8(text, valueText(schema, casing, operand))
  if ("eq" in bound) return against(bound.eq) === 0
  if ("lt" in bound) return against(bound.lt) < 0
  if ("lte" in bound) return against(bound.lte) <= 0
  if ("gt" in bound) return against(bound.gt) > 0
  if ("gte" in bound) return against(bound.gte) >= 0
  if ("between" in bound) return against(bound.between[0]) >= 0 && against(bound.between[1]) <= 0
  // A number has no text prefix: `beginsWith` on a numeric composite is `eq`.
  const operand = bound.beginsWith
  return KeyComposer.matchesTextPrefix(operand)
    ? text.startsWith(valueText(schema, casing, operand))
    : against(operand) === 0
}

/**
 * Compose a bound on sort key composite `field` into a key condition, the same way `put` composes
 * the stored key: `prefixText` (the key text of every composite before `field`, ending with the
 * delimiter), then the composite's segment (`shape.segment`). Operands are already in key form.
 *
 * The condition is exact under escaped key text: a composite's text sorts as its value, and the
 * delimiter that follows it sorts below every character it holds, so a value's subtree (`v#…`)
 * sorts after `v` itself and before every greater value (#171).
 *
 * `clampToPrefix` keeps a one-sided bound inside `prefixText`: DynamoDB allows one sort key
 * condition, so once leading composites are pinned the open end is clamped and the condition
 * becomes a `BETWEEN`. A strict `lt` on the last composite then ends at the greatest key text below
 * the bound (`keyJustBelow`), BETWEEN being inclusive.
 *
 * Shared by `.where()`, `.within()` and a list's `within`, so they can't drift.
 */
export const composeRangeUnder = (
  shape: KeyShape,
  isLast: boolean,
  prefixText: string,
  field: string,
  bound: RawSortKeyCondition,
  options: { readonly clampToPrefix: boolean },
): Query.SortKeyCondition => {
  // A missing operand composes the prefix alone, without its delimiter, as
  // `composeSortKeyPrefix` stops at the first missing composite.
  const compose = (value: unknown): string =>
    value === undefined || value === null
      ? prefixText.slice(0, -1)
      : `${prefixText}${shape.segment(field, value)}`

  /** `begins_with` operand matching exactly the keys whose composite equals `value` (#115). */
  const subtreeBeginsWith = (value: unknown): string =>
    `${compose(value)}${DynamoSchema.KEY_DELIMITER}`

  /**
   * A bound sorting strictly above every key whose composite is `value`, and strictly below the
   * first key of any greater value. The delimiter is unconditional, the last composite included:
   * `compose(v)` + top alone would sort below `compose(v + "0")`.
   */
  const aboveSubtree = (value: unknown): string =>
    `${compose(value)}${DynamoSchema.KEY_DELIMITER}${shape.top}`

  /** Inclusive upper bound covering the whole subtree of `value`. */
  const upper = (value: unknown): string => (isLast ? compose(value) : aboveSubtree(value))

  if ("beginsWith" in bound) {
    // A number has no text prefix (`KeyComposer.matchesTextPrefix`): `beginsWith` on a numeric
    // composite is `eq`.
    const operand = bound.beginsWith
    if (!KeyComposer.matchesTextPrefix(operand)) {
      return composeRangeUnder(shape, isLast, prefixText, field, { eq: operand }, options)
    }
    return { beginsWith: compose(operand) }
  }
  if ("eq" in bound) {
    if (isLast) return { eq: compose(bound.eq) }
    return shape.truncates
      ? KeyComposer.pinCondition(shape.schema, compose(bound.eq))
      : { beginsWith: subtreeBeginsWith(bound.eq) }
  }
  if ("between" in bound) {
    return { between: [compose(bound.between[0]), upper(bound.between[1])] }
  }

  if (!options.clampToPrefix) {
    if ("lt" in bound) return { lt: compose(bound.lt) }
    if ("lte" in bound) return { lte: upper(bound.lte) }
    if ("gt" in bound) return { gt: isLast ? compose(bound.gt) : aboveSubtree(bound.gt) }
    return { gte: compose(bound.gte) }
  }

  const prefixMax = `${prefixText}${shape.top}`
  if ("gte" in bound) return { between: [compose(bound.gte), prefixMax] }
  if ("gt" in bound) return { between: [aboveSubtree(bound.gt), prefixMax] }
  if ("lte" in bound) return { between: [prefixText, upper(bound.lte)] }
  // `lt`. On a non-terminal composite no stored key can equal the composed bound, so BETWEEN's
  // inclusive high end is harmless. On the LAST composite the bound IS a storable key: the high
  // end is the greatest key text below it.
  const below = compose(bound.lt)
  return { between: [prefixText, isLast ? keyJustBelow(below) : below] }
}

/**
 * A `.within()` bound on composite `field`, its lower and / or upper end, composed under
 * `prefixText` as {@link composeRangeUnder} composes each, clamped to it: one `BETWEEN` of the
 * lower end's start and the upper end's end, or the one end given. `undefined` when no value
 * satisfies both ends (`{ gt: 3, lte: 3 }`), judged on the ends' key text; and, on an unlabelled
 * key, for `lt` an empty value's text, which no value is below (#305 §5.2).
 */
export const composeIntervalUnder = (
  shape: KeyShape,
  isLast: boolean,
  prefixText: string,
  field: string,
  lower: RawSortKeyCondition | undefined,
  upper: RawSortKeyCondition | undefined,
): Query.SortKeyCondition | undefined => {
  const operand = (bound: RawSortKeyCondition) =>
    valueText(shape.schema, shape.casing, Object.values(bound)[0])
  if (upper !== undefined && "lt" in upper && shape.label(field) === "" && operand(upper) === "") {
    return undefined
  }
  const under = (bound: RawSortKeyCondition) =>
    composeRangeUnder(shape, isLast, prefixText, field, bound, { clampToPrefix: true }) as {
      readonly between: readonly [string, string]
    }
  if (lower === undefined || upper === undefined) {
    const one = lower ?? upper
    if (one === undefined) throw new Error("[internal] A .within() range bound has no end.")
    return under(one)
  }
  const order = compareUtf8(operand(lower), operand(upper))
  if (order > 0 || (order === 0 && ("gt" in lower || "lt" in upper))) return undefined
  return { between: [under(lower).between[0], under(upper).between[1]] }
}

/** A composed sort key condition as a planned key range: only the forms a clamped bound composes. */
export const keyRangeOf = (condition: Query.SortKeyCondition, exact: boolean): KeyRange => {
  if ("eq" in condition) return { lower: condition.eq, upper: condition.eq, exact }
  if ("between" in condition) {
    return { lower: condition.between[0], upper: condition.between[1], exact }
  }
  if ("beginsWith" in condition) {
    return { lower: undefined, upper: undefined, beginsWith: condition.beginsWith, exact }
  }
  throw new Error("[internal] .within() composed an unclamped sort key condition.")
}

// ---------------------------------------------------------------------------
// Row checks
// ---------------------------------------------------------------------------

/** The operators a composite bound may name. */
export const BOUND_OPERATORS: ReadonlySet<string> = new Set([
  "eq",
  "between",
  "gt",
  "gte",
  "lt",
  "lte",
])

/** How a row check reads a composite's key form from a raw row. */
export interface FieldReader {
  /** The stored attribute it reads. */
  readonly attribute: string
  /** The key form, or `undefined` when the row has none (a reader may throw instead). */
  readonly read: (row: Record<string, AttributeValue>) => unknown
}

/** One field's per-row check (§11 of #171). */
export interface FieldCheck {
  readonly field: string
  readonly attribute: string
  readonly accepts: (row: Record<string, AttributeValue>) => boolean
}

/** A composite's per-row check: its key form read from the raw row, and `holds` asked of it. */
export const readerCheck = (
  field: string,
  reader: FieldReader,
  holds: (keyForm: unknown) => boolean,
): FieldCheck => ({
  field,
  attribute: reader.attribute,
  accepts: (row) => {
    const keyForm = reader.read(row)
    return keyForm !== undefined && holds(keyForm)
  },
})

/** Field checks as one row check, every one of them passing; `undefined` for none. */
export const combineRowChecks = (checks: ReadonlyArray<FieldCheck>): RowCheck | undefined =>
  checks.length === 0
    ? undefined
    : {
        fields: checks.map((check) => check.field),
        reads: [...new Set(checks.map((check) => check.attribute))],
        accepts: (row) => checks.every((check) => check.accepts(row)),
      }

// ---------------------------------------------------------------------------
// The composite core
// ---------------------------------------------------------------------------

/** A `.within()` bound on one composite, normalised; operands in key form. */
type CompositeBound =
  | { readonly _tag: "eq"; readonly value: unknown }
  | {
      readonly _tag: "range"
      readonly lower: RawSortKeyCondition | undefined
      readonly upper: RawSortKeyCondition | undefined
    }

/** What the plan names for its fingerprint: the prefix and each bound's composed key text. */
export interface PlannedBounds {
  readonly prefix: string
  readonly bounds: ReadonlyArray<ReadonlyArray<unknown>>
}

/** Where a composite plan reads, and how its owner spells, converts and reads values (§5.3). */
export interface CompositeSite {
  /** `[EDD-9093]`'s message head: `.within() on index "byX" of entity "E"`. */
  readonly refusalHead: string
  /** The plan's owner, named by a cursor refusal. */
  readonly owner: string
  /** The physical index, or `"primary"`. */
  readonly index: string
  readonly pkField: string
  readonly pkValue: string
  readonly skField: string
  readonly pkComposites: ReadonlyArray<string>
  readonly sk: ReadonlyArray<string>
  readonly shape: KeyShape
  /** Why a bound on a partition key composite is refused. */
  readonly partitionComposite: (field: string) => string
  /** Why a bound on a pinned composite is refused. */
  readonly pinned: (field: string) => string
  /** Why a composite's bound can't be checked per row, if it can't. */
  readonly notStored: (field: string) => string | undefined
  /** A bound operand in key form; refuses (`refuse` throws) or throws a refused value. */
  readonly keyForm: (field: string, value: unknown, refuse: (why: string) => never) => unknown
  /** How a row check reads the composite. */
  readonly reader: (field: string) => FieldReader
  /** Why skip-scan isn't sound for these tuple composites, if it isn't. */
  readonly ineligible: (tupleFields: ReadonlyArray<string>) => string | undefined
  /** The fingerprint input for the plan (§8 of #305; an entity's 1.50.1 object). */
  readonly fingerprint: (planned: PlannedBounds) => unknown
}

/**
 * Plan `within(bounds)` on a composite sort key (#171 design §7.1):
 *
 * - eq bounds right after the pins extend the prefix, like pins;
 * - a range bound on the next composite (or nothing else bounded) is the `key` plan: one key
 *   condition, composed as `.where()` composes it;
 * - otherwise the unbounded composites in between are the skip tuple: `skip-scan` when the tuple
 *   parse is sound, else `filter`.
 *
 * Every bound the key condition can't express is checked per row, and so is every composite in
 * `alwaysChecked` (a list's value folded from after a gap, `escapeKeys` off). Misuse throws
 * `[EDD-9093]`. `undefined` when nothing is bounded: the query plans nothing.
 */
export const compositeWithinPlan = (
  site: CompositeSite,
  pinnedCount: number,
  prefix0: string,
  rawBounds: unknown,
  options: {
    readonly maxSkips?: number | undefined
    readonly alwaysChecked?: ReadonlySet<string> | undefined
  } = {},
): { readonly planner: PlannerFactory; readonly maxSkips: number | undefined } | undefined => {
  const { sk, shape } = site
  const n = sk.length
  const refuse = (why: string): never => {
    throw new Error(`[EDD-9093] ${site.refusalHead}: ${why}`)
  }
  if (typeof rawBounds !== "object" || rawBounds === null || Array.isArray(rawBounds)) {
    return refuse("pass an object of bounds keyed by sort key composite.")
  }
  const open = sk.slice(pinnedCount)

  // -- validate and normalise (EDD-9093) --
  const bounds = new Map<number, CompositeBound>()
  for (const [field, raw] of Object.entries(rawBounds as Record<string, unknown>)) {
    if (raw === undefined) continue
    const i = sk.indexOf(field)
    if (i === -1) {
      return refuse(
        site.pkComposites.includes(field)
          ? site.partitionComposite(field)
          : `"${field}" is not a sort key composite of the index. Bound one of: ${open.join(", ")}.`,
      )
    }
    if (i < pinnedCount) return refuse(site.pinned(field))
    const notStored = site.notStored(field)
    if (notStored !== undefined) return refuse(notStored)
    const shapeOf = raw as Record<string, unknown>
    const operators =
      typeof raw === "object" && raw !== null && !Array.isArray(raw)
        ? Object.keys(shapeOf).filter((key) => shapeOf[key] !== undefined)
        : []
    const between = shapeOf?.between
    const wellFormed =
      operators.length > 0 &&
      operators.every((key) => BOUND_OPERATORS.has(key)) &&
      (operators.includes("eq") || operators.includes("between") ? operators.length === 1 : true) &&
      !(operators.includes("gt") && operators.includes("gte")) &&
      !(operators.includes("lt") && operators.includes("lte")) &&
      (between === undefined || (Array.isArray(between) && between.length === 2))
    if (!wellFormed) {
      return refuse(
        `the bound on "${field}" is not one of { eq }, { between: [low, high] }, or ` +
          `{ gt | gte } and / or { lt | lte }.`,
      )
    }
    const keyForm = (value: unknown): unknown => site.keyForm(field, value, refuse)
    if (operators.includes("eq")) {
      bounds.set(i, { _tag: "eq", value: keyForm(shapeOf.eq) })
      continue
    }
    const [low, high] = (between as ReadonlyArray<unknown> | undefined) ?? []
    bounds.set(i, {
      _tag: "range",
      lower:
        between !== undefined
          ? { gte: keyForm(low) }
          : "gt" in shapeOf && shapeOf.gt !== undefined
            ? { gt: keyForm(shapeOf.gt) }
            : "gte" in shapeOf && shapeOf.gte !== undefined
              ? { gte: keyForm(shapeOf.gte) }
              : undefined,
      upper:
        between !== undefined
          ? { lte: keyForm(high) }
          : "lt" in shapeOf && shapeOf.lt !== undefined
            ? { lt: keyForm(shapeOf.lt) }
            : "lte" in shapeOf && shapeOf.lte !== undefined
              ? { lte: keyForm(shapeOf.lte) }
              : undefined,
    })
  }
  if (bounds.size === 0) return undefined

  // -- composition --
  const segment = (i: number, keyForm: unknown) => shape.segment(sk[i]!, keyForm)
  const label = (i: number) => shape.label(sk[i]!)

  /** Bound `i` composed under `prefixText`, clamped to it; `undefined` when no value satisfies it. */
  const composeBound = (prefixText: string, i: number): Query.SortKeyCondition | undefined => {
    const bound = bounds.get(i)!
    const isLast = i === n - 1
    return bound._tag === "eq"
      ? composeRangeUnder(
          shape,
          isLast,
          prefixText,
          sk[i]!,
          { eq: bound.value },
          {
            clampToPrefix: true,
          },
        )
      : composeIntervalUnder(shape, isLast, prefixText, sk[i]!, bound.lower, bound.upper)
  }

  /** Does bound `i` hold for a composite value (key form), compared as key text? */
  const holds = (i: number, keyForm: unknown): boolean => {
    const bound = bounds.get(i)!
    if (bound._tag === "eq") {
      return boundHolds(shape.schema, shape.casing, { eq: bound.value }, keyForm)
    }
    return (
      (bound.lower === undefined || boundHolds(shape.schema, shape.casing, bound.lower, keyForm)) &&
      (bound.upper === undefined || boundHolds(shape.schema, shape.casing, bound.upper, keyForm))
    )
  }

  /**
   * The key condition under `prefixText` from composite `from`: eq bounds extend the prefix, then
   * one range bound (or the prefix alone). Returns the composites left to the row check.
   */
  const keyCondition = (
    prefixText: string,
    from: number,
  ): {
    readonly condition: Query.SortKeyCondition | undefined
    readonly checked: ReadonlyArray<number>
  } => {
    let q = prefixText
    let i = from
    while (i < n) {
      const bound = bounds.get(i)
      if (bound === undefined) break
      if (bound._tag === "eq" && i < n - 1) {
        q = `${q}${segment(i, bound.value)}${DynamoSchema.KEY_DELIMITER}`
        i++
        continue
      }
      return {
        condition: composeBound(q, i),
        checked: [...bounds.keys()].filter((j) => j > i),
      }
    }
    // The eq bounds end at a value with nothing after it bounded. Where a row may be truncated
    // there (an entity's secondary index), it belongs too (`pinCondition`).
    return {
      condition: shape.truncates
        ? KeyComposer.pinCondition(shape.schema, q.slice(0, -1))
        : { beginsWith: q },
      checked: [...bounds.keys()].filter((j) => j >= i),
    }
  }

  /** The composites always checked per row, by position. */
  const always = [...bounds.keys()].filter((i) => options.alwaysChecked?.has(sk[i]!) === true)

  /**
   * Bounds checked on the raw row: each composite's key text composed from the stored attribute
   * and compared with the bound's key text ({@link boundHolds}). Key text sorts as the value, so a
   * row passes exactly when the key condition would have admitted it, and the skip and filter
   * plans agree on every row.
   */
  const rowCheckFor = (indices: ReadonlyArray<number>): RowCheck | undefined =>
    combineRowChecks(
      [...new Set([...indices, ...always])]
        .sort((a, b) => a - b)
        .map((i) => readerCheck(sk[i]!, site.reader(sk[i]!), (keyForm) => holds(i, keyForm))),
    )

  // -- plan choice (§7.1 of #171) --
  let k = pinnedCount
  let P = prefix0
  while (k < n - 1 && bounds.get(k)?._tag === "eq") {
    P = `${P}${segment(k, (bounds.get(k) as { readonly value: unknown }).value)}${DynamoSchema.KEY_DELIMITER}`
    k++
  }
  let t = k
  while (t < n && !bounds.has(t)) t++
  const tupled = t < n && t > k
  const tupleFields = sk.slice(k, t)

  const fingerprint = site.fingerprint({
    prefix: prefix0,
    bounds: [...bounds.entries()]
      .sort(([a], [b]) => a - b)
      .map(([i, bound]) =>
        bound._tag === "eq"
          ? [sk[i], "eq", segment(i, bound.value)]
          : [
              sk[i],
              bound.lower === undefined ? null : Object.keys(bound.lower)[0],
              bound.lower === undefined ? null : segment(i, Object.values(bound.lower)[0]),
              bound.upper === undefined ? null : Object.keys(bound.upper)[0],
              bound.upper === undefined ? null : segment(i, Object.values(bound.upper)[0]),
            ],
      ),
  })

  const inner = tupled ? keyCondition("", t) : keyCondition(prefix0, pinnedCount)
  const innerRowCheck = rowCheckFor(inner.checked)
  // No value satisfies some bound (`{ gt: 3, lte: 3 }`): nothing to read, whatever the prefix it
  // is composed under.
  const empty = [...bounds.keys()].some((i) => composeBound(prefix0, i) === undefined)
  const space: TupleSpace = tupled
    ? {
        _tag: "string",
        prefix: P,
        labels: tupleFields.map((_, j) => label(k + j)),
        next: label(t),
        fields: tupleFields,
      }
    : { _tag: "none" }
  const ineligible = tupled ? site.ineligible(tupleFields) : undefined

  return {
    planner: compositePlanner({
      entityType: site.owner,
      index: site.index,
      pkField: site.pkField,
      pkValue: site.pkValue,
      skField: site.skField,
      fingerprint,
      space,
      inner: {
        _tag: "single",
        conditionFor: (tuple) => {
          const { condition } = tupled
            ? keyCondition(tuple ?? P, t)
            : keyCondition(prefix0, pinnedCount)
          // An empty plan reads nothing, so it never asks for its range.
          if (condition === undefined) throw new Error("[internal] An empty plan has no range.")
          return keyRangeOf(condition, innerRowCheck === undefined)
        },
        rowCheck: innerRowCheck,
        empty,
      },
      filterPlan: {
        prefix: P,
        rowCheck: rowCheckFor([...bounds.keys()].filter((i) => i >= k)),
      },
      ineligible,
      top: shape.top,
      keyCanEqualTuple: shape.keyCanEqualTuple,
    }),
    maxSkips: options.maxSkips,
  }
}
