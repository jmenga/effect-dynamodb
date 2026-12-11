/**
 * @internal BoundQuery — Fluent query builder with pre-resolved services.
 *
 * `BoundQuery<Model, SkRemaining, A, W, O>` wraps a `Query<A, E, O>` with a pre-resolved
 * `provide` function so all terminals return `Effect` with `R = never`.
 *
 * - Combinators return a new `BoundQuery` (immutable).
 * - `where` consumes `SkRemaining` → `BoundQuery<Model, never, A, never, O>`.
 * - `offloaded` (#179) sets the read modes of the items' offloaded fields,
 *   carried by the offload state `O`.
 * - `where` is only available when `SkRemaining` is not `never`.
 * - `within` (#171) bounds the sort key composites `W` names; it and `where`
 *   exclude each other. On a Z-order accessor it bounds the dimensions and
 *   prefix composites, and `zorder` chooses how the box is read.
 * - Terminals: `fetch`, `collect`, `paginate`, `count`; `explain` describes
 *   the plan without sending anything.
 */

import type { ValidationError } from "@effect-dynamodb/schema/Errors.js"
import type { OffloadMode } from "@effect-dynamodb/schema/internal/EntityTypes.js"
import { ownValue, setOwn } from "@effect-dynamodb/schema/internal/OwnNames.js"
import * as KeyComposer from "@effect-dynamodb/schema/KeyComposer.js"
import { Effect, Stream } from "effect"
import type { DynamoClientError } from "../DynamoClient.js"
import { toAttributeValue } from "../Marshaller.js"
import type { NoOffloadState, OffloadModes, OffloadState } from "../Offload.js"
import * as Query from "../Query.js"
import * as Capacity from "./Capacity.js"
import type { ConditionOps, ConditionShorthand, Expr, StoredFormAt } from "./Expr.js"
import { ExprTag, operandsAsStored, parseSimpleShorthand } from "./Expr.js"
import type { OffloadedView, ReadErrors, WithItem, WithModes } from "./OffloadTypes.js"
import {
  entryOfPath,
  type PackedPath,
  type Path,
  type PathBuilder,
  type StoredBelow,
  storedPath,
  withEntry,
} from "./PathBuilder.js"

/**
 * An expression with every attribute path's top-level field renamed to its
 * stored attribute (#133), and the segments below it named as `below` names
 * them (#238). Values are left alone.
 */
const renamePaths = (
  node: unknown,
  resolve: (name: string) => string,
  below?: StoredBelow,
): unknown => {
  if (Array.isArray(node)) return node.map((item) => renamePaths(item, resolve, below))
  if (node === null || typeof node !== "object") return node
  const record = node as { readonly _tag?: unknown; readonly segments?: unknown }
  if (record._tag === "value") return node
  if ((record._tag === "path" || record._tag === "size") && Array.isArray(record.segments)) {
    return {
      ...record,
      segments: storedPath(record.segments as ReadonlyArray<string | number>, resolve, below),
    }
  }
  // Spread keeps the symbol-keyed Expr brand; string keys are walked.
  const copy: globalThis.Record<string | symbol, unknown> = { ...record }
  for (const [key, value] of Object.entries(record)) copy[key] = renamePaths(value, resolve, below)
  return copy
}

/**
 * An expression with each attribute path's segments as `rename` gives them: the same expression,
 * by identity, where `rename` gives every path's own segments back.
 */
const mapPaths = (
  node: unknown,
  rename: (segments: ReadonlyArray<string | number>) => ReadonlyArray<string | number>,
): unknown => {
  if (Array.isArray(node)) {
    const mapped = node.map((item) => mapPaths(item, rename))
    return mapped.every((item, i) => item === node[i]) ? node : mapped
  }
  if (node === null || typeof node !== "object") return node
  const record = node as { readonly _tag?: unknown; readonly segments?: unknown }
  if (record._tag === "value") return node
  if ((record._tag === "path" || record._tag === "size") && Array.isArray(record.segments)) {
    const segments = rename(record.segments as ReadonlyArray<string | number>)
    return segments === record.segments ? node : { ...record, segments }
  }
  // Spread keeps the symbol-keyed Expr brand; string keys are walked.
  let copy: globalThis.Record<string | symbol, unknown> | undefined
  for (const [key, value] of Object.entries(record)) {
    const mapped = mapPaths(value, rename)
    if (mapped === value) continue
    copy ??= { ...record }
    copy[key] = mapped
  }
  return copy ?? node
}

/** Every path an expression names, in order, as its segments. */
const pathsIn = (
  node: unknown,
  into: Array<ReadonlyArray<string | number>> = [],
): Array<ReadonlyArray<string | number>> => {
  if (Array.isArray(node)) {
    for (const item of node) pathsIn(item, into)
    return into
  }
  if (node === null || typeof node !== "object") return into
  const record = node as { readonly _tag?: unknown; readonly segments?: unknown }
  if (record._tag === "value") return into
  if ((record._tag === "path" || record._tag === "size") && Array.isArray(record.segments)) {
    into.push(record.segments as ReadonlyArray<string | number>)
    return into
  }
  for (const value of Object.values(record)) pathsIn(value, into)
  return into
}

/** Whether `below` names a segment below a path's first other than as written (#238). */
const renamedBelow = (path: ReadonlyArray<string | number>, below: StoredBelow | undefined) =>
  below?.(path).some((segment, i) => segment !== path[i + 1]) === true

// ---------------------------------------------------------------------------
// Sort key condition ops for the `where` callback
// ---------------------------------------------------------------------------

/**
 * Operand type accepted by a `.where()` condition on a sort key composite
 * whose value type is `V`.
 *
 * - **String-typed composites** (including literal unions like
 *   `"todo" | "done"`) widen to `string`, so open bounds and `beginsWith`
 *   prefixes that are not themselves valid values still typecheck.
 * - **Every other composite** keeps its own type. That is the point of
 *   issue #114: `serializeValue` encodes numbers and bigints in numeric order
 *   on the write path (`42` as `"0000000000000042"`), so a stringly-typed
 *   `"42"` compares against that text and sorts *after* every stored value —
 *   a silent mismatch. Requiring the composite's own type also lets the
 *   operand run through the composite's own codec, which is what makes a
 *   transformed composite (`Schema.BigIntFromString`) compare against the
 *   value that was actually stored.
 */
export type SkOperand<V> = [V] extends [string] ? string : V

/**
 * A `.where()` condition before its operands become key strings.
 *
 * Mirrors `Query.SortKeyCondition` but keeps the operands `unknown`, because
 * the composite's own value (a `bigint`, a `Date`, a `DateTime`) must reach
 * `composeSkCondition` intact: that hook encodes it through the model's field
 * codec — the step `Entity.put` performs before composing keys — and only then
 * serialises. Serialising here first would erase the type the codec needs.
 *
 * `Query.SortKeyCondition` is assignable to this, so a hand-built `{ eq: "x" }`
 * still satisfies the `.where()` callback.
 */
export type RawSortKeyCondition =
  | { readonly eq: unknown }
  | { readonly lt: unknown }
  | { readonly lte: unknown }
  | { readonly gt: unknown }
  | { readonly gte: unknown }
  | { readonly between: readonly [unknown, unknown] }
  | { readonly beginsWith: unknown }

/** Sort key condition operators for `.where()` callback.
 * The `field` parameter accepts values from `t` (e.g. `t.status`); `V` is
 * inferred from it so the operand type follows the composite. */
export interface SkConditionOps<SK = Record<string, unknown>> {
  readonly eq: <V extends SK[keyof SK]>(field: V, value: SkOperand<V>) => RawSortKeyCondition
  readonly lt: <V extends SK[keyof SK]>(field: V, value: SkOperand<V>) => RawSortKeyCondition
  readonly lte: <V extends SK[keyof SK]>(field: V, value: SkOperand<V>) => RawSortKeyCondition
  readonly gt: <V extends SK[keyof SK]>(field: V, value: SkOperand<V>) => RawSortKeyCondition
  readonly gte: <V extends SK[keyof SK]>(field: V, value: SkOperand<V>) => RawSortKeyCondition
  readonly between: <V extends SK[keyof SK]>(
    field: V,
    low: SkOperand<V>,
    high: SkOperand<V>,
  ) => RawSortKeyCondition
  readonly beginsWith: <V extends SK[keyof SK]>(
    field: V,
    prefix: SkOperand<V>,
  ) => RawSortKeyCondition
}

