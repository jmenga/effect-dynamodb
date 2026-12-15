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
existing `list` call sends exactly the requests it sends on 1.50.1 (§9), except a call over a list key date a write keys through its encoder, which found nothing and now composes the key the write stored (I10, §9). Every `Aggregate<…>`,
`BoundAggregate<…>` and `ListOptions<…>` type a caller can write today still compiles, and a
1.50.1 `ListOptions<Model>` value spreads into every new call (§4.6, compiled). One output-type
change: `AggregateDefinition.listIndex.sk` gains an optional `type` (§6.4). Review: the design
was revised after an adversarial review; what changed and what was declined is in §18.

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
| `rekey` | Each root at its current key whose list (or collection) index key **text** differs from what its values compose is rewritten (`staleIndexFields`, `Aggregate.ts` ~3831, compares `.S` only; counted `indexKeysRewritten`). A list key the row holds but its values no longer compose is left. | Adoption needs a `B` comparison and a count of keys left (§10). |
| Table | `resolveKeyAttributeTypes` declares both list attributes `S` (`Table.ts` ~707); `AggregateDefinition.listIndex` carries field names only. | A Z-order list's sort key attribute must be `B`, checked by `EDD-9091` (§6.4). |
| Types | `list?: ListCollectionConfig<ModelFieldName<TSchema>>`, no list type parameter on `make`, `Aggregate` or `BoundAggregate`; `list`'s key is `Record<string, unknown>`. | Typing `within` from the list needs one more type parameter (§4.6). |

---

## 3. Public API

### 3.1 `ListOptions`

```ts
// Aggregate.ts. TList: the list config as declared (literal), `undefined` when not known.
export type ListOptions<Model = Record<string, unknown>, TList = undefined> = ListOptionsBase<Model> &
  ([TList] extends [undefined]
    ? {}
    : {
        /**
         * Bounds on the list's sort key (#305): on a composite list, each sort key composite the
         * key doesn't give; on a Z-order list, each dimension (a range, or `in` for a literals
         * dimension) and each prefix composite (one exact value). The bounds an entity's
         * `.within()` takes. Omitted, `{}`, or every key `undefined`: plans nothing.
         */
        readonly within?: ListWithin<Model, TList> | undefined
      } & ([TList] extends [{ readonly sk: { readonly composite: ReadonlyArray<string> } }]
        ? {}                                         // no `zorder` key at all on a composite list
        : { readonly zorder?: Query.ZOrderOptions | undefined })) // §4.1 for the sharded rule

interface ListOptionsBase<Model> {
  // …limit, pageSize, cursor, filter, filterBy, reverse, prefix: 1.50.1's, unchanged
  /** Skip-scan probe budget per call. Default 32; `0` never skips (the filter plan). */
  readonly maxSkips?: number | undefined
  /**
   * Called after each request the call sends to the list index (reads and probes; not the
   * per-root partition reads assembly sends), with the event `BoundQuery.onRequest` receives, in
   * the order `Query` delivers events (§7.1). Its failure is a defect; DynamoDB calls it makes
   * are not charged to the list. Sends nothing of its own and changes no request.
   */
  readonly onRequest?: ((event: Query.QueryRequestEvent) => Effect.Effect<void>) | undefined
}
```

`ListOptions<Model>` with `TList` left out is 1.50.1's shape plus `maxSkips` and `onRequest`
(both optional, `| undefined`), so a 1.50.1 options value spreads into any new call, the shape a
reduced type test showed the first sketch broke. `within` and `zorder` exist only when the list
is known. A composite list's options have **no** `zorder` key (not `zorder?: never`, which a
spread of the default shape would fail): a literal naming it is an excess-property error.
`ListWithin` is in §4.6. `ListResult` is unchanged (`cursor: Option<string>`). `list`'s
signature on `Aggregate` and `BoundAggregate` is unchanged apart from `ListOptions`'s new type
argument (`ListOptions<Schema.Schema.Type<TSchema>, TList>`).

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
prefix composites and dimensions included). The checks run in this order; the first that applies
decides, for `list` and `explainList` alike:

| # | Call | Outcome |
|---|---|---|
| C1 | No `list` config | Today's `ValidationError` ("requires a `list`"), whatever else is given. |
| C2 | `maxSkips` not a non-negative integer; `zorder` options invalid; `zorder` given on a composite list (untyped callers) | `[EDD-9095]`, nothing sent. |
| C3 | A sharded list (`cardinality`) with a defined `within` key or an explicit `zorder` | `[EDD-9104]`, nothing sent (§7.6). A sharded list is always a composite list (a Z-order `sk` with `cardinality` is refused at `make`, §6.1). |
| C4 | `within` misuse (§4.2) | `[EDD-9093]`, nothing sent. |
| C5 | A bound or value with no key form or no level (§4.3) | `[EDD-9050]` / `[EDD-9092]`, nothing sent. |
| R1 | Otherwise, `within` has no defined key, on a composite list (sharded ones included) | **Plain**: `queryListPartition`, exactly as today (§9); `maxSkips` inert (validated by C2); `onRequest` observed (§7.4). Sharded lists keep their `EDD-9051` cursor rule. |
| R2 | Otherwise, `within` has no defined key, the list is Z-order, and the key gives no sort key value | **Plain**, as R1: one `#pk = :pk` read of the whole list partition, no sort key condition, `listRequestLimit`'s sizing, `encodeKeyCursor`'s cursor (§8). `zorder` / `maxSkips` inert: nothing to plan (an entity's `.zorder()` with no box reads its partition the same way). |
| R3 | Otherwise (a defined `within` key, or a Z-order list with a sort key value in the key) | **Planned** (§7). |

### 4.2 The key and `within` together

The key's sort key values keep their meaning; `within` adds bounds after them.

- **Composite list.** The leading sort key values the key gives (no gap) are pins, as today. A
  `within` key names a sort key composite after the pins. With `within` present, a key value
  after a gap is folded into the plan as `{ eq: value }` (it was a root filter or a key-text match;
  as a bound it is the same test on the same key text, and the planner can use it in the key
  condition or a skip tuple). Without `within` it is matched as today. **With `escapeKeys` off**,
  every folded value also keeps today's exact key-text check per row (`listGapMatch`'s rule, a row
  check), because a key condition through it admits a row whose segment is imitated: by a longer
  value of its own (`new` admitting `new#west#2025` when bounded on the next composite), or by
  an earlier composite's value holding `#` (`channel: "web#paid"` with `status: "open"` under
  `…#web#paid#`, a literal `status` folded, round 2 of §19): folding must not change
  which roots a key matches, and with the check every plan (key, skip-scan at any budget, filter)
  returns what the gap match returns. A `within: { f: { eq } }` the caller writes is a pin, not a
  fold, and inherits the pins' documented limitation instead (§4.5).
- **Z-order list.** A sort key value in the key is an exact value: a prefix composite's pin, or a
  dimension's `{ eq }`. There is no text prefix to pin, so such a call is planned (R3); a Z-order list call with no sort key value and no bound is a whole-partition read (R2).
