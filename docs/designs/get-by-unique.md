# `getByUnique`: read the item holding a unique value (#312)

Status: accepted. Baseline 1.54.0. Line numbers are `packages/effect-dynamodb/src/Entity.ts` at that version.

## 1. Summary

```ts
const user = yield* db.entities.Users.getByUnique("email", { email: "a@example.com" })
// Option<User>
```

The method composes the constraint's sentinel key as a write does, reads the sentinel, then reads the item its back-pointer names. Both reads are strongly consistent by default. It sends nothing but `GetItem`, changes no stored format, and leaves every existing operation's requests as they are.

A GSI query can't do this job: it is eventually consistent, so right after a write it can return nothing or the previous holder.

## 2. API

```ts
unique: {
  email: ["email"],
  handle: ["tenantId", "handle"],
  hold: { fields: ["code"], ttl: "30 minutes" },
}

yield* db.entities.Users.getByUnique("handle", { tenantId, handle: "acme" })
yield* db.entities.Users.getByUnique("email", { email }, { consistentRead: false })
```

- **Returns** a plain `Effect<Option<Item>, DynamoClientError | ValidationError | <blob read errors>>`, as `getVersion` and `deleted.get` return a plain `Effect`. It isn't a `BoundGet`: its key isn't known until the first read, so `Batch.get` and `Transaction` couldn't take it.
- **`consistentRead`** applies to both reads. Default `true`, unlike `get`, because an answer an index can't give is the reason to call it.
- **Offloaded fields** are read in the default modes (overflow eager, binary lazy), as `getVersion` reads them.
- **Bound entity only.** A pure `@effect-dynamodb/schema` definition gets it through `DynamoClient.make`, as it gets every operation.

### What `None` means

**No item holds a current reservation of this value.** It does not mean the value is free to claim, nor that no item has it as an attribute:

| Case | Result | Would a `create` with the value succeed? |
|---|---|---|
| No sentinel | `None` | yes |
| Sentinel names an item that is gone, or that now holds another value (stale) | `None` | no, until `rekey` releases it |
| Holder soft-deleted, `preserveUnique` | `None` | no |
| Holder soft-deleted, no `preserveUnique` | `None` (the delete released it) | yes |
| `ttl` sentinel past its expiry, not yet swept | `None` | no: the write guard is `attribute_not_exists` alone |
| `ttl` sentinel swept, item still stored | `None` | yes |
| Item written before the constraint was declared | `None` | yes |
| `escapeKeys` off: another item's compound values compose the same key (`"a#b"`, `"c"` and `"a"`, `"b#c"`) | `None` | no |

A caller deciding whether it may write a value should write it and handle `UniqueConstraintViolation`.

## 3. Algorithm

1. Refuse an undeclared constraint name, and a field that is absent, `undefined` or `null`, with a `ValidationError` (`operation: "getByUnique"`). Encode the values and compose the sentinel key. Nothing has been sent yet.
2. `GetItem` the sentinel. Absent, expired, or without a back-pointer: `None`.
3. `GetItem` the item at `_entity_pk` / `_entity_sk`. If it is live and holds each of the values asked for (§4), decode it and return it.
4. Otherwise repeat 2 and 3 **once**. If the sentinel still names the same item, return `None` without reading that item again. If it names another item, read that; if it doesn't hold the value either, return `None`.

At most four reads, no error for a race, and no loop.

### Why one re-read is enough, and no error is needed

DynamoDB refuses two operations on one item in a transaction. Moving a value from item X to item Y takes a release (`Delete`) and a claim (`Put`) of one sentinel, so it takes two transactions, and between them nobody holds the value. A TTL sweep followed by a claim leaves the same gap.

With consistent reads, if the sentinel named X and X no longer holds the value when it is read, X either released it in between or never held it. Either way, `None` was true at some moment during the call. The re-read isn't needed for correctness in that case; it gives the caller the new holder when there is one.

The exception is `rekey`, which moves an item to a new key and re-points its sentinel in one transaction: the value is held throughout, but the first pointer finds nothing. The re-read follows the new pointer, and an item moves once per run.

Retrying until the two agree, then failing, would be wrong: a stale sentinel never agrees, so every call for that value would fail.

With `consistentRead: false`, either read may be behind, so `None` or a previous holder can be returned for a value that has just been written. An item is still returned only if the row read holds the values asked for.

## 4. Composing the key

The key comes from `composeUniqueSentinel` (6738) under the entity's schema, the function every write uses. That covers casing, field order, `escapeKeys`, ref ids (#266) and numeric kinds.

- **Encoding.** `put` composes from the encoded item, so the caller's values are encoded first, each through its field in `schemas.inputSchema` (a ref's id is checked through `ref.keySchema` and composed as given, since a write composes it from the referenced item). Type side only, as `encodeKey` (6583) does for `get`. A value failing its schema is a `ValidationError`.
- **No key text.** Composition runs inside `composeKeysOrFail`, so `NaN` is a `ValidationError`, not a defect.
- **`escapeKeys` changed, `rekey` not run.** The sentinel is under the other text and isn't found. No fallback read, as for every other operation.

