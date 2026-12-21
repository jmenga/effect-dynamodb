# Design: sealed page cursors (#309)

**Issue:** [#309](https://github.com/jmenga/effect-dynamodb/issues/309). Its constraints are the owner's
and are restated in §2. Its open questions ("Decisions for the design") are answered in §17 as
scoping decisions D1 to D30, each with a recommendation, the alternatives and why.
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
**Semver impact:** minor. The new module is opt-in. Unsealed cursor bytes, error unions and `R`
stay the same. The only request change from 1.52.0 is a plain count with a cursor (§10).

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

// The same from configuration: M2 while CURSOR_ACCEPT_UNSEALED is true, M3 once it is false
const FromConfig = CursorSealing.layerConfig({
  keys: { "2026-12": Config.Redacted("CURSOR_KEY_2026_12") },
  seal: Config.String("CURSOR_SEAL_KEY"),
  acceptUnsealed: Config.Boolean("CURSOR_ACCEPT_UNSEALED"),
})

const AppLayer = Layer.mergeAll(
  DynamoClient.layer({ region: "us-east-1" }),
  MainTable.layer({ name: "main" }),
  Sealing,
)
```

| Export | Type | Meaning |
|---|---|---|
| `CursorSealing.layer(options)` | `Layer<never>` | Imports the keys (async, Web Crypto), seals and opens one test cursor with each, checks deflate and inflate when `compress: true`, and provides the setting. A configuration or runtime it can't use is the defect `EDD-9197` when the layer is built (§9.2) |
| `CursorSealing.layerConfig(options)` | `Layer<never, ConfigError>` | The same, with a `Config` per field. Supply `keys` as a record of `Config<Redacted<string>>` or one `Config` of the whole record (`Config.Record` in effect 4.2), so adding or dropping a rotation key can be a configuration change. Omit `acceptUnsealed` or `compress` (both `Config<boolean>`) for the defaults below. When given, `seal` is a `Config<string>` that configuration alone can't leave unset. Moving from open only (M1) to sealing (M2) adds the field, a code change (accepting a `Config<Option<string>>` there would be additive later). A missing configured value is a `ConfigError`. An unusable setting is `EDD-9197` |
| `CursorSealing.disabled` | `Layer<never>` | Pins "no sealing" where it is provided: a client bound under it neither seals nor opens, whatever is ambient when it runs (§4) |
| `CursorSealing.status` | `Effect<CursorSealing.Status>` | The setting in force in the current fiber, without key material: `{ sealsWith: Option<string>, opens: ReadonlyArray<string>, acceptsUnsealed: boolean }` (§4.3) |
| `CursorSealing.Options`, `ConfigOptions`, `KeyInput`, `Status` | types | `KeyInput = Redacted<string> \| Redacted<Uint8Array>` |

```ts
type Options<K extends string = string> = {
  readonly keys: { readonly [id in K]: KeyInput }   // every listed key opens
  readonly seal?: NoInfer<K>                        // the key that seals; absent = open only
  readonly acceptUnsealed?: boolean                 // default: true without seal, false with it
  readonly compress?: boolean                       // default: false, affects sealing only
}
```

`seal` is typed from `keys`, so a typo is a compile error; the runtime check stays for `layerConfig`
and untyped callers. Nothing else changes: no `DynamoClient.make` option, no new combinator on a
query, no change to `Page`, `ListResult` or any error type.

## 4. The setting and how it travels

### 4.1 One reference, captured at bind

The setting is a `Context.Reference` (`effect-dynamodb/CursorSealing/Setting`) whose default is
"off". It travels the way `ConsumedCapacity.Reporting` does: captured at bind, read from the fiber
otherwise, and carried into a stream from where the stream is built.

- `DynamoClient.make` already captures its context at bind (`Capacity.detachContext(yield*
  Effect.context())`) and runs every bound operation under it. A setting provided where the client
  is bound is in that context, so the client keeps it, `disabled` included.
- A client bound with no setting in context reads the setting from the fiber each operation runs
  in, so an application can provide the layer around its handlers instead.
- Unbound paths (`Query.execute` on an `Entity.query`, `Aggregate` used directly) read the fiber.
- **A stream reads the setting where it is built.** `paginate` is the one terminal whose
  `prepared` (where a cursor is opened, §7 A1) runs later than the bound `provide`: `paginateInternal`
  returns `Stream.unwrap(prepared(...))`, which runs when the stream is consumed, in the consumer's
  fiber, outside the captured context. Of the four `prepared` calls in `Query.ts`, it is the only
  deferred one. Capacity already handles this for `Reporting` (`Capacity.operationStream` reads it
  where the stream is built and `Stream.provideService`s it to every pull), and an arbitrary reference
  is not carried by that. So `paginateInternal` reads the setting where its own effect runs and
  provides it to the deferred `prepared` the same way. Checked on effect 4.2.0 with a reference and a
  captured context: without this, `fetch()` reads the bound value and the stream reads the consumer's
  (a client bound with keys can fail to resume its own cursor through `paginate`); with it, a client
  bound with the setting (`disabled` included) keeps it, and one bound without it reads the
  consumer's, because a bound stream is built when it starts, in the consumer's fiber, under the
  bound `provide`. No "was it set" test is needed. An unbound `Query.paginate` pins the setting of
  the fiber that ran its effect, as it does for `Reporting` (named limit 17).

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

## 5. Crypto and compression

| Item | Choice |
|---|---|
| Primitive | AES-256-GCM, 128-bit tag, through `globalThis.crypto.subtle` only |
| Per-cursor key | HKDF-SHA256: IKM = the 32-byte key, salt = 16 random bytes, info = `effect-dynamodb/cursor/v1`, output an AES-GCM-256 key (`deriveKey`) |
| Nonce | 12 zero bytes. Each derived key encrypts exactly one cursor |
| Associated data | The envelope header's ASCII bytes, `s1.<kid>.`: binds the format version and the key id |
| Randomness | `crypto.getRandomValues`, as `DefaultCrypto` already uses for `SecureRandom` |
| Key import | `importKey("raw", bytes, "HKDF", false, ["deriveKey"])`: non-extractable, once, when the layer is built |
| Optional compression (OD3) | zlib deflate (RFC 1950) of the complete original plaintext before encryption, via `new globalThis.CompressionStream("deflate")`. After authentication, use `new globalThis.DecompressionStream("deflate")` to open form `0x03` |
| Cost | On Node 26 with a 210-byte cursor, Web Crypto took about 20 µs a seal and 19 µs an open (HKDF + AES-GCM), against 10.8 µs a seal for a direct AES-GCM key. A separate Node 26.13.1 run compared compression off and on with the same 210-byte GSI key (280 legacy characters, 330 sealed, 188 compressed and sealed). Across 12 rounds of 10,000 sequential calls per case, `sealPage` with deflate cost 1.60–1.85× as much as without it in the same round. Opening `0x03` cost 1.52–1.78× as much as opening the original form. Every reader of `0x03` pays for inflate, even with `compress` off. Nothing is sent |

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
but no `subtle`). The layer checks exactly what sealing uses: when it is built it imports each key
and then seals and opens one fixed test text with each (`deriveKey`, `encrypt`, `decrypt`; about
40 µs a key, once), so a runtime without `crypto.subtle`, without HKDF or without AES-GCM fails at
start-up (`EDD-9197`). A Web Crypto rejection after that, which those checks make an environment
fault rather than a configuration one, is the run-time defect of §9.3. Without the layer nothing
needs `crypto.subtle`.

**Compression is off by default.** With `compress: true`, the layer deflates and inflates a fixed
text at start-up, even in open-only mode. A second deflate must stop as soon as output exceeds a
zero-byte limit. This exercises `reader.cancel()`, the path a seal takes when compression doesn't
shrink the cursor. A missing stream, a failure or a changed result is `EDD-9197` at start-up.
Readers with compression off need no streams until they open a compressed cursor. At that point
a runtime that can't inflate dies with `EDD-9197` (§9.3). These are Web standards, independent of
the packed-storage compressors. The main entry imports no platform codec. Before enabling
compression, check the length side channel in named limit 20.

## 6. Envelope and size

```
s1.<kid>.<base64url, unpadded: salt (16) ‖ ciphertext ‖ tag (16)>
```

- `s1` is the format version. A later format takes `s2`.
- `kid` is the key id, `[A-Za-z0-9_-]{1,32}`, in the clear (it picks the key) and authenticated
  (it is in the associated data).
- The first byte of the plaintext identifies its form. It is encrypted with the payload.
  All four forms use the same envelope.
- Every character is in `[A-Za-z0-9._-]`: URL-safe, which the legacy cursor (`+`, `/`, `=`) isn't.

| Form | Bytes after the form byte | Rebuild after verifying the tag |
|---|---|---|
| `0x00` | Legacy cursor decoded by `atob` | `btoa` |
| `0x01` | Complete cursor text as UTF-8 | Decode UTF-8 verbatim |
| `0x02` | Decoded base64url payload following `v2.` | `"v2." + base64url` |
| `0x03` | zlib deflate of one of the above, **including its form byte** | Inflate once, then rebuild the inner form |

Sealing first builds `0x00` or `0x02` if the result rebuilds exactly, otherwise `0x01`. With
`compress` absent or false, that is the plaintext. With `compress: true`, use `0x03` only if
the deflated payload **plus** the outer form byte is strictly smaller. A tie keeps the original
form. A plaintext larger than the inflate limit stays in its original form so every emitted
cursor can be reopened.

Every mode that opens sealed cursors (M1 to M3) accepts all four forms regardless of `compress`.
Authenticate before constructing the inflater. Count output as it arrives, including the inner
form byte, and stop past 1 MiB (1,048,576 bytes). An over-limit or unknown inner form, including
another `0x03`, is the "doesn't open" refusal (§9.1). **The opened text is always byte for byte
the text the library would have emitted unsealed.** Everything downstream (`resume`, `resumeFanOut`,
the planners' `start`, `decodeKeyCursor`) sees 1.52.0's text and doesn't change.

**Size.** For n bytes after the outer form byte, the sealed length is `4 + |kid| + ⌈4(n + 33)/3⌉`.
For `0x03`, n is the size of the zlib stream. Without compression a legacy cursor is `4⌈n/3⌉`,
so sealing adds about 48 + |kid| characters. The first table has compression off.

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

**Measured sharded cursors.** These are character counts for the same positions in each column,
using key ID `k1` and Node 26.13.1's Web streams. The fixture in
`test/CursorSealing.compression.test.ts` uses 2,000 devices with deterministic 36-character IDs.
Each partition examines one row that the filter drops, so **every** position holds a key. The
short synthetic keys in the first table are a different example.

| Sharded v2 cursor | 8 partitions | 20 partitions | 64 partitions |
|---|---:|---:|---:|
| Unsealed | 2,890 | 7,114 | 22,602 |
| Sealed, compression off | 2,937 | 7,161 | 22,649 |
| Sealed, `compress: true` | 552 | 1,002 | 2,738 |

Key text and the runtime's deflate implementation affect the compressed lengths. The tests bound
the sizes and compare resume requests, leaving the exact compressed bytes to the runtime.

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
| A1 | `Query.startFrom` text, read by `prepared` (every terminal: `execute` / `fetch`, `collect`, `paginate`, `count`) → `resume` / `resumeFanOut` / planner `start` | accepts | Opened at the top of `prepared`, before `preparedNow`, so before any read a `prepare` step sends (`versions`' legacy-history probe) and before `resume`; the state carries the opened text. For `paginate`, under the setting captured where the stream was built (§4.1) |
| A2 | `list(key, { cursor })`, plain path (`decodeKeyCursor`) | accepts | Opened before decoding |
| A3 | `list(key, { cursor })` on a sharded list | refuses every cursor, `EDD-9051` | Unchanged: a sealed cursor is refused the same way, unopened |
| A4 | #305 (unmerged): `ListPlan.plannedCursorRefusal` | decodes raw text before the query exists | Opens first (§12.1) |

E1 to E4 cover every path that returns a page: `BoundQuery.fetch()` on entity index accessors,
`scan()`, `history()`, `versions`, `deleted.list`, `.within()` and `.zorder()`; collections (whose
`fetch` runs the same `Query.execute` under `collectionProvide`, and `groupCollected` passes the
cursor through); `Entity.fetch` / `scanFetch`; an unbound `Query.execute`; #305's planned list.
A1 covers every terminal. Every `count()` resumes from the same position as `collect()` and
`paginate()`, whether the cursor is sealed or unsealed. For plain queries and scans, `prepared`
sets `state.exclusiveStartKey`. Both the `Select: "COUNT"` loop and the loop that reads projected
attributes to exclude history rows send it as `ExclusiveStartKey` on their first request (§10).

`count` under `filterBy` prepares twice today (`countCore` calls `prepared`, then `collectCore`,
which calls it again), so it opens a sealed cursor twice: about 20 µs of local work on a rare path,
no request added or changed. Left as it is (named limit 15).

**The empty string keeps 1.52.0's outcome in every mode.** It is checked before anything is opened.
`Query.startFrom("")` returns the query as it is (no cursor on a fresh query; an earlier
`startFrom`'s cursor stays), so `""` never reaches `prepared` and is neither opened nor refused, M3
included. `list(key, { cursor: "" })` is refused with its existing `EDD-9094` sentence ("the cursor
is not one a list returned"), in M3 too, never with M3's "isn't sealed". The `startFrom` doc comment,
which says an empty string starts from the beginning, is corrected to say it leaves the query as it
is (D29).

Not emitters: `collect`, `paginate` and `count` (no cursor out); a sharded aggregate list (cursor
always `None`); vector search (`collect` only); `GeoIndex` searches; `EventStore` reads; `Batch`
and `Transaction`. `explain()` and `asParams()` don't read the cursor and still don't.

Internal callers that drop the cursor (`EventStore`'s `currentVersion` and `headAbove`, the latter
on the command path) run their `Query.execute` under `CursorSeal.withoutSealing`, an internal helper
that provides the "off" setting innermost, so they pay nothing (D4). `Query` is a public namespace,
so nothing new is exported from it: both internal helpers of this design (`withoutSealing`, and
`acceptingOpened` of §12.1) live in `internal/CursorSeal.ts`, which the barrel doesn't export.

**Structural coverage.** A guard test in the style of `capacity-guard.test.ts` resolves every import
of `internal/Cursor.js` in `src`, in any form: a namespace (`Query.ts`'s `Cursor.decode`), named
(`Aggregate.ts`'s `decodeKeyCursor`, `encodeKeyCursor`), aliased (#305's `decode as decodeCursor` in
`ListPlan.ts`) or a re-export. It fails on a file importing the module outside a file allow-list
(`Query.ts`, `Aggregate.ts`, and `internal/ListPlan.ts` once #305 merges), and on a call of
`decode`, `encodeV2`, `encodeKeyCursor` or `decodeKeyCursor`, under whatever local name it was
imported, outside the allow-listed functions (today seven sites, each behind the seal or the open). It
does the same for `CursorSeal.withoutSealing` and `CursorSeal.acceptingOpened` (the two `EventStore`
reads; the planned list of #305). So a new emitter, acceptor or bypass can't skip sealing unnoticed,
whatever its import looks like. It doesn't check `internal/CursorWire.ts`, whose base64 and wire
helpers the planners and `rekey`'s operator token use. Cursor text built from them on a new page
path outside `Query.execute` would not be noticed (named limit 19).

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
| empty string, `startFrom("")` | no cursor (starts from the beginning) | same | same | same |
| empty string, `list(key, { cursor: "" })` | `EDD-9094` (not one a list returned) | same | same | same |

The empty string is checked before anything is opened, so it keeps 1.52.0's outcome and sentence in
every mode (§7). Every refusal is before any request. A 1.52.0 instance given `s1.…` refuses it
through its own decode (`atob` throws on `.`): `EDD-9094`, nothing sent. That is the failure the
sequence avoids, and the worst a deploy that skips a step can do: those clients restart their paging.
Nothing leaks.

**Adoption.** Upgrade the library (M0, same cursor bytes). Deploy M1 to every instance. Then M2 (cursors
issued before sealing still resume). After the longest time a client may hold a cursor, M3.
Form `0x03` ships with the first sealing release. Once all readers can inflate (§5), changing
`compress` needs no additional rollout step. Readers still inflate outstanding cursors after it is off.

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

- An authenticated `0x03` whose output exceeds 1 MiB or whose inner form can't be rebuilt has the
  same "doesn't open" refusal, before any request. A runtime failure to inflate is a defect (§9.3).
- Nothing from the cursor is echoed: not its text, its kid, its length or any opened byte. The
  rejection of `decrypt` (`OperationError`, the tag didn't verify) is discarded, never kept as
  `cause`. Of the Web Crypto operations, only `decrypt` can fail because of the cursor.
  `deriveKey` takes any 16-byte salt, so its rejection is an environment fault (§9.3).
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
client that would refuse its own cursors); `importKey` failing; the test seal and open of a fixed
text with each key (§5) failing or not giving the text back. A non-boolean `compress` also fails.
When `compress: true`, the start-up deflate and inflate must return the fixed text unchanged.
A second deflate must cancel the reader when output exceeds the limit, just as a seal does
when compression saves no space. A rejected cancellation fails the build without retaining its cause.
As with `EDD-9182` for `ShardLayouts`, this catches a bad deployment at start-up.

### 9.3 Web Crypto or compression failing at run time (`EDD-9197`)

After a layer is built, a rejection of `getRandomValues`, `deriveKey` or `encrypt` while sealing, or of
`deriveKey` while opening, is a defect (`Effect.die`) whose message is the fixed sentence
`[EDD-9197] Web Crypto rejected a cursor seal (or open) after the layer's start-up check passed.`, the
Web Crypto error kept as its `cause` (it holds no key bytes, no cursor and no plaintext). Never a
fallback: a page whose cursor can't be sealed is not returned with an unsealed one, since that would
fail open exactly where sealing was asked for. Not a typed failure either: no error union widens, and
nothing the caller sent caused it. The start-up check (§9.2) runs the same operations, so this is
an environment fault (a runtime that withdrew Web Crypto, a broken polyfill), not a case to handle
(named limit 16). The registry row of `EDD-9197` covers both raise sites.

A failure of deflate while sealing or inflate after authentication is also a defect. This
includes a reader without `compress` whose runtime can't inflate. It returns no page. The fixed
`[EDD-9197]` message names the operation. The defect keeps the runtime's stream error as its
`cause`, exactly as thrown.

On Node 26.13.1, corrupt, trailing and truncated input to inflate each produced a `TypeError`
carrying a `code` (`Z_DATA_ERROR`, `ERR_TRAILING_JUNK_AFTER_STREAM_END` and `Z_BUF_ERROR`,
respectively), plus a fixed message or a nested zlib error (`errno`, `code` and a fixed message). A missing stream gives a `TypeError` naming the constructor.
Neither error includes input. The guarantee above for Web Crypto errors doesn't extend to
other runtimes or stream polyfills. If a stream error quotes its input, the defect's `cause`
could put cursor plaintext in application logs. The client never receives the defect and can't
trigger it by choosing input. Only authenticated bytes reach the inflater, and deflate accepts
any byte sequence (named limit 16).

## 10. Cursor bytes and resume requests

- In M0 and M1, `Query.execute` returns `executeCore`'s page object itself and `Aggregate.list` its
  cursor as encoded: the same bytes as 1.52.0. Pinned by a fixture generated once from the
  **published** 1.52.0 package (never from the branch, never regenerated) for every emitter E1 to E5.
- The only change to 1.52.0's requests is the fix for plain query and scan counts, which now resume from their cursor (1.52.0 counted from the beginning).
  With `startFrom(cursor)`, the first count request includes the cursor's `ExclusiveStartKey`.
  Later requests continue from DynamoDB's `LastEvaluatedKey`. Without a cursor, count requests
  stay byte-identical to 1.52.0's.
- A sealed cursor that opens leads to the requests its unsealed text leads to (asserted).
- No signature, error union or `R` changes. The `s1.` prefix check in M0 changes only the text of a
  refusal 1.52.0 already made: no legacy or v2 cursor starts with `s1.` (base64 has no `.`).

## 11. Capacity, spans and logs

- Nothing new is sent: sealing and opening are local. Consumed capacity is identical with sealing on
  or off; a refused cursor sends nothing, as today.
- Opening runs inside the terminal's existing operation scope (`Capacity.delegate("Query.execute")`,
  `Aggregate.list`'s operation), before its first request; sealing after its last. No new span, no
  new attribute. The library adds no cursor text, opened text or key to spans, logs or errors.
  A runtime's own stream error can quote its input (§9.3, named limit 16).
- The server side still sees the key it resumes from, as it must: the DynamoDB request's
  `ExclusiveStartKey`, and so anything that logs requests (SDK middleware, a decorated
  `DynamoClient`). An `onRequest` observer doesn't: its event carries the display form of the key
  condition (`lower`, `upper`) and `request`, a 1-based ordinal within the terminal call, never the
  start key. Sealing protects what leaves the server.
- The setting survives `Capacity.detachContext` (§4.1); no bind site is added.

## 12. Integration

### 12.1 #305 (aggregate list ranges, unmerged)

Read on `feat/305-aggregate-list-ranges` at `f5be109f` (1.52.0 base). #305's
`ListPlan.plannedCursorRefusal` runs `decode` (imported as `decodeCursor`) on the caller's raw text
before a query exists, so it would refuse every sealed cursor. Whichever branch merges second:

- **Planned path** (`plannedListQuery`, then `list`'s `route._tag === "planned"` branch). Open the
  cursor (operation `list`) under the client's setting, before `plannedCursorRefusal`: that open
  enforces the whole mode matrix of §8 (M3 refuses an unsealed cursor there, a key not held is
  refused there) and passes `""` through unopened to `plannedCursorRefusal`'s existing refusal. Hand
  the opened text to `Query.startFrom` and run the query under `CursorSeal.acceptingOpened`, an
  internal helper that provides, innermost, the same setting with unsealed text accepted, so
  `prepared` doesn't refuse the opened text under M3. Both terminals of that branch run under it:
  `Query.execute` (with a `limit`; its page is sealed on the way out, E1 to E4) and `Query.collect`
  (without one; no cursor out). Nothing else in the planned path emits.
- **Plain path.** The decode and the encode stay in `list` itself, not in `plainListCall` (which
  prepares the key and filter and is shared with `explainList`): A2 opens before `decodeKeyCursor`
  (`options?.cursor === undefined ? undefined : decodeKeyCursor(options.cursor)`), E5 seals
  `encodeKeyCursor(nextKey)`. The same two lines as on 1.52.0, in their #305 positions.
- **`explainList`** drops `cursor` from the options it describes, so it stays cursor-blind.
- **Tests** on the merged branch: a planned list resumed from a sealed cursor with a `limit`
  (`Query.execute`) and without one (`Query.collect`), in M2 and M3; an unsealed planned cursor
  refused in M3 by the list's own open, before `plannedCursorRefusal`; `""` refused with the planned
  list's existing sentence in every mode; the plain path's A2 / E5 cases of §14.

`asListErrors` rebuilds the error from `entityType`, `operation` and `cause`, which is all a
sealing refusal holds (§9.1): nothing is lost.

### 12.2 The workflow package

The workflow store pages its own rows and holds the cursors itself. They never reach a client. Four
places detect a page that didn't advance by text equality, and a sealed cursor differs on every seal,
so each would stop firing:

| Path | Check | Where the position lives |
|---|---|---|
| `Delivery` (`internal/Delivery.ts`, `page`) | `next === ticket.cursor` → reset | persisted on the ticket row |
| `Driver` sweep (`internal/Driver.ts`) | `pageEnd === position` → reset | persisted (`putCursor`) |
| `QueueStorage` traversal (the order walk) | `next === position` → `badWire` | in memory, the walk's loop variable |
| `QueueStorage` cleanup | `next === position` → `badWire`, and the slot's continuation dropped | in memory, the backend's `cleanupTurns` map |

All four read through the entities of the one client `bindStorage` binds (`DynamoClient.make`
appears once in the package's `src`; `QueueStorage` takes `storage.entities`), so one change covers
them: `bindStorage` binds its one client under `CursorSealing.disabled`, so the workflow's
cursors stay 1.52.0's text whatever the application provides. Its `invalidCursor` (operation
`query.startFrom`, cause starting `[EDD-9094]`) keeps matching, since refusals keep that shape.

## 13. Documentation

- New `guides/cursor-sealing.mdx`, backed by `examples/guide-cursor-sealing.ts`, and its sidebar
  entry in `packages/docs/astro.config.mjs`. The example covers the layer, modes, compression and
  its length risk, rotation, the status check and handling a refusal.
- `guides/queries.mdx` (Pagination): a "Sealed cursors" paragraph, the four refusal reasons in the
  `EDD-9094` paragraph, and "never compare cursors by text".
- `guides/aggregates.mdx` (list cursors), `guides/sharding.mdx` and `guides/zorder.mdx`: one line
  each, that sealing covers their cursors.
- `reference/api-reference.mdx`: a `CursorSealing` section; notes on `Page.cursor` and
  `ListResult.cursor`.
- `guides/upgrading.mdx` covers the count fix in every mode and the adoption sequence.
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
   held"), with zero requests recorded by the client itself (`mockDynamoClientLayer` counting every
   operation, or a capacity report's request count), never by `onRequest`, which neither carries the
   start key nor sees the reads a `prepare` step sends. One case is a `versions()` query on a
   partition holding legacy history (its `prepare` probes before the first observed request): zero
   calls.
4. **Wrong key:** same kid, other bytes: refused.
5. **Rotation:** M1 → M2 → M3 sequences over two keys; a cursor sealed with A opens after `seal` moves
   to B while A is listed, and is refused once A is dropped.
6. **Unsealed:** accepted in M1 and M2, refused in M3; a sealed cursor in M0 gets "sealed, no keys".
7. **No leak:** a refused terminal under a capturing `Logger` and `Tracer`; neither the cursor, the
   opened text nor the key (base64, base64url, hex) appears in any log line, span attribute, span
   event or `JSON.stringify` of the error; each cause equals one of the four sentences exactly.
8. **Construction:** each `EDD-9197` condition, `crypto.subtle` removed included, and a
   `crypto.subtle` stub whose `deriveKey`, `encrypt` or `decrypt` rejects (or whose `decrypt`
   returns other bytes) failing the build through the test seal and open.
9. **Filtered `maxPages(1)` empty page:** the issue's query returns no items and a sealed cursor that
   opens, and resuming reads on from the right key (the cursor is all the progress the client has);
   the over-read path (`cursorFromItem`) too.
10. **Every terminal.** Every `count()` resumes from the same position as `collect()` and
    `paginate()`, including planned, fan-out and `filterBy` counts. For plain queries and scans,
    compare the count with the length of `collect()` in every mode, with and without a filter
    and with retained history. Check the first `ExclusiveStartKey` and refuse a bad cursor
    before any request.
11. **Every emitter:** entity index, `scan()`, `history()`, a collection, `.within()` skip-scan,
    `.zorder()` jump, a sharded fan-out (`z` and `c` intact after opening), `Aggregate.list`
    legacy and v2; a sharded list refuses a sealed cursor with `EDD-9051`.
12. **Travel:** bound under `disabled` with sealing ambient → unsealed; bound with nothing, run under
    the layer → sealed; bound under the layer, run without → sealed; `status` reports each. The same
    for `paginate` streams consumed outside their binding context (§4.1): a bound entity accessor, a
    collection and the bound `Entity.paginate` helper, each bound under the layer and consumed in a
    fiber with no setting (resumes its own sealed cursor), bound under `disabled` and consumed under
    the layer (no opening: a sealed cursor is refused "sealed, no keys"), and bound with nothing and
    consumed under the layer (opens); an unbound `Query.paginate` takes the setting where its effect
    ran.
13. **Internal callers:** `EventStore` `currentVersion` / `headAbove` under sealing call
    `subtle.encrypt` zero times (a spy on `globalThis.crypto.subtle`).
14. **Workflow:** the store's client stays unsealed under an ambient sealing layer, and the tests of
    all four progress checks of §12.2 pass under it (in the workflow package): delivery's reset, the
    sweep's reset, the queue traversal's and the queue cleanup's `badWire` on a page that didn't
    advance, and cleanup resuming its in-memory continuation.
15. **Pinned bytes** (`test/CursorBytes152.test.ts`, `test/fixtures/cursors-1.52.0.json` from the
    published 1.52.0): every emitter's cursor and the requests for its first and next pages,
    with no setting, with `disabled` and in M1. Pin counts without a cursor too (§10).
16. **Same requests.** With compression on or off, a resume from a sealed cursor sends the requests
    of its unsealed text. `CursorBytes152.test.ts` compares every emitter with the published fixture.
17. **Capacity:** reports identical on and off (`ConsumedCapacity.coverage` cases unchanged).
18. **Guards:** `test/web-crypto-guard.test.ts`: no `src` file of any package imports `node:crypto`
    or `crypto`, and the repository's own import graph from each package entry (relative specifiers
    only, as `compression-subpath-guard.test.ts` walks it) reaches neither. Dependencies' own imports
    are outside it: the AWS SDK's are its own, and the sealing code reaches only
    `globalThis.crypto.subtle`. `test/cursor-sealing-guard.test.ts`: every import form of
    `internal/Cursor.js` and `internal/CursorSeal.js` resolved (namespace, named, aliased, re-export),
    the importing files and the codec calls of §7 only where allow-listed, with a fixture case for each
    import form.
19. **Run-time crypto failure (§9.3):** after a successful build, a `crypto.subtle` stub that rejects
    `encrypt` (or `deriveKey`) makes `fetch()` and `list` die with `[EDD-9197]`, no cursor
    returned and no unsealed cursor in any page; one that rejects `deriveKey` while opening dies the
    same way; one whose `decrypt` rejects is the "doesn't open" refusal. That error unions stay as
    they are is test 20's.
20. **Types** (`test/CursorSealing.types.test.ts`): `seal` naming a listed id compiles and a
    misspelt one is a `@ts-expect-error` (the `NoInfer` form); `layer` is `Layer<never>`,
    `layerConfig` `Layer<never, ConfigError>`, `disabled` `Layer<never>`, `status`
    `Effect<Status>`; every bound terminal (`fetch`, `collect`, `paginate`, `count`, an aggregate's
    `list`) keeps `R = never` and its 1.52.0 error union with the layer merged in, beside the existing
    `PageCursor.types.test.ts`.
21. **Empty string:** `startFrom("")` starts from the beginning in M0 to M3 with no refusal, and
    leaves an earlier `startFrom`'s cursor in place; `list(key, { cursor: "" })` is refused with its
    1.52.0 sentence in M0 to M3.
22. **Compression (OD3).** `CursorSealing.compression.test.ts` checks all three inner forms, a tie,
    the original bytes with compression off, readers in M1 to M3, authentication before inflation
    or any read, both sides of the 1 MiB limit, `layerConfig`, and the sharded lengths and resume
    requests in §6. The crypto and type suites cover start-up checks, runtime failures and both
    options' types.

Connected (`test/connected.cursor-sealing.test.ts`, DynamoDB Local): sealed pagination through an
entity index, a scan, a collection, `.within()`, `.zorder()`, a sharded index and `Aggregate.list`;
the filtered empty page; two clients with different settings over one table (rotation, M0 refusing a
sealed cursor); a tampered cursor refused with no request (the recording client or capacity report
sees none). For plain queries and scans, compare counts with the length of `collect()` from
the same sealed or unsealed cursor across multiple requests. An open-only client resumes compressed
query, sharded and aggregate pages. The example runs.

## 15. Codes

| Code | Raised | Condition |
|---|---|---|
| `EDD-9094` (existing) | terminals (`query.startFrom`), `Aggregate.list` (`list`) | gains the four sealing reasons of §9.1 |
| `EDD-9197` (new) | `CursorSealing.layer` / `layerConfig` at build or a terminal sealing or opening a cursor (both defects) | Invalid configuration or failed start-up seal and open, including the optional deflate and inflate check (§9.2). At run time a seal, key derivation or compression stream fails (§9.3). |

`EDD-9196` is taken by #308 on a branch in flight; `EDD-9197` is allocated in the registry by this
commit.

## 16. Out of scope

Binding a cursor to its query, partition or caller; application context or a pinned range in a cursor
(the application can seal its own `{ since, cursor }` token); `rekey`'s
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
**Why:** a cursor from `fetch()` can resume `collect()`, `paginate()` or any `count()`. All use
the position that `prepared` resolves.

### D3. Two choke points, plus a guard (in)
**Recommendation:** open at the top of `prepared` (for `paginate`, under the setting captured where
the stream is built, D7), seal in one wrapper in the public `Query.execute`, plus the two lines in
`Aggregate.list`; a guard test resolves every import form of the cursor codec and fails on a file
importing it, or a call of it, outside the allow-list. `count` under `filterBy` prepares, and so
opens, twice, as it prepares twice today (named limit 15).
**Alternatives:** seal at each encoder (`encodeCursor`, `cursorFromItem`, `plannedCursor`,
`fanOutCursor`) and open at each decoder, as the planners would then need to be async.
**Why:** the planners and `resume` stay synchronous and unchanged because they see the opened text;
four encoders and three decoders become two points, and the guard makes "none left out" structural.
A guard matching only `Cursor.x` calls would miss `Aggregate.ts`'s named imports and #305's alias.
Reusing `count`'s prepared state for its `filterBy` path would save about 20 µs on a rare path
and require restructuring the call to `collectCore`.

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

### D6. Opt-in sealing (in)
**Recommendation:** off by default in 1.x. A client seals when a sealing key is in its setting, opens
when any key is, and emits 1.52.0's cursor bytes without a setting. Counts resume in every mode.
**Alternatives:** on by default (impossible without an application key); a library-generated key per
process (breaks constraint 2: another instance couldn't open it); require keys in the next major.
**Why:** sealing needs a key only the application has. Whether the next major requires one is left to
that major.

### D7. The setting is a `Context.Reference` captured at bind (changed from the issue)
**Recommendation:** §4: a reference with an "off" default, captured by `DynamoClient.make`'s existing
context capture, read from the fiber otherwise, `CursorSealing.disabled` to pin off. No
`DynamoClient.make` option. A stream takes the setting where it is built: `paginateInternal` reads
it where its effect runs and `Stream.provideService`s it to the deferred `prepared`, as
`Capacity.operationStream` does for `Reporting` (§4.1).
**Alternatives:** the issue's "read from context as `BlobStore` and `Compression` are" (a service with
`serviceOption`); a `DynamoClient.make({ cursorSealing })` option.
**Why:** a service read with `serviceOption` can't express "off" for a client bound without it (the
workflow needs that pin, §12.2). The reference travels as `ConsumedCapacity.Reporting` already does,
needs no bind-site change, and keeps `R = never`. A make option would touch every overload of a file
#305 rewrites heavily. Without the stream capture, `paginate`'s `prepared` runs in the consumer's
fiber, outside the bound `provide`, so a client bound with keys couldn't resume its own cursor through
`paginate` (checked on effect 4.2.0); with it, a client bound without a setting still reads the
consumer's, since a bound stream is built where it starts.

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
**Alternatives:** let it seal and replace its four text-equality checks (delivery, sweep, queue
traversal, queue cleanup) by comparisons of opened text.
**Why:** its cursors never leave the server, so sealing protects nothing there, and its checks rely on
equal text. All four read through the one client `bindStorage` binds, so one line covers them, and its
stored rows stay 1.52.0's.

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
**Recommendation:** §9.2, the build including a seal and open of a fixed text with each key.
**Alternatives:** a typed error from the layer; checking lazily at the first seal; checking only that
`crypto.subtle` exists and the keys import.
**Why:** a key that can't be used is a deploy mistake, best found at start-up, as `EDD-9182` is for
`ShardLayouts`. `ConfigError` stays for a missing config value. A successful `importKey` doesn't show
that `deriveKey` to AES-GCM and `encrypt` / `decrypt` work (each can reject on its own), so the build
runs them once per key (about 40 µs a key), and the start-up guarantee is exactly the operations
sealing uses.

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
**Recommendation:** §12.1 (read at `f5be109f`), done by whichever branch merges second: the planned
path opens before `plannedCursorRefusal` under the full mode matrix and runs both its terminals
(`Query.execute` with a `limit`, `Query.collect` without) under `acceptingOpened`; the plain path's
open and seal stay in `list` itself, around `decodeKeyCursor` and `encodeKeyCursor`, not in
`plainListCall`.
**Alternatives:** make `plannedCursorRefusal` async and open there itself; a state flag set through a
new `Query.startFromOpened` (a new member of the public `Query` namespace).
**Why:** one opening per call, at the list's entry, and no new public export. `plainListCall` is shared
with `explainList`, which drops the cursor, so neither codec call belongs there.