- **Refused** with `ValidationError` `[EDD-9093]` (`operation: "list"`), nothing sent:
  - a `within` key that is not a sort key composite of the list (a pk composite: "give it in the
    key"; any other name: lists the ones it can bound);
  - a `within` key the key also gives (pinned, or folded from after a gap);
  - a malformed bound (not one of `{ eq }`, `{ between: [low, high] }`, `{ gt | gte }` and / or
    `{ lt | lte }`; `in` on anything but a literals dimension; a range on a prefix composite);
  - a bound of the wrong kind (its key form composes no key text, §4.3);
  - `prefix: true` with a defined `within`, or on a Z-order list (a text prefix has no meaning in
    a binary key; on a composite list it is a `begins_with` the planner has no bound for, as
    `.where()` and `.within()` exclude each other on an entity);
- `maxSkips` not a non-negative integer, `zorder` options invalid, or `zorder` on a list that is
  not Z-order: `[EDD-9095]` (`operation: "list"`), as on a query.

### 4.3 Bound values

**One convention, the plain list's.** A list key value (a pin, a `within` bound, a folded gap value)
is put into key form exactly as 1.50.1's `list` puts a pin: `listKeyInput(field, value) =
keyRecord({ [field]: value })[field]`, the aggregate's key-form normaliser (`text139: true`). One
function serves pins (plain and planned), bounds and folded values, so a value means the same thing
in the key and in `within`, on a plain and on a planned call. A **date** composite of the list key,
sort or partition, first takes the field's key encoder, as the write does: an epoch under
`storedAs`, a zoned date's own zone (`listKeyRecord`). The encoder refuses its own output, so a
value given in the stored form is kept as it is. 1.50.1's plain call skipped the encoder, composed a
date's UTC ISO text and found no such root, and so did a planned call's partition key: fixed (I10). Composite row checks read the row
through `listGapMatch`'s function, as today.

**What that convention is, for a field whose encoding takes its own output.** The write composes a
list key in two steps, the field's key attribute encoder (`buildKeyAttrEncoders`) then `keyRecord`;
`listKeyInput` takes one. For most fields the two agree. For a field whose encoding takes its own
output (`Schema.StringFromBase64`, a codec prefixing or scaling its value) a list key value must be
given **in its stored form**: checked on 1.50.1 with a `StringFromBase64` list composite and the
domain value `"abc"` (stored `YWJj`, keyed `wvdkag==`): `list({ code: "abc" })` sends
`…#ywjj#` and returns no root, `list({ code: "YWJj" })` sends `…#wvdkag==#` and returns it, and the
same holds for a value after a gap (`listGapMatch` compares with the same conversion) and a complete
key. A bound follows the same convention rather than the write's two steps, since a bound that took
the domain value while the key beside it took the stored one would make one call mean two things.
Changing the convention changes which values a 1.50.1 call matches, so it is not done here: named in
§17 and flagged as a follow-up for the owner (row B22).

**The kind check** (`[EDD-9093]`, a bound of the wrong kind) is made on what `listKeyInput`
returns: a value whose key form composes no key text (`keyValueText` refuses it) is refused; the
entity check against `keyFormValueKind` is not reused, because the list's normaliser can hand a
date field back as a `DateTime` where that function reports the field's stored kind. A value with
no key form is `[EDD-9050]`. Nothing is sent in either case.

**Z-order dimensions** take the key form too (`listKeyInput`, so a `NumberFromString` dimension
quantizes a number), with one exception: a **date** dimension's level comes from the instant the
root row persists (§6.2), so a bound's instant is compared with what the row holds and with what a
read and `rekey` see. Levels clamp numbers and dates to the edge levels and refuse only an
unlisted literal or listed-string value (`[EDD-9092]`). A dimension's exact check compares the
bound's exact domain endpoints with the row (§6.5), with #171's epoch-seconds rounding
(`storedEnds`), so a sub-second bound on a field stored in whole seconds is judged as an entity's is.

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
As on an entity's secondary index (§9.6 of #171): the list index is eventually consistent, a root
whose values change between pages can be missed or returned twice, and the aggregate assembled
from its partition can be newer than the root row the plan matched (the plan's bounds are not
re-checked on the assembled value). The guide says so.

### 4.5 `escapeKeys`

| | `escapeKeys: true` | off (the 1.x default) |
|---|---|---|
| Composite range bounds | Exact: key order is value order, every bound is one key condition. | Entities' accepted limitations: key order isn't value order below `#` (`gt: "new"` excludes `"new york"` from a key condition while a row check admits it, so which roots a bound returns can depend on the plan), numbers sort as text. Named in §17. |
| Skip-scan | Sound: no value's text holds `#` or `$`. | **Filter plan** when a tuple composite's text can hold `#` (§5.2); skip-scan otherwise. |
| Folded gap values (§4.2) | Key condition only. | Key condition plus today's exact key-text check, on a composite that can hold `#`. |
| Pins and `{ eq }` bounds | Exact. | Today's pin limitation: `#` in a value can imitate a segment. |
| Z-order prefix segments | Escaped and cased, as the key composes them. | Cased only. |

Values with a space, `%`, `#`, mixed case, non-ASCII text and an emoji first character are in
every test matrix (§11) under both settings.

### 4.6 Types

**`make`.** Both `Aggregate.make`s gain a list type parameter with the guard on the parameter
(CLAUDE.md, "Definition attribute names are typed from the model"). It goes **last**, after
`TVersioned`, so an explicit three- to five-argument call keeps compiling (none exists in the
repository, but they are legal). A parameter after defaulted ones needs a default; it is the
constraint itself, never `undefined`, so a completion inside `list` (where inference is blocked)
sees the model's field names:

```ts
export function make<
  TSchema extends Schema.Top,
  const TEdges extends AggregateEdgesConfig<TSchema>,
  const TPK extends ReadonlyArray<ModelFieldName<TSchema>>,
  const TTimestamps extends TimestampsConfig | undefined = undefined,
  const TVersioned extends AggregateVersioned | undefined = undefined,
  const TList extends ListCollectionConfig<ModelFields<TSchema>> | undefined =
    ListCollectionConfig<ModelFields<TSchema>> | undefined,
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

The completion test (below) decides this placement: if the default turns out to win over inference
inside `list` in the editor, `TList` moves before `TTimestamps` with no default (the
`RefsOrNone` pattern), and the changeset names the explicit-argument break.

- `ListEntriesGuard<TList, TFields>` is `ZOrderHalfGuard<TList["sk"], TFields>` (the schema
  package's, exported `@internal`) on `sk`: a misspelled dimension option or prefix part key is
  `never`, an error on that entry.
- `ListOf<TList> = undefined extends TList ? undefined : TList`: the literal config when one was
  written; `undefined` when `list` was left out (`TList` is then its default, which includes
  `undefined`), so an aggregate without a list has no `within`.
- `AggregateConfig.list` stays in the config type (untyped callers keep their runtime checks).

**`Aggregate` / `BoundAggregate`** gain `TList = undefined` as their **last** type parameter, so
a type written with the old argument count still compiles (its `list` takes 1.50.1's options plus
`maxSkips` / `onRequest`; an inferred `Aggregate<…, TList>` is assignable to it). `TList` is
carried through `Aggregate.bind` and `DynamoClient`'s typed client (`DynamoClient.ts` ~2208).

**`within`.** Compiled with the repository's TypeScript against `src` (the first sketch didn't:
`PrefixFieldNames` takes the whole sort key half and both name helpers return tuples):

```ts
type FieldOf<Model, F> = F extends keyof Model ? Model[F] : never
type WideWithin<Model> = {
  readonly [F in keyof Model]?: RangeBound<SkOperand<Model[F]>> | { readonly in: ReadonlyArray<Model[F]> } | undefined
}
export type ListWithin<Model, TList> = [TList] extends [{ readonly sk: infer SK }]
  ? SK extends { readonly zorder: infer Z extends ReadonlyArray<unknown> }
    ? { readonly [D in Z[number] as DimensionEntryField<D>]?:
          DimensionBound<D, FieldOf<Model, DimensionEntryField<D>>> | undefined } &
      { readonly [F in PrefixFieldNames<SK>[number] & keyof Model]?: CaseInsensitive<Model[F]> | undefined }
    : SK extends { readonly composite: infer C extends ReadonlyArray<string> }
      ? { readonly [F in C[number] & keyof Model]?: RangeBound<SkOperand<Model[F]>> | undefined }
      : WideWithin<Model>
  : WideWithin<Model>                         // a non-literal config (TList = the constraint)
```

`RangeBound`, `DimensionBound` and `SkOperand` are `internal/BoundQuery.ts`'s (`SkOperand`
widens a literal union to `string`, as an entity's composite `.within()` does); `DimensionEntryField`,
`PrefixFieldNames` and `CaseInsensitive` are the schema package's. Each value carries
`| undefined` so the explicit `{ f: undefined }` of §9 compiles under `exactOptionalPropertyTypes`.
Which composites the key pins isn't known to the types (the key is untyped): a `within` key the key
also gives is refused at run time.

Required tests: `test/AggregateListRanges.types.test.ts` (positive and `@ts-expect-error` cases
for every position: a `prefix` typo, a `zorder` field typo, a misspelled dimension option, an
option of the wrong kind for the field's type, a `within` key typo, a `within` key that is not a
list sort key composite, `in` on a composite list and on a non-literals dimension, a range on a
prefix composite, `zorder` options on a composite list; a literal-union composite taking any string
operand; `{ f: undefined }`; a 1.50.1 `ListOptions<Model>` value and a new default
`ListOptions<Model>` value spread into a composite, a Z-order and an untyped list's call; old-arity
`Aggregate<…>` / `BoundAggregate<…>` compiling and an inferred aggregate assignable to them; a
bound client's `list` through `Aggregate.bind` and through `DynamoClient.make`), on both makes.
`packages/language-service/test/AggregateListCompletions.test.ts`, the
`ShardMatchCompletions.test.ts` probe pattern (TypeScript's own language service over a file
beside `packages/effect-dynamodb/src`), on **both** makes: completions inside
`list.sk.prefix: ["|"]`, `list.sk.zorder: [{ field: "|" }]`, a dimension entry's option keys
(`{ field: "placedAt", | }` offers `from`, `unit`, `bits` and nothing else), and
`list(key, { within: { | } })` (exactly the list's sort key fields). The plugin itself has no
aggregate coverage and gets none.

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
  /**
   * A key may equal a tuple `T` exactly (an unlabelled key whose last value is `""`): reverse
   * probes, the reverse filter fallback and a resumed finished tuple then read strictly below `T`.
   */
  readonly keyCanEqualTuple: boolean
}
export const entityKeyShape: (schema, casing, secondary: boolean) => KeyShape   // labelled, KEY_MAX
export const listKeyShape: (schema) => KeyShape                                  // unlabelled, KEY_TOP, truncates: false, keyCanEqualTuple: true
```

- `composeRangeUnder` and `composeIntervalUnder` (`DynamoClient.ts` ~371, ~470) move to
  `internal/WithinPlan.ts` and take a `KeyShape` instead of `{ schema, casing, secondary }` and
  `compositeSegment`: `compose(v) = prefix + shape.segment(field, v)`, `aboveSubtree(v) =
  compose(v) + "#" + shape.top`, `prefixMax = prefix + shape.top`, and an eq on a non-last
  composite is `pinCondition` when `shape.truncates`, else `begins_with(compose(v) + "#")`.
  `.where()` and the entity `.within()` pass `entityKeyShape`, which reproduces today's operands
  exactly.
- **Both equality sites.** An entity's eq run reaches the key condition in two places: the range
  composer, and `keyCondition`'s own end-of-eq branch (`DynamoClient.ts` ~816, `pinCondition` on a
  secondary index, `beginsWith` on the primary). Both read `shape.truncates`; a list never takes
  `pinCondition`, whose entity sentinel would be wrong on an unlabelled key.
- **The prefix.** `P0` is the composed head and pins (`composeCollectionKey(schema, list.name,
  pinTexts)`, which for zero pins is the head alone) followed by **exactly one** `#` whenever a sort
  key composite remains after the pins, zero pins included; with every composite pinned there is
  no range to plan. Asserted literally for zero pins, a partial run of equalities followed by an
  emoji-first value, and a complete key.
- `CompositePlanSpec` gains `readonly top: string` and `readonly keyCanEqualTuple: boolean`;
  `compositePlanner` uses `UPPER = P + spec.top`. Entities and `Query.planEmpty` pass `KEY_MAX`
  and `false`, which keeps every entity step byte-identical.
