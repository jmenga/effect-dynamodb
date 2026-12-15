/**
 * `Aggregate.list`'s `within` (#305, `docs/designs/aggregate-list-ranges.md`): the route a list call
 * takes, the plan its bounds compose on the list's unlabelled sort key, and the `Query` that reads it.
 * A planned call runs `Query`'s own loop (probes, windows, adaptive sizing, cursors, `onRequest`), so
 * nothing of it is a second copy. A call with no defined `within` key never reaches this module: it
 * reads as it did before (`queryListPartition`).
 *
 * @internal
 */

import type { AttributeValue } from "@aws-sdk/client-dynamodb"
import * as DynamoSchema from "@effect-dynamodb/schema/DynamoSchema.js"
import { ValidationError } from "@effect-dynamodb/schema/Errors.js"
import { KeyValueError } from "@effect-dynamodb/schema/internal/NumericKey.js"
import { setOwn } from "@effect-dynamodb/schema/internal/OwnNames.js"
import type * as ZOrderCurve from "@effect-dynamodb/schema/internal/ZOrderCurve.js"
import * as KeyComposer from "@effect-dynamodb/schema/KeyComposer.js"
import { Effect } from "effect"
import { fromAttributeMap } from "../Marshaller.js"
import * as Query from "../Query.js"
import { validateZOrderOptions } from "./BoundQuery.js"
import { isRefusedValue } from "./Capacity.js"
import { decode as decodeCursor } from "./Cursor.js"
import type { Expr } from "./Expr.js"
import { canonicalJson, displayKeyCondition } from "./RangePlanner.js"
import * as WithinPlan from "./WithinPlan.js"

/** The list config a plan reads (`Aggregate.make`'s `list`, normalised): a Z-order list's `sk` is bound. */
export interface ListShape {
  readonly index: string
  readonly name: string
  readonly pk: { readonly field: string; readonly composite: ReadonlyArray<string> }
  readonly sk: KeyComposer.KeyPart | KeyComposer.ZOrderSkPart
  readonly cardinality?: number | undefined
}

/** The sort key fields a Z-order list's key can give: its prefix composites, then its dimensions. */
const zorderFields = (sk: KeyComposer.ZOrderSkPart): ReadonlyArray<string> => [
  ...sk.zorderHalf.prefix.map((part) => part.field),
  ...sk.zorderHalf.dimensions.map((dimension) => dimension.field),
]

/** A `ValidationError` of a list call: the aggregate's name, `operation: "list"`. */
export const listRefusal = (aggregateName: string, cause: unknown): ValidationError =>
  new ValidationError({ entityType: aggregateName, operation: "list", cause })

/**
 * What a list call refuses before anything else (§4.1, C2 to C4), in that order: a `maxSkips` that
 * isn't a probe budget or invalid `zorder` options (`EDD-9095`), `zorder` on a sharded list
 * (`EDD-9104`, §7.6) or on another list that isn't Z-order (`EDD-9095`), a plan on a sharded list
 * (`EDD-9104`), `within` that isn't an object of bounds,
 * `prefix: true` with it or on a Z-order list (`EDD-9093`). Then the route (R1 to R3): the plain
 * read when `within` has no defined key and, on a Z-order list, the key gives no sort key value;
 * otherwise the plan, with the `within` keys that are defined.
 */