### D23. No binding to the query, partition or caller (out)
**Recommendation:** out, per constraint 3.
**Alternatives:** #297's `bound` codec (the query's fingerprint in the associated data).
**Why:** the owner's call: detecting an edit is enough. The existing per-query checks still run after
opening.

### D24. No application context in the cursor (out)
**Recommendation:** out.
**Alternatives:** a `cursorContext` carried and authenticated in the envelope.
**Why:** the issue's suggestion stands: an application can seal its own `{ since, cursor }` token.

### D25. Opt-in compression before sealing (in via OD3)
A sharded cursor can exceed a URL budget, and the application can't compress the ciphertext
afterwards. Set `compress: true` to shorten the plaintext inside the seal (§§5–6). Every reader
opens the compressed form from the first release.

Compression is opt-in because the length can reveal matching text even within one key (named limit 20).
Padding to size buckets still exposes bucket boundaries. Recomposing keys from composites would
require parsing key text, which is ambiguous with `escapeKeys` off.

### D26. No language-service change (out)
**Recommendation:** none.
**Alternatives:** none.
**Why:** the plugin's hover shows key composition; a cursor holds no definition it could show.

### D27. Documentation (in)
**Recommendation:** §13.
**Alternatives:** a section in the queries guide only.
**Why:** rollout and rotation are operational steps that need their own page and a runnable example.