- **An empty last value (`keyCanEqualTuple`).** On a labelled key no row equals a tuple `T`
  (`…#b#`), since a label follows; on a list key the root `(b, "")` is `…#b#` exactly. So for a
  list: a reverse probe from `T` reads strictly below `T` (not up to and including it), as do the
  reverse filter fallback and the reverse range resumed after a finished tuple; the
  non-advancing-probe guard falls back to that same strict range. `KeyRange` bounds are inclusive
  and a key condition holds one comparison, so "below `T`" is the inclusive upper `T` with its
  trailing `#` lowered to `"` and `KEY_TOP` appended (every key under the prefix that sorts
  below `T`; with `escapeKeys` on no value holds `"`, and with it off the only key missed is
  one whose value holds `"` then U+10FFFF, named in §17). Without it a reverse call returns `(b, "")` twice across pages (found
  with the real planner: `[3,2]` then `[2,1]`). A terminal `lt: ""` (or `lte` below the empty
  string's text, impossible) admits no value: the plan is `empty`, nothing sent. Empty strings stay
  valid list composite values (`hasKeyValue` admits them).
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
  /** The fingerprint input for the plan (§8): an entity's unchanged object, or the list's. */
  readonly fingerprint: (planned: PlannedWithin) => unknown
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
`keyCondition`, `rowCheckFor`, the fingerprint (built by a `site.fingerprint(planned)` hook: the
entity wrapper returns today's object byte for byte, `entityType` included, so no entity cursor
changes; the list returns its own canonical input, §8; `site.label` names the site in messages only),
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

Both makes run the same steps, in this order, each on the output of the one before:

1. **Physical names.** `refuseAggregateKeyInTableKey` (`EDD-9112`: a list attribute in a table key
   attribute) and the other checks on `list.pk.field` / `list.sk.field`, which need no
   normalisation.
2. **Normalise** `list.sk` with the schema package's Z-order normaliser, extracted from
   `normalizeGsiConfig` (`KeyComposer.ts` ~690) as `normalizeZOrderSk(owner, sk)`: the same
   `[EDD-9086]` / `[EDD-9087]` refusals (`composite` with `zorder` / `prefix`, `prefix` without
   `zorder`, an empty `zorder`, a field listed twice, a bad `hash`, an unknown option), naming
   `Aggregate "<name>" list "<list name>"`. It derives the half's `composite` (`[...prefix fields,
   ...dimension fields]`). A string `list.sk` is passed through unchanged.
3. **Names against the root (Z-order lists).** Every name in a Z-order half's derived composite
   must be a value the **root row stores**: a root model field no edge claims (an edge's field is
   stored on the edge's rows, never the root's), or a timestamp the aggregate stamps on the root.
   Anything else (a typo from untyped code, an edge field) is refused at load with `[EDD-9088]`
   (the code `Entity.make` gives an entry it can't resolve against a field), naming the entry,
   instead of making every root silently sparse. String lists keep 1.50.1's
   checks: tightening them could refuse at load a definition that loads today (row B23).
   A **prefix** composite that is a `Schema.optional` epoch-seconds date is refused the same way
   (`[EDD-9088]`): its key text holds milliseconds (B29) while its row holds whole seconds, so the
   prefix a write composes is one no read of the row composes again, and a bound, a row check and
   `rekey` would each see another value. Declared `Schema.optionalKey`, or as a dimension (which
   takes its level from the persisted instant, B27), it loads. A dimension's field resolves
   through `Schema.optional` to the value it holds, so `Schema.optional(Schema.NumberFromString)`
   binds as the number it decodes to, as `Schema.optionalKey` does. An entity's range over such a
   field binds the same way (I11): its key form is the stored text, which the dimension reads
   through the field (`DimensionField.held`, `BoundDimension.fromKeyForm`), and a `.within()`
   bound is put into the key form of the number it holds.
4. **The existing list composite checks** over the derived composite, as for a string list:
   `EDD-9121` (a stamped `updatedAt` / version), `EDD-9128` (both numeric kinds), and `EDD-9177`'s
   "a list key composite" (a `versioned` field among them). This is what keeps a versioned
   aggregate's edge-only update, which sends a root `SET #ver` only, from leaving a stale list
   key: the version can't be a list composite.
5. **`cardinality` with a Z-order `sk`** is refused (`[EDD-9086]`, a Z-order key where one can't
   be, as on a primary key or a clustered index): a sharded list can't be planned (O1), and a
   Z-order key nothing can bound has no use. Sharded lists stay string lists.
6. **Bind** with `bindZOrderHalf`, moved from `schema/src/Entity.ts` (~2031, private) to
   `schema/src/internal/ZOrderBinding.ts` with an `owner` label for its `[EDD-9088]` /
   `[EDD-9089]` messages. For a list, `fieldOf(field)` gives the root model field's schema and,
   for a date, its **stored** encoding (`storedDateEncodings(field)`), because a date dimension's
   level comes from the instant the row persists (§6.2). `storedDateEncodings` and `dateAttrEncoder` (today private in the
   runtime `Aggregate.ts`) move to the schema package (`internal/AggregateDates.ts`), so the pure
   make binds exactly as the operational one; the runtime imports them back.

The pure make keeps no layout on its output but runs steps 1 to 6, so a definition the
operational make refuses is refused by the pure one too. The bound half is kept on the operational
aggregate as a list index definition, built once: `{ index: list.index, pk: { field, composite },
sk: <bound ZOrderSkPart>, casing: undefined }`, so `KeyComposer.effectiveCasing` gives the
schema's casing, the list key's (open question 2). Every consumer (writes, `rekey`, the planner,
`Table`) reads this one normalised half.

### 6.2 Write path

`buildDynamoItems` (`Aggregate.ts` ~10926) keeps its rule and adds one branch:

```
root item && config.list && every list composite (pk, prefix, dimensions) has a value:
  pk attribute  = composeCollectionKey(schema, list.name, pkTexts [+ shard])     // unchanged
  sk attribute  = list.sk is Z-order
                    ? KeyComposer.composeZOrderSk(schema, listIndexDef, storedValues, AGGREGATE_KEY.listSort)
                    : composeCollectionKey(schema, list.name, skTexts)          // unchanged
```

- **What a Z-order key is composed from.** `storedValues` are today's `listKeyValues`
  (`keyRecord` over the key attributes, stamps included: the key form a string list composes from),
  except a **date** dimension, whose value is the instant the root row persists: the stored
  attribute (`item.attributes`) read as an instant through the binding's stored encoding. Since
  #241 a `Schema.optional` date can be stored in its own encoding (epoch seconds) while its key text
  keeps ISO text with milliseconds, so a level taken from the key text could place an instant the row
  doesn't hold (`.456` against a stored `.000`, a different level under a millisecond or second
  unit), the exact check could never pass it, and `rekey`, composing from what it reads, would
  rewrite it on every run. Reading a stored date as an instant takes either form a row can hold:
  the field's own encoding or the ISO text such a field held before #241 (the one pair of forms that
  differ, the rule `inStampForm` already applies), so `rekey` places a pre-#241 root where a new
  write would. Every other dimension and prefix value keeps the key form (a `NumberFromString` stored
  as text quantizes the number its key form is). String lists keep composing from key text: their
  bytes don't move.
- `composeZOrderSk` gains an optional `site` argument (the `key` its `siteCompositeText` call
  reports for `EDD-9162`); entities pass none and compose the same bytes. The value is a
  `Uint8Array`, marshalled as `B`.
- **Sparse:** a root missing any list composite has neither list attribute and is not in the list;
  the next root `Put` that has them all adds it; one that loses one drops both (a whole-row
  `Put`). Unchanged rule.
- **Which writes carry it.** Every root `Put` recomposes both list attributes from the new value:
  `create`, and an `update` whose diff sends the root (`rootSent`: any root attribute changed, or
  the root group sent whole because context changed or copies are stale). A change within one
  quantization level rewrites the root with identical list bytes. An update whose diff doesn't
  send the root sends no list attribute: an edge-only change, unversioned, sends no root write; a
  versioned one sends the root's `SET #ver, #inc` `Update` only (§3.4 of the #168 design), which
  names no list attribute and can't make one stale (the version is never a list composite, §6.1
  step 4). A no-op update sends nothing. Nothing here reads.
- **A value no level holds.** Numbers and dates outside a dimension's window are **clamped** to the
  edge levels, as on an entity (`ZOrderCurve.bindDimension`): written, and found by the exact check
  on read. Only a literal outside a literals dimension's members, or a plain string outside a
  listed-string dimension's `values`, has no level (`[EDD-9092]`). The refusal is decided where
  the write decides what it sends: `buildDynamoItems` records the root's list key as unplaceable
  instead of throwing (it runs on every new group before the diff), and `create`, or an `update`
  whose `rootSent` is true, fails with `ValidationError` `[EDD-9092]` before any upload or send.
  An update that doesn't send the root (edge-only, no-op) succeeds and leaves the stored list key
  as it is. So a declaration narrowed under rows that hold a removed member breaks only writes that
  rewrite those roots; the docs say to keep every stored member listed (or `rekey` reports them,
  §10.2).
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
with one difference: a root row's stored form of a field is not always the form one rule can
compare. Since #241 a `Schema.optional` date is stored in its own encoding while rows written
before then hold ISO text, both possibly in one partition. So, for a list:

- `filterable(field, storage)`: the dimension's storage is one DynamoDB compares in order
  (`Number`, `UtcIsoString`, `RawString`, `Epoch`) **and** every row holds the field in one
  stored form: for a date, its stored encoding equals its key encoding (`storedDateEncodings(field)`
  and `storedDateEncodings(field, true)` agree; they differ exactly for the `Schema.optional` dates
  above); a non-date field always qualifies. Then the bound is a `FilterExpression` on the root
  attribute, its operands the bound's exact endpoints in the stored form `create` writes
  (`rootStoredValue`; epoch seconds rounded as `storedEnds` rounds them, and quantized from the
  rounded ends; an epoch-seconds date that isn't filterable is quantized from the exact bound,
  since a row holding ISO text keeps its milliseconds), its path named through
  the root's naming (`compileListFilter`'s `entityNaming(undefined, rootStoredFormAt, …)`).
- Otherwise (a date that can be stored two ways, `NumericString`, `ZonedIsoString`, a literals
  selection too large for `IN`, hashed prefix values): a row check through `reader(field)`, which
  reads the stored root attribute in either form (§6.2) and compares the instant or key form.
- A row with no readable value for a checked field throws `[EDD-9168]`, as `listGapMatch` does
  (the index doesn't project it, or the row holds what the field can't read): the call is refused,
  not the row dropped, under one operation name (§7.3).