export const listRoute = (
  aggregateName: string,
  list: ListShape,
  options:
    | {
        readonly maxSkips?: unknown
        readonly within?: unknown
        readonly prefix?: boolean | undefined
        readonly zorder?: unknown
      }
    | undefined,
  /** Does the call's key give a value for `field`? */
  givesValue: (field: string) => boolean = () => false,
):
  | { readonly _tag: "refused"; readonly error: ValidationError }
  | { readonly _tag: "plain" }
  | {
      readonly _tag: "planned"
      readonly within: Readonly<Record<string, unknown>>
      readonly zorder: Query.ZOrderOptions | undefined
    } => {
  const refused = (cause: string) =>
    ({ _tag: "refused", error: listRefusal(aggregateName, cause) }) as const
  const maxSkips = options?.maxSkips
  if (maxSkips !== undefined && !(Number.isInteger(maxSkips) && (maxSkips as number) >= 0)) {
    return refused(
      `[EDD-9095] Aggregate "${aggregateName}" list: maxSkips ${JSON.stringify(maxSkips)} is not a ` +
        "probe budget: give a non-negative integer (0 never skips). Nothing was sent.",
    )
  }
  const zorderList = KeyComposer.isZOrderHalf(list.sk)
  let zorder: Query.ZOrderOptions | undefined
  if (options?.zorder !== undefined) {
    try {
      zorder = validateZOrderOptions(options.zorder as Query.ZOrderOptions, "zorder")
    } catch (error) {
      return refused(
        `${(error as Error).message.replace("[EDD-9095] ", `[EDD-9095] Aggregate "${aggregateName}" list: `)} Nothing was sent.`,
      )
    }
    if (list.cardinality !== undefined && list.cardinality > 0) {
      return refused(
        `[EDD-9104] Aggregate "${aggregateName}" has a sharded list (list.cardinality = ` +
          `${list.cardinality}): zorder plans one partition's reads, and a sharded list is read ` +
          "partition by partition with no order across them. Nothing was sent.",
      )
    }
    if (!zorderList) {
      return refused(
        `[EDD-9095] Aggregate "${aggregateName}" list: zorder applies only to a list whose sort ` +
          `key is Z-order, and list "${list.name}"'s sort key is composite. Nothing was sent.`,
      )
    }
  }
  if (zorderList && options?.prefix === true) {
    return refused(
      `[EDD-9093] Aggregate "${aggregateName}" list: prefix: true has no meaning on a Z-order ` +
        "list, whose sort key is binary: give whole values in the key, or bound them with within. " +
        "Nothing was sent.",
    )
  }
  const within = options?.within
  const keyGivesSortValue =
    KeyComposer.isZOrderHalf(list.sk) && zorderFields(list.sk).some((field) => givesValue(field))
  if (within === undefined) {
    return keyGivesSortValue ? { _tag: "planned", within: {}, zorder } : { _tag: "plain" }
  }
  if (typeof within !== "object" || within === null || Array.isArray(within)) {
    return refused(
      `[EDD-9093] Aggregate "${aggregateName}" list: within is not an object of bounds keyed by ` +
        "sort key composite. Nothing was sent.",
    )
  }
  // Own names only: `defined.__proto__ = bound` would set the prototype and drop the bound.
  const defined: Record<string, unknown> = Object.create(null)
  for (const [field, bound] of Object.entries(within)) {
    if (bound !== undefined) setOwn(defined, field, bound)
  }
  if (Object.keys(defined).length === 0 && !keyGivesSortValue) return { _tag: "plain" }
  if (list.cardinality !== undefined && list.cardinality > 0) {
    return refused(
      `[EDD-9104] Aggregate "${aggregateName}" has a sharded list (list.cardinality = ` +
        `${list.cardinality}): within plans one partition's reads, and a sharded list is read ` +
        "partition by partition with no order across them. Give the sort key values in the key, " +
        "or use filter for the rest. Nothing was sent.",
    )
  }
  if (options?.prefix === true) {
    return refused(
      `[EDD-9093] Aggregate "${aggregateName}" list: prefix: true can't be combined with within, ` +
        "which bounds whole values. Bound the composite with { gte, lt } instead, or drop within. " +
        "Nothing was sent.",
    )
  }
  return { _tag: "planned", within: defined, zorder }
}

/**
 * A planned call's cursor, checked before the query is built (§7.1): only a cursor a planned call
 * returned resumes one, and each carries a fingerprint. An empty string, a plain list's cursor or
 * any other text is refused (`EDD-9094`), nothing sent, and so is a position naming an attribute
 * that isn't one of the list's key attributes (`keyFields`): DynamoDB would be sent it as the
 * start key.
 */