/**
 * Build the runtime `SkConditionOps` for one `.where()` invocation.
 *
 * The ops record which SK composite the caller targeted (`t.status` → the
 * string `"status"`, courtesy of `buildSkAccessor`). `composeSkCondition`
 * needs that name so it can compose the operand into the *same* position of
 * the stored sort key — otherwise the raw operand is compared against a fully
 * composed key and the condition silently matches everything or nothing.
 *
 * Operands are handed on **unserialised**. `composeSkCondition` encodes them
 * through the model's field codec — the step `Entity.put` performs before
 * composing keys — and then composes, so both sides of the comparison come out
 * of one pipeline (issues #114 and the encoded/decoded gap it exposed).
 * Without a hook there is no model to consult, so `KeyComposer.serializeValue`
 * is applied directly: the same numeric encoding / ISO formatting the write
 * path uses. Casing is never applied here — it belongs to key composition.
 *
 * The callback is invoked synchronously and exactly once, so a closed-over
 * mutable slot is safe here.
 */
const makeSkConditionOps = (): {
  readonly ops: SkConditionOps<any>
  readonly targetField: () => string | undefined
} => {
  let target: string | undefined
  const capture = (field: unknown): void => {
    if (typeof field === "string") target = field
  }
  const ops: SkConditionOps<any> = {
    eq: (field, value) => {
      capture(field)
      return { eq: value }
    },
    lt: (field, value) => {
      capture(field)
      return { lt: value }
    },
    lte: (field, value) => {
      capture(field)
      return { lte: value }
    },
    gt: (field, value) => {
      capture(field)
      return { gt: value }
    },
    gte: (field, value) => {
      capture(field)
      return { gte: value }
    },
    between: (field, low, high) => {
      capture(field)
      return { between: [low, high] }
    },
    beginsWith: (field, prefix) => {
      capture(field)
      return { beginsWith: prefix }
    },
  }
  return { ops, targetField: () => target }
}

/**
 * Serialise a raw condition's operands. Used only when no `composeSkCondition`
 * hook is present — with one, encoding + composition happen there instead.
 */
const serializeRawCondition = (condition: RawSortKeyCondition): Query.SortKeyCondition => {
  const s = (value: unknown): string => KeyComposer.serializeValue(value)
  if ("eq" in condition) return { eq: s(condition.eq) }
  if ("lt" in condition) return { lt: s(condition.lt) }
  if ("lte" in condition) return { lte: s(condition.lte) }
  if ("gt" in condition) return { gt: s(condition.gt) }
  if ("gte" in condition) return { gte: s(condition.gte) }
  if ("between" in condition) return { between: [s(condition.between[0]), s(condition.between[1])] }
  return { beginsWith: s(condition.beginsWith) }
}

/** Build the runtime sk accessor object — each property returns its field name. */
const buildSkAccessor = (fields: ReadonlyArray<string>): Record<string, string> => {
  const acc: Record<string, string> = {}
  for (const f of fields) setOwn(acc, f, f)
  return acc
}

// ---------------------------------------------------------------------------
// BoundQuery interface — base methods (always available)
// ---------------------------------------------------------------------------

export interface BoundQueryBase<
  Model,
  SkRemaining,
  A,
  W extends WithinSpec<any, WithinKind> = never,
  O extends OffloadState = NoOffloadState,
> {
  /** Add a filter expression (post-read). Callback or shorthand. */
  readonly filter: {
    (
      fn: (t: PathBuilder<Model, Model, never>, ops: ConditionOps<Model>) => Expr,
    ): BoundQuery<Model, SkRemaining, A, W, O>
    (shorthand: ConditionShorthand): BoundQuery<Model, SkRemaining, A, W, O>
  }

  /**
   * Add a **client-side** predicate, evaluated on the decoded item inside the
   * same accumulate loop `.limit()` uses — so a page still fills to `n` and its
   * cursor still resumes after the last item kept (#122).
   *
   * Prefer `.filter()` whenever DynamoDB can express the condition: a
   * `FilterExpression` is evaluated before the rows cross the wire, while this
   * runs after, so every examined row is still read and paid for. Reach for it
   * when the comparison is not expressible server-side — case-insensitive
   * matching being the standard case, since DynamoDB has no `lower()`:
   *
   * ```ts
   * db.entities.Venues.byCity({ city: "melbourne" })
   *   .filterBy((v) => v.name.toLowerCase().startsWith("melbourne"))
   *   .limit(25)
   *   .fetch()
   * ```
   *
   * Cannot be combined with `.select()` — see EDD-9054.
   */
  readonly filterBy: (predicate: (item: A) => boolean) => BoundQuery<Model, SkRemaining, A, W, O>

  /** Select specific attributes (projection). Callback or string array. */
  readonly select: {
    (
      fn: (
        t: PathBuilder<Model, Model, never>,
      ) => ReadonlyArray<Path<Model, any, any> | PackedPath<Model, any, any>>,
    ): BoundQuery<
      Model,
      SkRemaining,
      Record<string, unknown>,
      W,
      WithItem<O, Record<string, unknown>>
    >
    (
      attributes: ReadonlyArray<string>,
    ): BoundQuery<
      Model,
      SkRemaining,
      Record<string, unknown>,
      W,
      WithItem<O, Record<string, unknown>>
    >
  }

  /**
   * Return at most `n` items — a contract on results. The query accumulates
   * across as many requests as it takes, which is what makes it work under a
   * `.filter()`, sizing each request from the pass rate the earlier ones
   * showed. Use `.pageSize()` to size the requests themselves, or
   * `.pageSize("natural")` for 1.36's sizing; a query with `.maxPages()` keeps
   * 1.36's sizing too.
   */
  readonly limit: (n: number) => BoundQuery<Model, SkRemaining, A, W, O>

  /**
   * Fetch in batches of `n` — sets DynamoDB's `Limit` (rows examined per
   * request). A contract on round trips, not on what comes back. `"natural"`
   * sizes requests exactly as 1.36 did (natural 1 MB pages under a filter);
   * any other string throws `[EDD-9095]`.
   */
  readonly pageSize: (size: number | "natural") => BoundQuery<Model, SkRemaining, A, W, O>

  /**
   * Run `observer` after every request a terminal sends, with the `Limit` sent
   * and the rows DynamoDB examined, the filter kept and the query accepted
   * (`Query.QueryRequestEvent`). Its failure is a defect; DynamoDB calls it
   * makes are not charged to the query's consumed capacity.
   */
  readonly onRequest: (
    observer: (event: Query.QueryRequestEvent) => Effect.Effect<void>,
  ) => BoundQuery<Model, SkRemaining, A, W, O>

  /**
   * Set the maximum number of DynamoDB pages to fetch. On a sharded index, the
   * maximum number of rounds: each reads at most one page per partition.
   */
  readonly maxPages: (n: number) => BoundQuery<Model, SkRemaining, A, W, O>

  /**
   * How many requests a query of a sharded index sends at once (#183). The
   * default is one per partition. Has no effect on an unsharded index. Anything
   * but a positive integer throws `[EDD-9105]`.
   */
  readonly concurrency: (n: number) => BoundQuery<Model, SkRemaining, A, W, O>

  /** Reverse the sort order (ScanIndexForward = false). */
  readonly reverse: () => BoundQuery<Model, SkRemaining, A, W, O>

  /**
   * Resume pagination from an opaque cursor. The cursor is decoded when a
   * terminal runs: a malformed one fails it with a `ValidationError`
   * (`[EDD-9094]`), as does a `.within()` cursor on a query without
   * `.within()`. A `.within()` query also refuses one from another plan
   * (other bounds, partition, direction or index declaration) or positioned
   * outside its own. A query without `.within()` can't recognise another
   * query's well-formed cursor: DynamoDB may reject it
   * (`DynamoValidationError`) or the query resumes from it.
   */
  readonly startFrom: (cursor: string) => BoundQuery<Model, SkRemaining, A, W, O>

  /**
   * Bind this query's cursors to `scope` (a tenant, a fleet, a user), over
   * the ambient `CursorCodec.CursorScope`. Under `CursorCodec.bound()` or
   * `CursorCodec.sealed()`, a cursor made under another scope is refused with
   * a `ValidationError` (`[EDD-9094]`, `cursorProblem: "otherScope"`) before
   * anything is sent. The default `plain` codec ignores it.
   */
  readonly cursorScope: (scope: string) => BoundQuery<Model, SkRemaining, A, W, O>

  /**
   * Carry `context` in the cursor `.fetch()` hands back, read again with
   * `CursorCodec.contextOf(cursor)`: what a later page must repeat, such as a
   * key range computed from the clock on the first page. Needs
   * `CursorCodec.bound()` (readable) or `CursorCodec.sealed()` (sealed); under
   * the default `plain` codec a terminal fails with a `ValidationError`
   * (`[EDD-9194]`) before anything is sent.
   */
  readonly cursorContext: (context: string) => BoundQuery<Model, SkRemaining, A, W, O>

  /**
   * Enable consistent reads. DynamoDB rejects them on a GSI, which it reads
   * only eventually consistently: the query then fails with a
   * `ValidationError` naming the index.
   */
  readonly consistentRead: () => BoundQuery<Model, SkRemaining, A, W, O>

  /** Skip the __edd_e__ entity type filter. */
  readonly ignoreOwnership: () => BoundQuery<Model, SkRemaining, A, W, O>

  /**
   * Read the items' offloaded fields (#179) in `mode` — `"eager"` / `"lazy"`
   * for both kinds, or `{ overflow?, binary? }` over the current modes
   * (defaults: overflow eager, binary lazy). Re-types the items and the
   * terminals' blob errors; a lazy read fetches nothing until a handle is
   * read. Call it before `.filterBy()`, whose predicate is typed on the item:
   * after it, it throws `[EDD-9117]`, as it does for an unknown mode (from
   * untyped code). A member that offloads nothing is unchanged.
   */
  readonly offloaded: <const M extends OffloadMode | OffloadModes>(
    mode: M,
  ) => BoundQuery<Model, SkRemaining, OffloadedView<A, O, M>, W, WithModes<O, M>>

  /** Execute a single page. Returns items + opaque cursor. */
  readonly fetch: () => Effect.Effect<
    Query.Page<A>,
    DynamoClientError | ValidationError | ReadErrors<O>,
    never
  >

  /** Execute and collect all pages into a single array. */
  readonly collect: () => Effect.Effect<
    Array<A>,
    DynamoClientError | ValidationError | ReadErrors<O>,
    never
  >

  /** Execute and return a lazy Stream of items. Automatically paginates. */
  readonly paginate: () => Stream.Stream<
    A,
    DynamoClientError | ValidationError | ReadErrors<O>,
    never
  >

  /**
   * Execute a count-only query (no items returned).
   *
   * Under `.filterBy()` there is nothing to count server-side — `Select:
   * "COUNT"` returns no items to run the predicate against — so the rows are
   * read and the accepted ones counted. Correct, but it pays for the read;
   * that is why the error channel carries `ValidationError` (decode can fail).
   */
  readonly count: () => Effect.Effect<
    number,
    DynamoClientError | ValidationError | ReadErrors<O>,
    never
  >

  /**
   * Describe what the terminals would send — the plan (`key`, `skip-scan`,
   * `filter`, or a Z-order `naive` / `jump` / `precise` / `empty`), why it
   * was chosen, the key ranges known up front, the fields
   * checked per row and how requests are sized — without sending anything.
   * A `startFrom` cursor is not read: the plan is described from its start.
   */
  readonly explain: () => Effect.Effect<Query.QueryExplain, never, never>
}

