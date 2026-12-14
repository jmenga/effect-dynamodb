# Design: `Aggregate.list` range bounds, skip-scan and Z-order list indexes (#305)

**Issue:** [#305](https://github.com/jmenga/effect-dynamodb/issues/305)
**Status:** Designed. Implemented in the same PR (single-PR workflow: this document is commit 1).
**Builds on:** #171 (`docs/designs/zorder-indexes.md`: `.within()`, skip-scan, Z-order sort keys,
the range planner, adaptive sizing, cursor v2, `explain` / `onRequest`), #183 (`escapeKeys`,
`rekey`), #197 (the list cursor codec), #104 / #122 (`list`'s result-based `limit` and
accumulate loop), #168 (aggregate guards and `ownsRows`), #241 (root stored forms).
**Affected packages:** `packages/schema` (list config types, Z-order list normalisation and
binding, `AggregateDefinition.listIndex`), `packages/effect-dynamodb` (`Aggregate`, `Query`,
`DynamoClient`, `Table`, `internal/RangePlanner`, a new `internal/WithinPlan` and
`internal/ListPlan`), `packages/language-service` (a completion test only), `packages/docs`,
`packages/effect-dynamodb/examples`.
**Semver impact:** `minor`, lockstep across the five packages. Additive for callers: every
existing `list` call sends exactly the requests it sends on 1.50.1 (§9), and every `Aggregate<…>`,
`BoundAggregate<…>` and `ListOptions<…>` type a caller can write today still compiles (§4.6); a
call to `make` with explicit type arguments (rare: they are inferred) gains one in the middle. One output-type change: `AggregateDefinition.listIndex.sk`
gains an optional `type` (§6.4).

Paths are relative to the repository root; `Aggregate.ts`, `Query.ts` etc. without a package
mean `packages/effect-dynamodb/src/`. Line numbers are as of `3639155a` (1.50.1); locate code by
symbol name.

---

## 1. Summary

`Aggregate.list` gets the three things entities got in 1.37.0:

1. **`within`** on a list's sort key composites, with the bounds an entity's `.within()` takes.
   A bound right after the pinned composites is the key condition; a bound further along is
   skip-scanned over the composites in between (`maxSkips`, filter fallback). The planner is
   `internal/RangePlanner.ts`'s, unchanged in behaviour, given an unlabelled key shape (§5).
2. **Z-order list indexes**: `list.sk.prefix` and `list.sk.zorder` in both `Aggregate.make`s,
   typed from the root model as `Entity.make` types them. The binary sort key is composed on every
   root write; `within` bounds its dimensions and pins its prefix (§6).
3. **Parity**: `onRequest` on `list` (plain lists included, requests unchanged), a sibling
   `explainList` (no I/O), cursor v2 with a plan fingerprint for planned lists, and `rekey` as the
   adoption path when a list changes shape (§7, §8, §10).

A list call that plans nothing (no `within`, `within: {}`, a non-Z-order list) runs the code it
runs today, byte for byte, pinned by a fixture recorded from published 1.50.1 before any source
change (§9). A planned call runs `Query.ts`'s planned-read loop through a `Query` built over the
list index, so sizing, probes, windows, cursors, `explain` and `onRequest` are the entities' own
code, not a second copy (§7).

---

## 2. What the code does today