export const plannedCursorRefusal = (
  aggregateName: string,
  cursor: string | undefined,
  keyFields: ReadonlyArray<string>,
): ValidationError | undefined => {
  if (cursor === undefined) return undefined
  const decoded = cursor === "" ? undefined : decodeCursor(cursor)
  const position = decoded?.k
  return decoded?.f !== undefined &&
    (position === undefined || Object.keys(position).every((name) => keyFields.includes(name)))
    ? undefined
    : listRefusal(
        aggregateName,
        `[EDD-9094] Aggregate "${aggregateName}": the cursor is not one this list returned with ` +
          "within. A cursor is opaque: pass back the text of a previous result's cursor, unchanged, " +
          "to the same call. Nothing was sent.",
      )
}

/** What the planned path reads of the aggregate: its own key form, row reads and model. */
export interface ListPlanContext {
  readonly aggregateName: string
  readonly schema: DynamoSchema.DynamoSchema
  readonly list: ListShape
  /** The list's partition key text (`composeCollectionKey` of its composites). */
  readonly pkValue: string
  /** A list key value in key form, as a pin takes it (`keyRecord`); `undefined` for none. */
  readonly keyInput: (field: string, value: unknown) => unknown
  /**
   * A root row's value of `field` in the key form its list sort key was composed from (`create`'s
   * key encoder, then `keyRecord`); `undefined` when the row holds no readable value for it.
   */
  readonly rowKeyForm: (row: Record<string, unknown>, field: string) => unknown
  /** What a composite's key text can hold (`compositeValues` of the root model). */
  readonly values: (field: string) => KeyComposer.CompositeValues
  /**
   * A Z-order list's date dimension (#305 §6.2): a bound's value, or a root row's, as its instant,
   * read from a domain value or either stored form; `undefined` when it holds none.
   */
  readonly instant?: ((field: string, value: unknown) => unknown) | undefined
  /**
   * Whether a Z-order dimension's exact bound can be a `FilterExpression` on the root's stored
   * attribute (#305 §6.5): every row stores it in the form the bound's operands take.
   */
  readonly filterable?:
    | ((field: string, storage: ZOrderCurve.DimensionStorage) => boolean)
    | undefined
  /** Names a Z-order dimension filter as the root rows store it (`nameListFilter`). */
  readonly renameFilter?: ((expr: Expr) => Expr) | undefined
  /** The aggregate's Z-order range plans, kept across calls. */
  readonly zorderPlans?: WithinPlan.ZOrderPlans | undefined
}

/** Can a composite's key text hold the delimiter, with `escapeKeys` off (§5.2)? */
const canHoldDelimiter = (ctx: ListPlanContext, field: string): boolean => {
  const values = ctx.values(field)
  if (values === "open") return true
  if (typeof values === "object") {
    return values.values.some((value) =>
      WithinPlan.valueText(ctx.schema, ctx.schema.casing, value).includes("#"),
    )
  }
  return false
}

/**
 * The plan of a call with `within` (§4.2, §7.2): the key's leading sort key values are pins, a key
 * value after a gap is folded into the bounds as `{ eq }`, and the core composes the rest over the
 * list's unlabelled key. Throws what the core throws (`EDD-9093`, a refused value), which
 * {@link planListQuery} turns into the call's failure.
 */