Composite-list row checks (bounds the key condition can't express, and the folded-value checks of
§4.2) read the root attribute through `listGapMatch`'s function (`readListComposite` →
`keyAttrEncoders` → `keyRecord`) and compare key text (`boundHolds`), so a bound, a gap value and
the stored key agree on every row.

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
- **Cursors at the boundary.** Before the query is built: an empty-string cursor is refused
  (`[EDD-9094]`, as a plain list refuses it today; `Query.startFrom("")` would instead mean "from
  the start" and repeat page one), and so is any cursor without a fingerprint (`f`): a planned
  call is new, so the only cursors it resumes are its own, all of which carry one (§8). Nothing is
  sent. This also keeps a key-only cursor out of the binary planner's `resumeAt`, which clips an
  address outside every range to "done" and would report a false end.
- **`onRequest`** is `Query`'s contract, stated as it is, not stronger: an event after each
  successful index request (reads and probes) whose response the terminal examines, delivered in
  the caller's fiber in the order `Query` examines responses (plan order on its concurrent jump and
  precise paths, which can differ from the order requests were sent or completed); a speculative
  read examined and then not used is reported with `discarded: true`; a failed request has no
  event (its failure fails the call, or ends a page early on a throttled later member, §9.5 of
  #171). Assembly's partition reads are not index requests and have no event; the capacity they
  use is still charged to `Aggregate.list`. The same wording replaces "after every request, in
  order" in the query guide and CLAUDE.md's `onRequest` note, which overstated the entity
  contract (row B24).

### 7.2 Building the plan

`internal/ListPlan.ts` resolves, inside `list`'s `Effect`, before anything is sent:

1. pk composites → `pkValue` (today's code); sort key values from the key and `within` (§4.2);
2. a composite list: `compositeWithinPlan` with the list's `WithinSite` (`listKeyShape`, prefix
   `P0` as §5.2 defines it: the composed head and pins plus exactly one `#`, zero pins included; the
   pins' texts); a Z-order list: `zorderWithinPlan` with the bound half and an LRU of range plans kept
   on the aggregate (as an accessor keeps `makeZOrderPlans`);
3. every throw of the cores becomes the call's failure: `[EDD-9093]` / `[EDD-9050]` / refused values
   (`Capacity.isRefusedValue`: `KeyValueError`, `ZOrderValueError`) as `ValidationError`
   (`entityType`: the aggregate's name, `operation: "list"`); anything else stays a defect.

### 7.3 Errors from the driver

Every `ValidationError` the planned path produces reaches the caller as `entityType`: the
aggregate's name and `operation: "list"` (`"list.filter"` for the empty-`IN` diagnosis of #144,
naming `Aggregate "<name>" list`, as `queryListPartition` names it), cause kept. That includes the
ones `Capacity.delegate` makes: inside `Query.execute` / `collect` it turns a thrown refused value
(`KeyValueError`, among them `[EDD-9168]` from a row check) into a `ValidationError` naming
`Query.execute` or `Query.collect` before `list`'s own operation sees it, so the list re-tags
every `ValidationError` leaving the query, and a test asserts the same aggregate name, operation
and original cause for `[EDD-9168]` on a plain call, a planned call with `limit` and a planned
drain.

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

A sharded list (`cardinality`, always a composite list: §6.1 step 5) with a defined `within` key
or an explicit `zorder` fails with `ValidationError` `[EDD-9104]` (`operation: "list"`), nothing
sent (§4.1 C3): the aggregate's `hashToShard` fan-out reads N partitions in turn with no merge
order, so a plan per shard and a resumable position are the follow-up `EDD-9104` names for entity
sharded indexes. `maxSkips` alone, `within: {}` and `within` with every key `undefined` are inert
and run the plain fan-out (R1). `EDD-9051` for a cursor is unchanged.

## 8. Cursors

| Call | Emits | Accepts |
|---|---|---|
| Plain (R1, R2) | Unchanged: `encodeKeyCursor` (legacy bytes, or `v2.` with only `k`; a Z-order list's `B` sort key always takes `v2.`, as the codec already does for `B`). | Unchanged: `decodeKeyCursor`; anything else (an empty string, a planned call's cursor) `[EDD-9094]`, `operation: "list"`. |
| Planned (R3) | `Query`'s: v2 with `f` (fingerprint), `s` (plan), `t` / `k` / `a` / `d` (position). | Only a v2 cursor carrying `f`, checked by `Query`'s rules: the fingerprint must match, the plan mode must fit, and the position is placed in the recomputed plan. An empty string, a legacy cursor or a key-only `v2.` is `[EDD-9094]` at the boundary (§7.1). Every refusal `operation: "list"`, nothing sent. |

The fingerprint is `Query`'s hash (FNV-1a-32 of canonical JSON, `reverse` included) over a **list
input of its own** (the entity inputs are unchanged byte for byte, §5.3). It names the search
exactly, not the quantized box:

- both kinds: `{ kind: "list", aggregate, list: list.name, index, pkField, skField, pk: pkValue,
  casing, escapeKeys, prefix: P0, pins }`, with `pins` the ordered `[field, key text]` of the key's
  pinned and folded values;
- composite list: `folded`, the names of the values folded from the key (§4.2), so a value given
  in the key after a gap and the same value given as `within: { f: { eq } }` are two searches (a
  folded value has the exact row check B4 gives it; a bound doesn't);
- composite list: `sk`, the ordered sort key composite names (so a declaration that swaps an
  unbounded composite for another, leaving `P0` and the bounds alike, is refused), and `bounds`,
  each `[field, op, key text]` per end (operators keep strictness);
- Z-order list: `prefix` and `dimensions` as declared (field, options, storage, bits), and
  `bounds`, each dimension's **exact** normalised endpoints (`[field, op, stored operand]`,
  strictness kept; `in` as its sorted member list) beside the box it quantizes to. `gte: 12` and
  `gte: 10` under `step: 10` share a box but not a fingerprint: resuming one from the other would
  skip rows the wider bound admits before the cursor.

It excludes `maxSkips`, `zorder` options, `pageSize`, `limit`, `filter`, `filterBy`: as on a
query, changing those between pages resumes; changing the bounds, the key, the direction, the key
text settings or the declaration is refused. A cursor still resumes only the list that returned it;
a tampered one can only move inside the recomputed plan, and its position `k` may name only the
table and list key attributes: any other name is `[EDD-9094]` with nothing sent. A position
missing one of them, or holding one of the wrong type, is still sent, and DynamoDB refuses it.

Entities' fingerprints keep the quantized box, so an entity cursor still resumes across a bound
change inside one level; that is unchanged here (row B25).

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
returned `data`. JSON drops a property whose value is `undefined`, and the plain path sends
`ExclusiveStartKey: undefined` explicitly on a first page, so the fixture uses a lossless tagged
encoding: the recorder writes `undefined` as `{ "$undefined": true }` (and a `Uint8Array` as
`{ "$bytes": "<base64>" }`), and the test encodes what the call sends the same way before comparing
(`toStrictEqual` on the encoded forms, key order ignored). An added, removed or reordered request,
any new input key, and a key that goes from explicit `undefined` to absent (or back) fail it. The
test file also proves its comparer: the untouched baseline passes, and the same recording with one
explicit `ExclusiveStartKey: undefined` deleted fails.

**How the fixture is made.** Commit 2 adds three files and changes no source:
`test/AggregateListRequests.test.ts`, `test/helpers/AggregateListRequestScenarios.ts` (the
scenarios, shared by the test and the recorder) and `test/fixtures/aggregate-list-requests-1.50.1.json`.
The fixture is written once at commit 2 by `test/fixtures/record-aggregate-list-requests.ts` (run
with `npx tsx`, writing the JSON beside it), whose source at that commit is the branch base
`3639155a`, the published 1.50.1 source; the recorder ships in the commit so the provenance is
readable, and is never run again. Like the repository's other release fixtures, the JSON is never
regenerated or "fixed"; a later change that makes the test fail is a regression. Commit 2 runs the
pin under `pnpm test` and the connected suite (gate 4), like every commit after it.

**Scenarios**, each under `escapeKeys` off and on: no key; pk only; leading sort key values, partial
and complete; `prefix: true`; a value after a gap (a number, matched in the filter; a text value,
matched on the rows: no request change); `limit`; `limit` + `filter` (callback and shorthand);
`limit` + `filterBy`; `pageSize`; `reverse`; a cursor resumed from the previous page; a sharded
list with `limit`; values with a space, `%`, `#`, mixed case and non-ASCII text. One scenario pins
the stored-form convention of §4.3: a `StringFromBase64` composite listed by its domain value (no
root) and by its stored text (the root), as a leading pin, after a gap and in a complete key.

**After the feature lands** the same test runs each scenario again with `within: {}`, with
`within: { <sort key composite>: undefined }`, with `maxSkips: 8`, and with an `onRequest` observer,
and asserts the same recorded list (the fixture has no such calls: they must equal the plain ones).
A Z-order list's R2 call is new and has no 1.50.1 form; it is pinned in §11.2 instead.

**One deliberate change, a bug fix (I10, accepted in round 2 of §19).** A list key date keyed
through its encoder (an epoch under `storedAs`, `DateEpochMs` or `DateEpochSeconds`; a
`Schema.DateTimeZoned` or `Schema.optional` of one, keyed in its own zone) given as a date: 1.50.1
composed its UTC ISO text, a key no write composed, and returned nothing. Such a call now composes
the key the write stored and sends other requests: as a partition key value or a sort key value
(pin), with `prefix: true` (its `:pk` / `:skPrefix`), and after a gap, where an epoch is compared
in the root-item filter with the number the row stores (a zoned date after a gap is matched on the
rows, so its list read is unchanged); each also reads the partition of every root it now finds.
Recorded on `3639155a` and on the fix, under both `escapeKeys` settings: every call that changes
returned nothing on 1.50.1. The fixture has no such scenario and stays untouched; every other date form (UTC ISO,
`DynamoModel.DateString`, `Schema.optional` of one, a mixed date union), each given as a date and
in its stored form, was recorded on 1.50.1's source and on the fix and sends the same requests.

---

## 10. Adoption: changing a list's shape

### 10.1 What DynamoDB allows

A table's `AttributeDefinitions` give each key attribute one type, and a GSI's key schema can't
change. So a string list's sort key attribute can never become a `B` Z-order key in place: a
Z-order list needs **a new sort key attribute and a new index** (a new partition key attribute is
optional). The old index keeps whatever roots still hold its attributes.

### 10.2 `rekey` is the path

`db.tables.<Table>.rekey()` already rewrites, on each root at its current key, the list key
attributes whose text differs from what its values compose (`indexKeysRewritten`). For list
shapes it changes in three ways, and removes nothing:

1. **`B` values.** `staleIndexFields` compares a composed `B` with the stored attribute by bytes
   (`compareBytes`), a composed `S` by text as today; a composed value of one type against a stored
   value of the other is stale. This is what backfills a new Z-order list's attributes on roots
   written before it, and rewrites a Z-order key after a `B` → `B` layout change (new bits, a new
   dimension, an `escapeKeys` flip changing a prefix segment's bytes).
2. **No removal.** A list attribute a root holds that its values no longer compose (a shape change
   on the **same** attributes that leaves the root sparse) is left as it is and counted, not
   written: a new optional report count, `listKeysLeft`, beside `indexKeysRewritten`, on every run
   and in a dry run. The first draft removed it; nothing proves the library wrote that attribute
   (a model can declare an optional field of the same name, and a collection mirror can share it),
   and a guard proves only that a value is unchanged, not whose it is. Shape changes therefore go to
   **fresh, dedicated attributes** on a new index (§10.3), where nothing needs removing. A quiet
   table sends 1.40.0's requests (`RekeyQuietRequests.test.ts`, `fixtures/rekey-requests-1.40.0.json`
   unchanged): counting reads nothing new.
3. **Guard gaps on rewrites.** A rewrite unit uses `guardOf`, which can fall back to a stamp or the
   strongest guard that fits; on 1.50.1 only move units report that gap (`report.guardGaps`), and a
   rewrite unit only increments `indexKeysRewritten`. Rewrite units now carry the gap and report it
   through `Rekey.guardGap` like a move (CLAUDE.md: any path sending less than the whole-row or
   version guard counts its gap). This fixes the existing string-list rewrite too (row B26).

An in-place rewrite composes a Z-order list's date dimensions from the root **as read** (the
attribute it holds, ISO text with its milliseconds included), not from the value re-encoded, so
the key places the instant the row persists (B27), and a second run rewrites nothing. That holds
for a stamp too, generated or renamed: the row's own attribute comes before the stamp the run
keeps (`inStampForm` writes a kept ISO `createdAt` as whole seconds under an epoch-seconds
field), while a root `rekey` moves (a real `Put`, which stores the stamp it composes from) keeps
the write's precedence, the stamp first. A list key
over a stamp (`createdAt` / `updatedAt`) the root doesn't hold (a root written before
`timestamps`) is not written: the stamp `rekey` makes up isn't stored by an in-place rewrite,
so the key would place a value no row holds and move on every run. The root stays out of the list,
as the sparse rule leaves it, until a write stores the stamp and its key together. A list key such
a root already holds (1.50.1's `rekey` wrote one over the stamp it made up) is therefore one its
values don't compose: counted in `listKeysLeft`, in a dry run and a run alike, and left (item 2).

A root whose stored values no dimension can place (a literal no longer listed) is reported as a
conflict `uncomposable` naming the root's key and the list, and the aggregate is left as it is (its
other rows included), as an entity's index key that can't compose is held back
(`heldBackIndexKeys`); the run goes on. The rekey path catches `ZOrderValueError` for this case
explicitly, so it isn't classified as `failed` with the other validation failures. A dry run
predicts all three outcomes. The `EDD-9146` backstop (pointer rows never move) doesn't apply:
these are in-place attribute writes on a root at its current key, as `indexKeysRewritten` is
today.