// ---------------------------------------------------------------------------
// Where method — only available when SkRemaining is not never
// ---------------------------------------------------------------------------

export interface BoundQueryWithWhere<
  Model,
  SkRemaining,
  A,
  O extends OffloadState = NoOffloadState,
> {
  /**
   * Sort key condition on remaining SK composites.
   * Consumes SkRemaining — cannot be called twice.
   *
   * ```ts
   * .where((t, { beginsWith }) => beginsWith(t.status, "d"))
   * .where((t, { eq }) => eq(t.status, "done"))
   * ```
   */
  readonly where: (
    fn: (t: SkRemaining, ops: SkConditionOps<SkRemaining>) => RawSortKeyCondition,
  ) => BoundQuery<Model, never, A, never, O>
}

// ---------------------------------------------------------------------------
// Within method — only available when W names bounds (#171)
// ---------------------------------------------------------------------------

/** Which accessor a `.within()` belongs to. */
export type WithinKind = "composite" | "zorder"

/** What `.within()` accepts on an accessor (`bounds`), and the kind of accessor. */
export interface WithinSpec<B, K extends WithinKind> {
  readonly bounds: B
  readonly kind: K
}

/** `.within()` consumed on a Z-order accessor: `.zorder()` stays available. */
export type ZOrderApplied = WithinSpec<never, "zorder">

type BoundOperator = "eq" | "between" | "gt" | "gte" | "lt" | "lte" | "in"

/**
 * `T`, every other operator ruled out — so `{ eq, gte }` or `{ lt, lte }` is
 * a type error rather than a union member that excess property checks pass.
 */
type Only<T> = T & { readonly [K in Exclude<BoundOperator, keyof T>]?: never }

/** A lower bound: `gt` or `gte`, not both. */
export type LowerBound<V> = Only<{ readonly gt: V }> | Only<{ readonly gte: V }>

/** An upper bound: `lt` or `lte`, not both. */
export type UpperBound<V> = Only<{ readonly lt: V }> | Only<{ readonly lte: V }>

/**
 * A `.within()` bound on one field: a value, an inclusive pair, or one or two
 * open ends. Bounds are compared in key form — the value composed into the
 * sort key (numbers padded, dates as stored, strings cased).
 */
export type RangeBound<V> =
  | Only<{ readonly eq: V }>
  | Only<{ readonly between: readonly [V, V] }>
  | LowerBound<V>
  | UpperBound<V>
  | Only<{ readonly gt: V; readonly lt: V }>
  | Only<{ readonly gt: V; readonly lte: V }>
  | Only<{ readonly gte: V; readonly lt: V }>
  | Only<{ readonly gte: V; readonly lte: V }>

/**
 * The members of a literals dimension entry `D` over a field of type `V`: its
 * declared `values`, else the field's members. `never` for any other entry (a
 * range, a date-time window, a byte width).
 */
type LiteralsEntryMembers<D, V> = D extends string
  ? Exclude<V, undefined>
  : D extends
        | { readonly min: unknown }
        | { readonly max: unknown }
        | { readonly from: unknown }
        | { readonly unit: unknown }
        | { readonly bytes: unknown }
    ? never
    : D extends { readonly values: ReadonlyArray<infer L> }
      ? L
      : Exclude<V, undefined>

/**
 * A `.within()` bound on one dimension of a Z-order sort key (#171), declared
 * as entry `D` over a field of type `V`: a {@link RangeBound} in the field's
 * own type — for a literals dimension by its members' order — and, for a
 * literals dimension only, a set of members.
 */
export type DimensionBound<D, V> = [LiteralsEntryMembers<D, V>] extends [never]
  ? RangeBound<V>
  :
      | RangeBound<LiteralsEntryMembers<D, V>>
      | Only<{ readonly in: ReadonlyArray<LiteralsEntryMembers<D, V>> }>

export interface WithinOptions {
  /**
   * Skip-scan probe budget per terminal call. After this many probes, the
   * rest of the range is read once with the bounds checked per row. `0`
   * never skips. Default 32.
   */
  readonly maxSkips?: number | undefined
}

export interface BoundQueryWithin<
  Model,
  A,
  W extends WithinSpec<any, WithinKind>,
  O extends OffloadState = NoOffloadState,
> {
  /**
   * Bound the sort key composites the accessor left open — any of them, not
   * only the leading one:
   *
   * ```ts
   * db.entities.Listings.byCategory({ category: "bikes" })
   *   .within({ price: { gte: 100, lte: 500 } })
   *   .collect()
   * ```
   *
   * The bounds the key condition can reach are read by key. When open
   * composites lie before the first bound, the query *skip-scans*: a one-row
   * probe finds each distinct value of them (a *tuple*), and only that tuple's
   * matching range is read — results come back in sort key order. Bounds the
   * key condition can't express are checked on each row. A free-form string
   * composite before the bound, or an index that also holds history rows,
   * can't be skipped soundly: the range is read once with every bound checked
   * per row (`explain()` says which plan runs, and why).
   *
   * On a Z-order accessor (#171), the dimensions bound a box — any of them, in
   * the fields' own types (`in` for a `literals` dimension) — and the prefix
   * composites take one exact value each. The box is read as address ranges
   * (`.zorder()` picks how); a prefix composite left out is skip-scanned.
   * Every bound is exact: a `FilterExpression` where DynamoDB's comparison
   * agrees with the dimension's order, a per-row check where it doesn't.
   *
   * Excludes `.where()`. Values are the composites' own types.
   */
  readonly within: (
    bounds: W["bounds"],
    options?: WithinOptions,
  ) => BoundQuery<Model, never, A, W["kind"] extends "zorder" ? ZOrderApplied : never, O>
}