**Checking the item read.** Unmarshal it, take `toDomainView` (field renames, stored ref ids), and compose its sentinel with `readSentinelValue` (6704), as a delete does. Compare each field's key text, not its value: `"A@x.com"` and `"a@x.com"` are one reservation under the default casing. Comparing the whole key isn't enough: with `escapeKeys` off, compound values containing `#` can share one, and the lookup would return another tenant's item (found in security review). `liveRow` (8802) treats a projection tombstone as no item. A field in `__edd_d__` composes nothing, so an item holding only a default isn't a holder (#133). The check runs before decoding, which mutates the row.

A `Schema.Duration`, `Schema.BigDecimal` or `Schema.Option` value is taken back to the form its write composed, so it's found like any other. A row whose value can't be, such as a duration 1.39.0 stored, gives `None`: `getByUnique` never returns an item on the back-pointer alone.

**Expiry.** Read from the sentinel's own TTL attribute (`resolveTtlAttributeName`), whatever the constraint declares now: one written before `ttl` was added has none and never expires, and one written before `ttl` was removed will still be swept. Expired means the attribute is less than the current epoch second from Effect's `Clock`, the clock writes stamp it with.

## 5. Types

`BoundEntity` doesn't carry the entity's constraints today. `TypedClient` matches that slot with `any` in both its branches (`DynamoClient.ts` 2143 and 2173).

- Add `TUnique` to `BoundEntity` as its 13th type parameter, last, defaulting to `never`, so a type written with the existing arguments still compiles.
- Infer it in both `TypedClient` branches, and pass it through `Entity.bind`.
- Declare `getByUnique` with method syntax, as `TUnremovable`'s positions are, so a client with constraints is still assignable to a `BoundEntity` written without the parameter.

```ts
getByUnique<const N extends UniqueNames<TUnique>>(
  name: N,
  values: UniqueValues<TModel, TRefs, TUnique, N>,
  options?: { readonly consistentRead?: boolean | undefined },
): Effect.Effect<Option.Option<…>, …>
```

`UniqueValues` takes each field's type from `KeyFields<TModel, TRefs>`, required and without `null` / `undefined`, so an optional model field must be given here. On an entity without constraints the name is `never` and the method can't be called, as `.withVector()` can't without vector indexes.

A spike against 1.54.0's types confirmed this for `Entity.make` of both packages, with single, compound, `{ fields, ttl }` and ref id constraints. The editor completes the names and the fields; a wrong name, a missing field, an extra field and an explicit `undefined` are compile errors; and the assignability above holds.

## 6. Capacity, cost and IAM

One `Capacity.operation` named `Entity.getByUnique` covers all its reads, so an observer gets one report.

| Case | Requests | RCU, consistent |
|---|---|---|
| Found | 2 `GetItem` | 1 + item size / 4 KB, rounded up |
| No sentinel, or expired | 1 | 1 |
| Stale, dangling or `preserveUnique` tombstone | 3 | 2 + the item read (1 if absent) |
| Value moved during the call | 4 | the sum of the four |

`consistentRead: false` halves the RCU. The only permission needed is `dynamodb:GetItem` on the table.

No new `EDD` code: every refusal is a `ValidationError` naming the constraint and field.

## 7. Tests

**Unit, on the recording table** (`test/GetByUnique.test.ts`), asserting the requests as well as the results:

- Found, for single, compound, ref id, renamed-field, transformed, numeric and date constraints; casing; both `escapeKeys` settings.
- Each row of the `None` table. The stale sentinel naming a live item with another value returns `None` after 3 requests.
- A value moved between the reads gives the new holder in 4 requests; one moved twice gives `None`.
- `rekey` moving the item between the reads gives the item.
- `ttl`: before, at and after expiry on `TestClock`; a custom `ttlAttributeName`; `ttl` added and removed after the sentinel was written.
- Missing field, `NaN`, failing check and undeclared name: `ValidationError`, nothing sent.
- `ConsistentRead` set on both reads by default, on neither with `false`.
- A `Schema.Duration` constraint; a field holding only its default; an entity with an offloaded field.

**Connected** (`test/connected.get-by-unique.test.ts`, DynamoDB Local): create then read; a value moving between items; delete; soft delete with and without `preserveUnique`, restore, purge; an expired sentinel with a `create` still refused; a dangling sentinel; a pure definition.

**Types** (`test/GetByUnique.types.test.ts`): §5's cases, plus completions through the language service. **Capacity**: a case in `ConsumedCapacity.coverage.test.ts`.

## 8. Implementation order

1. Types: `UniqueNames`, `UniqueValues`, `BoundEntity`'s parameter, both `TypedClient` branches, type tests.
2. The operation in `makeImpl`, internal on the runtime entity (`_getByUnique`), and the bound method.
3. Unit, capacity and connected tests.
4. Docs: `examples/guide-data-integrity.ts` with a region, `guides/data-integrity.mdx` ("Finding the holder of a value"), a pointer in `tutorials/unique-constraints.mdx`, `reference/api-reference.mdx`, DESIGN.md §10, CLAUDE.md.
5. Changeset (minor) and the version bump, in the same PR.

## 9. Scoping decisions

| Item in the issue | Decision | Reason |
|---|---|---|
| Lookup by constraint name and typed fields | in | |
| Returns the decoded item | in | The back-pointer is composed key text, which can't be decoded |
| Both reads consistent by default | in | |
| Race handling: bounded retry, then a typed error | **changed**: one re-read, then `None` | §3 |
| `None` for dangling, `preserveUnique` and expired sentinels | in | |
| `None` means "no live item holds this value" | **changed**: "no item holds a current reservation" | An item can hold a value whose reservation was swept or never made (§2) |
| `ValidationError` for a missing field | in | |
| Batch variant | out | Decided on the issue |
| Letting a write claim an expired sentinel | out | Separate follow-up, decided on the issue |

Boundaries this design adds:

| Boundary | Reason |
|---|---|
| Bound entity only, no unbound `Users.getByUnique` | The issue asks for the bound method; it can be added later without a break |
| No `.offloaded(mode)` or projection | Follows `getVersion`; a caller needing either can `get` by the key |
| No language service hover | The plugin explains single operations with a known key |

## 10. Decided

Bound entity only, and the default offload modes only.

`restore` wrote a constraint's sentinel without its `ttl`, so a time-bounded reservation became permanent after a soft delete and restore. Found while writing this design, and fixed separately, before it.