### 10.3 Steps (documented in `guides/upgrading.mdx` and the aggregates guide)

Adopting a Z-order list (or any list shape change) is a **maintenance-window migration**: old and
new code can't run side by side, because every root `Put` writes one shape's attributes and drops
the other's. A dual-write design is not offered (row B11).

1. **Provision.** Add a new GSI on **new** attributes for both halves (the sort key `B`; never an
   existing attribute with new meaning, which would change the still-live old index during the
   backfill). Wait until DynamoDB reports the index `ACTIVE`.
2. **Quiesce.** Stop every writer of the aggregate running the old definition, and gate readers of
   the list (old readers would miss roots the new code rewrites; new readers would miss roots not
   yet backfilled).
3. **Deploy** the new definition (the list on the new index and attributes) to writers.
4. **Backfill.** Run `rekey()` (a dry run first, if wanted) to completion: follow every resume token
   until none is returned; a run cut short is resumed from its last token or rerun (a rerun is safe:
   rows already rewritten compare equal and are passed). Inspect `conflicts` (`uncomposable` roots
   need their values or the declaration fixed, then another run), `skipped`, `guardGaps` and
   `listKeysLeft`.
5. **Verify.** A second `rekey()` dry run, followed to its last token, reports nothing to rewrite and
   no conflicts. (The index's item count in `describe()` is refreshed only periodically by DynamoDB,
   so it isn't a check.)
6. **Enable** list readers on the new definition.
7. **Retire** the old GSI once no member (another aggregate's list, an entity's index) uses it. Roots
   keep the old attributes (unindexed, harmless) until their next root `Put`; nothing else cleans
   them.

Recovering from an incomplete run is step 4 again; until it completes, a list call misses roots
not yet backfilled (nothing is promised until `rekey` finishes). A no-op `update` is not a
backfill: it writes nothing.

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
- **Entity ranges over optional numbers stored as text** (I11, `ZOrderOptionalNumbers.test.ts`,
  scenarios in `test/helpers/ZOrderOptionalNumbers.ts`, connected twin in
  `connected.zorder.test.ts`): `Schema.optional` of `NumberFromString`, `BigIntFromString` and a
  codec storing ten times its text, under both settings: sparse when absent, placed by an update,
  and every bound kind (given as the value or its stored text) answers as the `Schema.optionalKey`
  twin does, under the same plan; binding in `schema/test/EntityZOrder.test.ts`, types in
  `Entity.types.test.ts`.
- **Date list keys** (I10, `AggregateListWithin.test.ts`, scenarios in
  `test/helpers/AggregateListDateKeys.ts`): `DateEpochMs` and `DateEpochSeconds` (at the field,
  under `Schema.optionalKey`, on a `Schema.optional` date, and inside `Schema.optional`, which keys
  ISO text, B29) and `DateTimeZoned`, in a sort
  key after another composite, a leading sort key and the partition key, under both settings: a
  plain pin, a value after a gap, `prefix`, a complete key and a planned call each find the root,
  given the date or its stored form, and find nothing for another date.
- **Planner shape** (`WithinPlan.test.ts`): `listKeyShape` operands for every bound kind on first,
  middle and last composites; `KEY_TOP` above an emoji-first value, a `KEY_MAX` bound below it (the
  regression a labelled sentinel would cause); `entityKeyShape` operands equal to today's
  `composeRangeUnder` outputs and `keyCondition`'s end-of-eq operands (a table of cases copied from
  the current tests); with `listKeyShape`, a reverse probe, reverse filter fallback and resumed
  reverse range after a finished tuple end strictly below it, and with `entityKeyShape` they are
  byte-identical to today's steps.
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
  skip-scan returns every row. **Folded values** (§4.2), `escapeKeys` off: `[channel, city,
  placedAt]`, key `{ city: "new" }`, `within: { placedAt: { gte: "2026" } }`, a root with city
  `new#west` and a 2025 date: the same data at `maxSkips` 0, 1 and 32 returns exactly what the
  gap match returns without `within` (the root excluded). **Empty values**: roots `(a, p)`,
  `(b, "")`, `(b, p)`, `name <= "z"`, forward and reverse, `limit` 1 and 2, budgets 0, 1 and
  32, a page ending exactly on `(b, "")`: every root once; `lt: ""` on the last composite is the
  `empty` plan, nothing sent. **Operand conversion** (§4.3): a same-type codec,
  `Schema.StringFromBase64` and `Schema.NumberFromString` list composites, under both settings:
  a pin, a bound and a folded value of one value compose the same text, on a plain and a planned
  call, and match the write's bytes for every field but one whose encoding takes its own output,
  which matches given its stored form (the §4.3 convention, as on 1.50.1). **Prefix
  operands** asserted literally: zero pins, a run of equalities followed by an emoji-first value, a
  complete key.
- **Z-order list** (`AggregateListZOrder.test.ts`): an R2 call (no sort key value, no bound) sends one
  `#pk = :pk` read per page with no sort key condition and no `Limit` beyond `list`'s own rule, its
  cursor `v2.` with `k`, and resumes; write bytes of `create` and `update`, asserting each
  action, its bytes and stamps (a dimension change rewrites the root with new bytes; a change within
  one level rewrites it with the same bytes; a prefix-only change; an edge-only change sends no root
  write unversioned and only the root's `SET #ver, #inc` versioned; a forced root rewrite for stale
  context copies recomposes the key; a no-op sends nothing; sparse loss and restoration); numbers and
  dates outside the window clamped, written and found by the exact check; `[EDD-9092]` for an
  unlisted literal and an unlisted listed-string value on `create` and on an `update` that sends
  the root (an unrelated root field changed), nothing written, while an edge-only and a no-op update
  of that root succeed; a `Schema.optional(DynamoModel.DateEpochSeconds)` dimension with a
  sub-second value: the key's level comes from the stored seconds, an `eq` / `gte` bound at the
  readable instant finds the root, rows written before and after #241 (ISO and numeric) in one
  partition each judged right, and a second `rekey` is quiet; a `NumberFromString` dimension
  quantizes its number; the three queries as Z-order (`naive`, `jump`, `precise`, `auto`), a missing prefix
  skip-scanned, `in` on literals; exact bounds as `FilterExpression` where filterable and row checks
  where not (a `Schema.optional` date whose stored and key encodings differ: rows of both forms
  in one partition, each judged right); `EDD-9168` on a row missing a checked attribute; prefix
  casing case-insensitive under `lowercase` and exact under `preserve`; degenerate shapes as list
  scenarios: 7a (a 1-bit literals dimension), 7a′ (2-member literals + 13-bit int), 7b (`pk:
  { composite: [] }`), 8a (a prefix composite that is also the aggregate's partition key composite),
  8c (hierarchical `prefix: [region, channel]` with only `region` bounded).
- **Cursors** (`AggregateListCursor.test.ts`, extended): planned cursors resume across pages for
  each plan, `limit` and drain, both directions; an empty string, a legacy and a key-only `v2.`
  cursor on a planned call `EDD-9094` (including a key-only cursor whose address lies outside every
  range, which must not end the call as done); a planned cursor on a plain call `EDD-9094`; bounds
  changed (a same-day date change, `gte` ↔ `gt`, `gte: 12` ↔ `gte: 10` within one quantization
  step), key, direction, `escapeKeys`, or declaration changed (an unbounded composite swapped for
  another) → `EDD-9094`; `maxSkips` / `zorder` / `pageSize` changed → resumes; every refusal
  `operation: "list"`, zero requests sent. Entities: a cursor recorded from an entity planned query
  before the refactor (commit 3) still resumes after it.
- **`onRequest` / `explainList`** (`AggregateListExplain.test.ts`): events in `Query`'s delivery
  order (§7.1) with probes `kind: "probe"`; a delayed first response on a concurrent precise drain
  (events still in plan order), a range read over several pages, a throttled speculative member
  (no event for it, `discarded` for the unused reads), no event for assembly reads; on plain and
  sharded calls with requests equal to the pin; `explainList` sends nothing, matches the plan the call then runs, fails with each
  refusal.
- **Sharded** (`AggregateListSharded.test.ts` or the existing list tests): the §4.1 precedence on
  `list` and `explainList` alike: a defined `within` key or an explicit `zorder` → `EDD-9104`,
  nothing sent; `maxSkips`, `within: {}`, `within: { f: undefined }` → the plain fan-out with the
  pin's requests; a cursor → `EDD-9051`; `cardinality` with a Z-order `sk` refused at both makes.
- **`rekey`** (`RekeyAggregateList.test.ts`): S → B on a **distinct** GSI: a table written with
  a string list, the definition moved to a Z-order list on new attributes: `rekey` writes every
  root's new keys (`indexKeysRewritten`), a dry run predicts the same, a rerun moves nothing. B → B
  on the same attributes (a layout change) rewrites by bytes. A shape change on the same attributes
  that leaves roots sparse writes nothing and counts `listKeysLeft`, dry and real, with a declared
  optional root field of the list attribute's name, a collection mirror sharing it, edge rows, and a
  legitimate sparse pair beside it all left untouched. An unlisted stored literal is `uncomposable`
  and the aggregate is left (not `failed`). A wide root rewritten under a stamp guard reports its
  gap in `guardGaps`, as does a string list's rewrite; a concurrent root change between the read
  and the rewrite cancels it; a dry run replays the same; reversed visit order gives the same
  report. An `escapeKeys` flip rewrites prefix bytes;
  `RekeyQuietRequests.test.ts` and `RekeyVisitOrder.test.ts` unchanged and green; the `B` rewrite
  joins `NoTableKeyWrites.test.ts` (it never names a table key attribute).
- **Table**: `EDD-9091` for a list `B` attribute shared with an `S` half; `create()` declares `B`.
- **Definition** (both makes): a typo, an edge-owned field and a version field in `prefix` and in a
  `zorder` entry, each refused at load (`EDD-9086` / `EDD-9177`); a stamped `createdAt` dimension
  accepted; existing string list declarations load unchanged.
- **Capacity**: `ConsumedCapacity.coverage.test.ts` gains a planned list case (probes and reads
  charged to `Aggregate.list`, no implicit `DynamoClient.Query` root). `explainList` sends
  nothing, so it is no new entry point.
- **Ownership**: an `AggregateOwnsRows.test.ts` scenario with a Z-order list member, verdicts
  unchanged.
- **Types and completions**: §4.6.
- **Guards**: `unrun-effects-guard`, `capacity-guard` (no raw client in the new modules),
  `KeyFormInvariant.test.ts` (add `internal/ListPlan.ts` and `internal/WithinPlan.ts` to
  `SOURCES` if they compose keys from a record).

- **Range counts** (P2c): the issue's declaration (`prefix: ["region"]`, `channel`, `status`, a
  16-bit daily dimension from 2020) over the example's orders (§14: three regions, March 2026)
  pins, through `explainList` and `onRequest`, the plan and the number of ranges for each of the
  three searches, and each call's probes, index reads and assembly reads counted separately
  (`AggregateListZOrder.test.ts`, "the guide's range counts", both key settings): one range; 8
  ranges; a skip-scan of 4 probes and 24 ranges. The recording table refuses tied page cuts, so the
  test seeds the first 24 orders (no ties); the counts depend on the regions present and the plan,
  not on how many roots share a range. The guide quotes the same numbers.