| Concern | Today | Consequence |
|---|---|---|
| Key text | `composeCollectionKey(schema, list.name, values)` (`Aggregate.ts` `buildDynamoItems` ~10925, `queryListPartition` ~11295): `$schema#v1#<list name>#<v1>#<v2>…`, values **unlabelled** (`KeyComposer.keyValueText`, schema casing, `escapeKeys` as set). An entity's sort key is labelled (`<name>_<value>`). | The tuple parse and the upper sentinels the planner and `composeRangeUnder` use assume a label after each delimiter (§5.1). |
| Write | Root rows only, sparse: list keys are written when every list composite (pk and sk) has a value, else neither (`buildDynamoItems`). Every aggregate write is a whole-row `Put` of changed rows; a root is rewritten when any of its own attributes changes. | A Z-order list needs only a byte-valued branch in the same place (§6.2). |
| Read | `list(key, options)`: pk composites from `key` (`keyCompositesOrThrow`), leading sk values pinned (`=` when complete, `begins_with(prefix#)` when not, bare `begins_with` under `prefix: true`), values after a gap matched as a root filter or a key-text match on the rows read (`listGapMatch`, `EDD-9168`). Own loop (`queryListPartition`), own sizing (`listRequestLimit`: 1.36's). | No range on any composite; a gap reads the whole prefix. |
| Cursor | `encodeKeyCursor` / `decodeKeyCursor` (`internal/Cursor.ts`): legacy `btoa` bytes, or `v2.` holding only `k`. A v2 cursor with anything else is `EDD-9094` (`operation: "list"`). | A planned list's cursor needs a fingerprint and a position (§8). |
| Sharded list | `list.cardinality`: the aggregate's own `hashToShard` fan-out, shards read in turn, `limit` truncates, no cursor (`EDD-9051`). | Out of scope; any plan on it is refused (§7.6). |
| `rekey` | Each root at its current key whose list (or collection) index key **text** differs from what its values compose is rewritten (`staleIndexFields`, `Aggregate.ts` ~3831, compares `.S` only; counted `indexKeysRewritten`). A list key the row holds but its values no longer compose is left. | Adoption needs both a `B` comparison and the removal (§10). |
| Table | `resolveKeyAttributeTypes` declares both list attributes `S` (`Table.ts` ~707); `AggregateDefinition.listIndex` carries field names only. | A Z-order list's sort key attribute must be `B`, checked by `EDD-9091` (§6.4). |
| Types | `list?: ListCollectionConfig<ModelFieldName<TSchema>>`, no list type parameter on `make`, `Aggregate` or `BoundAggregate`; `list`'s key is `Record<string, unknown>`. | Typing `within` from the list needs one more type parameter (§4.6). |

---

## 3. Public API

### 3.1 `ListOptions`

```ts
// Aggregate.ts
export interface ListOptions<Model = Record<string, unknown>, TList = unknown> {
  // …limit, pageSize, cursor, filter, filterBy, reverse, prefix: unchanged

  /**
   * Bounds on the list's sort key (#305): on a composite list, each sort key composite the key
   * doesn't give; on a Z-order list, each dimension (a range, or `in` for a literals dimension)
   * and each prefix composite (one exact value). The same bounds an entity's `.within()` takes.
   * Omitted, or `{}`, plans nothing: the list runs as it does without the option.
   */
  readonly within?: ListWithin<Model, TList>
  /** Skip-scan probe budget per call. Default 32; `0` never skips (the filter plan). */
  readonly maxSkips?: number
  /** How a Z-order list's box is read (`strategy`, `maxRanges`, `pageSize`, `concurrency`). */
  readonly zorder?: ListZOrderOptions<TList>
  /**
   * Called after every request the call sends, probes included, in order, in the call's fiber,
   * with the event `BoundQuery.onRequest` receives. Its failure is a defect; DynamoDB calls it
   * makes are not charged to the list. Sends nothing of its own and changes no request.
   */
  readonly onRequest?: (event: Query.QueryRequestEvent) => Effect.Effect<void>
}
```

`ListWithin` and `ListZOrderOptions` are in §4.6. `ListResult` is unchanged (`cursor:
Option<string>`). `list`'s signature on `Aggregate` and `BoundAggregate` is unchanged apart from
`ListOptions`'s new type argument (`ListOptions<Schema.Schema.Type<TSchema>, TList>`).

### 3.2 `explainList`

```ts
// Aggregate and BoundAggregate (R = never on the bound form)
readonly explainList: (
  key?: Record<string, unknown>,
  options?: ListOptions<Schema.Schema.Type<TSchema>, TList>,
) => Effect.Effect<Query.QueryExplain, ValidationError, TableConfig>
```

`list` returns an `Effect`, not a builder, so there is nothing to call `.explain()` on; a sibling
keeps `list`'s signature and return type exactly as they are. It composes the plan the same call
to `list` would run and sends nothing. `cursor` and `onRequest` are ignored (as an entity's
`explain` ignores `.startFrom()`). Unlike `BoundQuery.explain()` (error type `never`, because
an entity's misuse throws at `.within()` and a refused value makes a refused builder), it fails
with the `ValidationError` `list` would fail with before sending anything: misuse (`EDD-9093`,
`EDD-9095`), a value with no key (`EDD-9050`, `EDD-9092`), a plan on a sharded list
(`EDD-9104`), or no `list` config.

It returns `Query.QueryExplain`:

- **Planned call** (§7): `Query.explain` of the call's query: `plan`, `reason`, `keyConditions`,
  `filter` (the plan's own `FilterExpression`, not the caller's `filter`), `rowChecks`,
  `sizing`, `zorder?`, `maxSkips?`; `index` is `list.index`.
- **Plain call**: `plan: "key"`, `reason: "list key"` (`"list key, <n> shards read in turn"` on
  a sharded list), `keyConditions` the one condition `queryListPartition` sends (none when no sort
  key value is given), `filter` the gap conditions the list adds to the root filter (not the
  caller's `filter`), `rowChecks` the composites `listGapMatch` matches, and `sizing` from
  `listRequestLimit`'s rule: `"fixed"` with `pageSize`, `"budget"` with `limit` and nothing
  dropping rows, `"natural"` otherwise.

### 3.3 List config

```ts
// both Aggregate.make (schema and effect-dynamodb); TFields: the root model's fields (name → type)
type ListSortKey<TFields> =
  | {
      readonly field: string
      readonly composite: ReadonlyArray<keyof TFields & string>
      readonly zorder?: never
      readonly prefix?: never
    }
  | KeyComposer.ZOrderKeyPart<TFields>      // { field, prefix?, zorder, composite?: never }

interface ListCollectionConfig<TFields> {
  readonly index: string
  readonly name: string
  readonly pk: { readonly field: string; readonly composite: ReadonlyArray<keyof TFields & string> }
  readonly sk: ListSortKey<TFields>
  readonly cardinality?: number
}
```

`ZOrderKeyPart`, `ZOrder.Dimension` and `ZOrder.PrefixPart` are the schema package's existing
types, unchanged: a dimension entry is a bare field name or `{ field, ...options }` whose options
follow the field's type (`DimensionFor`). Example (the issue's):

```ts
list: {
  index: "gsi3",
  name: "orderSearch",
  pk: { field: "gsi3pk", composite: [] },
  sk: {
    field: "gsi3sk",                                   // stored as B: a new attribute (§10)
    prefix: ["region"],
    zorder: ["channel", "status", { field: "placedAt", from: "2020-01-01", unit: "days", bits: 16 }],
  },
}
```

### 3.4 Not changing

- `list`'s first argument stays `Record<string, unknown>` (pk composites and sort key values).
- `ListResult`, `AggregateWriteError`, every error channel.
- No `maxPages` on `list` (§12, row B3).
- `Query.SortKeyCondition`, `BoundQuery`, every entity accessor: their requests are unchanged
  (§5.4).

---

## 4. Semantics of a list call

### 4.1 Which path runs

One rule decides the route, before anything is sent ("defined": a `within` key whose value is not
`undefined`; "sort key value": a key-record value for a list sort key composite, a Z-order list's
prefix composites and dimensions included):

| # | Call | Route |
|---|---|---|
| R1 | `within` has no defined key, and the list is not Z-order | **Plain**: `queryListPartition`, exactly as today (§9), sharded lists included; `onRequest` observed (§7.4). |
| R2 | `within` has no defined key, the list is Z-order, and the key gives no sort key value | **Plain**, as R1: one `#pk = :pk` read of the whole list partition (each shard in turn on a sharded list), with no sort key condition, as a string list with no sort key value is read today. The cursor is `encodeKeyCursor`'s (§8). |
| R3 | `within` has a defined key, or the list is Z-order and the key gives a sort key value | **Planned** (§7). |
| R4 | R3 on a list with `cardinality` | **Refused**: `ValidationError` `[EDD-9104]`, nothing sent (§7.6). |

`maxSkips` and `zorder` are validated on every call (`[EDD-9095]`), and do nothing on R1 and R2: no
plan to probe for or to read by strategy (an entity's `.zorder()` with no box reads its partition the
same way).

### 4.2 The key and `within` together

The key's sort key values keep their meaning; `within` adds bounds after them.

- **Composite list.** The leading sort key values the key gives (no gap) are pins, as today. A
  `within` key names a sort key composite after the pins. With `within` present, a key value
  after a gap is folded into the plan as `{ eq: value }` (it was a root filter or a key-text match;
  as a bound it is the same test on the same key text, and the planner can use it in the key
  condition or a skip tuple). Without `within` it is matched as today.
- **Z-order list.** A sort key value in the key is an exact value: a prefix composite's pin, or a
  dimension's `{ eq }`. There is no text prefix to pin, so such a call is planned (R3); a Z-order list call with no sort key value and no bound is a whole-partition read (R2).
- **Refused** with `ValidationError` `[EDD-9093]` (`operation: "list"`), nothing sent:
  - a `within` key that is not a sort key composite of the list (a pk composite: "give it in the
    key"; any other name: lists the ones it can bound);
  - a `within` key the key also gives (pinned, or folded from after a gap);
  - a malformed bound (not one of `{ eq }`, `{ between: [low, high] }`, `{ gt | gte }` and / or
    `{ lt | lte }`; `in` on anything but a literals dimension; a range on a prefix composite);
  - a bound of the wrong key-form kind (the composite's `keyFormValueKind`);
  - `prefix: true` with a defined `within`, or on a Z-order list (a text prefix has no meaning in
    a binary key; on a composite list it is a `begins_with` the planner has no bound for, as
    `.where()` and `.within()` exclude each other on an entity);
  - `within` on an aggregate with no `list` config (today's un-coded "requires a `list`" error).
- `maxSkips` not a non-negative integer, `zorder` options invalid, or `zorder` on a list that is
  not Z-order: `[EDD-9095]` (`operation: "list"`), as on a query.

### 4.3 Bound values

A bound's operand is a **domain** value of the root field, put into key form through the
aggregate's own composite key-form normaliser (`keyRecord`, the function `create` composes list
keys through, #111): `keyRecord({ [field]: operand })[field]`. A value with no key form is the
`ValidationError` `[EDD-9050]`; on a Z-order dimension, a key form no level holds is
`[EDD-9092]` (`ZOrderValueError`, mapped through `composeOrFail`). Nothing is sent in either case.

On a composite list a bound compares in **key-text order** (`keyValueText` under the schema's
casing and `escapeKeys`), as an entity's composite `.within()` does: case-insensitive under the
default `lowercase`; numeric order for numbers only with `escapeKeys: true` (§5.3); text order for a
zoned date's ISO text (not chronological across offsets). A Z-order `dateTime` dimension compares
instants.

### 4.4 Results and order

Root rows come back in sort key order (Z-order lists: address order, prefix first, not by any one
dimension; skip-scan: tuple order), each assembled as today (`fetchPartition` + `assembleAggregate`
per root, in that order). `filter` and `filterBy` apply as today, ANDed with the plan's own filter
and row checks. `limit` is results; without `limit` the call drains and returns `cursor: None`.

### 4.5 `escapeKeys`

| | `escapeKeys: true` | off (the 1.x default) |
|---|---|---|
| Composite bounds | Exact: key order is value order, every bound is one key condition. | Entities' accepted limitations: key order isn't value order below `#`, numbers sort as text. |
| Skip-scan | Sound: no value's text holds `#` or `$`. | **Filter plan** when a tuple composite's text can hold `#` (§5.2); skip-scan otherwise. |
| Z-order prefix segments | Escaped and cased, as the key composes them. | Cased only. |

Values with a space, `%`, `#`, mixed case, non-ASCII text and an emoji first character are in
every test matrix (§11) under both settings.

### 4.6 Types

**`make`.** Both `Aggregate.make`s gain a list type parameter, placed before the parameters that
have defaults, with no default of its own and the guard on the parameter (CLAUDE.md, "Definition
attribute names are typed from the model"):

```ts
export function make<
  TSchema extends Schema.Top,
  const TEdges extends AggregateEdgesConfig<TSchema>,
  const TPK extends ReadonlyArray<ModelFieldName<TSchema>>,
  const TList extends ListCollectionConfig<ModelFields<TSchema>> | undefined,
  const TTimestamps extends TimestampsConfig | undefined = undefined,
  const TVersioned extends AggregateVersioned | undefined = undefined,
>(
  schema: TSchema,
  config: AggregateConfig<TSchema, TEdges, TPK> & {
    readonly edges: AggregateEdgesGuard<TSchema, TEdges>
    readonly list?: TList & ListEntriesGuard<TList, ModelFields<TSchema>>
    readonly timestamps?: TTimestamps
    readonly versioned?: TVersioned
  },
): Aggregate<…, IsVersioned<TVersioned>, ListOf<TList>>
```

- `ListEntriesGuard<TList, TFields>` is `ZOrderHalfGuard<TList["sk"], TFields>` (the schema
  package's, exported `@internal`) on `sk`: a misspelled dimension option or prefix part key is
  `never`, an error on that entry.
- `ListOf<TList> = undefined extends TList ? undefined : TList` (the `RefsOrNone` pattern: left
  out, `TList` resolves to its constraint, which includes `undefined`).
- `AggregateConfig.list` stays in the config type (so untyped callers keep their runtime checks) as
  `ListCollectionConfig<ModelFields<TSchema>>`.

Explicit type arguments to `make` shift by one after `TPK`; inference, the only form the docs and
examples use, is unaffected.

**`Aggregate` / `BoundAggregate`** gain `TList = unknown` as their **last** type parameter, so a type
written with six (or three) arguments still compiles; `DynamoClient`'s typed client infers and
forwards it (`DynamoClient.ts` ~2208).

**`within`.**

```ts
export type ListWithin<Model, TList> =
  TList extends { readonly sk: { readonly zorder: infer Z; readonly prefix?: infer P } }
    ? { readonly [F in PrefixFieldNames<P>]?: CaseInsensitive<Model[F]> } &
      { readonly [F in DimensionFieldNames<Z>]?: DimensionBound<DimensionEntry<Z, F>, Model[F]> }
    : TList extends { readonly sk: { readonly composite: infer C extends ReadonlyArray<string> } }
      ? { readonly [F in C[number] & keyof Model]?: RangeBound<Model[F]> }
      : { readonly [F in keyof Model]?: RangeBound<Model[F]> | { readonly in: ReadonlyArray<Model[F]> } }

export type ListZOrderOptions<TList> =
  TList extends { readonly sk: { readonly composite: ReadonlyArray<string> } } ? never : Query.ZOrderOptions
```

`RangeBound` and `DimensionBound` are `internal/BoundQuery.ts`'s exported types; `Model[F]` is the
root model's Type, as an entity's `.within()` takes it. The last branch (a hand-written
`Aggregate<…>` without `TList`, or a non-literal config) types keys from the root model only;
the runtime check (§4.2) decides the rest. Which composites the key pins isn't known to the types
(the key is untyped): a `within` key the key also gives is refused at run time.

Required tests: `test/AggregateListRanges.types.test.ts` (positive and `@ts-expect-error` cases
for every position: a `prefix` typo, a `zorder` field typo, a misspelled dimension option, an
option of the wrong kind for the field's type, a `within` key typo, a `within` key that is not a
list sort key composite, `in` on a non-literals dimension, a range on a prefix composite, `zorder`
options on a composite list, old-arity `Aggregate<S, K, I, C, B, V>` and `BoundAggregate<…>`
still compiling) and `packages/language-service/test/AggregateListCompletions.test.ts`, the
`ShardMatchCompletions.test.ts` probe pattern (TypeScript's own language service over a file
beside `packages/effect-dynamodb/src`): completions inside `list.sk.prefix: ["|"]`,
`list.sk.zorder: [{ field: "|" }]`, a dimension entry's option keys (`{ field: "placedAt", | }`
offers `from`, `unit`, `bits` and nothing else), and `list(key, { within: { | } })` (exactly the
list's sort key fields). The plugin itself has no aggregate coverage and gets none.

---

## 5. Reusing the planner for unlabelled keys

### 5.1 What assumes a label

The composite planner and the range composer were written for an entity's sort key, where a label
(`<cased name>_`) follows every delimiter. Three things depend on it:

1. **Upper sentinels.** `compositePlanner`'s `UPPER = P + KEY_MAX` (U+FFFF), and
   `composeRangeUnder`'s `prefixMax` and `aboveSubtree` (`compose(v)#` + U+FFFF), bound every
   key under a prefix only because the next character is a label's. In a list key the next
   character is a value's own, and a value starting with an emoji (UTF-8 `F0 …`) sorts above
   U+FFFF (`EF BF BF`): a range would silently miss it. `RangePlanner.ts` already has the right
   sentinel for this case, `KEY_TOP` (U+10FFFF).
2. **Pins.** An entity's eq-extended prefix on a secondary index uses `KeyComposer.pinCondition`,
   which admits a row truncated at the prefix. List keys are never truncated (sparse, all or
   nothing), and today's list pins with `begins_with(prefix#)`.
3. **The tuple parse.** `tupleOf` checks each label; a value holding `#` (possible only with
   `escapeKeys` off) then usually fails the next label check and takes the filter fallback. With
   empty labels nothing is checked, so the same value parses as a shorter tuple and the rows
   under it are skipped silently.

### 5.2 The key shape

A new internal type, passed by every caller that composes a range or a tuple space:

```ts
// internal/WithinPlan.ts
export interface KeyShape {
  readonly schema: DynamoSchema.DynamoSchema
  readonly casing: DynamoSchema.Casing
  /** A composite's text in the key: `<name>_<value>` (an entity), `<value>` (a list). */
  readonly segment: (field: string, keyForm: unknown) => string
  /** What precedes a value in the key: `<cased name>_` (an entity), `""` (a list). */
  readonly label: (field: string) => string
  /** Above every key under a prefix ending in the delimiter: KEY_MAX (labelled), KEY_TOP (not). */
  readonly top: string
  /** A row may be truncated at a value (an entity's secondary index): pins use `pinCondition`. */
  readonly truncates: boolean
}
export const entityKeyShape: (schema, casing, secondary: boolean) => KeyShape   // labelled, KEY_MAX
export const listKeyShape: (schema) => KeyShape                                  // unlabelled, KEY_TOP, truncates: false
```

- `composeRangeUnder` and `composeIntervalUnder` (`DynamoClient.ts` ~371, ~470) move to
  `internal/WithinPlan.ts` and take a `KeyShape` instead of `{ schema, casing, secondary }` and
  `compositeSegment`: `compose(v) = prefix + shape.segment(field, v)`, `aboveSubtree(v) =
  compose(v) + "#" + shape.top`, `prefixMax = prefix + shape.top`, and an eq on a non-last
  composite is `pinCondition` when `shape.truncates`, else `begins_with(compose(v) + "#")`.
  `.where()` and the entity `.within()` pass `entityKeyShape`, which reproduces today's operands
  exactly.
- `CompositePlanSpec` gains `readonly top: string`; `compositePlanner` uses `UPPER = P + spec.top`.
  Entities and `Query.planEmpty` pass `KEY_MAX`.
- `TupleSpace`'s `labels` / `next` take `""` for a list (the parse needs no other change: each
  value still ends at the next delimiter, and `successor(T)`, `T`'s trailing `#` bumped to `$`,
  still sorts above every key under `T` and at or below the next tuple's).
- **The parse with `escapeKeys` off.** A list's skip-scan is `ineligible` (the filter plan, from
  the start, with `explain().reason` `"escapeKeys off: a tuple composite's text can hold the
  delimiter"`) when `escapeKeys` is off and any tuple composite's key text can hold `#`: judged
  from the root model's field schema by `compositeValues` (today private in
  `internal/ProjectionEngine.ts`, ~525; moved unchanged to `internal/CompositeValues.ts` and
  imported back by `ProjectionEngine`), called with the root model: a field it classifies
  `"open"` (a plain string, a date with its own codec, a field the model doesn't declare) can hold
  `#`; one it classifies `"number"`, `"date"`, `"zonedDate"` or `{ values }` (a literal union or a
  boolean, whose key texts are checked for `#`) can't. A list key over a date uses the encoding
  `storedDateEncodings(field, true)` picks, so a date field whose key text is a number or ISO text
  is never `"open"`. This is a plan choice, not a fallback read: the filter plan reads what the
  skip-scan would have skipped, with every bound checked per row. Entities keep their labelled
  behaviour (§12, row B6).

### 5.3 Where the cores live

`planCompositeWithin` and `planZOrderWithin` (`DynamoClient.ts` ~656, ~1100) are entity-shaped:
they read `EntityLike`, `storedKeyForm`, `entityNaming`. Their bodies move to
`internal/WithinPlan.ts` as two cores parameterised by what differs, and the entity functions
become thin callers (no change to any entity request, cursor or `explain` output: §5.4):

```ts
// internal/WithinPlan.ts (internal)
export interface WithinSite {
  readonly label: string                     // EDD-9093 messages: `index "byX" of entity "E"` / `list "orderSearch" of aggregate "Order"`
  readonly index: string                     // the physical index, or "primary"
  readonly pkField: string
  readonly pkValue: string
  readonly skField: string
  readonly shape: KeyShape
  /** A bound operand in key form; throws EDD-9050 / EDD-9093 as the caller's encoder does. */
  readonly keyForm: (field: string, value: unknown) => unknown
  /** The stored attribute a row check reads, and its key form read from a raw row. */
  readonly reader: (field: string) => { readonly attribute: string; readonly read: (row: Record<string, AttributeValue>) => unknown }
  /** Names a dimension filter's paths as the rows store them. */
  readonly renameExpr: (expr: Expr) => Expr
  /** Whether a dimension's exact bound may be a FilterExpression on its stored attribute (§6.5). */
  readonly filterable: (field: string, storage: ZOrderCurve.Storage) => boolean
  /** A FilterExpression operand in the attribute's stored form. */
  readonly storedOperand: (field: string, keyFormOrDomain: unknown) => unknown
  /** Why skip-scan isn't sound here, given the tuple composites (§5.2, §7.3 of #171). */
  readonly ineligible: (tupleFields: ReadonlyArray<string>) => string | undefined
}
export const compositeWithinPlan: (site, composites, pinned, prefix0, bounds, options) => { planner: PlannerFactory, maxSkips } | "none"
export const zorderWithinPlan: (site, half: ZOrderSkPart, plans: ZOrderPlans, bounds, options) => { planner, maxSkips } | "none"
```

**Row forms.** `Query` hands two forms of a row to the list's code, and each consumer takes the
form it takes today:

| Consumer | Receives | Today's equivalent |
|---|---|---|
| `site.reader(f).read` (row checks, through `isExcludedRow`) | the raw `Record<string, AttributeValue>` | an entity's `storedKeyForm` reader (raw); the list's reader unmarshalls the one attribute (`fromAttributeMap({ [a]: row[a] })`) and hands that record to `readListComposite`, which takes an unmarshalled row |
| `decoder` (identity) and `predicates` (`filterBy` and the gap match) | `fromAttributeMap(row)`, the unmarshalled record (`Query.ts` ~2908) | `queryListPartition`'s `accept(fromAttributeMap(row))`: the same record `filterBy` and `listGapMatch` get on 1.50.1 |
| assembly (`rootKeyAsRead`, `fetchPartition`) | the page's items: those unmarshalled records | `list` today passes `queryListPartition`'s items, also `fromAttributeMap` records |

The planned `Query` has no `select`, `rawRow` hook, `prefetch` or hydration, so no attribute is
borrowed or stripped from the record (`borrowedFields` is empty).

The bodies are unchanged apart from reading these parameters: the plan choice (§7.1 of #171),
`keyCondition`, `rowCheckFor`, the fingerprint (with `site.label` in place of the entity type),
the box, literal selections, `IN` / `NOT IN` / row-check choice, the binary prefix tuple. Errors
keep their codes; the entity wrappers keep throwing at `.within()` (refused values through
`Query.orRefusal`), and the list catches the same throws inside its `Effect` (§7.2).

### 5.4 Entities unchanged

No entity request, cursor or `explain` changes. The existing suites pin it (`.where()`,
`.within()`, skip-scan, Z-order, cursor and `explain` tests, `KeyRequests.test.ts`, the connected
Z-order suites); the refactor commit (§16) runs them before anything list-side is added.

---

## 6. Z-order list indexes

### 6.1 Declaration and binding

- **Normalise** `list.sk` with the schema package's Z-order normaliser, extracted from
  `normalizeGsiConfig` (`KeyComposer.ts` ~690) as `normalizeZOrderSk(label, sk)` so a list can
  call it: the same `[EDD-9086]` / `[EDD-9087]` refusals (`composite` with `zorder` / `prefix`,
  `prefix` without `zorder`, an empty `zorder`, a field listed twice, a bad `hash`, an unknown
  option), naming `Aggregate "<name>" list "<list name>"`. A string `list.sk` is unchanged.
- **Bind** with `bindZOrderHalf`, moved from `schema/src/Entity.ts` (~2031, private) to
  `schema/src/internal/ZOrderBinding.ts` with an `owner` label for its `[EDD-9088]` /
  `[EDD-9089]` messages. `fieldOf(field)` for a list gives the root model field's schema
  (`getSchemaFields(schema)`) and the date encoding the list key's text uses for it today
  (`buildKeyAttrEncoders`' choice: `storedDateEncodings(field, true)`), so a dimension quantizes
  exactly the key form `keyRecord` produces.
- **Validated by both makes**, in this order: `refuseAggregateKeyInTableKey` (`EDD-9112`: a Z-order
  list's sort key in a table key attribute), the existing list composite checks over the half's
  derived `composite` (`[...prefix fields, ...dimension fields]`: a root field, `EDD-9121`,
  `EDD-9128` both numeric kinds), then normalise and bind. The pure make keeps no layout on its
  output but runs the same checks, so a definition the operational make refuses is refused by the
  pure one too.
- The bound half is kept on the aggregate as a list index definition, built once:
  `{ index: list.index, pk: { field, composite }, sk: <bound ZOrderSkPart>, casing: undefined }`, so
  `KeyComposer.effectiveCasing` gives the schema's casing, the list key's (open question 2).

### 6.2 Write path

`buildDynamoItems` (`Aggregate.ts` ~10926) keeps its rule and adds one branch:

```
root item && config.list && every list composite (pk, prefix, dimensions) has a value:
  pk attribute  = composeCollectionKey(schema, list.name, pkTexts [+ shard])     // unchanged
  sk attribute  = list.sk is Z-order
                    ? KeyComposer.composeZOrderSk(schema, listIndexDef, listKeyValues, AGGREGATE_KEY.listSort)
                    : composeCollectionKey(schema, list.name, skTexts)          // unchanged
```

- `listKeyValues` is today's `keyRecord({ ...root attributes, ...keyed })`: key form, stamps
  included, so a dimension or prefix over `createdAt` / `updatedAt` holds what the same `Put`
  stores, as a string list's composites do today.
- `composeZOrderSk` gains an optional `site` argument (the `key` its `siteCompositeText` call
  reports for `EDD-9162`); entities pass none and compose the same bytes. The value is a
  `Uint8Array`, marshalled as `B`.
- **Sparse:** a root missing any list composite has neither list attribute and is not in the list;
  the next root `Put` that has them all adds it; one that loses one drops both (a whole-row
  `Put`). Unchanged rule.
- **Every root write.** `create` writes the root, so it writes the key. `update` rewrites the
  root when any of the root's own attributes changes, a dimension or prefix field included, and
  then recomposes both list attributes from the new value; a change within one quantization level
  rewrites the root (its attribute changed) with identical list bytes. An update that changes only
  edge rows leaves the root, and its list key, as stored, which still matches its values. Nothing
  here reads; nothing sends a request it doesn't send today.
- **An unplaceable value** (a number outside `[min, max]`, a literal outside the list, a date the
  dimension can't place) fails the write with `ValidationError` `[EDD-9092]` through
  `composeOrFail`, nothing written: on `create`, and on any `update` that rewrites the root,
  even one changing an unrelated root field (the key is recomposed from the whole root, as an
  entity's `put` recomposes every index). The declaration must cover every value a root can hold;
  the docs say so.
- **Key text:** prefix segments are `keyText(schema, text, casing)` (escaped under
  `escapeKeys: true`, cased either way), so their bytes follow both settings (§10.2).

### 6.3 Library attributes and ownership

- The list sort key attribute is a library attribute on the root row as today (`library.push`,
  `indexFields`, `writableAttributes`, `readTakesOff`): nothing new is stripped or kept.
- `EDD-9130` (`ownsRows`): the list's attribute writers keep their entries; the Z-order sort key's
  writer has `head: undefined` (no text). `ownershipConflict` only ever reads writers of the
  owning aggregate's table partition key attribute, and `EDD-9112` keeps every list attribute out
  of table key attributes, so no verdict changes (pinned by `AggregateOwnsRows.test.ts` staying
  green with a Z-order list member added to one of its scenarios).
- `fence`, `versioned`, `ownsRows`' cleanup and the #168 guards are unchanged: they act on rows,
  and a root's `B` attribute is compared like any other in `wholeRowGuard` (`#a = :a` on `B`).
- `EDD-9159` (`create`'s judgement) and `EDD-9160` are unchanged: neither reads list attributes.

### 6.4 Table definition

- `AggregateDefinition.listIndex` (schema) and the operational aggregate's `listIndex` gain
  `sk: { field, type?: "B" }` (absent: `S`), set for a Z-order list.
- `resolveKeyAttributeTypes` (`Table.ts` ~707) declares the list sort key attribute with that
  type, so a member declaring the same attribute as `S` (an entity's string index half, another
  aggregate's list) is `[EDD-9091]` at `Table.make` / `Table.definition`, and `create()` emits
  `AttributeType: "B"` for it.

### 6.5 Exact dimension bounds on root rows

A Z-order range is a superset; the exact bound is applied per row as on an entity (§11 of #171),
with one difference: a root row's stored form of a field is not always its key form. Since #241 a
`Schema.optional` date is stored in its own encoding while its key text kept the old form, and a
partition written before then holds a mix. So, for a list:

- `filterable(field, storage)`: the dimension's storage is one DynamoDB compares in order
  (`Number`, `UtcIsoString`, `RawString`, `Epoch`) **and** the field's stored encoding equals its
  key encoding (`storedDateEncodings(field)` and `storedDateEncodings(field, true)` agree; a
  non-date field always does). Then the bound is a `FilterExpression` on the root attribute, its
  operand in the stored form `create` writes (`rootStoredValue`), its path named through the root's
  naming (`compileListFilter`'s `entityNaming(undefined, rootStoredFormAt, …)`).
- Otherwise (and for `NumericString`, `ZonedIsoString`, a literals selection too large for `IN`,
  hashed prefix values): a row check.
- `reader(field)` for a list reads the root attribute through the function `listGapMatch` uses
  (`readListComposite` → `keyAttrEncoders` → `keyRecord`), so a bound, a gap value and the stored
  key agree on every row. A row with no readable value for the field throws `[EDD-9168]`, as
  `listGapMatch` does (the index doesn't project it, or the row holds what the field can't read):
  the call is refused, not the row dropped.

Composite-list row checks (bounds the key condition can't express) use the same `reader` and
compare key text (`boundHolds`).

---

## 7. The planned read

### 7.1 One loop: `Query`'s

A planned call builds a `Query` over the list index and runs `Query.ts`'s terminals. It does not
adapt `queryListPartition`: probes, windows, jump runs, adaptive sizing, the over-read cursor rule
(#122), throttled-member handling (§9.5 of #171), cursor placement and `onRequest` already live
there, and a second copy would drift.

```ts
// internal/ListPlan.ts (internal)
const rootQuery = Query.make<Record<string, unknown>>({
  tableName, indexName: list.index,
  pkField: list.pk.field, pkValue,                 // composed as today (keyCompositesOrThrow)
  skField: list.sk.field,
  entityTypes: [],                                 // no ownership clause: today's list sends none
  decoder: (raw) => Effect.succeed(raw),           // the root row as filterBy receives it today
  keyFields: listKeyFields,                        // today's resume-key names
  operationTarget: aggregateName,
}).pipe(
  withExprFilter(namedUserFilter),                 // the caller's filter, named as compileListFilter names it
  filterBy ? Query.filterBy(filterBy) : identity,
  limit !== undefined ? Query.limit(limit) : identity,
  pageSize !== undefined ? Query.pageSize(pageSize) : identity,
  reverse ? Query.reverse : identity,
  cursor !== undefined ? Query.startFrom(cursor) : identity,
  onRequest ? Query.onRequest(onRequest) : identity,
  (q) => Query.plan(q, { planner, maxSkips }),     // every R3 call has a planner (§4.1)
  zorder ? (q) => Query.plan(q, { zorder }) : identity,
)
const page = limit !== undefined ? yield* Query.execute(rootQuery) : { items: yield* Query.collect(rootQuery), cursor: Option.none() }
```

- `withExprFilter` installs the list's already-named `Expr` as one `exprFilters` entry (an
  internal `Query` helper beside `filterExprStored`), so `buildFilterClauses` compiles it with the
  plan's filter as ONE expression (#133's placeholder rule).
- `Query.execute` returns one window when there is no `limit` (`executePlanned`), so a call
  without `limit` uses `Query.collect`, which drains: `list` without `limit` returns everything,
  as today.
- **Sizing** is `Query`'s: adaptive under `limit` with anything that drops rows, `budget` without,
  fixed with `pageSize`. A planned call is new, so it has no 1.36 sizing to keep (as for entities'
  planned queries).
- **Capacity.** `Query.execute` / `collect` are `Capacity.delegate`s: under `list`'s own
  `Capacity.operation("Aggregate.list")` they open no scope, so every read and probe is charged to
  `Aggregate.list`. `onRequest` observers run `Capacity.detached`, as on a query.
- **Assembly** is today's: for each root row in the page, `rootKeyAsRead`, `fetchPartition`,
  `assembleAggregate`, in order.

### 7.2 Building the plan

`internal/ListPlan.ts` resolves, inside `list`'s `Effect`, before anything is sent:

1. pk composites → `pkValue` (today's code); sort key values from the key and `within` (§4.2);
2. a composite list: `compositeWithinPlan` with the list's `WithinSite` (`listKeyShape`, prefix
   `P0 = composeCollectionKey(schema, list.name, pinnedTexts)` + `#` when pins remain, the pins'
   texts); a Z-order list: `zorderWithinPlan` with the bound half and an LRU of range plans kept
   on the aggregate (as an accessor keeps `makeZOrderPlans`);
3. every throw of the cores becomes the call's failure: `[EDD-9093]` / `[EDD-9050]` / refused values
   (`Capacity.isRefusedValue`: `KeyValueError`, `ZOrderValueError`) as `ValidationError`
   (`entityType`: the aggregate's name, `operation: "list"`); anything else stays a defect.

### 7.3 Errors from the driver

`Query`'s own `ValidationError`s are re-tagged at the boundary, cause kept: a cursor refusal
(`operation: "query.startFrom"`) becomes `operation: "list"`; the empty-`IN` diagnosis (#144)
becomes `operation: "list.filter"` naming `Aggregate "<name>" list`, as `queryListPartition`
names it. `EDD-9168` thrown by a row check during the read is mapped by `Capacity.operation` as it
is today for `listGapMatch`.

### 7.4 `onRequest` on a plain call

`queryListPartition` calls the observers after each request, with `kind: "read"`, `request`
(1-based in the call; on a sharded list numbered across shards in send order), `lower` / `upper`
(`displayKeyCondition` of the sort key condition it sent), `limit` (the `Limit` sent),
`scannedCount` / `count` (the response's), `accepted` (rows kept), `discarded: false`, through the
same `Capacity.detached` / `orDie` wrapper `Query`'s `notify` uses (exported `@internal`). It
reads the response only: the requests are unchanged (§9).

### 7.5 Probe cost

As on an entity (§7.2 of #171): a probe reads one root row (`Limit: 1`, `ProjectionExpression`
of the sort key, no filter), billed by that row's size rounded up to 4 KB. The list index is
projected `ALL` by `Table.definition`, so a large root makes probes expensive; the guide phrases
`maxSkips` in root size × distinct leading values.

### 7.6 Sharded lists

A call that would be planned on a list with `cardinality` fails with `ValidationError`
`[EDD-9104]` (`operation: "list"`), nothing sent: the aggregate's `hashToShard` fan-out reads N
partitions in turn with no merge order, so a plan per shard and a resumable position are the same
follow-up `EDD-9104` names for entity sharded indexes. `cardinality` with a Z-order `sk` is
allowed at `make` (writes work; a call with no sort key value and no `within` reads each shard's
whole partition, as a plain sharded list does). `EDD-9051` for a cursor is unchanged.

---

## 8. Cursors

| Call | Emits | Accepts |
|---|---|---|
| Plain (R1, R2) | Unchanged: `encodeKeyCursor` (legacy bytes, or `v2.` with only `k`; a Z-order list's `B` sort key always takes `v2.`, as the codec already does for `B`). | Unchanged: `decodeKeyCursor`; anything else `[EDD-9094]`, `operation: "list"`. A planned call's cursor carries `f` / `s` and is refused here. |
| Planned (R3) | `Query`'s: v2 with `f` (fingerprint), `s` (plan), `t` / `k` / `a` / `d` (position). | `Query`'s rules (§10.2 of #171): a v2 cursor whose `f` matches; a legacy or key-only cursor only for a single-range `key` or `naive` plan, read inside its range; anything else `[EDD-9094]` (re-tagged `operation: "list"`). |

The fingerprint is `Query`'s (FNV-1a-32 of canonical JSON, `reverse` included) over:

- composite list: `{ index, aggregate, list: list.name, pk: pkValue, prefix: P0, bounds }`, the
  bounds as the entity fingerprint lists them (each composite's operator and key text);
- Z-order list: `{ index, aggregate, list, pk, prefix: [field, hash, cased text | null], box, layout }`.

It excludes `maxSkips`, `zorder` options, `pageSize`, `limit`, `filter`, `filterBy`: as on a
query, changing those between pages resumes; changing the bounds, the key, the direction or the
declaration is refused. A cursor still resumes only the list that returned it; a tampered one can
only move inside the recomputed plan.

---

## 9. The byte-identical pin

Written and committed **before any source change** (commit 2, §16).

**What is compared.** `test/AggregateListRequests.test.ts` runs each scenario on a recording client
(`mockDynamoClientLayer` over `test/helpers/RecordingTable.ts`, seeded with the same rows every run)
that keeps, for every request the call sends, the operation name and the **whole command input**
(the object handed to the client: every key, `TableName`, `IndexName`, `KeyConditionExpression`,
`FilterExpression`, `ProjectionExpression`, `Select`, `ConsistentRead`, `Limit`,
`ScanIndexForward`, `ExclusiveStartKey`, `ExpressionAttributeNames` / `Values`, and any key added
later). The fixture holds, per scenario, the ordered list of `{ operation, input }` (the list
index reads **and** each root's partition read by `fetchPartition`), the returned `cursor`, and the
returned `data`. The test asserts deep equality (`toStrictEqual`, key order ignored, a missing key
and an `undefined` one told apart) of the whole list, so an added, removed or reordered request, or
any new input key, fails it.

**How the fixture is made.** Commit 2 adds three files and changes no source:
`test/AggregateListRequests.test.ts`, `test/helpers/AggregateListRequestScenarios.ts` (the
scenarios, shared by the test and the recorder) and `test/fixtures/aggregate-list-requests-1.50.1.json`.
The fixture is written once at commit 2 by `test/fixtures/record-aggregate-list-requests.ts` (run
with `npx tsx`, writing the JSON beside it), whose source at that commit is the branch base
`3639155a`, the published 1.50.1 source; the recorder ships in the commit so the provenance is
readable, and is never run again. Like the repository's other release fixtures, the JSON is never
regenerated or "fixed"; a later change that makes the test fail is a regression.

**Scenarios**, each under `escapeKeys` off and on: no key; pk only; leading sort key values, partial
and complete; `prefix: true`; a value after a gap (a number, matched in the filter; a text value,
matched on the rows: no request change); `limit`; `limit` + `filter` (callback and shorthand);
`limit` + `filterBy`; `pageSize`; `reverse`; a cursor resumed from the previous page; a sharded
list with `limit`; values with a space, `%`, `#`, mixed case and non-ASCII text.

**After the feature lands** the same test runs each scenario again with `within: {}`, with
`within: { <sort key composite>: undefined }`, with `maxSkips: 8`, and with an `onRequest` observer,
and asserts the same recorded list (the fixture has no such calls: they must equal the plain ones).
A Z-order list's R2 call is new and has no 1.50.1 form; it is pinned in §11.2 instead.

---

## 10. Adoption: changing a list's shape

### 10.1 What DynamoDB allows

A table's `AttributeDefinitions` give each key attribute one type, and a GSI's key schema can't
change. So a string list's sort key attribute can never become a `B` Z-order key in place: a
Z-order list needs **a new sort key attribute and a new index** (a new partition key attribute is
optional). The old index keeps whatever roots still hold its attributes.

### 10.2 `rekey` is the path

`db.tables.<Table>.rekey()` already rewrites, on each root at its current key, the list key
attributes whose text differs from what its values compose (`indexKeysRewritten`). Two changes
make it complete for list shapes (so no root is silently left under a key its values don't
compose):

1. **`B` values.** `staleIndexFields` compares a composed `B` with the stored attribute by bytes
   (`compareBytes`), a composed `S` by text as today; a composed value of one type against a stored
   value of the other is stale.
2. **Keys a root no longer composes.** A list key attribute the root holds whose values compose no
   list key now (sparse: a composite the new shape needs is absent) is removed: the same guarded
   `UpdateItem` gains `REMOVE` for it, counted in `indexKeysRewritten`. Only the list's own two
   attributes, under the current definition, are ever removed. On a table nothing moves on, no root
   holds such an attribute (a whole-row `Put` never leaves one), so the requests of a quiet run are
   unchanged (`RekeyQuietRequests.test.ts` and `fixtures/rekey-requests-1.40.0.json` stay green).

A root whose stored values no dimension can place is reported as a conflict `uncomposable` naming
the root's key and the list, and the aggregate is left as it is (its other rows included), as an
entity's index key that can't compose is held back (`heldBackIndexKeys`); the run goes on. A dry
run predicts all three outcomes. The `EDD-9146` backstop (pointer rows never move) doesn't apply:
these are in-place attribute writes on a root at its current key, as `indexKeysRewritten` is today.

Flipping `escapeKeys` changes a Z-order list's prefix bytes for values holding an escaped
character; the same comparison rewrites them.

### 10.3 Steps (documented in `guides/upgrading.mdx` and the aggregates guide)

1. Add the new index (a new `B` sort key attribute; DynamoDB backfills nothing) and change
   `list` to the new shape in the same deploy. From then on every root `Put` writes the new
   attributes and drops the old ones (a whole-row `Put`), and `list` reads the new index.
2. Run `rekey()` (a dry run first, if wanted). Until it finishes, `list` misses roots no write has
   touched since the deploy: nothing is promised until `rekey` finishes, as for every key change.
3. Once the report shows no conflicts, delete the old index. Roots `rekey` updated in place keep the
   old attributes (unindexed, harmless) until their next `Put`; nothing else cleans them.

A no-op `update` is not a backfill: it writes nothing.

---

## 11. Test plan

Unit tests use `mockDynamoClientLayer` or the in-memory tables (`test/helpers/InMemoryTables.ts`,
`RecordingTable.ts`), indexes declared from `indexesOf(Table.definition(MainTable))` with the
aggregate registered on the table (so the list index, its `B` attribute included, comes from the
definition). Every scenario helper runs on a recording table and on DynamoDB Local (gate 4,
mandatory: this touches `Aggregate`, `Query`, `KeyComposer` and fixtures), under `escapeKeys` off
and on.

### 11.1 Schema package

- `packages/schema/test/AggregateListZOrder.test.ts`: normalisation and binding refusals
  (`EDD-9086`–`EDD-9089`, `EDD-9112`, `EDD-9121`, `EDD-9128`) on both makes, messages naming the
  aggregate and list; the pure make refuses what the operational one refuses;
  `AggregateDefinition.listIndex.sk.type`.
- `ZOrderBinding` extraction: the existing Z-order entity tests unchanged.

### 11.2 `effect-dynamodb` unit

- **Pin** (§9): `AggregateListRequests.test.ts` + fixture, before any source change.
- **Planner shape** (`WithinPlan.test.ts`): `listKeyShape` operands for every bound kind on first,
  middle and last composites; `KEY_TOP` above an emoji-first value, a `KEY_MAX` bound below it (the
  regression a labelled sentinel would cause); `entityKeyShape` operands equal to today's
  `composeRangeUnder` outputs (a table of cases copied from the current tests).
- **Composite list within** (`AggregateListWithin.test.ts`, scenarios in
  `test/helpers/AggregateListRanges.ts`): the issue's three queries on
  `sk: [region, channel, status, placedAt]`, `region` a plain string, `channel` and `status`
  literal unions (as in the example), `placedAt` a `Schema.DateTimeUtc`. Expected plans, asserted
  through `explainList` and the recorded requests, results equal to a filtered full read in each case:

  | Query | `escapeKeys: true` | off |
  |---|---|---|
  | (1) `{ region, channel, status }` in the key, `within: { placedAt: { between } }` | `key`, one `BETWEEN` | `key`, one `BETWEEN` |
  | (2) `{ region }` in the key, `within: { placedAt: { gte } }` | `skip-scan` over `channel, status` | `skip-scan` (literal texts hold no `#`) |
  | (3) no sort key value, `within: { placedAt: { gte } }` | `skip-scan` over `region, channel, status` | `filter` (`region` is `"open"`, B6) |

  Plus the same three with `channel` a plain string: (2) and (3) are `filter` with `escapeKeys` off. Plus: `maxSkips: 0` and budget exhaustion (filter plan,
  every bound per row); reverse; `limit` across tuples with cursors resumed page by page to the
  same items as one drain; key values after a gap folded into `eq` bounds; every `EDD-9093` /
  `EDD-9095` / `EDD-9050` refusal with no request recorded; `filter` and `filterBy` beside a plan;
  `escapeKeys` off: a tuple composite holding `#` takes the filter plan and returns every row; on:
  skip-scan returns every row.
- **Z-order list** (`AggregateListZOrder.test.ts`): an R2 call (no sort key value, no bound) sends one
  `#pk = :pk` read per page with no sort key condition and no `Limit` beyond `list`'s own rule, its
  cursor `v2.` with `k`, and resumes; write bytes of `create` and `update` (a
  dimension change rewrites the root with new bytes; a change within one level rewrites it with the
  same bytes; an edge-only change sends no root write; sparse add and drop); `EDD-9092` on
  `create` and on an `update` of an unrelated root field when a dimension is out of range, nothing
  written; the three queries as Z-order (`naive`, `jump`, `precise`, `auto`), a missing prefix
  skip-scanned, `in` on literals; exact bounds as `FilterExpression` where filterable and row checks
  where not (a `Schema.optional` date whose stored and key encodings differ: rows of both forms
  in one partition, each judged right); `EDD-9168` on a row missing a checked attribute; prefix
  casing case-insensitive under `lowercase` and exact under `preserve`; degenerate shapes as list
  scenarios: 7a (a 1-bit literals dimension), 7a′ (2-member literals + 13-bit int), 7b (`pk:
  { composite: [] }`), 8a (a prefix composite that is also the aggregate's partition key composite),
  8c (hierarchical `prefix: [region, channel]` with only `region` bounded).
- **Cursors** (`AggregateListCursor.test.ts`, extended): planned cursors resume across pages for
  each plan; a plain cursor on a key plan resumes, on a skip-scan / precise plan `EDD-9094`; a
  planned cursor on a plain call `EDD-9094`; bounds, key, direction or declaration changed →
  `EDD-9094`; `maxSkips` / `zorder` / `pageSize` changed → resumes; every refusal `operation:
  "list"`, nothing sent.
- **`onRequest` / `explainList`** (`AggregateListExplain.test.ts`): events in send order with
  probes `kind: "probe"`, `discarded` reads reported; on plain and sharded calls with requests equal
  to the pin; `explainList` sends nothing, matches the plan the call then runs, fails with each
  refusal.
- **Sharded** (`AggregateListSharded.test.ts` or the existing list tests): `within`, a Z-order
  list's key values, `zorder` → `EDD-9104`, nothing sent; a sharded Z-order list writes and lists
  whole partitions.
- **`rekey`** (`RekeyAggregateList.test.ts`): a table written with a string list, the definition
  moved to a Z-order list on new attributes: `rekey` writes every root's new keys
  (`indexKeysRewritten`), a dry run predicts the same, a rerun moves nothing; a shape change on the
  same attributes that leaves roots sparse removes their keys; an out-of-range stored value is
  `uncomposable` and the aggregate is left; an `escapeKeys` flip rewrites prefix bytes;
  `RekeyQuietRequests.test.ts` and `RekeyVisitOrder.test.ts` unchanged and green; the new
  `REMOVE` joins `NoTableKeyWrites.test.ts` (it never names a table key attribute).
- **Table**: `EDD-9091` for a list `B` attribute shared with an `S` half; `create()` declares `B`.
- **Capacity**: `ConsumedCapacity.coverage.test.ts` gains a planned list case (probes and reads
  charged to `Aggregate.list`, no implicit `DynamoClient.Query` root). `explainList` sends
  nothing, so it is no new entry point.
- **Ownership**: an `AggregateOwnsRows.test.ts` scenario with a Z-order list member, verdicts
  unchanged.
- **Types and completions**: §4.6.
- **Guards**: `unrun-effects-guard`, `capacity-guard` (no raw client in the new modules),
  `KeyFormInvariant.test.ts` (add `internal/ListPlan.ts` and `internal/WithinPlan.ts` to
  `SOURCES` if they compose keys from a record).

### 11.3 Connected (DynamoDB Local; gate 4)

`connected.aggregate-list-ranges.test.ts` runs the scenario helpers above against DynamoDB Local
under both `escapeKeys` settings, with `B` keys, `BETWEEN` on `B`, probes, reverse, cursors, the
`rekey` adoption, and the pin's plain calls returning the same items as on the recording table.
The example (§14) runs against DynamoDB Local (gate 6).

---

## 12. Decisions

Every item of the issue, then the boundaries this design introduces. *(coordinator)* = decided
before this design.

| # | Item | Decision | Reason |
|---|---|---|---|
| P1 | Proposal 1: `within` on list composites, the bounds of an entity's `.within()` | **in** | §3.1, §4. |
| P1a | A bound right after the pinned composites is the key condition | **in** | The planner's `key` plan (§5). |
| P1b | A bound further along skip-scanned, `maxSkips`, filter fallback, the entities' planner | **in** | Same `compositePlanner`, given an unlabelled key shape (§5.2). |
| P2 | Proposal 2: `list.sk.prefix` / `list.sk.zorder`, typed from the root model as `Entity.make` types them | **in** | §3.3, §4.6, §6.1. |
| P2a | The binary key composed on every root write (`create`, `update`, diff updates) | **in** | §6.2: every root `Put` recomposes it; an edge-only update leaves a root whose key still matches. |
| P2b | `within` over the dimensions | **in** | §4.2, §6.5, §7. |
| P2c | The issue's example serving all three queries as a few ranges each | **in** | The example and connected suite (§11, §14). |
| P3a | Parity: `explain()` on `list` | **changed** | A sibling `explainList(key, options)`: `list` returns an `Effect`, and changing its return type isn't compatible. It fails with the refusals `list` would fail with (§3.2). |
| P3b | Parity: `onRequest` on `list` | **in** | An option, on plain calls too, requests unchanged (§7.4). |
| P3c | Parity: cursor v2 for a list that jumps between ranges | **in** | `Query`'s cursors for planned calls; plain calls keep their bytes (§8). |
| P3d | Parity: `rekey` or a documented backfill when a list index changes shape | **in** | `rekey`, extended to `B` keys and to keys a root no longer composes; the steps documented (§10). |
| Q1 | Open question: more than one list index per aggregate *(coordinator)* | **out** | Independent of P1 and P2. A follow-up issue to file. |
| Q2 | Open question: Z-order prefix segments follow the list key's casing *(coordinator)* | **in** | The list index definition carries no casing, so `effectiveCasing` is the schema's (§6.1). |
| O1 | Out of scope: sharded lists | **out** | Planning across a sharded list's partitions is not built. A plan on `list.cardinality` is refused with `EDD-9104` (same meaning as for entity sharded indexes), nothing sent; whole-partition reads stay (§4.1 R4, §7.6). |
| B1 | A call that plans nothing (no `within`, `within: {}`, a non-Z-order list) sends 1.50.1's requests | **in** *(coordinator)* | §9, pinned before any change. `onRequest` on it changes no request. |
| B2 | Planned calls size requests as planned queries do (adaptive), not with `listRequestLimit` | **in** | One loop (§7.1); planned calls are new, so no sizing to keep. |
| B3 | `maxPages` on `list` | **out** | Not in the issue; `limit` is `list`'s contract and `maxSkips` bounds probes. A follow-up if wanted (it would need a cursor rule when it stops a call; `Query` has one). |
| B4 | Key sort key values beside `within`: leading pins as today; after a gap, folded into `{ eq }`; on a Z-order list, exact values; given in both, `EDD-9093` | **in** | §4.2. Folding is the same key-text test the gap match makes, now usable by the plan. Without `within` a gap is matched as today (B1). |
| B5 | `prefix: true` with `within`, or on a Z-order list: refused with `EDD-9093` | **in** | §4.2: a text `begins_with` the planner has no bound for, as `.where()` and `.within()` exclude each other. |
| B6 | Skip-scan over a text tuple composite with `escapeKeys` off takes the filter plan, unlike an entity's | **changed** | §5.2: unlabelled keys lose the label check that sends a misparse to the filter fallback, so a value holding `#` would hide rows silently. A plan choice, not a fallback read. Alternative: accept the entities' documented limitation. |
| B7 | Unlabelled keys bounded with `KEY_TOP`, not `KEY_MAX` | **in** | §5.1: an emoji-first value outsorts U+FFFF. |
| B8 | Composite bounds compare in key-text order (zoned dates not chronological, numbers numeric only with `escapeKeys` on) | **in** | Parity with an entity's composite `.within()` (§4.3). |
| B9 | Z-order exact bounds: a `FilterExpression` only where the stored form is the key form and DynamoDB's order agrees; else a row check through the list's reader, `EDD-9168` when unreadable | **in** | §6.5: a `Schema.optional` date can be stored in two forms in one partition. |
| B10 | `cardinality` with a Z-order `sk`: allowed at `make`; a plan on it refused at the call | **in** | §7.6: parity with entities (a Z-order sort key on a sharded index is allowed; `.within()` / `.zorder()` are `EDD-9104`). |
| B11 | Adoption needs a new attribute and index; reads switch at deploy; old attributes linger until a root's next `Put` | **in** | §10. DynamoDB fixes an attribute's type; `rekey` doesn't clean attributes the definition no longer names. |
| B12 | An unplaceable dimension value fails `create` and any root-rewriting `update` (`EDD-9092`); `rekey` reports `uncomposable` and leaves the aggregate | **in** | §6.2, §10.2. Aggregates recompose the whole root, as an entity's `put` does. |
| B13 | No new EDD codes | **in** | Every refusal has an existing code of the same meaning (§13). |
| B14 | `ownsRows`, `fence`, `versioned`, `EDD-9130`, `EDD-9159`, `EDD-9160` keep their behaviour | **in** | §6.3. |
| B15 | `TList` type parameter (no default, guard on the parameter); `Aggregate` / `BoundAggregate` gain it last with a default; the key stays untyped | **in** | §4.6. Typing the key record is a separate change. |
| B16 | `explainList`'s error channel is `ValidationError` | **in** | §3.2: there is no builder to refuse into. |
| B17 | `createdAt` / `updatedAt` as a list sort key composite or dimension keep today's rules | **in** | Composed from the stamp the same `Put` stores (§6.2); `EDD-9121` still guards the partition key. |
| B18 | The planner cores move to `internal/WithinPlan.ts` with a `KeyShape`; entity behaviour byte-identical | **in** | §5.3, §5.4: one planner, no drift. |
| B19 | A Z-order list with no sort key value and no bound is a plain whole-partition read (R2), sharded lists included; `zorder` / `maxSkips` validated and inert there | **in** | §4.1: nothing to plan, and it keeps `cardinality` with a Z-order `sk` listable (B10). |
| B20 | `rekey` removes list key attributes a root no longer composes (sparse under the new shape) | **in** | §10.2: otherwise a root stays in the index under a key its values don't compose. Only the list's own two attributes; a quiet table sends 1.40.0's requests. |
| B21 | Skip-scan classification of a composite by `compositeValues`, moved out of `ProjectionEngine` | **in** | §5.2: one classifier for key spaces and list plans. |

---

## 13. Error codes

None allocated. Each refusal reuses a code whose registry meaning already covers it; the registry
rows' "where" column is updated in the implementation commits (DESIGN.md § Diagnostic Code
Registry):

| Code | New site | Meaning, unchanged |
|---|---|---|
| `EDD-9086`, `EDD-9087` | `Aggregate.make` (both), `list.sk` (`normalizeZOrderSk`) | Malformed Z-order sort key; invalid entry or prefix options |
| `EDD-9088`, `EDD-9089` | `Aggregate.make` (both), `internal/ZOrderBinding.ts` | An entry doesn't fit its field; bit budget |
| `EDD-9091` | `Table.ts`, a list's `B` sort key attribute | One attribute declared with two types |
| `EDD-9092` | `Aggregate.ts` writes (`create`, `update`) and `list` bounds | A value a dimension can't place |
| `EDD-9093` | `Aggregate.list` / `explainList` (`operation: "list"`) | Misuse reachable from untyped code (the `within` cases of §4.2, `prefix: true` with a plan) |
| `EDD-9094` | `Aggregate.list` planned calls | A cursor that doesn't belong to the call |
| `EDD-9095` | `Aggregate.list` / `explainList` | Invalid library option (`maxSkips`, `zorder`, `zorder` on a non-Z-order list) |
| `EDD-9104` | `Aggregate.list` / `explainList` on a `cardinality` list | A plan on a sharded index |
| `EDD-9168` | `Aggregate.list` row checks | A list index row with no readable value for a composite the call compares |

The next free code stays `EDD-9195` (`EDD-9193` and `EDD-9194` are taken on another branch).

---

## 14. Docs, example and changeset

- **Example** `packages/effect-dynamodb/examples/guide-aggregate-list-ranges.ts` (new; runs against
  DynamoDB Local with `Config`-read endpoints, `escapeKeys: true`): an `Order` aggregate with the
  issue's string list and, on a second aggregate definition over the same model, the Z-order list.
  Regions: `list-ranges-model`, `list-within-key` (query 1), `list-within-skip` (queries 2 and 3),
  `list-within-gap` (a key value after a gap folded), `list-zorder-config`, `list-zorder-query`,
  `list-zorder-cursor`, `list-explain`, `list-on-request`.
- **Guide** `guides/aggregates.mdx`: a new section "Range bounds and Z-order lists" after the
  existing list sections, backed by those regions: when to bound vs filter, skip-scan cost (probe
  = one root row), result order, `escapeKeys` off behaviour, out-of-range dimension values,
  sharded lists refused, adopting a Z-order list (§10.3).
- `guides/zorder.mdx`: a short paragraph and link (Z-order on an aggregate's list).
- `guides/indexes.mdx` "Limitations with `escapeKeys` off": the list rows of §4.5.
- `guides/upgrading.mdx`: the adoption steps.
- **DESIGN.md**: §11 pointer section (added in this commit); in the implementation, the cursor
  paragraphs (~3864, ~3871) for planned lists and the registry rows of §13.
- **CLAUDE.md** "Aggregate Operations": one bullet for `within` / Z-order lists, the byte-identical
  rule and `rekey` adoption.
- **Changeset**: `.changeset/<name>.md`, `minor` for the five lockstep packages; not consumed
  (no `pnpm changeset version`).

---

## 15. Files to change

**`packages/schema`:** `Aggregate.ts` (list config types, `TList`, `listIndex.sk.type`,
normalise / bind), `KeyComposer.ts` (`normalizeZOrderSk` extracted, `composeZOrderSk` `site`),
`Entity.ts` (`bindZOrderHalf` moved out; `ZOrderHalfGuard` exported `@internal`),
`internal/ZOrderBinding.ts` (new), `internal/AggregateSchemas.ts` (list composite checks over the
derived composite).

**`packages/effect-dynamodb`:** `Aggregate.ts` (`ListOptions`, `ListWithin`, `ListZOrderOptions`,
`explainList`, `TList` on `Aggregate` / `BoundAggregate` / `make`, the list's bound Z-order
half, `buildDynamoItems`, `list` routing, `queryListPartition` observers, `staleIndexFields` and
the rekey `REMOVE` / `uncomposable`), `internal/WithinPlan.ts` (new: `KeyShape`, range composers,
the two cores), `internal/ListPlan.ts` (new: the list's `WithinSite`, query and terminals),
`internal/CompositeValues.ts` (new: `compositeValues` moved from `internal/ProjectionEngine.ts`, which
imports it back),
`DynamoClient.ts` (entity `.within()` / `.where()` through the cores; `TList` forwarded),
`internal/RangePlanner.ts` (`CompositePlanSpec.top`), `Query.ts` (`planEmpty`'s `top`, the
`withExprFilter` helper, `notify` exported `@internal`), `Table.ts` (`B` list attribute),
`index.ts` (export `ListWithin`, `ListZOrderOptions` types).

**Tests** as §11; **docs** as §14; **`packages/language-service/test`**: the completion test.

---

## 16. Commit plan

Single-line commit messages, no trailers.

1. This design and the DESIGN.md pointer.
2. The byte-identical pin (§9): the test, the scenario helper, the recorder and
   `fixtures/aggregate-list-requests-1.50.1.json` (no source change).
3. Planner cores to `internal/WithinPlan.ts` with `KeyShape` and `CompositePlanSpec.top`; every
   existing test green, entity requests unchanged.
4. Schema: list Z-order config, `ZOrderBinding`, `normalizeZOrderSk`, `listIndex.sk.type`, both
   makes' validation; `Table` `B` attribute.
5. Write path: `buildDynamoItems` Z-order branch; `rekey` `B` comparison, `REMOVE`, `uncomposable`.
6. Read path: `ListPlan`, `within` / `zorder` / `maxSkips` / `onRequest`, `explainList`, cursors,
   sharded refusal.
7. Types (`TList`, `ListWithin`) and the completion test.
8. Docs, example, CLAUDE.md, DESIGN.md registry and cursor text, changeset.

Each commit passes `pnpm lint`, `pnpm check` and `pnpm test`; commits 3 to 6 also pass the
connected suite (`DYNAMODB_ENDPOINT` and `S3_ENDPOINT` set, `--maxWorkers=4` straight after the
script name).

---

## 17. Named limits

- With `escapeKeys` off, composite bounds inherit the entities' accepted limitations (key order isn't
  value order below `#`; numbers sort as text), and text tuple composites are read by the filter
  plan (B6).
- Results of a Z-order list come in address order, not by any dimension.
- A probe costs a root row's read; `maxSkips` bounds how many a call sends.
- One list per aggregate (Q1).
- A sharded list can't be planned (O1).