const listPlanner = (
  ctx: ListPlanContext,
  /** The value the call's key gives for a field, as given; `undefined` for none. */
  given: (field: string) => unknown,
  within: Readonly<Record<string, unknown>>,
  maxSkips: number | undefined,
) => {
  const { aggregateName, list, schema } = ctx
  const sk = list.sk.composite
  const head = `within on list "${list.name}" of aggregate "${aggregateName}"`
  const refuse = (why: string): never => {
    throw new Error(`[EDD-9093] ${head}: ${why}`)
  }
  // The key's sort key values in key form: leading ones are pins, the rest are folded.
  const pins: Array<readonly [field: string, text: string]> = []
  const folded: Record<string, unknown> = {}
  let gap = false
  for (const field of sk) {
    const value = given(field)
    const keyForm = value === undefined ? undefined : ctx.keyInput(field, value)
    if (keyForm === undefined) {
      gap = true
      continue
    }
    if (!gap) pins.push([field, WithinPlan.valueText(schema, schema.casing, keyForm)])
    else folded[field] = value
  }
  for (const field of Object.keys(within)) {
    if (Object.hasOwn(folded, field) || pins.some(([pinned]) => pinned === field)) {
      refuse(
        `"${field}" is given in the key, so it can't also be bounded. Drop it from the key to ` +
          "bound it here.",
      )
    }
  }
  const bounds: Record<string, unknown> = { ...within }
  for (const [field, value] of Object.entries(folded)) bounds[field] = { eq: value }
  // With `escapeKeys` off, every folded value keeps the exact check a gap value had (§4.2): a key
  // condition through it admits a row whose segment is imitated, by a longer value of its own or
  // by an earlier composite's value holding `#` (`web#paid` then `open` reads as `web`, `paid`).
  const alwaysChecked = new Set(schema.escapeKeys === true ? [] : Object.keys(folded))
  const prefix0 = `${DynamoSchema.composeCollectionKey(
    schema,
    list.name,
    pins.map(([, text]) => text),
  )}#`
  const shape = WithinPlan.listKeyShape(schema)
  const site: WithinPlan.CompositeSite = {
    refusalHead: head,
    owner: aggregateName,
    index: list.index,
    pkField: list.pk.field,
    pkValue: ctx.pkValue,
    skField: list.sk.field,
    pkComposites: list.pk.composite,
    sk,
    shape,
    partitionComposite: (field) =>
      `"${field}" is a partition key composite of the list: give it in the key.`,
    pinned: (field) =>
      `"${field}" is given in the key, so it can't also be bounded. Drop it from the key to ` +
      "bound it here.",
    notStored: () => undefined,
    keyForm: (field, value, refuseBound) => {
      if (value === undefined || value === null) {
        return refuseBound(`a bound on "${field}" has no value.`)
      }
      const keyForm = ctx.keyInput(field, value)
      if (keyForm === undefined) return refuseBound(`a bound on "${field}" has no value.`)
      // A plain object or a list has no key text of its own (`String` would make one up).
      if (Array.isArray(keyForm) || Object.getPrototypeOf(keyForm) === Object.prototype) {
        return refuseBound(
          `the bound on "${field}" is an ${Array.isArray(keyForm) ? "array" : "object"}, which ` +
            "composes no key text for the composite.",
        )
      }
      try {
        WithinPlan.valueText(schema, schema.casing, keyForm)
      } catch (error) {
        if (isRefusedValue(error)) throw error
        return refuseBound(
          `the bound on "${field}" is ${JSON.stringify(String(value))} (${typeof value}), which ` +
            "composes no key text for the composite.",
        )
      }
      return keyForm
    },
    reader: (field) => ({
      attribute: field,
      read: (row: Record<string, AttributeValue>) => {
        const stored = row[field]
        const keyForm =
          stored === undefined
            ? undefined
            : ctx.rowKeyForm(fromAttributeMap({ [field]: stored }), field)
        if (keyForm == null) {
          // The stored value stays out of the error, which reaches logs.
          throw new KeyValueError({
            value: undefined,
            reason: `the list index row holds no readable value for "${field}"`,
            message:
              `[EDD-9168] Aggregate "${aggregateName}" list: the list index row of a root item ` +
              `holds no readable value for "${field}", a list sort key composite bounded by ` +
              `within, so it has no key text to compare. Project "${field}" onto the list ` +
              "index. Nothing was returned.",
          })
        }
        return keyForm
      },
    }),
    ineligible: (tupleFields) =>
      schema.escapeKeys !== true && tupleFields.some((field) => canHoldDelimiter(ctx, field))
        ? "escapeKeys off: a tuple composite's text can hold the delimiter"
        : undefined,
    fingerprint: ({ prefix, bounds: planned }) => ({
      kind: "list",
      aggregate: aggregateName,
      list: list.name,
      index: list.index,
      pkField: list.pk.field,
      skField: list.sk.field,
      pk: ctx.pkValue,
      casing: schema.casing,
      escapeKeys: schema.escapeKeys === true,
      prefix,
      pins,
      // A value folded from the key isn't an `{ eq }` bound the caller wrote: with `escapeKeys`
      // off it keeps the gap match's exact check, so the two are different searches (§8, B4).
      folded: sk.filter((field) => Object.hasOwn(folded, field)),
      sk,
      bounds: planned,
    }),
  }
  return WithinPlan.compositeWithinPlan(site, pins.length, prefix0, bounds, {
    maxSkips,
    alwaysChecked,
  })
}