// ---------------------------------------------------------------------------
// ZOrder method — only on a Z-order accessor (#171)
// ---------------------------------------------------------------------------

export interface BoundQueryZOrder<
  Model,
  SkRemaining,
  A,
  W extends WithinSpec<any, WithinKind>,
  O extends OffloadState = NoOffloadState,
> {
  /**
   * How the box `.within()` bounds is read — before or after `.within()`;
   * later calls merge over earlier ones:
   *
   * ```ts
   * db.entities.Listings.byFacets({ region: "north" })
   *   .within({ price: { lte: 500_000 }, bedrooms: { gte: 3 } })
   *   .zorder({ strategy: "precise", maxRanges: 32 })
   *   .collect()
   * ```
   *
   * An unknown `strategy`, or a `maxRanges` / `concurrency` that isn't a
   * positive integer, throws `[EDD-9095]`.
   */
  readonly zorder: (options: Query.ZOrderOptions) => BoundQuery<Model, SkRemaining, A, W, O>
}

// ---------------------------------------------------------------------------
// BoundQuery — conditional type that includes `where` only when SkRemaining != never
// ---------------------------------------------------------------------------

export type BoundQuery<
  Model,
  SkRemaining,
  A,
  W extends WithinSpec<any, WithinKind> = never,
  O extends OffloadState = NoOffloadState,
> = BoundQueryBase<Model, SkRemaining, A, W, O> &
  ([SkRemaining] extends [never] ? {} : BoundQueryWithWhere<Model, SkRemaining, A, O>) &
  ([W] extends [never]
    ? {}
    : [W["bounds"]] extends [never]
      ? {}
      : BoundQueryWithin<Model, A, W, O>) &
  ([W] extends [never]
    ? {}
    : W["kind"] extends "zorder"
      ? BoundQueryZOrder<Model, SkRemaining, A, W, O>
      : {})

// ---------------------------------------------------------------------------
// BoundQuery config — passed to impl at construction
// ---------------------------------------------------------------------------

/** @internal */
export interface BoundQueryConfig<Model> {
  readonly pathBuilder: PathBuilder<Model, Model, never>
  readonly conditionOps: ConditionOps<Model>
  /** SK composite field names for building the SkAccessor in `.where()`. */
  readonly skFields?: ReadonlyArray<string> | undefined
  readonly provide: <X, E>(eff: Effect.Effect<X, E, any>) => Effect.Effect<X, E, never>
  /**
   * Optional: the operation its terminals report as (consumed capacity, #174)
   * — `Entity.query` with the accessor name, `Collection.query`, … Without
   * it, `Entity.scan` / `Entity.query` from the descriptor.
   */
  readonly operation?:
    | {
        readonly name: string
        readonly target?: string | undefined
        readonly index?: string | undefined
      }
    | undefined
  /**
   * Optional: transform the raw SK condition produced by `.where()` into one
   * whose operands are composed the same way stored sort keys are.
   *
   * `field` is the SK composite name the caller targeted (`t.status` →
   * `"status"`), or `undefined` when the callback did not go through the sk
   * accessor. `undefined` when no stored key satisfies the condition: the
   * query plans `empty` and sends nothing (#171).
   */
  readonly composeSkCondition?: (
    condition: RawSortKeyCondition,
    field: string | undefined,
  ) => Query.SortKeyCondition | undefined
  /**
   * Optional: plan `.within(bounds)` on the query (#171) — an accessor's own
   * composites and encoders turn the bounds into key ranges and row checks.
   * Throws `[EDD-9093]` / `[EDD-9050]` for bounds it can't use. Without it,
   * `.within()` is refused (collections, scans).
   */
  readonly planWithin?: <X, E, O extends OffloadState>(
    query: Query.Query<X, E, O>,
    bounds: Record<string, unknown>,
    options: WithinOptions | undefined,
  ) => Query.Query<X, E, O>
  /** Optional: the accessor reads a Z-order sort key, so `.zorder()` applies (#171). */
  readonly zorder?: boolean | undefined
  /**
   * Optional: how `collect()` shapes the items — a collection groups them by
   * member. Carried through every combinator, so `.filter().collect()` groups
   * as `collect()` does (#133).
   */
  readonly groupCollected?: ((items: ReadonlyArray<unknown>) => unknown) | undefined
  /**
   * Optional: how `paginate()` shapes each streamed item (`undefined` drops
   * it) — a collection tags each with its member (#133).
   */
  readonly tagStreamed?: ((item: unknown) => unknown) | undefined
  /**
   * Optional: how `.filter()` names the stored attributes of renamed fields
   * (#133) — see {@link entityNaming} / {@link collectionNaming}.
   */
  readonly renameExpr?: ((expr: Expr) => Expr) | undefined
  /**
   * Optional: what `.select()` becomes when stored names differ from the
   * domain names asked for (#133). Without it, a plain projection.
   */
  readonly selectAs?:
    | ((
        query: Query.Query<any, any, any>,
        paths: ReadonlyArray<ReadonlyArray<string | number>>,
        form: "attributes" | "paths",
      ) => Query.Query<Record<string, unknown>, any, any>)
    | undefined
}

/** The plain projection: the domain names are the stored names. */
const plainSelect = (
  query: Query.Query<any, any, any>,
  paths: ReadonlyArray<ReadonlyArray<string | number>>,
  form: "attributes" | "paths",
): Query.Query<Record<string, unknown>, any, any> =>
  form === "attributes"
    ? Query.select(
        query,
        paths.map((path) => String(path[0])),
      )
    : Query.selectPaths(query, paths)

/** `paths` without repeats, in order. */
const uniquePaths = (
  paths: ReadonlyArray<ReadonlyArray<string | number>>,
): ReadonlyArray<ReadonlyArray<string | number>> => [
  ...new Map(paths.map((path) => [JSON.stringify(path), path])).values(),
]

/** The top-level field names an expression's paths name. */
const pathHeads = (node: unknown, into: Set<string> = new Set()): Set<string> => {
  if (Array.isArray(node)) {
    for (const item of node) pathHeads(item, into)
    return into
  }
  if (node === null || typeof node !== "object") return into
  const record = node as { readonly _tag?: unknown; readonly segments?: unknown }
  if (record._tag === "value") return into
  if ((record._tag === "path" || record._tag === "size") && Array.isArray(record.segments)) {
    const head = record.segments[0]
    if (typeof head === "string") into.add(head)
    return into
  }
  for (const value of Object.values(record)) pathHeads(value, into)
  return into
}

/**
 * @internal How an entity's rows are read whole for a select (#238): its sparse map fields, which
 * no projection can name, the map a stored attribute is read into (an entry's attribute, or the
 * attribute a `field:` rename stores a map under), and a stored row as a read sees it
 * (`toDomainView`: the maps rebuilt, then each renamed field under its domain name).
 */
export interface WholeRows {
  readonly sparseFields: ReadonlyArray<string>
  readonly mapOf: (attribute: string) => string | undefined
  readonly view: (raw: Record<string, unknown>) => Record<string, unknown>
  /**
   * A filter (domain-named) whose conditions on an entry of a sparse map a `field:` rename stores
   * whole ask the row where it holds the map, as a condition does (`Entity._entryForms`).
   */
  readonly entryForms: (expr: Expr) => Expr
  /** The attribute entry `key` of map `field` is stored under (`<prefix>#<key>`). */
  readonly entryAttribute: (field: string, key: string) => string
  /**
   * The attribute a `field:` rename stores map `field` under whole, if it's renamed: a read takes
   * it in place of the entries when the row holds it (`Entity._sparseWholeAttribute`).
   */
  readonly wholeAttribute: (field: string) => string | undefined
}