### 11.3 Connected (DynamoDB Local; gate 4)

`connected.aggregate-list-ranges.test.ts` runs the scenario helpers above against DynamoDB Local
under both `escapeKeys` settings, with `B` keys, `BETWEEN` on `B`, probes, reverse, cursors, the
`rekey` adoption, and the pin's plain calls returning the same items as on the recording table.
**Ties at one address**: several roots in one region, channel and status on one day share the whole
binary list key; `limit: 1` paging in both directions, a filtered over-read that ends without a
`LastEvaluatedKey`, and a strategy change between pages each return every root id exactly once,
and each cursor's key holds the full table and index key. No particular order among the tied roots
is asserted. These run on DynamoDB Local only: the recording table refuses a start or a page cut
among rows of one index key by design (`startAmongTies`, `limitAmongTies`), so the unit scenarios
use data without ties.
The date list key scenarios (I10) run there too, each on its own table.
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
| P2a | The binary key composed on every root write (`create`, `update`, diff updates) | **in** | §6.2: every root `Put` (`create`, an `update` whose diff sends the root) recomposes it from the root's values (a date dimension from its persisted instant); an update that doesn't send the root sends no list attribute and leaves a key that still matches (a versioned one sends only `SET #ver`, and the version is never a list composite). |
| P2b | `within` over the dimensions | **in** | §4.2, §6.5, §7. |
| P2c | The issue's example serving all three queries as a few ranges each | **in** | Made measurable: the example's cardinalities and dates are fixed and its range count per region, probes, index reads and assembly reads are pinned by test and quoted in the guide (§11.2 "Range counts"). `auto` may pick `jump` when the exact plan exceeds `maxRanges`. |
| P3a | Parity: `explain()` on `list` | **changed** | A sibling `explainList(key, options)`: `list` returns an `Effect`, and changing its return type isn't compatible. It fails with the refusals `list` would fail with (§3.2). |
| P3b | Parity: `onRequest` on `list` | **in** | An option, on plain calls too, requests unchanged (§7.4). |
| P3c | Parity: cursor v2 for a list that jumps between ranges | **in** | `Query`'s cursors for planned calls, with a list fingerprint naming the exact search (bounds with strictness, ordered fields, key attributes, casing, `escapeKeys`, layout); planned calls take only their own fingerprinted cursors; plain calls keep their bytes (§8). |
| P3d | Parity: `rekey` or a documented backfill when a list index changes shape | **in** | `rekey` backfills (`B` comparison by bytes), reports what it can't compose and removes nothing; the adoption is a documented maintenance-window migration onto fresh attributes and a new index (§10). |
| Q1 | Open question: more than one list index per aggregate *(coordinator)* | **out** | Independent of P1 and P2. A follow-up issue to file. |
| Q2 | Open question: Z-order prefix segments follow the list key's casing *(coordinator)* | **in** | The list index definition carries no casing, so `effectiveCasing` is the schema's (§6.1). |
| O1 | Out of scope: sharded lists | **out** | Planning across a sharded list's partitions is not built. A defined `within` or explicit `zorder` on `list.cardinality` is refused with `EDD-9104` (same meaning as for entity sharded indexes), nothing sent; the plain fan-out stays (§4.1 C3, §7.6). |
| B1 | A call that plans nothing (no `within`, `within: {}`, a non-Z-order list) sends 1.50.1's requests | **in** *(coordinator)* | §9, pinned before any change. `onRequest` on it changes no request. One exception, a bug fix: a list key date keyed through its encoder (an epoch `storedAs`, a `DateTime.Zoned`), where 1.50.1 composed a key no write composed and found nothing (I10). |
| B2 | Planned calls size requests as planned queries do (adaptive), not with `listRequestLimit` | **in** | One loop (§7.1); planned calls are new, so no sizing to keep. |
| B3 | `maxPages` on `list` | **out** | Not in the issue; `limit` is `list`'s contract and `maxSkips` bounds probes. A follow-up if wanted (it would need a cursor rule when it stops a call; `Query` has one). |
| B4 | Key sort key values beside `within`: leading pins as today; after a gap, folded into `{ eq }` (with `escapeKeys` off, plus today's exact key-text check on every folded value); on a Z-order list, exact values; given in both, `EDD-9093` | **in** | §4.2. Folding uses the gap match's test in the plan; the residual check keeps the result identical to the gap match at every probe budget. Without `within` a gap is matched as today (B1). |
| B5 | `prefix: true` with `within`, or on a Z-order list: refused with `EDD-9093` | **in** | §4.2: a text `begins_with` the planner has no bound for, as `.where()` and `.within()` exclude each other. |
| B6 | Skip-scan over a text tuple composite with `escapeKeys` off takes the filter plan, unlike an entity's | **changed** | §5.2: unlabelled keys lose the label check that sends a misparse to the filter fallback, so a value holding `#` would hide rows silently. A plan choice, not a fallback read. Alternative: accept the entities' documented limitation. |
| B7 | Unlabelled keys bounded with `KEY_TOP`, not `KEY_MAX` | **in** | §5.1: an emoji-first value outsorts U+FFFF. |
| B8 | Composite bounds compare in key-text order (zoned dates not chronological, numbers numeric only with `escapeKeys` on) | **in** | Parity with an entity's composite `.within()` (§4.3). |
| B9 | Z-order exact bounds: a `FilterExpression` only where DynamoDB's order on the stored form agrees and every row holds the field one way; else a row check reading either stored form, `EDD-9168` when unreadable | **in** | §6.5: a `Schema.optional` date can be stored two ways in one partition (before and after #241). |
| B10 | `cardinality` with a Z-order `sk` | **changed** | Refused at both makes (`EDD-9086`, §6.1 step 5). The first draft allowed it (writes, whole-partition reads); that widened the issue's out-of-scope note for a key nothing could bound. |
| B11 | Adoption needs a new index on fresh attributes, run as a maintenance-window migration; old attributes linger until a root's next `Put` | **in** | §10. DynamoDB fixes an attribute's type; old and new definitions can't run side by side (each root `Put` writes one shape); an attribute reused with new meaning would change the live old index. A dual-write design is not offered. |
| B12 | Values a dimension can't place: numbers and dates clamp to edge levels (as on entities); an unlisted literal or listed string fails `create` and any `update` that sends the root (`EDD-9092`), decided after the diff; `rekey` reports `uncomposable` and leaves the aggregate | **in** | §6.2, §10.2. A refusal before the diff would have failed edge-only and no-op updates of a root whose member was dropped from the declaration. |
| B13 | No new EDD codes | **in** | Every refusal has an existing code of the same meaning (§13), the review's changes included. |
| B14 | `ownsRows`, `fence`, `versioned`, `EDD-9130`, `EDD-9159`, `EDD-9160` keep their behaviour | **in** | §6.3. |
| B15 | `TList` on both makes goes last with its constraint as default (never `undefined`), so explicit type arguments keep compiling; `Aggregate` / `BoundAggregate` gain `TList = undefined` last; `ListOptions<Model>` without `TList` is 1.50.1's shape plus `maxSkips` / `onRequest`; the key stays untyped | **in** | §4.6, compiled for `ListWithin` / `ListOptions`. The `make` placement is decided by the completion test: if its default wins over inference in the editor, `TList` moves before `TTimestamps` with no default and the changeset names the explicit-argument break. Typing the key record is a separate change. |
| B16 | `explainList`'s error channel is `ValidationError` | **in** | §3.2: there is no builder to refuse into. |
| B17 | `createdAt` / `updatedAt` as a list sort key composite or dimension keep today's rules | **in** | A string list composes from the stamp the same `Put` stores, as today; a Z-order date dimension from the stamp's persisted instant (B27). `EDD-9121` / `EDD-9177` run over a Z-order half's derived composite (§6.1 step 4). |
| B18 | The planner cores move to `internal/WithinPlan.ts` with a `KeyShape`; entity behaviour byte-identical | **in** | §5.3, §5.4: one planner, no drift. |
| B19 | A Z-order list with no sort key value and no bound is a plain whole-partition read (R2); `zorder` / `maxSkips` validated and inert there | **in** | §4.1: nothing to plan. Sharded lists are never Z-order (B10). |
| B20 | `rekey` and list key attributes a root no longer composes | **changed** | Left and counted (`listKeysLeft`), never removed (§10.2). The first draft removed them; nothing proves the library wrote the attribute (a declared optional field or a collection mirror can share the name), and the rewrite's guard can be a weaker stamp guard. Shape changes go to fresh attributes instead (B11). |
| B21 | Skip-scan classification of a composite by `compositeValues`, moved out of `ProjectionEngine` | **in** | §5.2, §4.2: one classifier for key spaces, list plans and the folded-value check. |
| B22 | **Pre-existing limitation:** for a list composite whose encoding takes its own output (`StringFromBase64`, a prefixing or scaling codec), a list key value must be given in its stored form; the domain value composes a key no write composed and finds nothing (pins, gap values and complete keys alike) | **out (owner follow-up)** | Checked on 1.50.1 (§4.3). Bounds follow the same convention so a call means one thing. Changing it changes which values a 1.50.1 call matches, against B1; named in §17 and flagged for the owner. |
| B23 | The root-stored-name check (`EDD-9088`, as `Entity.make` resolves an entry) applies to Z-order lists only | **in** | §6.1 step 3: new declarations can be strict; tightening string lists could refuse at load a definition that loads on 1.50.1. |
| B24 | `onRequest` contract stated as `Query` delivers it (index requests only, examined responses, plan order on concurrent paths, no event on failure); the entity wording in the query guide and CLAUDE.md corrected to match | **in** | §7.1: "after every request, in order" overstated what concurrent paths and assembly reads give. Docs-only for entities. |
| B25 | Entity cursor fingerprints unchanged (they keep the quantized box) | **in** | §8: changing them would refuse every outstanding entity cursor; the list gets the exact fingerprint because it is new. |
| B26 | **Pre-existing defect:** `rekey`'s aggregate rewrite units don't report their guard gap (`report.guardGaps`), only moves do | **in (fix)** | §10.2: CLAUDE.md requires every path sending less than the whole-row or version guard to count its gap; fixed for string lists too, since the new `B` backfill uses the same path. |
| B27 | A Z-order list's **date** dimension takes its level from the instant the root row persists (either stored form a row can hold); every other dimension and prefix value takes the key form string lists use | **in** | §6.2: a `Schema.optional` epoch-seconds date's key text holds milliseconds the row doesn't; from the persisted instant the write, every read and `rekey` agree. A `NumberFromString` dimension keeps its numeric key form (its stored text would not quantize). New keys, so no stored bytes move. |
| B28 | An unlabelled key can equal a tuple (an empty last value): list plans read strictly below a finished tuple in reverse; `lt: ""` is the empty plan | **in** | §5.2 (`keyCanEqualTuple`): otherwise a reverse call returns the empty-valued root twice. Entities pass `false` and keep their steps. |
| B29 | **Pre-existing defect:** a string list key over a `Schema.optional` epoch-seconds date holds sub-second key text the row doesn't store, so `rekey` rewrites it after every write that stores a sub-second instant | **out (separate fix)** | Reported by the design review (not reproduced here; the fix PR starts with a test). Not caused or touched by #305 (string list key text is unchanged here); fixed on its own PR so this one keeps string list bytes. Z-order lists avoid it by construction (B27). Flagged for the owner. |
| B30 | Release mechanics: the changeset is added unconsumed | **in** *(coordinator)* | CI refuses an unconsumed release changeset on a PR into `main`; whether this PR targets a `release/**` branch or gains a `pnpm changeset version` commit before merging is the release step's decision (§14). |

---

## 13. Error codes

None allocated. Each refusal reuses a code whose registry meaning already covers it; the registry
rows' "where" column is updated in the implementation commits (DESIGN.md § Diagnostic Code
Registry):