/** A row's value missing where a bound needs it: `EDD-9168`, as the composite plan reads it. */
const unreadable = (aggregateName: string, field: string): never => {
  // The stored value stays out of the error, which reaches logs.
  throw new KeyValueError({
    value: undefined,
    reason: `the list index row holds no readable value for "${field}"`,
    message:
      `[EDD-9168] Aggregate "${aggregateName}" list: the list index row of a root item ` +
      `holds no readable value for "${field}", a list sort key composite bounded by ` +
      `within, so it has no key text to compare. Project "${field}" onto the list ` +
      "index. Nothing was returned.",
  })
}

const isDateStorage = (storage: ZOrderCurve.DimensionStorage): boolean =>
  storage._tag === "Epoch" || storage._tag === "UtcIsoString" || storage._tag === "ZonedIsoString"

/**
 * The plan of a call on a Z-order list (§4.2, §5.3): the key's sort key values are a prefix
 * composite's pin or a dimension's `{ eq }`, beside `within`'s bounds, planned by the core an
 * entity's Z-order accessor uses (`WithinPlan.zorderWithinPlan`) over the list's binary key.
 */
const zorderListPlanner = (
  ctx: ListPlanContext,
  given: (field: string) => unknown,
  within: Readonly<Record<string, unknown>>,
  maxSkips: number | undefined,
) => {
  const { aggregateName, list, schema } = ctx
  if (!KeyComposer.isZOrderHalf(list.sk)) {
    throw new Error("[internal] A Z-order list plan reached a composite sort key.")
  }
  const half = list.sk
  const head = `within on list "${list.name}" of aggregate "${aggregateName}"`
  const refuse = (why: string): never => {
    throw new Error(`[EDD-9093] ${head}: ${why}`)
  }
  const prefixFields = new Set(half.zorderHalf.prefix.map((part) => part.field))
  const dimensions = new Map(
    (half.zorderHalf.layout?.dimensions ?? []).map((dimension) => [dimension.field, dimension]),
  )
  const bounds: Record<string, unknown> = { ...within }
  for (const field of zorderFields(half)) {
    const value = given(field)
    if (value === undefined) continue
    if (Object.hasOwn(within, field)) {
      refuse(
        `"${field}" is given in the key, so it can't also be bounded. Drop it from the key to ` +
          "bound it here.",
      )
    }
    bounds[field] = prefixFields.has(field) ? value : { eq: value }
  }
  const casing = KeyComposer.effectiveCasing(schema, {
    index: list.index,
    pk: { field: list.pk.field, composite: list.pk.composite },
    sk: half,
  } as KeyComposer.IndexDefinition)
  const site: WithinPlan.ZOrderSite = {
    refusalHead: head,
    owner: aggregateName,
    index: list.index,
    pkField: list.pk.field,
    pkValue: ctx.pkValue,
    skField: half.field,
    pkComposites: list.pk.composite,
    partitionComposite: (field) =>
      `"${field}" is a partition key composite of the list: give it in the key.`,
    half,
    schema,
    casing,
    keyForm: (field, value, refuseBound) => {
      if (value === undefined || value === null) {
        return refuseBound(`a bound on "${field}" has no value.`)
      }
      const dimension = dimensions.get(field)
      if (dimension !== undefined && isDateStorage(dimension.storage)) {
        const instant = ctx.instant?.(field, value)
        if (instant === undefined) {
          return refuseBound(
            `the bound on "${field}" is ${JSON.stringify(String(value))} (${typeof value}), which ` +
              "is not a date.",
          )
        }
        return instant
      }
      const keyForm = ctx.keyInput(field, value)
      if (keyForm === undefined) return refuseBound(`a bound on "${field}" has no value.`)
      const kind = dimension?.spec.kind
      const fits =
        kind === "int" || kind === "float"
          ? typeof keyForm === "number" || typeof keyForm === "bigint"
          : kind === "string"
            ? typeof keyForm === "string"
            : !Array.isArray(keyForm) && Object.getPrototypeOf(keyForm) !== Object.prototype
      if (!fits) {
        return refuseBound(
          `the bound on "${field}" is ${JSON.stringify(String(value))} (${typeof value}), which ` +
            `isn't a value of the ${kind ?? "prefix composite"}${kind === undefined ? "" : " dimension"}.`,
        )
      }
      if (dimension === undefined) {
        try {
          WithinPlan.valueText(schema, casing, keyForm)
        } catch (error) {
          if (isRefusedValue(error)) throw error
          return refuseBound(
            `the bound on "${field}" is ${JSON.stringify(String(value))} (${typeof value}), ` +
              "which composes no key text for the composite.",
          )
        }
      }
      return keyForm
    },
    reader: (field) => ({
      attribute: field,
      read: (row: Record<string, AttributeValue>) => {
        const stored = row[field]
        const dimension = dimensions.get(field)
        const plain = stored === undefined ? undefined : fromAttributeMap({ [field]: stored })
        const value =
          plain === undefined
            ? undefined
            : dimension !== undefined && isDateStorage(dimension.storage)
              ? ctx.instant?.(field, plain[field])
              : ctx.rowKeyForm(plain, field)
        return value == null ? unreadable(aggregateName, field) : value
      },
    }),
    renameExpr: (expr) => ctx.renameFilter?.(expr) ?? expr,
    filterable: (field, storage) => ctx.filterable?.(field, storage) ?? false,
    isoOperand: (_keyForm, ms) => new Date(ms).toISOString(),
    fingerprint: ({ prefix, box, layout, bounds: planned }) => ({
      kind: "list-zorder",
      aggregate: aggregateName,
      list: list.name,
      index: list.index,
      pkField: list.pk.field,
      skField: half.field,
      pk: ctx.pkValue,
      casing,
      escapeKeys: schema.escapeKeys === true,
      prefix,
      box,
      layout,
      bounds: planned,
    }),
    plans:
      ctx.zorderPlans ??
      ((box, maxRanges, refineFactor) =>
        WithinPlan.makeZOrderPlans(half.zorderHalf.layout!)(box, maxRanges, refineFactor)),
  }
  return WithinPlan.zorderWithinPlan(site, bounds, { maxSkips })
}