/** @internal An entity's {@link WholeRows}, or `undefined` when it has no sparse map field. */
export const wholeRowsOf = (entity: {
  readonly _sparseFieldNames?: ReadonlyArray<string> | undefined
  readonly _sparseMapOf?: ((attribute: string) => string | undefined) | undefined
  readonly _toDomainView?: ((raw: Record<string, unknown>) => Record<string, unknown>) | undefined
  readonly _entryForms?: ((expr: Expr) => Expr) | undefined
  readonly _sparseEntryAttribute?: ((field: string, key: string) => string) | undefined
  readonly _sparseWholeAttribute?: ((field: string) => string | undefined) | undefined
}): WholeRows | undefined =>
  entity._sparseFieldNames === undefined ||
  entity._sparseFieldNames.length === 0 ||
  entity._sparseMapOf === undefined ||
  entity._toDomainView === undefined ||
  entity._sparseEntryAttribute === undefined ||
  entity._sparseWholeAttribute === undefined
    ? undefined
    : {
        sparseFields: entity._sparseFieldNames,
        mapOf: entity._sparseMapOf,
        view: entity._toDomainView,
        entryForms: entity._entryForms ?? ((expr) => expr),
        entryAttribute: entity._sparseEntryAttribute,
        wholeAttribute: entity._sparseWholeAttribute,
      }

/** @internal Whether a selected path names one of `sparseFields` (its first segment, as a field). */
const namesMap = (path: ReadonlyArray<string | number>, sparseFields: ReadonlyArray<string>) =>
  typeof path[0] === "string" && sparseFields.includes(path[0])

/**
 * @internal A selected path as its map's field names it (#238): a path `.entry(key)` built is
 * `[field, key, ...below]`, so a select of an entry returns the map trimmed to that entry, as the
 * read rebuilds it. Any other path as given.
 */
const asMapPath = (path: ReadonlyArray<string | number>): ReadonlyArray<string | number> => {
  const entry = entryOfPath(path)
  return entry === undefined ? path : [entry.field, entry.key, ...path.slice(1)]
}

/** @internal The entry a selected path names through its map field (`[field, key, ...]`), if any. */
const mapEntryOf = (path: ReadonlyArray<string | number>, sparseFields: ReadonlyArray<string>) =>
  namesMap(path, sparseFields) && typeof path[1] === "string"
    ? { field: path[0] as string, key: path[1] }
    : undefined

/**
 * @internal The stored paths a projection of `path` names, for an entity whose sparse maps
 * `wholeRows` describes (#238): an entry, each place a row may hold it, with the segments below it
 * as stored; any other path as {@link storedPath} names it.
 */
const projectedPaths = (
  wholeRows: WholeRows | undefined,
  path: ReadonlyArray<string | number>,
  storedOf: (path: ReadonlyArray<string | number>) => ReadonlyArray<string | number>,
): ReadonlyArray<ReadonlyArray<string | number>> => {
  const entry = wholeRows === undefined ? undefined : mapEntryOf(path, wholeRows.sparseFields)
  if (entry === undefined) return [storedOf(path)]
  const whole = wholeRows!.wholeAttribute(entry.field)
  return [
    [wholeRows!.entryAttribute(entry.field, entry.key), ...storedOf(path).slice(2)],
    ...(whole === undefined ? [] : [[whole]]),
  ]
}

/**
 * @internal What a whole row gives a select (#238), for one entity: each path naming a sparse map,
 * from the map as a read rebuilds it out of the row's attributes for that map alone, trimmed to the
 * paths ({@link Query.projectRow}); and every other path as its projection gave it, under the name
 * it was selected by, as a projected select hands it back ({@link Query.selectRenamed}): a path
 * naming a stored attribute (`nt`, an entry's `m#k`) gets that attribute.
 *
 * `entriesProjected`: the row is what a projection of the selected entries gave (an entry select),
 * so each entry's attribute holds only what was selected below it, its lists closed up as DynamoDB
 * closes them. A map rebuilt from entries is trimmed only to the selected keys, never again by
 * position below them; one rebuilt from the attribute a `field:` rename stores it under whole, which
 * the projection names whole, is trimmed to the paths.
 */
const fromWholeRow = (
  wholeRows: WholeRows,
  paths: ReadonlyArray<ReadonlyArray<string | number>>,
  resolve: (domainName: string) => string,
  projected: Record<string, unknown>,
  raw: Record<string, unknown>,
  below?: StoredBelow,
  entriesProjected = false,
): Record<string, unknown> => {
  const storedOf = (path: ReadonlyArray<string | number>) => storedPath(path, resolve, below)
  const maps = paths.filter((path) => namesMap(path, wholeRows.sparseFields))
  const selected = new Set(maps.map((path) => String(path[0])))
  const held: Record<string, unknown> = {}
  for (const attribute of Object.keys(raw)) {
    const map = wholeRows.mapOf(attribute)
    if (map !== undefined && selected.has(map)) held[attribute] = raw[attribute]
  }
  /** Whether the read takes map `field` from the attribute it's stored under whole. */
  const readWhole = (field: string) => {
    const whole = wholeRows.wholeAttribute(field)
    return whole !== undefined && Object.hasOwn(held, whole)
  }
  // A map rebuilt holds its entries as stored: below the map, its paths by stored names (#238).
  const rebuilt =
    maps.length === 0
      ? {}
      : Query.projectRow(
          wholeRows.view(held),
          maps.map((path) => {
            const stored = [path[0]!, ...storedOf(path).slice(1)]
            return entriesProjected && !readWhole(String(path[0])) ? stored.slice(0, 2) : stored
          }),
        )
  const plans = Query.respellings(paths, storedOf)
  // In the order the paths were selected, as a projected row's names come.
  const item: Record<string, unknown> = {}
  for (const path of paths) {
    const head = String(path[0])
    if (Object.hasOwn(item, head)) continue
    const [from, name] = namesMap(path, wholeRows.sparseFields)
      ? [rebuilt, head]
      : [projected, String(storedOf(path)[0])]
    if (!Object.hasOwn(from, name) || from[name] === undefined) continue
    Object.defineProperty(item, head, {
      value: Query.respelled(from[name], plans.get(head)),
      enumerable: true,
      writable: true,
      configurable: true,
    })
  }
  return item
}

/**
 * @internal Whether a select of `paths` reads whole rows (#238): one of them names a sparse map
 * field whole, stored one attribute per entry, which a `ProjectionExpression` can't name by
 * prefix. A select of an entry (`.entry(key)`, or the map's field with a key below it) projects
 * the attributes the entry is stored under instead. A path naming the item itself is left to the
 * projection, which DynamoDB refuses.
 */
const readsWholeRows = (
  paths: ReadonlyArray<ReadonlyArray<string | number>>,
  sparseFields: ReadonlyArray<string>,
): boolean =>
  paths.every((path) => path.length > 0) &&
  paths.some((path) => namesMap(path, sparseFields) && mapEntryOf(path, sparseFields) === undefined)

/**
 * @internal An entity's naming (#133): filters and selects name the stored
 * attribute of each renamed field. A select of no renamed field stays the
 * plain projection, so an entity without renames sends what it always sent.
 * With `storedAt`, a filter's operand that is one of Effect's instances, or a
 * primitive the attribute stores as another type, is sent in the form the
 * attribute holds (`operandsAsStored`, #242), judged by
 * the domain path before it's renamed. A select naming a sparse map field
 * reads whole rows and trims each to what it selected, as the read rebuilds it
 * ({@link WholeRows}, #238).
 */
export const entityNaming = (
  resolve: ((domainName: string) => string) | undefined,
  storedAt?: StoredFormAt,
  wholeRows?: WholeRows | undefined,
  below?: StoredBelow | undefined,
): Pick<BoundQueryConfig<unknown>, "renameExpr" | "selectAs"> => {
  if (
    resolve === undefined &&
    storedAt === undefined &&
    wholeRows === undefined &&
    below === undefined
  )
    return {}
  const stored = resolve ?? ((name: string) => name)
  const asStored = (expr: Expr): Expr =>
    storedAt === undefined ? expr : operandsAsStored(expr, storedAt)
  const forms = wholeRows?.entryForms ?? ((expr: Expr) => expr)
  return {
    ...((resolve !== undefined || storedAt !== undefined || below !== undefined) && {
      renameExpr: (expr: Expr) =>
        resolve === undefined && below === undefined
          ? asStored(expr)
          : (renamePaths(forms(asStored(expr)), stored, below) as Expr),
    }),
    ...((resolve !== undefined || wholeRows !== undefined || below !== undefined) && {
      selectAs: (query, written, form) => {
        const paths = written.map(asMapPath)
        if (wholeRows !== undefined && readsWholeRows(paths, wholeRows.sparseFields)) {
          return Query.selectWhole(
            query,
            paths
              .filter((path) => !namesMap(path, wholeRows.sparseFields))
              .map((path) => storedPath(path, stored, below)),
            (projected, raw) => fromWholeRow(wholeRows, paths, stored, projected, raw, below),
          )
        }
        // An entry selected: its attributes projected, and the map rebuilt from what they hold.
        if (
          wholeRows !== undefined &&
          paths.some((path) => mapEntryOf(path, wholeRows.sparseFields) !== undefined)
        ) {
          const storedOf = (path: ReadonlyArray<string | number>) => storedPath(path, stored, below)
          return Query.selectProjected(
            query,
            uniquePaths(paths.flatMap((path) => projectedPaths(wholeRows, path, storedOf))),
            (raw) => fromWholeRow(wholeRows, paths, stored, raw, raw, below, true),
          )
        }
        return paths.some(
          (path) =>
            (typeof path[0] === "string" && stored(path[0]) !== path[0]) ||
            renamedBelow(path, below),
        )
          ? Query.selectRenamed(query, paths, stored, below)
          : plainSelect(query, paths, form)
      },
    }),
  }
}

