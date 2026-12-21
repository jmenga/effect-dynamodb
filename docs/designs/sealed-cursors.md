# Design: sealed page cursors (#309)

**Issue:** [#309](https://github.com/jmenga/effect-dynamodb/issues/309). Its constraints are the owner's
and are restated in §2. Its open questions ("Decisions for the design") are answered in §17 as
scoping decisions D1 to D28, each with a recommendation, the alternatives and why.
**Status:** Design, commit 1 of the feature branch (single-PR workflow). Every decision in §17 is a
scoping call made here, for the owner to confirm or overturn in §18.
**On top of:** `main` at `3be3a777` (1.52.0).
**Builds on:** the cursor formats of `zorder-indexes.md` §10 (#171) and `gsi-write-sharding.md` §6.6
(#183), `Aggregate.list`'s use of that codec (#197), and the setting-in-context pattern of
`consumed-capacity.md` (#174). Prior art: #297 (closed unmerged), whose sealing part this takes and
whose `plain` / `bound` codecs it leaves out.
**Affected packages:** `packages/effect-dynamodb` (new public `CursorSealing` module,
`internal/CursorSeal.ts`, `Query.ts`, `Aggregate.ts`, `EventStore.ts`, `index.ts`),
`packages/effect-dynamodb-workflow` (`internal/Storage.ts`, one line), `packages/docs`. Nothing in
`packages/schema`, `packages/effect-dynamodb-geo` or `packages/language-service`.
**Semver impact:** minor. A new opt-in module. Without it, every cursor, request, signature, error
union and `R` is exactly 1.52.0's.

---

## 1. Problem

A page cursor is an encoding, not a secret. `fetch()` returns `btoa(JSON.stringify(LastEvaluatedKey))`
(or `"v2." + base64url(JSON)` for planned and sharded queries), and `Aggregate.list` uses the same
codec. Under a `FilterExpression`, `LastEvaluatedKey` is the last row DynamoDB *examined*, which can
be a row the filter dropped. An API that hands the cursor to a client hands it that row's key: in a
multi-tenant API, another tenant's item id.

Measured on DynamoDB Local, the issue's scenario (`byAccount` with `.filter({ fleet })`,
`.pageSize(4).maxPages(1)`) returns zero items and a 280-character cursor whose `atob` is the full
table and index key of a row the caller was never given. Rebuilding the cursor from the last row
*returned* can't help: that page returned none.

The fix is to seal the cursor with authenticated encryption. The client still gets a position to
resume from, but can't read it, and a changed cursor is detected before anything is sent.

## 2. Owner constraints (from the issue)

1. A cursor is opaque. Clients must not depend on its bytes, so changing them isn't a breaking change.
2. Nothing is stateful across instances. Any instance holding the keys opens any cursor.
3. A client that edits a cursor is on its own. Tamper detection (the AEAD tag) is enough. Binding a
   cursor to its query isn't a goal.
4. Web Crypto only: no `node:crypto`, no platform default.
5. Keys come from the application (`Redacted`, `Config`, a layer), with rotation.
6. No new requirement: bound operations keep `R = never` and no signature changes.
7. A cursor that doesn't open fails the terminal with a typed `ValidationError` before any request,
   holding no key material and no plaintext.
8. Unsealed cursors keep their exact bytes, pinned by a test.
9. A rolling deploy never hands a sealed cursor to an instance that can't open it: the read side
   ships first.

## 3. API

A new public module, `CursorSealing`, exported from `effect-dynamodb`'s barrel as a namespace.

```ts
import { CursorSealing, DynamoClient } from "effect-dynamodb"
import { Config, Layer, Redacted } from "effect"

// Opens cursors sealed with "2026-12", seals nothing (rollout step 1, §8)
const OpenOnly = CursorSealing.layer({
  keys: { "2026-12": Redacted.make(keyText) },
})

// Seals with "2026-12" and, for a window, still accepts cursors issued before sealing (step 2)
const Sealing = CursorSealing.layer({
  keys: { "2026-12": Redacted.make(keyText) },
  seal: "2026-12",
  acceptUnsealed: true,
})

// The same from configuration
const FromConfig = CursorSealing.layerConfig({
  keys: { "2026-12": Config.Redacted("CURSOR_KEY_2026_12") },
  seal: Config.String("CURSOR_SEAL_KEY"),
})

const AppLayer = Layer.mergeAll(
  DynamoClient.layer({ region: "us-east-1" }),
  MainTable.layer({ name: "main" }),
  Sealing,
)
```

| Export | Type | Meaning |
|---|---|---|
| `CursorSealing.layer(options)` | `Layer<never>` | Imports the keys (async, Web Crypto) and provides the setting. A configuration it can't use is the defect `EDD-9197` when the layer is built (§9.2) |
| `CursorSealing.layerConfig(options)` | `Layer<never, ConfigError>` | The same, each field a `Config`: `keys` either a record of `Config<Redacted<string>>` or one `Config` of the whole record (`Config.Record` in effect 4.2), so adding or dropping a rotation key can be a configuration change, not a code change; `seal` and `acceptUnsealed` optional configs. A missing value is the `ConfigError`; a value it can't use is `EDD-9197` |
| `CursorSealing.disabled` | `Layer<never>` | Pins "no sealing" where it is provided: a client bound under it neither seals nor opens, whatever is ambient when it runs (§4) |
| `CursorSealing.status` | `Effect<CursorSealing.Status>` | The setting in force in the current fiber, without key material: `{ sealsWith: Option<string>, opens: ReadonlyArray<string>, acceptsUnsealed: boolean }` (§4.3) |
| `CursorSealing.Options`, `ConfigOptions`, `KeyInput`, `Status` | types | `KeyInput = Redacted<string> \| Redacted<Uint8Array>` |

```ts
type Options<K extends string = string> = {
  readonly keys: { readonly [id in K]: KeyInput }   // every listed key opens
  readonly seal?: NoInfer<K>                        // the key that seals; absent = open only
  readonly acceptUnsealed?: boolean                 // default: true without seal, false with it
}
```

`seal` is typed from `keys`, so a typo is a compile error; the runtime check stays for `layerConfig`
and untyped callers. Nothing else changes: no `DynamoClient.make` option, no new combinator on a
query, no change to `Page`, `ListResult` or any error type.

## 4. The setting and how it travels

### 4.1 One reference, captured at bind

The setting is a `Context.Reference` (`effect-dynamodb/CursorSealing/Setting`) whose default is
"off". This is exactly how `ConsumedCapacity.Reporting` travels:

- `DynamoClient.make` already captures its context at bind (`Capacity.detachContext(yield*
  Effect.context())`) and runs every bound operation under it. A setting provided where the client
  is bound is in that context, so the client keeps it, `disabled` included.
- A client bound with no setting in context reads the setting from the fiber each operation runs
  in, so an application can provide the layer around its handlers instead.
- Unbound paths (`Query.execute` on an `Entity.query`, `Aggregate` used directly) read the fiber.

`detachContext` strips per-call state only (the current operation, the upload ledger, the parent
span), so it keeps the setting. No bind site changes, and none is added.

### 4.2 Why a reference and not a service read with `serviceOption`

The issue suggested reading a sealer "as `BlobStore` and `Compression` are". A service read with
`Effect.serviceOption` can't express "off": a client bound without one still finds an ambient one at
run time. The workflow package needs exactly that pin (§12.2), and so does any server-side consumer
that compares cursors by text. A reference with a capturable `disabled` value does both.

### 4.3 Knowing that sealing is on

Sealing fails open: a client that never sees the setting emits plaintext cursors, and nothing fails.
The setting must be in context where `DynamoClient.make` runs (or where the operation runs). The
classic way to lose it is `Layer.provide(CursorSealing.layer(...))` into the raw `DynamoClient.layer`,
which consumes the setting instead of passing it on (the trap `.claude/rules/storage.md` records for
compressors); providing it into the application's own service layer, the one whose construction
calls `DynamoClient.make`, does reach it. Checked with a `Context.Reference` on effect 4.2.0: provided
into the client layer, the service's construction reads the default; provided into the service layer,
or merged beside the client layer, it reads the value. The guide's answer:

- Provide the layer where `DynamoClient.make` runs: merge it beside the client layer
  (`Layer.mergeAll` / `Layer.provideMerge`) or provide it into the service layer that binds the
  client, never into `DynamoClient.layer` itself.
- Check `CursorSealing.status` where the client is bound, and fail start-up if `sealsWith` is
  `None` in an environment that must seal.
- In an integration test, assert that a returned cursor starts with `s1.`.

## 5. Crypto

| Item | Choice |
|---|---|
| Primitive | AES-256-GCM, 128-bit tag, through `globalThis.crypto.subtle` only |
| Per-cursor key | HKDF-SHA256: IKM = the 32-byte key, salt = 16 random bytes, info = `effect-dynamodb/cursor/v1`, output an AES-GCM-256 key (`deriveKey`) |
| Nonce | 12 zero bytes. Each derived key encrypts exactly one cursor |
| Associated data | The envelope header's ASCII bytes, `s1.<kid>.`: binds the format version and the key id |
| Randomness | `crypto.getRandomValues`, as `DefaultCrypto` already uses for `SecureRandom` |
| Key import | `importKey("raw", bytes, "HKDF", false, ["deriveKey"])`: non-extractable, once, when the layer is built |
| Cost | Measured on Node 26 (Web Crypto, a 210-byte cursor): about 20 µs a seal and 19 µs an open (HKDF + AES-GCM), against 10.8 µs a seal for a direct AES-GCM key. Nothing is sent |

**The per-key limit.** With a random 96-bit nonce under one key, NIST SP 800-38D §8.3 caps the key at
2^32 encryptions. The library can't count seals across instances (constraint 2), so that limit
would be the application's to honour by rotation arithmetic: at 1,000 cursors a second, 2^32 is 50
days; at 10,000, five. With a fresh key per cursor from a 128-bit random salt, a key and nonce repeat
only if two salts collide: probability at most n²/2^129 after n seals, 2^-33 at n = 2^48 (about 2.8 ×
10^14 cursors per key, 89 years at 100,000 a second). The limit leaves practical reach and rotation
becomes hygiene. A collision would expose only the two cursors sharing the salt (the derived key is
theirs alone). The construction is the pattern the AWS Encryption SDK uses for its message format: a
per-message key derived by HKDF from the data key and a random message id.

HKDF `deriveKey` to an AES-GCM key is in the Web Crypto specification, and Node (global from 19),
Bun, Deno, Cloudflare Workers and current browsers document it; this design measured Node 26 only,
and CI runs Node, so the guide states the requirement (HKDF and AES-GCM in `crypto.subtle`) rather
than a list of runtimes. `SecureRandom`'s default already needs `globalThis.crypto`; sealing also
needs `crypto.subtle`, which some contexts lack (an insecure browser context has `getRandomValues`
but no `subtle`). A runtime without it fails when the layer is built (`EDD-9197`), never when a
cursor is sealed, and without the layer nothing needs it.

## 6. Envelope and size

```
s1.<kid>.<base64url, unpadded: salt (16) ‖ ciphertext ‖ tag (16)>
```

- `s1` is the format version. A later format takes `s2`.
- `kid` is the key id, `[A-Za-z0-9_-]{1,32}`, in the clear (it picks the key) and authenticated
  (it is in the associated data).
- The plaintext is one form byte and the bytes the library's cursor text decodes to: `0x00` =
  legacy (the bytes of `atob(text)`, rebuilt as `btoa`), `0x02` = v2 (the base64url payload after
  `v2.`, decoded, rebuilt as `"v2." + base64url`), `0x01` = the text's UTF-8 bytes as they are.
  Sealing checks that the compact form rebuilds the text exactly and falls back to `0x01` otherwise
  (never for text the library emits), so **the opened text is always byte for byte the text the
  library would have emitted unsealed**. Everything downstream (`resume`, `resumeFanOut`, the
  planners' `start`, `decodeKeyCursor`) sees 1.52.0's text and doesn't change.
- Every character is in `[A-Za-z0-9._-]`: URL-safe, which the legacy cursor (`+`, `/`, `=`) isn't.

**Size.** For a cursor whose text decodes to n bytes, the sealed length is `4 + |kid| + ⌈4(n + 33)/3⌉`.
A legacy cursor is `4⌈n/3⌉`, so sealing adds about 48 + |kid| characters, whatever the cursor.

| Cursor | Unsealed | Sealed, kid `k1` | Added |
|---|---|---|---|
| Table key, short values (synthetic) | 100 | 150 | +50 |
| GSI, short keys (synthetic) | 244 | 292 | +48 |
| GSI, 2 to 3 composites per key (synthetic) | 496 | 545 | +49 |
| GSI `.within()`, v2 (synthetic) | 354 | 401 | +47 |
| Sharded, 8 partitions, v2 (synthetic) | 975 | 1,022 | +47 |
| **The issue's query on DynamoDB Local** (GSI, filtered `maxPages(1)`, 0 items) | **280** | **329** | **+49** |

The synthetic rows were sealed with Web Crypto; the DynamoDB Local row is the real cursor through the
formula. The kid `2026-12` adds 5 characters. Alternatives measured: a random 12-byte nonce instead
of the salt saves 5 to 6 characters (and costs the 2^32 limit); sealing the cursor text as it is,
base64 inside base64, makes the short-key GSI cursor 374 instead of 292.

## 7. Emitters and acceptors

Every cursor a library operation hands a caller is sealed, and every cursor a caller hands in is
opened, at two choke points in `Query.ts` and two places in `Aggregate.ts`.

| # | Site | Today | Sealing |
|---|---|---|---|
| E1 | `Query.execute` → `executeCore`, plain page (`encodeCursor`: legacy, or v2 holding `k`) | emits | One wrapper in the public `Query.execute` seals `page.cursor` after `executeCore` returns |
| E2 | `executeCore`, over-read page (`cursorFromItem`) | emits | Same wrapper |
| E3 | `executePlanned` (`plannedCursor`, the planner's position cursor) | emits | Same wrapper |
| E4 | `executeFanOut` (`fanOutCursor`, `z` and `c`) | emits | Same wrapper |
| E5 | `Aggregate.list`, plain path (`encodeKeyCursor(nextKey)`) | emits | Sealed where it is encoded |
| A1 | `Query.startFrom` text, read by `prepared` (every terminal: `execute` / `fetch`, `collect`, `paginate`, `count`) → `resume` / `resumeFanOut` / planner `start` | accepts | Opened at the top of `prepared`, before `preparedNow`; the state carries the opened text |
| A2 | `Aggregate.list({ cursor })`, plain path (`decodeKeyCursor`) | accepts | Opened before decoding |
| A3 | `Aggregate.list({ cursor })` on a sharded list | refuses every cursor, `EDD-9051` | Unchanged: a sealed cursor is refused the same way, unopened |
| A4 | #305 (unmerged): `ListPlan.plannedCursorRefusal` | decodes raw text before the query exists | Opens first (§12.1) |

E1 to E4 cover every path that returns a page: `BoundQuery.fetch()` on entity index accessors,
`scan()`, `history()`, `versions`, `deleted.list`, `.within()` and `.zorder()`; collections (whose
`fetch` runs the same `Query.execute` under `collectionProvide`, and `groupCollected` passes the
cursor through); `Entity.fetch` / `scanFetch`; an unbound `Query.execute`; #305's planned list.
A1 covers every terminal, so a sealed cursor resumes `collect`, `paginate` and `count` too.

Not emitters: `collect`, `paginate` and `count` (no cursor out); a sharded aggregate list (cursor
always `None`); vector search (`collect` only); `GeoIndex` searches; `EventStore` reads; `Batch`
and `Transaction`. `explain()` and `asParams()` don't read the cursor and still don't.

Internal callers that drop the cursor (`EventStore`'s `currentVersion` and `headAbove`, the latter
on the command path) run their `Query.execute` under `CursorSeal.withoutSealing`, an internal helper
that provides the "off" setting innermost, so they pay nothing (D4). `Query` is a public namespace,
so nothing new is exported from it: both internal helpers of this design (`withoutSealing`, and
`acceptingOpened` of §12.1) live in `internal/CursorSeal.ts`, which the barrel doesn't export.

**Structural coverage.** A guard test in the style of `capacity-guard.test.ts` fails on any call of
`Cursor.decode`, `Cursor.encodeV2`, `Cursor.encodeKeyCursor` or `Cursor.decodeKeyCursor` outside an
allow-list (today seven sites in `Query.ts` and `Aggregate.ts`, each behind the seal or the open), and
on any call of `CursorSeal.withoutSealing` or `CursorSeal.acceptingOpened` outside its own allow-list
(the two `EventStore` reads; the planned list of #305), so a new emitter, acceptor or bypass can't
skip sealing unnoticed.

## 8. Rollout and rotation

Opening needs the keys, so "read side first" is a sequence of settings, not of releases.

| Mode | Setting | Emits | Accepts |
|---|---|---|---|
| M0 | none (or `disabled`) | 1.52.0's bytes | legacy and v2; a sealed cursor is refused |
| M1 open only | `keys` | 1.52.0's bytes | legacy, v2, and sealed with a listed key |
| M2 sealing, window | `keys`, `seal`, `acceptUnsealed: true` | sealed | legacy, v2, and sealed with a listed key |
| M3 sealing | `keys`, `seal` | sealed | sealed with a listed key only |

| Incoming cursor | M0 / 1.52.0 | M1 | M2 | M3 |
|---|---|---|---|---|
| legacy or v2 | resumes | resumes | resumes | `EDD-9094` (unsealed) |
| sealed, listed key | `EDD-9094` (sealed, no keys); 1.52.0: `EDD-9094` (not a cursor) | resumes | resumes | resumes |
| sealed, key not listed | `EDD-9094` | `EDD-9094` (key not held) | same | same |
| sealed, altered, truncated or other key bytes | `EDD-9094` | `EDD-9094` (doesn't open) | same | same |

Every refusal is before any request. A 1.52.0 instance given `s1.…` refuses it through its own
decode (`atob` throws on `.`): `EDD-9094`, nothing sent. That is the failure the sequence avoids,
and the worst a deploy that skips a step can do: those clients restart their paging. Nothing leaks.

**Adoption.** Upgrade the library (M0, nothing changes). Deploy M1 to every instance. Then M2 (cursors
issued before sealing still resume). After the longest time a client may hold a cursor, M3.

**Rotation** uses the same two steps. Add the new key to `keys` everywhere, still sealing with the old
one. Then point `seal` at the new key. After the cursor lifetime, drop the old key; a cursor sealed
with it is then refused (key not held). A key never seals in the deploy that introduces it.

**The window (`acceptUnsealed`).** The issue framed accepting unsealed cursors as keeping the
disclosure open. It doesn't: the key leaks when a cursor is *emitted*, and in M2 every emitted cursor
is sealed. A client holding an old unsealed cursor has already read it. Accepting unsealed cursors
keeps only today's forgery surface: a client can hand in a start key of its choosing, as it can on
1.52.0, within what the query reads. The stage that still discloses is M1. So `acceptUnsealed`
defaults to `false` once `seal` is set (fail closed), and an application turns the window on
explicitly for as long as it chooses.

## 9. Refusals

### 9.1 A cursor that doesn't open: `EDD-9094`, as today

The `ValidationError` every resume refusal already is: `EDD-9094`, operation `query.startFrom` (or
`list` for `Aggregate.list`), the cause one fixed sentence:

| Reason | Cause (query; a list says `Aggregate "<name>": the cursor can't be opened: …`) |
|---|---|
| Sealed, no keys here | `[EDD-9094] The cursor can't be opened: it is sealed, and this client holds no cursor keys.` |
| Key not held | `[EDD-9094] The cursor can't be opened: it was sealed with a key this client doesn't hold.` |
| Doesn't open | `[EDD-9094] The cursor can't be opened: it was altered, or sealed with other key bytes.` |
| Unsealed refused | `[EDD-9094] The cursor can't be opened: it isn't sealed, and this client accepts only sealed cursors.` |

- Nothing from the cursor is echoed: not its text, its kid, its length or any opened byte. The
  WebCrypto rejection (`OperationError`) is discarded, never kept as `cause`.
- A cursor that opens and then doesn't belong to the query is refused by the existing checks with
  their existing texts. Those interpolate no key value. One of them names the plan mode the cursor
  recorded (`its plan (skip-scan) can't continue as jump`): opened content, but one of seven fixed
  names that `decode` has already checked (named limit 14).
- No new field on `ValidationError` (its shape lives in `packages/schema`), no new code, no new
  error-union member: every terminal that accepts a cursor already fails with `EDD-9094`.

### 9.2 A configuration the layer can't use: `EDD-9197`

A defect when `CursorSealing.layer` or `layerConfig` is built, naming the problem and the key id
(never key bytes): no `crypto.subtle`; no keys; an id outside `[A-Za-z0-9_-]{1,32}`; a key that
isn't exactly 32 bytes (text that isn't base64 or base64url of 32 bytes, or a `Uint8Array` of
another length); `seal` naming an id not in `keys`; `acceptUnsealed: false` without `seal` (a
client that would refuse its own cursors); `importKey` failing. A defect, as `EDD-9182`'s
`ShardLayouts` misuse is: a deploy with a bad key fails on start, not on the first page.

## 10. Unsealed behaviour unchanged

- In M0 and M1, `Query.execute` returns `executeCore`'s page object itself and `Aggregate.list` its
  cursor as encoded: the same bytes as 1.52.0. Pinned by a fixture generated once from the
  **published** 1.52.0 package (never from the branch, never regenerated) for every emitter E1 to E5.
- An unsealed incoming cursor passes `prepared` untouched, so its requests are 1.52.0's.
- A sealed cursor that opens leads to the requests its unsealed text leads to (asserted).
- No signature, error union or `R` changes. The `s1.` prefix check in M0 changes only the text of a
  refusal 1.52.0 already made: no legacy or v2 cursor starts with `s1.` (base64 has no `.`).

## 11. Capacity, spans and logs

- Nothing new is sent: sealing and opening are local. Consumed capacity is identical with sealing on
  or off; a refused cursor sends nothing, as today.
- Opening runs inside the terminal's existing operation scope (`Capacity.delegate("Query.execute")`,
  `Aggregate.list`'s operation), before its first request; sealing after its last. No new span, no
  new attribute. No cursor text, opened text or key reaches a span, a log or an error.
- The server side still sees the key it resumes from, as it must: the DynamoDB request's
  `ExclusiveStartKey` and `onRequest` observers' `request`. Sealing protects what leaves the server.
- The setting survives `Capacity.detachContext` (§4.1); no bind site is added.

## 12. Integration

### 12.1 #305 (aggregate list ranges, unmerged)

#305's `ListPlan.plannedCursorRefusal` runs `Cursor.decode` on the caller's raw text before a query
exists, so it would refuse every sealed cursor. Whichever branch merges second:

- opens the cursor (operation `list`) before `plannedCursorRefusal`, hands the opened text to
  `Query.startFrom`, and runs that one query under `CursorSeal.acceptingOpened`, an internal helper
  that provides, innermost, the same setting with unsealed text accepted, so `prepared` doesn't refuse
  the opened text under M3 while the page it returns is still sealed;
- leaves emission alone: the planned list emits through `Query.execute`, so it is sealed (E1 to E4);
- puts A2 / E5 in `plainListCall` (#305's refactor of the plain path).

`asListErrors` rebuilds the error from `entityType`, `operation` and `cause`, which is all a
sealing refusal holds (§9.1): nothing is lost.

### 12.2 The workflow package

The workflow store pages its own rows and keeps the cursors in them (`Delivery`'s ticket `cursor`,
`Driver`'s sweep `position` / `pageEnd`, `QueueStorage`'s positions). They never reach a client.
Three guards detect a page that didn't advance by text equality (`next === ticket.cursor`,
`pageEnd === position`, `next === position`); a sealed cursor differs on every seal, so they would
stop firing. `bindStorage` binds its one client under `CursorSealing.disabled`, so the workflow's
cursors stay 1.52.0's text whatever the application provides. Its `invalidCursor` (operation
`query.startFrom`, cause starting `[EDD-9094]`) keeps matching, since refusals keep that shape.

## 13. Documentation

- New `guides/cursor-sealing.mdx`, backed by `examples/guide-cursor-sealing.ts` (regions: the layer,
  the modes, rotation, the status check, handling a refusal), and its sidebar entry in
  `packages/docs/astro.config.mjs`.
- `guides/queries.mdx` (Pagination): a "Sealed cursors" paragraph, the four refusal reasons in the
  `EDD-9094` paragraph, and "never compare cursors by text".
- `guides/aggregates.mdx` (list cursors), `guides/sharding.mdx` and `guides/zorder.mdx`: one line
  each, that sealing covers their cursors.
- `reference/api-reference.mdx`: a `CursorSealing` section; notes on `Page.cursor` and
  `ListResult.cursor`.
- `guides/upgrading.mdx`: nothing changes without the layer; the adoption sequence.
- DESIGN.md: "Sealed cursors (#309)" under "Cursors (#171)", the `EDD-9094` row, the module list (the
  `EDD-9197` row is in this commit).
- CLAUDE.md (module structure, the cursor bullets) and `.claude/rules/entity-queries.md`,
  `aggregates.md`, `architecture.md`, `capacity.md` (the setting is captured like `Reporting`),
  `testing.md` (the two new guards).
- A changeset, minor, for the fixed group.

## 14. Test plan

Unit (`test/CursorSealing.test.ts` unless named; `it.effect`, recording table or
`mockDynamoClientLayer`):

1. **Known answer.** An internal `sealWith(salt)` with a fixed key, kid, salt and text gives a pinned
   envelope; the test recomputes it independently with `node:crypto` (`hkdfSync`, `aes-256-gcm`),
   which test code may import.
2. **Round trip** of every form: legacy, v2, the `0x01` fallback; the opened text equals the input.
3. **Tamper:** flip a byte in the kid, salt, ciphertext and tag; truncate; extend; `s1` → `s2`; swap
   the kid to another listed key; bad base64url. Each is `EDD-9094` "doesn't open" (or "key not
   held"), with zero requests recorded.
4. **Wrong key:** same kid, other bytes: refused.
5. **Rotation:** M1 → M2 → M3 sequences over two keys; a cursor sealed with A opens after `seal` moves
   to B while A is listed, and is refused once A is dropped.
6. **Unsealed:** accepted in M1 and M2, refused in M3; a sealed cursor in M0 gets "sealed, no keys".
7. **No leak:** a refused terminal under a capturing `Logger` and `Tracer`; neither the cursor, the
   opened text nor the key (base64, base64url, hex) appears in any log line, span attribute, span
   event or `JSON.stringify` of the error; each cause equals one of the four sentences exactly.
8. **Construction:** each `EDD-9197` condition, `crypto.subtle` removed included.
9. **Filtered `maxPages(1)` empty page:** the issue's query returns no items and a sealed cursor that
   opens, and resuming reads on from the right key (the cursor is all the progress the client has);
   the over-read path (`cursorFromItem`) too.
10. **Every terminal:** `collect`, `paginate` and `count` resume from a sealed cursor.
11. **Every emitter:** entity index, `scan()`, `history()`, a collection, `.within()` skip-scan,
    `.zorder()` jump, a sharded fan-out (`z` and `c` intact after opening), `Aggregate.list`
    legacy and v2; a sharded list refuses a sealed cursor with `EDD-9051`.
12. **Travel:** bound under `disabled` with sealing ambient → unsealed; bound with nothing, run under
    the layer → sealed; bound under the layer, run without → sealed; `status` reports each.
13. **Internal callers:** `EventStore` `currentVersion` / `headAbove` under sealing call
    `subtle.encrypt` zero times (a spy on `globalThis.crypto.subtle`).
14. **Workflow:** the store's client stays unsealed under an ambient sealing layer, and its reset
    tests pass under it (in the workflow package).
15. **Pinned bytes** (`test/CursorBytes152.test.ts`, `test/fixtures/cursors-1.52.0.json` from the
    published 1.52.0): every emitter's cursor and every resume's requests, with no setting, with
    `disabled` and in M1.
16. **Same requests:** a resume from a sealed cursor sends the requests of its unsealed text.
17. **Capacity:** reports identical on and off (`ConsumedCapacity.coverage` cases unchanged).
18. **Guards:** `test/web-crypto-guard.test.ts`: no `src` file of any package imports `node:crypto`
    or `crypto`, and the main entry's import graph reaches neither. `test/cursor-sealing-guard.test.ts`:
    the codec calls of §7 only in the allow-listed functions.

Connected (`test/connected.cursor-sealing.test.ts`, DynamoDB Local): sealed pagination through an
entity index, a scan, a collection, `.within()`, `.zorder()`, a sharded index and `Aggregate.list`;
the filtered empty page; two clients with different settings over one table (rotation, M0 refusing a
sealed cursor); a tampered cursor refused with no request (`onRequest` sees none). The example runs.

## 15. Codes

| Code | Raised | Condition |
|---|---|---|
| `EDD-9094` (existing) | terminals (`query.startFrom`), `Aggregate.list` (`list`) | gains the four sealing reasons of §9.1 |
| `EDD-9197` (new) | `CursorSealing.layer` / `layerConfig`, when the layer is built (a defect) | a configuration it can't use (§9.2) |

`EDD-9196` is taken by #308 on a branch in flight; `EDD-9197` is allocated in the registry by this
commit.

## 16. Out of scope

Binding a cursor to its query, partition or caller; application context or a pinned range in a cursor
(the application can seal its own `{ since, cursor }` token); compacting a sharded cursor; `rekey`'s
resume token and `BlobGc.sweepStore`'s `startAfter`; any change to the language service. Each is a decision in §17.

## 17. Scoping decisions

Each decision names its scope: **in**, **out**, or **changed from the issue**.

### D1. Every cursor a caller receives is sealed (in)
**Recommendation:** seal E1 to E5 (§7): every `fetch()` / `Query.execute` page, planned and sharded
ones included, every collection page, and `Aggregate.list`'s.
**Alternatives:** seal only filtered queries (where the leak is); seal per query by a combinator.
**Why:** `maxPages`, `pageSize` and the 1 MB limit stop pages on examined rows without a filter too,
planned queries skip rows by design, and a per-query switch is one more thing to forget. One rule
reads simply: with a sealing key, no cursor leaves readable.

### D2. Every cursor a caller hands in is opened (in)
**Recommendation:** open at A1 (every terminal, through `prepared`) and A2 (`Aggregate.list`); A3
unchanged.
**Alternatives:** open only in `fetch()`.
**Why:** a cursor from `fetch()` may resume `collect`, `paginate` or `count`; all go through
`prepared`, so one place covers them.

### D3. Two choke points, plus a guard (in)
**Recommendation:** open at the top of `prepared`, seal in one wrapper in the public `Query.execute`,
plus the two lines in `Aggregate.list`; a guard test fails on a cursor codec call outside the
allow-list.
**Alternatives:** seal at each encoder (`encodeCursor`, `cursorFromItem`, `plannedCursor`,
`fanOutCursor`) and open at each decoder, as the planners would then need to be async.
**Why:** the planners and `resume` stay synchronous and unchanged because they see the opened text;
four encoders and three decoders become two points, and the guard makes "none left out" structural.

### D4. Internal callers that drop the cursor don't seal (in)
**Recommendation:** `EventStore`'s `currentVersion` and `headAbove` run under the internal
`CursorSeal.withoutSealing` (the "off" setting, innermost).
**Alternatives:** let them seal and discard; an unsealed `Query.executePage` variant (a new member of
the public `Query` namespace).
**Why:** `headAbove` is on the command path; a seal there is cost for a cursor nobody reads. Providing
the setting needs no new export, and the guard allow-lists its callers.

### D5. Operator tools' continuation tokens stay as they are (out)
**Recommendation:** leave `rekey`'s `rk1.` resume token and `BlobGc.sweepStore`'s `startAfter` (an
object key marker) unsealed.
**Alternatives:** seal them with the same setting.
**Why:** operator tools' tokens, held by whoever runs them with table-wide or store-wide access,
carrying positions over rows or objects that operator can read anyway. No client receives them.

### D6. Opt-in: without keys, nothing changes (in)
**Recommendation:** off by default in 1.x. A client seals when a sealing key is in its setting, opens
when any key is; without a setting it is 1.52.0.
**Alternatives:** on by default (impossible without an application key); a library-generated key per
process (breaks constraint 2: another instance couldn't open it); require keys in the next major.
**Why:** sealing needs a key only the application has. Whether the next major requires one is left to
that major.

### D7. The setting is a `Context.Reference` captured at bind (changed from the issue)
**Recommendation:** §4: a reference with an "off" default, captured by `DynamoClient.make`'s existing
context capture, read from the fiber otherwise, `CursorSealing.disabled` to pin off. No
`DynamoClient.make` option.
**Alternatives:** the issue's "read from context as `BlobStore` and `Compression` are" (a service with
`serviceOption`); a `DynamoClient.make({ cursorSealing })` option.
**Why:** a service read with `serviceOption` can't express "off" for a client bound without it (the
workflow needs that pin, §12.2). The reference is how `ConsumedCapacity.Reporting` already travels,
needs no bind-site change, and keeps `R = never`. A make option would touch every overload of a file
#305 rewrites heavily.

### D8. An explicit `seal` key id; every listed key opens (changed from the issue)
**Recommendation:** `keys` lists every opener; `seal` names the sealer; no `seal` is open only.
**Alternatives:** the issue's "newest key seals" (#297: the first key listed).
**Why:** "read side first" needs a setting that opens without sealing, and rotation needs "listed but
not yet sealing". A record has no meaningful "newest", and ordering a config by position invites
sealing with a key some instances don't have yet.

### D9. Knowing that sealing is on: `CursorSealing.status` (in)
**Recommendation:** `status` (no key material) plus the guide's recipe (§4.3).
**Alternatives:** a fail-closed `DynamoClient.make({ requireSealedCursors: true })` that dies at bind
without a sealing setting; nothing.
**Why:** sealing fails open, so an application needs a way to check. `status` is one export and no
change to `make`; the fail-closed switch is the stronger form if the owner wants it (an open
question).

### D10. The workflow package's client is pinned unsealed (in)
**Recommendation:** `bindStorage` binds under `CursorSealing.disabled` (§12.2).
**Alternatives:** let it seal and replace its three text-equality guards by comparisons of opened text.
**Why:** its cursors never leave the server, so sealing protects nothing there, and its guards rely on
equal text. One line, and its stored rows stay 1.52.0's.

### D11. AES-256-GCM through Web Crypto only (in)
**Recommendation:** §5.
**Alternatives:** HMAC signing only (leaves the key readable, so it fails the goal); AES-CBC + HMAC
(two primitives, bigger); AES-GCM-SIV or XChaCha20-Poly1305 (not in Web Crypto).
**Why:** AEAD in every runtime with no dependency; constraint 4.

### D12. A key per cursor by HKDF over a random 16-byte salt, zero nonce (in)
**Recommendation:** §5.
**Alternatives:** a random 96-bit nonce under the key itself (#297): 5 to 6 characters shorter and
about 9 µs cheaper a seal, but capped at 2^32 seals a key (SP 800-38D §8.3), which the library can't count.
**Why:** the 2^32 cap is reachable for a busy API within weeks and would have to be policed by the
application; the salt pushes the bound to about 2^48 for a few characters.

### D13. Associated data is the envelope header (in)
**Recommendation:** `s1.<kid>.` as the AEAD's associated data.
**Alternatives:** no associated data (the kid already selects the key).
**Why:** it binds the version and the kid to the ciphertext at no size cost, so a header can't be
swapped onto another body.

### D14. Keys: 32 bytes, `Redacted` text or bytes, non-extractable, short ids (in)
**Recommendation:** `Redacted<string>` (base64 or base64url of exactly 32 bytes) or
`Redacted<Uint8Array>`; imported once, non-extractable; ids `[A-Za-z0-9_-]{1,32}`.
**Alternatives:** accept plain strings; derive keys from passphrases (PBKDF2); 128-bit keys.
**Why:** `Redacted` keeps keys out of logs and `toString`; a passphrase is a weaker key with a tuning
problem; 256-bit is the conservative default at no cost. The id is in the clear, so the guide says
not to put anything meaningful in it.

### D15. A bad configuration is the defect `EDD-9197` when the layer is built (in)
**Recommendation:** §9.2.
**Alternatives:** a typed error from the layer; checking lazily at the first seal.
**Why:** a key that can't be used is a deploy mistake, best found at start-up, as `EDD-9182` is for
`ShardLayouts`. `ConfigError` stays for a missing config value.

### D16. Async stays in the terminals (in)
**Recommendation:** the layer imports keys in `Layer.effect`; sealing and opening are Effects inside
the terminals; `startFrom` stays synchronous and stores text; `explain()` and `asParams()` stay
cursor-blind.
**Alternatives:** a synchronous vendored AES (as the vendored SHA-256 does for `Digest`).
**Why:** every terminal is already an Effect; Web Crypto's async API costs nothing there, and a
vendored cipher is code the library would have to keep constant-time and audited.

### D17. The envelope `s1.<kid>.<body>` over the decoded cursor (in)
**Recommendation:** §6: a form byte and the decoded bytes, so the opened text is the library's text.
**Alternatives:** seal the text as it is (+80 characters on a short GSI cursor); a JSON envelope.
**Why:** smallest, URL-safe, and nothing after opening changes.

### D18. Rollout modes; `acceptUnsealed` defaults to false once sealing (in)
**Recommendation:** §8: M0 to M3, a window only by explicit `acceptUnsealed: true`.
**Alternatives:** accept unsealed by default; a time-boxed window option.
**Why:** the window doesn't reopen the disclosure (emission is sealed), but fail closed is the safer
default; a time box needs a clock and state the library doesn't keep.

### D19. Refusals stay `EDD-9094` with fixed reasons, no new field (changed from the issue)
**Recommendation:** §9.1.
**Alternatives:** the issue's two options: `EDD-9094` with a reason field (as #297's `cursorProblem`),
or a new code.
**Why:** a new code breaks every handler that matches `EDD-9094` today, the workflow's
`invalidCursor` included; a new field changes `ValidationError`'s shape in `packages/schema` and is
dropped by #305's `asListErrors`. Four fixed sentences tell an operator what happened and tell a
client nothing.

### D20. Unsealed cursors byte-identical, pinned from the published 1.52.0 (in)
**Recommendation:** §10.
**Alternatives:** pin from the branch.
**Why:** a fixture generated from the branch would pin whatever the branch does.

### D21. Capacity and spans unchanged (in)
**Recommendation:** §11.
**Alternatives:** a span attribute saying a cursor was sealed or opened.
**Why:** nothing is sent; an attribute adds nothing an operator needs and is one more place a value
could leak.

### D22. The #305 merge plan (in)
**Recommendation:** §12.1, done by whichever branch merges second.
**Alternatives:** make `plannedCursorRefusal` async and open there itself; a state flag set through a
new `Query.startFromOpened` (a new member of the public `Query` namespace).
**Why:** one opening per call, at the list's entry, and no new public export.

### D23. No binding to the query, partition or caller (out)
**Recommendation:** out, per constraint 3.
**Alternatives:** #297's `bound` codec (the query's fingerprint in the associated data).
**Why:** the owner's call: detecting an edit is enough. The existing per-query checks still run after
opening.

### D24. No application context in the cursor (out)
**Recommendation:** out.
**Alternatives:** a `cursorContext` carried and authenticated in the envelope.
**Why:** the issue's suggestion stands: an application can seal its own `{ since, cursor }` token.

### D25. No compaction of sharded cursors (out)
**Recommendation:** out.
**Alternatives:** compress the plaintext before sealing.
**Why:** sealing adds a constant ~48 characters, so a sharded cursor grows by the same as any other;
compaction is its own change.

### D26. No language-service change (out)
**Recommendation:** none.
**Alternatives:** none.
**Why:** the plugin's hover shows key composition; a cursor holds no definition it could show.

### D27. Documentation (in)
**Recommendation:** §13.
**Alternatives:** a section in the queries guide only.
**Why:** rollout and rotation are operational steps that need their own page and a runnable example.

### D28. Test plan (in)
**Recommendation:** §14, unit and connected.
**Alternatives:** none.
**Why:** each owner constraint gets a test that fails if it is broken.

## 18. Owner decisions

## 19. Named limits

1. **Tamper detection only.** A sealed cursor isn't bound to its query, partition or caller: a client
   can hand any cursor it was given to any query. The existing checks apply after opening, as they do
   to an unsealed cursor.
2. **Sealed text differs on every seal.** The same position seals to different text each time; never
   compare cursors by text (why the workflow is pinned unsealed).
3. **No expiry.** A sealed cursor opens for as long as its key is listed; key rotation is the only
   lifetime.
4. **The key id and the length are visible.** The kid is in the clear, and the length reveals the
   plaintext's length (for example a sharded cursor's partition count).
5. **Fails open.** A client that never sees the setting emits plaintext cursors silently; `status`
   and the guide's recipe are the check (§4.3).
6. **The per-key bound.** About 2^48 seals a key for a 2^-33 chance of one salt collision, which would
   expose only the two cursors sharing it.
7. **Key material in memory.** A `Redacted` string can't be wiped; the imported `CryptoKey` is
   non-extractable, but the caller's text stays until collected.
8. **The server still sees the key.** DynamoDB requests and `onRequest` observers carry
   `ExclusiveStartKey` as before; an application that logs those logs the key.
9. **The window keeps today's forgery surface.** In M1 and M2 an unsealed cursor a client crafts is
   accepted, as on 1.52.0, within what the query reads.
10. **A skipped rollout step restarts paging.** An instance in M0, or on 1.52.0, refuses a sealed
    cursor; its clients restart their paging. Nothing leaks.
11. **No length cap.** An incoming cursor of any length is base64-decoded and decrypted (about 20 µs
    for a typical cursor), as an unsealed one is parsed today; the application's HTTP limits bound it.
12. **Web Crypto required to seal.** A runtime without `crypto.subtle` (Node 18 without its flag, an
    insecure browser context) can't build the layer (`EDD-9197`); without the layer it runs as today.
13. **Operator tokens stay readable:** `rekey`'s resume token and `BlobGc.sweepStore`'s `startAfter`
    (D5).
14. **One refusal names a recorded plan mode.** After opening, the existing refusal for a cursor whose
    plan can't continue names the plan mode the cursor recorded, one of seven fixed names (§9.1).