| Code | New site | Meaning, unchanged |
|---|---|---|
| `EDD-9086`, `EDD-9087` | `Aggregate.make` (both), `list.sk` (`normalizeZOrderSk`), and `cardinality` beside a Z-order `sk` | Malformed Z-order sort key (here: one where it can't be); invalid entry or prefix options |
| `EDD-9088`, `EDD-9089` | `Aggregate.make` (both), `internal/ZOrderBinding.ts`; a Z-order entry naming a value the root doesn't store; a prefix date its row stores as whole epoch seconds behind millisecond key text (§6.1) | An entry doesn't fit its field; bit budget |
| `EDD-9091` | `Table.ts`, a list's `B` sort key attribute | One attribute declared with two types |
| `EDD-9092` | `Aggregate.ts` writes (`create`, an `update` that sends the root) and `list` bounds: an unlisted literal or listed-string value (numbers and dates clamp); an infinite number bound, on a list and on an entity's `.within()` | A value a dimension can't place |
| `EDD-9093` | `Aggregate.list` / `explainList` (`operation: "list"`) | Misuse reachable from untyped code (the `within` cases of §4.2, `prefix: true` with a plan) |
| `EDD-9094` | `Aggregate.list` planned calls, a position naming an attribute that isn't a key included | A cursor that doesn't belong to the call |
| `EDD-9095` | `Aggregate.list` / `explainList` | Invalid library option (`maxSkips`, `zorder`, `zorder` on a non-Z-order list) |
| `EDD-9104` | `Aggregate.list` / `explainList` on a `cardinality` list (a defined `within`, an explicit `zorder`) | A plan on a sharded index |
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
  (no `pnpm changeset version`), as instructed for this work. CI's consumption gate fails a PR into
  `main` that carries it, so the PR either targets a `release/**` integration branch or gains the
  `pnpm changeset version` commit (five manifests, changelogs) before it merges: the release step's
  call, made when the PR is opened (row B30).
- **Example data** is fixed for the range-count test (§11.2): three regions, `channel` two members,
  `status` four members, orders across March 2026, several roots sharing one region, channel,
  status and day (the connected tie case).
- **Query guide / CLAUDE.md**: the `onRequest` wording of row B24.

---

## 15. Files to change

**`packages/schema`:** `Aggregate.ts` (list config types, `TList`, `listIndex.sk.type`,
normalise / bind), `KeyComposer.ts` (`normalizeZOrderSk` extracted, `composeZOrderSk` `site`),
`Entity.ts` (`bindZOrderHalf` moved out; `ZOrderHalfGuard` exported `@internal`),
`internal/ZOrderBinding.ts` (new), `internal/AggregateDates.ts` (new: `storedDateEncodings`,
`dateAttrEncoder` moved from the runtime `Aggregate.ts`), `internal/AggregateSchemas.ts` (list
composite checks over the derived composite, the Z-order root-name check).

**`packages/effect-dynamodb`:** `Aggregate.ts` (`ListOptions`, `ListWithin`, `ListZOrderOptions`,
`explainList`, `TList` on `Aggregate` / `BoundAggregate` / `make`, the list's bound Z-order
half, `buildDynamoItems`, `list` routing, `queryListPartition` observers, `staleIndexFields` and
`listKeysLeft`, rewrite-unit guard gaps and `uncomposable`; `listKeyInput` for pins), `internal/WithinPlan.ts` (new: `KeyShape`, range composers,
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
5. Write path: `buildDynamoItems` Z-order branch (refusal after the diff); `rekey` `B` comparison,
   `listKeysLeft`, rewrite-unit guard gaps, `uncomposable`.
6. Read path: `ListPlan`, `within` / `zorder` / `maxSkips` / `onRequest`, `explainList`, cursors,
   sharded refusal.
7. Types (`TList`, `ListWithin`) and the completion test.
8. Docs, example, CLAUDE.md, DESIGN.md registry and cursor text, changeset.

The rewrite-gap fix (B26) goes with commit 5.

Each commit passes `pnpm lint`, `pnpm check` and `pnpm test`; commits 2 to 8 also pass the
connected suite (`DYNAMODB_ENDPOINT` and `S3_ENDPOINT` set, `--maxWorkers=4` straight after the
script name). Commit 8 also passes the doctest sync (`pnpm --filter @effect-dynamodb/doctest test`)
and runs the new example against DynamoDB Local.

---

## 17. Named limits

- With `escapeKeys` off, composite range bounds inherit the entities' accepted limitations (key
  order isn't value order below `#`, so `gt: "new"` and `"new york"` can be judged differently by a
  key condition and a row check, and the result can depend on the plan; numbers sort as text), pins
  and `{ eq }` bounds inherit the pins' (`#` can imitate a segment), and text tuple composites are
  read by the filter plan (B6). Folded gap values are exact (B4).
- A value after a gap on a `Schema.optional` date with `storedAs(DateEpochSeconds)` over the
  optional, given as its stored epoch seconds, is matched against the row as the attribute encoder
  reads it (as milliseconds) and finds nothing, as on 1.50.1; given as a date it is found (I10).
  Matching it as the key's epoch instead changed the requests of calls that already found the root.
- A list key value for a composite whose encoding takes its own output (`StringFromBase64`, a
  prefixing or scaling codec) is given in its stored form, in the key and in `within` alike, as on
  1.50.1 (§4.3, B22).
- With `escapeKeys` off, a reverse skip-scan over a list misses a root whose value holds `"`
  followed by U+10FFFF (§5.2).
- Results of a Z-order list come in address order, not by any dimension; ties at one address come
  in DynamoDB's order.
- The list index is eventually consistent, and the assembled aggregate can be newer than the root
  row the plan matched (§4.4).
- A probe costs a root row's read; `maxSkips` bounds how many a call sends.
- One list per aggregate (Q1).
- A sharded list can't be planned and can't be Z-order (O1, B10).
- Adopting a new list shape is a maintenance-window migration (B11).
- `maxSkips`, `zorder.maxRanges` and `zorder.concurrency` have no ceiling, as on an entity's
  `.within()` and `.zorder()`: they are the caller's settings, like `limit` and `pageSize`, and
  a ceiling here would make one search behave differently on a list and on an entity. An
  application that takes them from a request bounds them itself (the guide says so).
- A `Schema.optional` epoch-seconds date in a **composite** list key whose value has
  milliseconds: the key text holds them and the row doesn't (B29), so an exact bound on it can
  answer differently by the key condition and by the filter fallback (`maxSkips` changing which
  runs). Rare (a seconds encoding chosen for values with milliseconds); it goes with the B29 fix.
  On a Z-order list such a prefix is refused at load (§6.1); as a dimension it is exact (§6.5).

---

## 18. Review notes

The design was revised after an adversarial review. Every finding was checked against the code;
the substance of each was accepted unless listed below (the sections above and rows B9–B12, B17,
B19–B30 carry the changes). The parts declined, one line each:

- Finding 1 (operand conversion): bounds keep the plain list's conversion instead of the write's two
  steps; checked on 1.50.1, plain pins and gap values already take the stored form for a field whose
  encoding takes its own output, so the write's conversion would make a bound and a pin disagree
  (B22, an owner follow-up).
- Finding 2 (stored instants): only date dimensions take the persisted instant; other fields keep
  the key form, since a stored text form (`NumberFromString`) would not quantize (B27).
- Finding 4 (unsafe range bounds with `escapeKeys` off): no wider plan for direct range bounds; it
  is the entities' documented limitation, named in §17, while folded values get the exact check.
- Finding 5 (fingerprints): entity fingerprints are left as they are (B25); only the new list
  fingerprint names exact bounds.
- Finding 6 (key-only binary cursors): instead of validating key-only positions, a planned list
  call accepts no fingerprint-less cursor at all, which removes the path.
- Finding 7 (sparse removal): no old-shape metadata or opt-in removal; removal is dropped (B20).
- Finding 12 (cutover): no dual-write design; the documented maintenance window is the path (B11).
- Finding 15 (observer ordering): no new coordination in the caller's fiber; the contract is
  restated as `Query` delivers it (B24).
- Finding 17 (ties): no tie-aware unit driver; the connected suite covers ties, and unit data avoids
  them, since the recording table refuses tied page cuts by design.
- Finding 18 (release branch): the target branch and the version bump are left to the release step,
  as the coordinator instructed (B30).

---

## 19. Implementation review notes

Two adversarial reviews of the implementation (correctness and security) came back after the
build. Every finding was checked against the code and reproduced on the recording table before
anything changed; each fix has a regression test that fails without it.

| Finding | Severity | Disposition |
|---|---|---|
| I1: a date stored as an epoch (`storedAs`) in a list key, bounded or folded, composed ISO key text and found nothing (composite and Z-order prefix) | blocking | **Fixed.** A planned call puts a date key value through the field's key encoder, as the write and the row check do. The plain call's miss, 1.50.1's, is fixed too (I10). |
| I2: `rekey` backfilled a date dimension from the value re-encoded (whole seconds) where the row holds ISO text with milliseconds, and bounds were rounded to seconds | blocking | **Fixed.** An in-place rewrite composes date dimensions from the row as read (§10.2), and an unfilterable epoch-seconds dimension is quantized from the exact bound (§6.5). |
| I3: `maxSkips` changed results for a `Schema.optional` epoch-seconds date with milliseconds | blocking | **Z-order prefix: fixed** by refusing that prefix at load (`EDD-9088`, §6.1, B23). **Composite list: named limit** (§17): it is B29's key-text drift, which the B29 fix resolves. |
| I4: a cursor of a value folded from the key resumed the same value given as an `{ eq }` bound | blocking | **Fixed.** The fingerprint names the folded values (§8). |
| I5: `rekey` wrote a list key over a stamp the root doesn't hold, a new one each run | blocking | **Fixed.** Such a key isn't written; the root stays sparse until a write stores the stamp (§10.2). The string-list case predates the branch and is fixed with it. |
| I6: a Z-order prefix was composed under the undecorated schema, so an object value wasn't refused (`EDD-9162`) | major | **Fixed.** The binary composer gets the write's own schema. |
| I7: a Z-order dimension over `Schema.optional` of a transformed number was refused at load | major | **Fixed** for lists (§6.1), and for entities (I11). |
| I8: `explainList` reported `adaptive` sizing for a jump plan with `zorder.pageSize` | minor | **Fixed** in the shared explain: such a plan reports `fixed`. Entity requests unchanged. |
| I9: the issue's three searches had no pinned range counts | minor | **Fixed.** A test pins them (§11.2) and the guide quotes them. |
| S1: a `__proto__` key in `within` (from JSON) dropped out and the call read unplanned | blocking | **Fixed.** `within` is normalised into a null-prototype map with own names, so it is refused (`EDD-9093`; `EDD-9104` on a sharded list) with nothing sent. |
| S2: `maxSkips`, `maxRanges` and `concurrency` have no ceiling | blocking | **Named limit** (§17): entity parity, caller-controlled like `limit`; a ceiling would change entity behaviour. The guide tells applications to bound them. |
| S3: a cursor's position could carry any attribute into `ExclusiveStartKey` | major | **Fixed.** A position naming anything but the table and list key attributes is `EDD-9094` with nothing sent (§8). |
| S4: a non-finite number bound died in expression compilation | major | **Fixed.** It is a `ValidationError` (`EDD-9092`), nothing sent, on lists and entities alike. |
| S5: a row check's error held the stored value | major | **Fixed.** The errors carry the field and reason only. |
| I10: a plain list call (a pin, a value after a gap, `prefix`) over a date keyed through its encoder (an epoch `storedAs`, a `DateTime.Zoned`), and any call over such a date in the list partition key, composed the date's UTC ISO text and found nothing (1.50.1's; left as a named limit by the first round) | major | **Fixed.** Every list call puts a list key date through the field's key encoder (§4.3). Requests change for that case only (§9, B1, which lists the calls; round 2 below): each found nothing and now finds the root; no call that found it sends another request. A value after a gap is still matched as 1.50.1 matched it, so a stored epoch-seconds value on a `Schema.optional` date with `storedAs` there (read as milliseconds) still misses: a named limit (§17). |
| I11: an entity's Z-order range over `Schema.optional(Schema.NumberFromString)` or `BigIntFromString` was refused at `Entity.make` (`EDD-9088`), the list twin of I7 (1.50.1's; left as a named limit by the first round) | major | **Fixed.** A range over such a field binds to the number it holds (§6.1): the stored text its key form holds is read through the field (a codec of its own included, never parsed), for levels and row checks, and a bound takes the key form of the number. A byte width or literals entry over it binds as on 1.50.1, and no other entity request moves (`EntityZOrderPin` / `EntityWithinPin` unchanged). |