/**
 * @internal A collection's naming (#133). Its members may store one domain
 * field under different names, so a filter is judged per member — an OR over
 * the members, each naming its own attributes, when they disagree — and a
 * select projects every member's stored names (and `__edd_e__`), handing each
 * item back under the domain names of the member it belongs to, grouped as
 * the collection's `collect` expects.
 */
export const collectionNaming = (
  members: ReadonlyArray<{
    readonly entityType: string
    readonly entityKey: string
    readonly resolve: (domainName: string) => string
    /** The member's domain field names, when known: filters and selects name only these. */
    readonly fields?: ReadonlySet<string> | undefined
    /** What a write of a value at a path of the member's stores (#242): see {@link entityNaming}. */
    readonly storedAt?: StoredFormAt | undefined
    /** How the member's rows are read whole, when it has a sparse map field (#238). */
    readonly wholeRows?: WholeRows | undefined
    /** How the member stores the segments below a path's first (#238). */
    readonly below?: StoredBelow | undefined
  }>,
): Pick<BoundQueryConfig<unknown>, "renameExpr" | "selectAs"> => {
  /**
   * The attribute a member reads for a domain field: its stored name when it
   * has the field; the field's own name when it hasn't and nothing of its is
   * stored under that name (DynamoDB then evaluates an absent attribute, as
   * it always did); and when another of its fields IS stored under that name,
   * an attribute that never exists — so a stored name never stands in for a
   * domain field.
   */
  const attributeOf = (m: (typeof members)[number], field: string): string => {
    if (m.fields === undefined || m.fields.has(field)) return m.resolve(field)
    for (const own of m.fields) {
      if (m.resolve(own) === field) return ABSENT_ATTRIBUTE
    }
    return field
  }
  /** A path below its field, as a member stores it (#238). */
  const belowOf = (m: (typeof members)[number], path: ReadonlyArray<string | number>) =>
    JSON.stringify(m.below === undefined ? path.slice(1) : m.below(path))
  /**
   * An expression with each path `.entry()` built named as member `m` stores the entry (#238): its
   * own entry attribute where it declares the map sparse (members may give one map different
   * prefixes); the map's key below the field where it declares the map otherwise; and where it
   * doesn't declare the map, the attribute as built, as a field a member lacks: an attribute it
   * never holds when it reads that attribute as something of its own (a field, or an entry of
   * one of its maps), so a filter on the entry finds nothing on its rows.
   */
  const entriesFor = (m: (typeof members)[number], expr: Expr): Expr =>
    mapPaths(expr, (segments) => {
      const entry = entryOfPath(segments)
      if (entry === undefined) return segments
      const rest = segments.slice(1)
      if (m.wholeRows?.sparseFields.includes(entry.field) === true) {
        const attribute = m.wholeRows.entryAttribute(entry.field, entry.key)
        return attribute === segments[0] ? segments : withEntry([attribute, ...rest], entry)
      }
      if (m.fields === undefined || m.fields.has(entry.field)) {
        return [entry.field, entry.key, ...rest]
      }
      const attribute = String(segments[0])
      return m.fields.has(attribute) ||
        attributeOf(m, attribute) !== attribute ||
        m.wholeRows?.mapOf(attribute) !== undefined
        ? [ABSENT_ATTRIBUTE]
        : [attribute, ...rest]
    }) as Expr
  /** Each head's respelling of what a member's projection gives for `paths` (#238). */
  const respellingsOf = (
    m: (typeof members)[number],
    paths: ReadonlyArray<ReadonlyArray<string | number>>,
  ) => Query.respellings(paths, (path) => storedPath(path, (head) => m.resolve(head), m.below))
  return {
    renameExpr: (expr) => {
      const heads = [...pathHeads(expr)]
      const first = members[0]
      if (first === undefined) return expr
      // Each member's operands in the form its attributes hold (#242), then its entries as it
      // stores them, and its conditions on an entry of a sparse map a `field:` rename stores whole
      // asking its rows where they hold the map (#238).
      const asStoredBy = members.map((m) =>
        m.storedAt === undefined ? expr : operandsAsStored(expr, m.storedAt),
      )
      const stored = members.map((m, at) => {
        const named = entriesFor(m, asStoredBy[at]!)
        return m.wholeRows?.entryForms(named) ?? named
      })
      const paths = pathsIn(expr)
      // Every member reads the same attributes, each operand in the same form: one expression,
      // as before.
      if (
        members.every((_, at) => stored[at] === asStoredBy[at]) &&
        members.every(
          (m, at) =>
            heads.every((head) => attributeOf(m, head) === attributeOf(first, head)) &&
            sameOperands(stored[at]!, stored[0]!),
        ) &&
        members.every((m) => paths.every((path) => belowOf(m, path) === belowOf(first, path)))
      ) {
        return renamePaths(stored[0], (head) => attributeOf(first, head), first.below) as Expr
      }
      // They differ: each member's rows judged by its own attributes and forms.
      return {
        [ExprTag]: ExprTag,
        _tag: "or",
        exprs: members.map(
          (m, at): Expr => ({
            [ExprTag]: ExprTag,
            _tag: "and",
            exprs: [
              {
                [ExprTag]: ExprTag,
                _tag: "eq",
                left: { _tag: "path", segments: ["__edd_e__"] },
                right: { _tag: "value", value: m.entityType },
              } as Expr,
              renamePaths(stored[at], (head) => attributeOf(m, head), m.below) as Expr,
            ],
          }),
        ),
      } as Expr
    },
    selectAs: (query, written) => {
      // An entry `.entry()` built, as its map's field names it: each member's own, or nothing for
      // a member without the map (#238).
      const paths = written.map(asMapPath)
      const heads = [...new Set(paths.map((path) => String(path[0])))]
      // Only a member's own domain fields are read for it.
      const has = (m: (typeof members)[number], head: string) =>
        m.fields === undefined || m.fields.has(head)
      /** A member's paths that name an entry of one of its sparse maps (#238). */
      const namesEntry = (m: (typeof members)[number]) =>
        m.wholeRows !== undefined &&
        paths.some(
          (path) =>
            has(m, String(path[0])) && mapEntryOf(path, m.wholeRows!.sparseFields) !== undefined,
        )
      const stored = new Map<string, ReadonlyArray<string | number>>()
      for (const m of members) {
        const storedOf = (path: ReadonlyArray<string | number>) =>
          storedPath(path, (head) => m.resolve(head), m.below)
        for (const path of paths) {
          if (!has(m, String(path[0]))) continue
          for (const renamed of projectedPaths(m.wholeRows, path, storedOf)) {
            stored.set(JSON.stringify(renamed), renamed)
          }
        }
      }
      const plans = new Map(
        members.map((m) => [
          m.entityType,
          respellingsOf(
            m,
            paths.filter((path) => has(m, String(path[0]))),
          ),
        ]),
      )
      stored.set(JSON.stringify(["__edd_e__"]), ["__edd_e__"])
      const byType = new Map(members.map((m) => [m.entityType, m]))
      // A member's sparse map named: every row is read whole, and each is cut to what its member
      // has of the paths, as a projection of them gives it, with the member's maps rebuilt as its
      // read rebuilds them (#238).
      if (
        members.some(
          (m) =>
            m.wholeRows !== undefined &&
            readsWholeRows(
              paths.filter((path) => has(m, String(path[0]))),
              m.wholeRows.sparseFields,
            ),
        )
      ) {
        const projected = new Map<string, ReadonlyArray<string | number>>()
        for (const m of members) {
          for (const path of paths) {
            if (!has(m, String(path[0]))) continue
            if (m.wholeRows !== undefined && namesMap(path, m.wholeRows.sparseFields)) continue
            const renamed = storedPath(path, (head) => m.resolve(head), m.below)
            projected.set(JSON.stringify(renamed), renamed)
          }
        }
        return Query.selectWhole(query, [...projected.values()], (row, raw) => {
          const m = byType.get(raw.__edd_e__ as string)
          if (m === undefined) return { _memberKey: "__unknown__", _decoded: raw }
          const own = paths.filter((path) => has(m, String(path[0])))
          if (m.wholeRows !== undefined) {
            return {
              _memberKey: m.entityKey,
              _decoded: fromWholeRow(
                m.wholeRows,
                own,
                (head) => m.resolve(head),
                row,
                raw,
                m.below,
              ),
            }
          }
          // A member without a sparse map: what its projection gave, under its domain names.
          const item: Record<string, unknown> = {}
          for (const head of heads) {
            const attribute = m.resolve(head)
            if (!has(m, head) || !Object.hasOwn(row, attribute)) continue
            const value = row[attribute]
            if (value !== undefined)
              item[head] = Query.respelled(value, plans.get(m.entityType)?.get(head))
          }
          return { _memberKey: m.entityKey, _decoded: item }
        })
      }
      return Query.selectProjected(query, [...stored.values()], (raw) => {
        const m = byType.get(raw.__edd_e__ as string)
        if (m === undefined) return { _memberKey: "__unknown__", _decoded: raw }
        // An entry of one of its maps selected: the map rebuilt from the attributes projected.
        if (namesEntry(m)) {
          const own = paths.filter((path) => has(m, String(path[0])))
          return {
            _memberKey: m.entityKey,
            _decoded: fromWholeRow(
              m.wholeRows!,
              own,
              (head) => m.resolve(head),
              raw,
              raw,
              m.below,
              true,
            ),
          }
        }
        const item: Record<string, unknown> = {}
        for (const head of heads) {
          if (!has(m, head)) continue
          const value = ownValue(raw, m.resolve(head))
          if (value !== undefined) {
            setOwn(item, head, Query.respelled(value, plans.get(m.entityType)?.get(head)))
          }
        }
        return { _memberKey: m.entityKey, _decoded: item }
      })
    },
  }
}