### D28. Test plan (in)
**Recommendation:** §14, unit, type and connected: zero requests asserted on the client itself (a
recording client or capacity report, never `onRequest`), `paginate` consumed outside its binding,
the four workflow progress checks, the run-time crypto failure and every import form in the guard.
**Alternatives:** none.
**Why:** each owner constraint gets a test that fails if it is broken, and each API promise (the
typed `seal`, `R = never`, unchanged error unions) a type test.

### D29. The empty string keeps its 1.52.0 outcome in every mode (in)
**Recommendation:** checked before anything is opened: `Query.startFrom("")` leaves the query as it is
(no cursor on a fresh query; an earlier cursor stays), never opened or refused, M3 included;
`list(key, { cursor: "" })` keeps its `EDD-9094` sentence in every mode, M3's "isn't sealed"
included. The `startFrom` doc comment is corrected to say an empty string leaves the query as it is.
**Alternatives:** treat `""` as an unsealed cursor (refused in M3 with "isn't sealed" on both paths);
make `startFrom("")` clear an earlier cursor.
**Why:** `""` holds no key, so sealing has nothing to protect in it, and an application that passes
`""` for "first page" (the doc comment's advice) must not break when it moves to M3. Changing what
`startFrom("")` does to an earlier cursor is a behaviour change outside this issue; the doc comment
promising "from the beginning" is the inaccuracy, and the fix is the comment.

### D30. Web Crypto failing after start-up is a defect, never an unsealed fallback (in)
**Recommendation:** §9.3: a rejection of `getRandomValues`, `deriveKey` or `encrypt` while sealing, or
of `deriveKey` while opening, is the defect `[EDD-9197]` with the Web Crypto error as `cause`; only
`decrypt`'s rejection is the "doesn't open" refusal.
**Alternatives:** return the page with its unsealed cursor; a typed failure (a new error-union member,
or a `DynamoError`); map every rejection to "doesn't open".
**Why:** a fallback fails open exactly where sealing was asked for; a typed failure widens every
terminal's union for a fault the start-up check (D15) already rules out in practice; and only
`decrypt` can fail because of the cursor, so calling a `deriveKey` fault "doesn't open" would blame
the client for the server's environment.

## 18. Owner decisions

Recorded 2026-12-21.

- **OD1 (D9): add the fail-closed option.** `DynamoClient.make({ ..., requireSealedCursors: true })` dies
  at bind with the defect `[EDD-9198]` when the cursor sealing setting in context where `make` runs has
  no sealing key (`CursorSealing.status`'s `sealsWith` is `None`: no layer reached the bind,
  `CursorSealing.disabled`, or an open-only setting). It checks the setting the client captures, so a
  client that passes binds sealing every cursor it emits. Without the option, `make` is unchanged, and
  `status` plus the guide's recipe stay as §4.3 describes. This is the one `DynamoClient.make` option
  the feature adds, on every overload, typed as `boolean`; D7's "no `make` option" is superseded for
  it alone (the setting still travels as the captured reference). It covers bound clients only: an
  unbound `Query` / `Entity` call reads the fiber's setting as before (named limit 5). Tests: binds and
  seals with a sealing key; dies with `EDD-9198` with no layer, with `disabled`, with an open-only
  setting, and with the layer provided into `DynamoClient.layer` (the §4.3 trap); `false` / absent
  binds as today; the types accept it on every overload. The guide's §4.3 recipe leads with it.
- **OD2: every other decision, D1 to D8 and D10 to D30, is approved as recommended.**
- **OD3 (reopens D25, from the review comment on #311): opt-in compression inside the seal step.**
  Sealing makes the cursor ciphertext, so an application can no longer compact it afterwards; a
  20-partition sharded cursor (about 8 KB sealed) no longer fits a URL. So:
  - **A fourth plaintext form, `0x03`:** `0x03` ‖ zlib `deflate` (RFC 1950, `CompressionStream("deflate")`,
    chosen over `deflate-raw` because every runtime with `CompressionStream` has it) of the plaintext
    today's forms build (its form byte and bytes). Opening verifies the tag first, then inflates, then
    rebuilds the text exactly as for that inner form, so the opened text is still byte for byte the
    unsealed text and nothing downstream changes. Inflating stops past 1 MiB of output and that cursor
    is refused as "doesn't open" (`EDD-9094`); it is defence in depth only, as only the application's
    keys can produce a form `0x03` body.
  - **Opening always accepts `0x03`,** with or without the option, in every mode that opens. This fixes
    the wire format in the first sealing release, so turning compression on later needs no new
    read-side-first step.
  - **Sealing with it is opt-in:** `CursorSealing.layer({ ..., compress: true })` and `layerConfig`'s
    `compress` (a `Config<boolean>`, absent = false). Off (the default), sealing builds exactly the
    plaintext forms it builds without the option. On, seal deflates and uses `0x03` only when the result
    is strictly smaller than the uncompressed plaintext.
  - **Runtime:** `CompressionStream` / `DecompressionStream` are Web standards, so the main entry still
    never imports `node:zlib` and `R` stays `never`. With `compress: true` the layer's start-up check
    also deflates and inflates a fixed text, and a failure is the defect `EDD-9197`. Without it, a
    runtime that can't inflate fails opening a `0x03` cursor as the run-time defect of §9.3 (`EDD-9197`
    with the error as `cause`), never as an unsealed fallback.
  - **Length side channel (named limit 20, amended after security review).** Leave compression off
    when caller-chosen text and hidden key text can land in the same cursor. Matches can change the
    sealed length across positions in a sharded cursor or between composites of a single key.
    A legacy cursor holds the whole `LastEvaluatedKey`, even if a filter dropped the row or
    `.select()` omitted part of it. On a 20-partition cursor, a full match changed the length by
    a few bytes with about ±10 bytes of noise. On one GSI key, a full match, a half match and no
    match gave three distinct length ranges (measurements in limit 20). The v2 fingerprints are
    hashes, so choosing `.within()` bounds alone can't supply the text to compare.
    Padding to size buckets was considered and rejected (boundary probing defeats it), as was a
    compact form recomposing keys from composites (it needs key text parsed, which the library never
    does and which is ambiguous with `escapeKeys` off).
  - **Tests:** each inner form round trips through `0x03` to the same text; seal picks `0x03` only when
    smaller; `compress` off never emits `0x03`; a layer without `compress` opens a `0x03` cursor; a
    20-partition sharded cursor sealed with `compress` is under a pinned length; an altered `0x03`
    cursor is refused with `EDD-9094` before inflating and before any request; an over-cap inflation is
    refused; a resume from a `0x03` cursor sends the requests of its unsealed text; the start-up check
    failing gives `EDD-9197`; `layerConfig`'s `compress` and the types.

## 19. Named limits

1. **Tamper detection only.** A sealed cursor isn't bound to its query, partition or caller: a client
   can hand any cursor it was given to any query. The existing checks apply after opening, as they do
   to an unsealed cursor.
2. **Sealed text differs on every seal.** The same position seals to different text each time; never
   compare cursors by text (why the workflow, whose four progress checks compare text, is pinned
   unsealed).
3. **No expiry.** A sealed cursor opens for as long as its key is listed; key rotation is the only
   lifetime.
4. **The key id and the length are visible.** The kid is in the clear, and the length reveals how
   many bytes went into encryption, after compression if used (see limit 20).
5. **Fails open, unless required.** A client that never sees the setting emits plaintext cursors
   silently. `DynamoClient.make({ requireSealedCursors: true })` (OD1) makes a bound client die at bind
   instead; an unbound `Query` / `Entity` call has no such check, and `status` plus the guide's recipe
   are the check there (§4.3).
6. **The per-key bound.** About 2^48 seals a key for a 2^-33 chance of one salt collision, which would
   expose only the two cursors sharing it.
7. **Key material in memory.** A `Redacted` string can't be wiped; the imported `CryptoKey` is
   non-extractable, but the caller's text stays until collected.
8. **The server still sees the key.** DynamoDB requests carry `ExclusiveStartKey` as before; an
   application that logs requests (SDK middleware, a decorated `DynamoClient`) logs the key. An
   `onRequest` observer's event doesn't carry it (§11).
9. **The window keeps today's forgery surface.** In M1 and M2 an unsealed cursor a client crafts is
   accepted, as on 1.52.0, within what the query reads.
10. **A skipped rollout step restarts paging.** An instance in M0, or on 1.52.0, refuses a sealed
    cursor; its clients restart their paging. Nothing leaks.
11. **No input length cap.** The application's HTTP limits bound incoming cursor text. The 1 MiB
    limit applies only to the output of inflating an authenticated `0x03` (§6).
12. **Web Crypto required to seal.** A runtime without `crypto.subtle`, or whose `crypto.subtle`
    lacks HKDF or AES-GCM (Node 18 without its flag, an insecure browser context), can't build the
    layer (`EDD-9197`, found by the start-up seal and open); without the layer it runs as today.
13. **Operator tokens stay readable:** `rekey`'s resume token and `BlobGc.sweepStore`'s `startAfter`
    (D5).
14. **One refusal names a recorded plan mode.** After opening, the existing refusal for a cursor whose
    plan can't continue names the plan mode the cursor recorded, one of seven fixed names (§9.1).
15. **`count` under `filterBy` opens twice.** It prepares twice today (`countCore`, then
    `collectCore`), so a sealed cursor is opened twice there: about 20 µs more local work, no request
    added or changed (§7).
16. **Web Crypto or compression failing at run time is a defect.** A failed seal, key derivation,
    deflate or inflate dies with `[EDD-9197]`. This includes an open-only reader that can't inflate.
    No page or unsealed cursor is returned (§9.3). A stream failure retains the original error
    as `cause`. On Node 26, inflate failures gave a `TypeError` with a `code`, plus a fixed message or a nested zlib error, and a
    missing stream gave a `TypeError` naming the constructor. Neither included input. Other
    runtimes or polyfills could quote input in `cause`, exposing cursor plaintext in application
    logs. The client never receives this error and can't trigger it with input. Only authenticated
    bytes reach the inflater, and deflate accepts any bytes.
17. **A stream keeps the setting where it was built.** A `paginate` stream opens its cursor under the
    setting in force where the stream was built: a bound one under its binding's (or, bound without
    one, the consuming fiber's, where a bound stream is built); an unbound `Query.paginate` under the
    setting of the fiber that ran its effect, even if another fiber consumes it, as for `Reporting`
    (§4.1).
18. **A cursor refusal comes first.** `prepared` opens the cursor before a refused builder's own
    refusal is reported. So a query refused for a key value no key can hold (`EDD-9096` and the
    like) that also carries a cursor which doesn't open fails with the cursor's `EDD-9094` refusal,
    where 1.52.0 reported the key's. Both are `ValidationError`s, and nothing is sent either way.
19. **The guard checks the codec and skips the wire helpers.** `internal/CursorWire.ts` (base64,
    base64url, wire keys) is imported by the codec, the seal, `RangePlanner` and `Rekey` without a
    guard. A new page path must return its cursor through `Query.execute` or call
    `CursorSeal.sealPage` itself. The guard can't see one that builds text from the wire helpers.
20. **The length side channel.** With `compress: true`, matching key text can shorten a sealed
    cursor. A caller who chooses some of that text and pages repeatedly can see length changes
    even though the keys are encrypted. On a 20-partition sharded cursor, the measured difference
    between no match and a full match across positions was a few bytes, with about ±10 bytes of noise.

    A plain cursor can expose matches within one key. The legacy encoding preserves the whole
    `LastEvaluatedKey`, including all table and index key attributes of the last row DynamoDB
    evaluated. A filter may have dropped that row or `.select()` may have omitted the hidden value.
    Deflate compresses the form byte and the key's JSON together. In a GSI example, the index sort
    key held a label the caller wrote and the table partition key held a hidden ticket ID.

    In 60 trials per case on Node 26.13.1 with `CompressionStream("deflate")`, the three byte
    ranges for each ID type didn't overlap. Length revealed how much of the caller's guess matched.

    | Hidden ticket ID | Full match (zlib bytes) | First half matches (zlib bytes) | No match (zlib bytes) | Sealed characters, full vs no match |
    |---|---:|---:|---:|---:|
    | 16 hex characters | 99–101 | 107–110 | 111–116 | 185 vs 202 |
    | 36-character UUID | 119–121 | 130–133 | 140–142 | 211 vs 238 |

    The v2 fingerprints of planned and sharded queries are FNV-1a-32 hashes. The cursor doesn't
    carry `.within()` bounds as text, so choosing those bounds alone can't supply the guess.

    Leave compression off when caller-chosen text and text the caller wasn't given can land in
    one cursor, either in different positions of a sharded cursor or in one key whose composites
    mix a value the caller wrote with one they can't see.