/** What a planned call reads with, beside its plan (§7.1). */
export interface ListQueryOptions {
  readonly tableName: string
  /** Index key and table key attribute names: a resume key. */
  readonly keyFields: ReadonlyArray<string>
  /** The caller's filter, already named and in stored form, as the plain read compiles it. */
  readonly filter: Expr | undefined
  readonly filterBy: ((rootItem: Record<string, unknown>) => boolean) | undefined
  readonly limit: number | undefined
  readonly pageSize: number | undefined
  readonly reverse: boolean
  readonly cursor: string | undefined
  readonly maxSkips: number | undefined
  /** A Z-order list's `zorder` options, validated by the route. */
  readonly zorder?: Query.ZOrderOptions | undefined
  readonly onRequest: ((event: Query.QueryRequestEvent) => Effect.Effect<void>) | undefined
}

/**
 * The `Query` a planned call runs over the list index (§7.1): no ownership clause (the plain read
 * sends none), the root row unmarshalled as `filterBy` receives it, the caller's options, and the
 * plan. A refused bound fails with a `ValidationError` naming the list, nothing sent; anything else
 * thrown is a defect.
 */
export const planListQuery = (
  ctx: ListPlanContext,
  given: (field: string) => unknown,
  within: Readonly<Record<string, unknown>>,
  options: ListQueryOptions,
): Effect.Effect<Query.Query<Record<string, unknown>>, ValidationError> =>
  Effect.suspend(() => {
    try {
      const planned = KeyComposer.isZOrderHalf(ctx.list.sk)
        ? zorderListPlanner(ctx, given, within, options.maxSkips)
        : listPlanner(ctx, given, within, options.maxSkips)
      let query = Query.make<Record<string, unknown>>({
        tableName: options.tableName,
        indexName: ctx.list.index,
        pkField: ctx.list.pk.field,
        pkValue: ctx.pkValue,
        skField: ctx.list.sk.field,
        entityTypes: [],
        decoder: (raw) => Effect.succeed(raw),
        keyFields: options.keyFields,
        operationTarget: ctx.aggregateName,
        keyConditionDiagnosis: {
          operation: "list",
          label: `Aggregate "${ctx.aggregateName}" list`,
        },
      })
      if (options.filter !== undefined) query = Query.filterExprStored(query, options.filter)
      if (options.filterBy !== undefined) query = Query.filterBy(query, options.filterBy)
      if (options.limit !== undefined) query = Query.limit(query, options.limit)
      if (options.pageSize !== undefined) query = Query.pageSize(query, options.pageSize)
      if (options.reverse) query = Query.reverse(query)
      if (options.cursor !== undefined) query = Query.startFrom(query, options.cursor)
      if (options.onRequest !== undefined) query = Query.onRequest(query, options.onRequest)
      if (options.zorder !== undefined) query = Query.plan(query, { zorder: options.zorder })
      // Every planned call bounds something; `undefined` only when no bound is defined, which the
      // route sends to the plain read.
      if (planned !== undefined) query = Query.plan(query, planned)
      return Effect.succeed(query)
    } catch (error) {
      // A value the plan or the query refuses (`EDD-9093`, `EDD-9050`, `EDD-9095`, a value with no
      // key text) is the caller's: a `ValidationError`, nothing sent. Anything else is a defect.
      if (isRefusedValue(error)) return Effect.fail(listRefusal(ctx.aggregateName, error))
      if (error instanceof Error && /^\[EDD-\d{4}\]/.test(error.message)) {
        return Effect.fail(listRefusal(ctx.aggregateName, `${error.message} Nothing was sent.`))
      }
      return Effect.die(error)
    }
  })