/** The value operands of an expression, in order. */
const operandValues = (node: unknown, into: Array<unknown> = []): Array<unknown> => {
  if (Array.isArray(node)) {
    for (const item of node) operandValues(item, into)
    return into
  }
  if (node === null || typeof node !== "object") return into
  const record = node as { readonly _tag?: unknown; readonly value?: unknown }
  if (record._tag === "value") {
    into.push(record.value)
    return into
  }
  if (record._tag === "path" || record._tag === "size") return into
  for (const value of Object.values(record)) operandValues(value, into)
  return into
}

/** The attribute value an operand is sent as, or `undefined` where it can't be sent. */
const sentAs = (value: unknown): string | undefined => {
  try {
    return JSON.stringify(toAttributeValue(value))
  } catch {
    return undefined
  }
}

/**
 * Whether two members send an expression's operands alike (#242): the same operand, or ones sent
 * as the same attribute value. `operandsAsStored` hands an expression back as it is when it puts
 * no operand in another form, so a filter holding none of Effect's instances is never marshalled
 * here.
 */
const sameOperands = (a: Expr, b: Expr): boolean => {
  if (a === b) return true
  const [left, right] = [operandValues(a), operandValues(b)]
  return (
    left.length === right.length &&
    left.every((value, at) => {
      if (Object.is(value, right[at])) return true
      const sent = sentAs(value)
      return sent !== undefined && sent === sentAs(right[at])
    })
  )
}

/** An attribute no item ever has (#133): see {@link collectionNaming}. */
const ABSENT_ATTRIBUTE = "__edd_absent__"

// ---------------------------------------------------------------------------
// BoundQuery implementation
// ---------------------------------------------------------------------------

/** `[EDD-9093]`: `.where()` and `.within()` exclude each other, and `.within()` applies once. */
const refuseWithin = (what: string): never => {
  throw new Error(
    `[EDD-9093] .${what}: a query takes one sort key constraint — either .where() on the ` +
      `next open composite, or one .within() bounding any of them.`,
  )
}

const ZORDER_STRATEGIES: ReadonlySet<unknown> = new Set(["auto", "naive", "jump", "precise"])

/**
 * `.zorder(options)`'s options (#171), the ones given: library options that
 * can't be honoured throw `[EDD-9095]`; `pageSize` is DynamoDB's `Limit`,
 * passed on unchecked as `pageSize(n)`'s number is.
 */
const zorderOptions = (options: Query.ZOrderOptions): Query.ZOrderOptions => {
  const refuse = (what: string): never => {
    throw new Error(`[EDD-9095] .zorder() ${what}`)
  }
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    return refuse("takes an object of options: { strategy, pageSize, maxRanges, concurrency }.")
  }
  const given = Object.fromEntries(
    Object.entries(options).filter(([, value]) => value !== undefined),
  ) as Query.ZOrderOptions
  const unknown = Object.keys(given).filter(
    (key) => !["strategy", "pageSize", "maxRanges", "concurrency"].includes(key),
  )
  if (unknown.length > 0) {
    return refuse(`has no option ${unknown.map((key) => JSON.stringify(key)).join(", ")}.`)
  }
  if (given.strategy !== undefined && !ZORDER_STRATEGIES.has(given.strategy)) {
    return refuse(
      `strategy ${JSON.stringify(given.strategy)} is not one of "auto", "naive", "jump", "precise".`,
    )
  }
  for (const key of ["maxRanges", "concurrency"] as const) {
    const value = given[key]
    if (value !== undefined && !(Number.isInteger(value) && value > 0)) {
      return refuse(`${key} ${JSON.stringify(value)} is not a positive integer.`)
    }
  }
  return given
}

/** @internal */
export class BoundQueryImpl<Model, SkRemaining, A> {
  constructor(
    readonly _query: Query.Query<A, any, any>,
    readonly _config: BoundQueryConfig<Model>,
    /** The sort key constraint already applied: `.where()` and `.within()` exclude each other. */
    readonly _applied?: "where" | "within" | undefined,
  ) {}

  // --- where ---
  where(
    fn: (t: SkRemaining, ops: SkConditionOps<SkRemaining>) => RawSortKeyCondition,
  ): BoundQueryImpl<Model, never, A> {
    if (this._applied === "within") refuseWithin("where() after .within()")
    const skAccessor = (
      this._config.skFields ? buildSkAccessor(this._config.skFields) : {}
    ) as SkRemaining
    const { ops, targetField } = makeSkConditionOps()
    const condition = fn(skAccessor, ops as SkConditionOps<SkRemaining>)
    const query = Query.orRefusal(
      this._config.operation,
      () => {
        const finalCondition = this._config.composeSkCondition
          ? this._config.composeSkCondition(condition, targetField())
          : serializeRawCondition(condition)
        return finalCondition === undefined
          ? Query.planEmpty(this._query)
          : Query.whereUnderPins(this._query, finalCondition)
      },
      (refusal) => Query.refuse(this._query, refusal),
    )
    return new BoundQueryImpl<Model, never, A>(query, this._config, "where")
  }

  // --- within ---
  within(
    bounds: Record<string, unknown>,
    options?: WithinOptions,
  ): BoundQueryImpl<Model, never, A> {
    if (this._applied !== undefined) {
      refuseWithin(this._applied === "where" ? "within() after .where()" : "a second .within()")
    }
    if (Query.isRefused(this._query)) {
      return new BoundQueryImpl<Model, never, A>(this._query, this._config, "within")
    }
    Query.refuseShardedPlan(this._query as Query.Query<unknown>)
    const maxSkips = options?.maxSkips
    if (maxSkips !== undefined && !(Number.isInteger(maxSkips) && maxSkips >= 0)) {
      throw new Error(
        `[EDD-9095] .within() maxSkips ${JSON.stringify(maxSkips)} is not a probe budget: ` +
          `pass a non-negative integer (0 never skips; the default is 32).`,
      )
    }
    const plan = this._config.planWithin
    if (plan === undefined) refuseWithin("within() on a query without sort key composites to bound")
    return new BoundQueryImpl<Model, never, A>(
      Query.orRefusal(
        this._config.operation,
        () => plan!(this._query, bounds, options),
        (refusal) => Query.refuse(this._query, refusal),
      ),
      this._config,
      "within",
    )
  }