### Round 2

A second review of the fixes (correctness) reported seven findings. Each was reproduced with a
failing test before anything changed, under `escapeKeys` off and on.

| Finding | Severity | Disposition |
|---|---|---|
| 1: `rekey`'s in-place rewrite of a date dimension over a stamp took the stamp the run keeps before the root as read. `inStampForm` writes a kept ISO `createdAt` as whole seconds under an epoch-seconds field, so a root written before #241 with milliseconds was placed at whole seconds and an `eq` on its instant missed it (I2's remainder) | blocking | **Fixed.** An in-place rewrite takes every date dimension from the root as read first, a declared, renamed or generated stamp included, then the stamp; a root `Put` (a write, or a `rekey` move) keeps the stamp first (§10.2). The declared and declared-renamed stamps reproduced the miss; an undeclared (generated) stamp's case passed before the fix and is pinned, not reproduced. |
| 2: with `escapeKeys` off, a folded value whose own key text can't hold `#` (a literal) had no row check, so an earlier composite holding `#` imitated its segment: `list({ status: "paid" }, { within: { channel: { eq: "web" } } })` returned a root stored `channel: "web#paid", status: "open"`, and `explainList` named no row check | blocking | **Fixed.** With `escapeKeys` off every folded value keeps the exact row check (§4.2, B4), and `explainList` names it in `rowChecks`. Nothing changes with `escapeKeys` on. |
| 3: a Z-order date dimension over `Schema.DateTimeUtcFromMillis` or `Schema.DateFromMillis` failed `create` with `EDD-9050`, and `rekey` counted a root written before the list as `unrecognizedKey` (a native `Schema.Date` too): the dimension went through the composite key form, whose transformation can't take the ISO text the aggregate stores | blocking | **Fixed.** A Z-order date dimension is never put into the composite key form: its level is the instant the root row persists (§6.2), so `create`, `rekey`'s partition recognition and its backfill place it. Create and migration tests for both millisecond transforms and `Schema.Date`. A date given in the key still pins its instant, and an update changing it moves the key. A composite (not Z-order) list sort key over a millisecond transform still fails `create` with an `EDD-9050` defect, as on 1.50.1 (run on `3639155a`): not this finding, reported for a follow-up. |
| 4: a plain call over a `Schema.DateTimeZoned` list composite sends other requests (I10), beyond the epoch `storedAs` exception, while the upgrading guide promised unchanged requests without `within` | blocking | **Accepted** as a correctness fix: every call that changes returned nothing on 1.50.1 and now finds the root. Recorded on `3639155a` and on the fix under both settings: a date a write keys through its encoder (an epoch `storedAs`, a `Schema.DateTimeZoned`) as a partition key value, a sort key value, with `prefix`, or after a gap (an epoch compared in the filter); a UTC ISO date sends what it did. The upgrading and aggregates guides, the changeset, the rules and §9 name exactly those calls. |
| 5: `rekey` left a list key 1.50.1's `rekey` wrote over a stamp the root doesn't hold unreported: `listKeysLeft` was computed against a built row holding the made-up stamp's key | major | **Fixed.** The missing-stamp exclusion is decided once, before the expected list attributes and `listKeysLeft`: such a key is counted in `listKeysLeft`, in a dry run and a run, and left (B20, §10.2). |
| 6: a timestamp the model doesn't declare, with the default ISO encoding (`timestamps: true`), was refused as a Z-order dimension or prefix (`EDD-9088`): membership read its encoding, which is `null` for the default | major | **Fixed.** Membership is decided from the resolved stamp names; an undeclared stamp with no explicit encoding binds as ISO text. Both `Aggregate.make`s, at run time only: the typed makes take model field names in a list's composites, so an undeclared stamp needs an untyped config there, as a composite list's does. |
| 7: `explainList` reported `adaptive` sizing for a jump inside a skip-scan with `zorder.pageSize` (round 1 checked only an outer `jump` plan) | minor | **Fixed** in the Z-order planner's `explain`, from the resolved strategy: a jump read, inside a skip tuple too, reports `fixed`; a filter plan reads no jump. Round 1's override in `Query.explain` is folded into it. Requests unchanged (pinned: `Limit`s 1, 2, 2, 2). |