/**
 * Every `ValidationError` leaving a planned call's query, named for the list (§7.3): the aggregate's
 * name and `operation: "list"` (`"list.filter"` for a filter's), cause kept. `Capacity.delegate`
 * names a refused value `Query.execute` / `Query.collect`, and a cursor refusal `query.startFrom`.
 */
export const asListErrors = <A, E, R>(
  aggregateName: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.mapError(effect, (error) =>
    error instanceof ValidationError
      ? (new ValidationError({
          entityType: aggregateName,
          operation: error.operation.endsWith(".filter") ? "list.filter" : "list",
          cause: error.cause,
        }) as E)
      : error,
  )

/** What a plain call's request is, described for {@link Query.QueryExplain} (§3.2). */
export const plainExplain = (args: {
  readonly list: ListShape
  /** The sort key condition the plain read sends, if any. */
  readonly condition: Query.SortKeyCondition | undefined
  /** The gap conditions the list adds to the root filter (not the caller's). */
  readonly gapFilter: string | undefined
  /** The composites the gap match checks per row. */
  readonly gapChecks: ReadonlyArray<string>
  readonly limit: number | undefined
  readonly pageSize: number | undefined
  /** Something drops rows: a filter or a predicate. */
  readonly drops: boolean
}): Query.QueryExplain => {
  const { list } = args
  const [lower, upper] = displayKeyCondition(args.condition)
  return {
    index: list.index,
    plan: "key",
    reason:
      list.cardinality !== undefined && list.cardinality > 0
        ? `list key, ${list.cardinality} shards read in turn`
        : "list key",
    keyConditions:
      args.condition === undefined
        ? []
        : [{ lower, upper, exact: args.gapChecks.length === 0 && args.gapFilter === undefined }],
    filter: args.gapFilter,
    rowChecks: args.gapChecks,
    sizing:
      args.pageSize !== undefined
        ? "fixed"
        : args.limit !== undefined && !args.drops
          ? "budget"
          : "natural",
  }
}

/** The fingerprint text a list's plan would carry (tests only: the cursor holds its hash). */
export const fingerprintText = (input: unknown): string => canonicalJson(input)