  // --- zorder ---
  zorder(options: Query.ZOrderOptions): BoundQueryImpl<Model, SkRemaining, A> {
    if (Query.isRefused(this._query)) return this
    Query.refuseShardedPlan(this._query as Query.Query<unknown>)
    if (this._config.zorder !== true) {
      throw new Error(
        `[EDD-9095] .zorder() applies only to a Z-order index accessor: this query's index ` +
          `has no Z-order sort key.`,
      )
    }
    return new BoundQueryImpl(
      Query.plan(this._query, { zorder: zorderOptions(options) }),
      this._config,
      this._applied,
    )
  }

  // --- filter ---
  filter(
    fnOrShorthand:
      | ((t: PathBuilder<Model, Model, never>, ops: ConditionOps<Model>) => Expr)
      | ConditionShorthand,
  ): BoundQueryImpl<Model, SkRemaining, A> {
    const expr =
      typeof fnOrShorthand === "function"
        ? fnOrShorthand(this._config.pathBuilder, this._config.conditionOps)
        : // Shorthand object — parse to equality Expr
          parseSimpleShorthand(fnOrShorthand as Record<string, unknown>)
    // Paths name the stored attributes of renamed fields.
    const stored = this._config.renameExpr === undefined ? expr : this._config.renameExpr(expr)
    return new BoundQueryImpl(
      Query.filterExprStored(this._query, stored),
      this._config,
      this._applied,
    )
  }

  // --- filterBy ---
  filterBy(predicate: (item: A) => boolean): BoundQueryImpl<Model, SkRemaining, A> {
    return new BoundQueryImpl(Query.filterBy(this._query, predicate), this._config, this._applied)
  }

  // --- select ---
  select(
    fnOrAttrs:
      | ((
          t: PathBuilder<Model, Model, never>,
        ) => ReadonlyArray<Path<Model, any, any> | PackedPath<Model, any, any>>)
      | ReadonlyArray<string>,
  ): BoundQueryImpl<Model, SkRemaining, Record<string, unknown>> {
    const [paths, form] =
      typeof fnOrAttrs === "function"
        ? [
            fnOrAttrs(this._config.pathBuilder).map(
              (p) => (p as unknown as { segments: ReadonlyArray<string | number> }).segments,
            ),
            "paths" as const,
          ]
        : [fnOrAttrs.map((attr) => [attr]), "attributes" as const]
    const select = this._config.selectAs ?? plainSelect
    return new BoundQueryImpl(select(this._query, paths, form), this._config, this._applied)
  }

  // --- pagination & ordering ---
  limit(n: number): BoundQueryImpl<Model, SkRemaining, A> {
    return new BoundQueryImpl(Query.limit(this._query, n), this._config, this._applied)
  }

  pageSize(size: number | "natural"): BoundQueryImpl<Model, SkRemaining, A> {
    return new BoundQueryImpl(Query.pageSize(this._query, size), this._config, this._applied)
  }

  onRequest(
    observer: (event: Query.QueryRequestEvent) => Effect.Effect<void>,
  ): BoundQueryImpl<Model, SkRemaining, A> {
    return new BoundQueryImpl(Query.onRequest(this._query, observer), this._config, this._applied)
  }

  maxPages(n: number): BoundQueryImpl<Model, SkRemaining, A> {
    return new BoundQueryImpl(Query.maxPages(this._query, n), this._config, this._applied)
  }

  concurrency(n: number): BoundQueryImpl<Model, SkRemaining, A> {
    return new BoundQueryImpl(Query.concurrency(this._query, n), this._config, this._applied)
  }

  reverse(): BoundQueryImpl<Model, SkRemaining, A> {
    return new BoundQueryImpl(Query.reverse(this._query), this._config, this._applied)
  }

  startFrom(cursor: string): BoundQueryImpl<Model, SkRemaining, A> {
    return new BoundQueryImpl(Query.startFrom(this._query, cursor), this._config, this._applied)
  }

  cursorScope(scope: string): BoundQueryImpl<Model, SkRemaining, A> {
    return new BoundQueryImpl(Query.cursorScope(this._query, scope), this._config, this._applied)
  }

  cursorContext(context: string): BoundQueryImpl<Model, SkRemaining, A> {
    return new BoundQueryImpl(
      Query.cursorContext(this._query, context),
      this._config,
      this._applied,
    )
  }

  // --- read options ---
  consistentRead(): BoundQueryImpl<Model, SkRemaining, A> {
    return new BoundQueryImpl(Query.consistentRead(this._query), this._config, this._applied)
  }

  ignoreOwnership(): BoundQueryImpl<Model, SkRemaining, A> {
    return new BoundQueryImpl(Query.ignoreOwnership(this._query), this._config, this._applied)
  }

  // --- offload read modes (#179) ---
  offloaded(mode: OffloadMode | OffloadModes): BoundQueryImpl<Model, SkRemaining, any> {
    return new BoundQueryImpl(Query.offloaded(this._query, mode), this._config, this._applied)
  }

  // --- terminals ---
  /**
   * The terminal's operation, run INSIDE `provide` so the reporting setting a
   * bound client captured is the one read.
   */
  private _operation(): readonly [string, Capacity.OperationOptions] {
    const op = this._config.operation
    if (op !== undefined) return [op.name, { target: op.target, index: op.index }]
    const options = Query.operationOptions(this._query as Query.Query<unknown>)
    return [this._query._state.isScan ? "Entity.scan" : "Entity.query", options]
  }

  private _run<X, E>(effect: Effect.Effect<X, E, any>): Effect.Effect<X, E, never> {
    const [name, options] = this._operation()
    return this._config.provide(Capacity.operation(name, options, effect))
  }

  fetch(): Effect.Effect<Query.Page<A>, DynamoClientError | ValidationError, never> {
    const page = this._run(Query.execute(this._query))
    const group = this._config.groupCollected
    return group === undefined
      ? page
      : (page.pipe(
          Effect.map((p) => ({ ...p, items: group(p.items) })),
        ) as unknown as Effect.Effect<Query.Page<A>, DynamoClientError | ValidationError, never>)
  }

  collect(): Effect.Effect<Array<A>, DynamoClientError | ValidationError, never> {
    const collected = this._run(Query.collect(this._query))
    const group = this._config.groupCollected
    return group === undefined
      ? collected
      : (collected.pipe(Effect.map((items) => group(items))) as unknown as Effect.Effect<
          Array<A>,
          DynamoClientError | ValidationError,
          never
        >)
  }

  paginate(): Stream.Stream<A, DynamoClientError | ValidationError, never> {
    const tag = this._config.tagStreamed
    const [name, options] = this._operation()
    const items = Stream.unwrap(
      this._config.provide(
        Effect.flatMap(Query.paginate(this._query), (pages) =>
          Capacity.operationStream(name, options, pages),
        ),
      ),
    ).pipe(Stream.flatMap((page: Array<A>) => Stream.fromIterable(page)))
    return tag === undefined
      ? items
      : (items.pipe(
          Stream.map((item) => tag(item)),
          Stream.filter((item) => item !== undefined),
        ) as unknown as Stream.Stream<A, DynamoClientError | ValidationError, never>)
  }

  count(): Effect.Effect<number, DynamoClientError | ValidationError, never> {
    return this._run(Query.count(this._query))
  }

  /** No I/O, so no operation, span or client: the plan is described from the query alone. */
  explain(): Effect.Effect<Query.QueryExplain, never, never> {
    return Query.explain(this._query)
  }
}

// ---------------------------------------------------------------------------
// Factory functions
// ---------------------------------------------------------------------------

/**
 * @internal Create a BoundQuery wrapping a Query with pre-resolved config.
 */
export const makeBoundQuery = <Model, SkRemaining, A, O extends OffloadState = NoOffloadState>(
  query: Query.Query<A, any, any>,
  config: BoundQueryConfig<Model>,
): BoundQuery<Model, SkRemaining, A, never, O> =>
  new BoundQueryImpl<Model, SkRemaining, A>(query, config) as unknown as BoundQuery<
    Model,
    SkRemaining,
    A,
    never,
    O
  >
