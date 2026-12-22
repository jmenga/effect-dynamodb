# Design: purging an event stream (#308)

**Status:** accepted 2026-12-20 (§10 records the owner's decisions), revised after an adversarial
review (§13 gives each finding's disposition).
**Decision asked for:** add `stream.purge(streamId, options?)` to `EventStream` and
`BoundEventStream`: it deletes one stream's events, snapshot and command sentinels and frees
their offloaded objects, bounded and resumable, behind the seal `append` already checks. A
purge token binds each delete to that fence.
**Base:** `v1.52.0` (`3be3a777`). Line numbers in this document are at that commit.
**Refers to:** #179 (offloaded storage). Entity purge is `docs/designs/blob-offload.md` §11.6;
the seal this design borrows is `docs/designs/stream-seal.md`.

**Terms.**

- **Head `H`:** the newest event row of the stream. **Oldest `L`:** the oldest event row
  (`1` on a stream nothing has purged).
- **Cooperative writer:** an append the seal stops (`stream-seal.md` §5): the default
  contiguity check at `expectedVersion > 0`, any append at `0`, and `headProof: "snapshot"`,
  from a release that knows the seal (1.33.0 or later). **Non-cooperative:**
  `headProof: "none"`, `headProof: { additionalItem }`, an older release, a writer outside
  `append`.
- **The marker:** `__edd_sealed__`, the attribute a sealing append writes (`SEALED_ATTRIBUTE`,
  `EventStore.ts:1793`).
- **Fence:** the marks that stop cooperative writers, plus one random purge token
  (`__edd_pt__`) shared by the marked rows (§4.2). A token on the oldest event identifies a
  **purge in progress**, even when the stream has only one event. A sealing append writes
  the marker alone.
- **Retired:** a row of a stream a purge has fenced. From the fence's commit the stream is
  destroyed piece by piece, and a retired row can lose its objects before the row goes (D26).
- **Piece:** the rows one transaction deletes: at most 99 (`TRANSACT_WRITE_ITEMS_LIMIT − 1`),
  contiguous events in ascending order or command sentinels, sent with one check that the fence
  still stands (§4.4).
- **Own / foreign version, in-flight age:** as in `blob-offload.md` §11.2 and §11.4. A
  version is the stream's own when its key's partition and family hashes are the ones this
  table computes; the in-flight age is `maxUploadAge` + 15 minutes.

## 1. Guarantees

**Promised.**

1. After a call that reports `complete: true` and `recreated: false`, its final consistent read
   found no event, snapshot or command sentinel of the stream id in its partition. Each piece,
   including the closing, freed every own version its rows named before deleting the rows,
   regardless of age. With `deleteForeign: { fromTables: [source] }` throughout, this includes
   pinned foreign versions whose keys match the same row and attribute under a named source
   table in the calling region's store (D14, L11, L18). Other foreign refs stay in the report.
   A consistent `read`, `readFrom`, `readLatest`, `currentVersion` or `readSnapshot` made
   after it, with nothing written to the id since, answers as for a stream that never existed.
2. From the fence's commit to the closing transaction, no cooperative writer lands an event.
   Each piece is one transaction, so the fence is whole between requests. A `writeSnapshot` that
   replaces the fenced snapshot can let a `headProof: "snapshot"` writer through (L2). The
   token keeps an earlier purge from removing a later fence, even at identical versions.
   While the fence holds, §4.8 gives `StreamSealed` at the head and the version below it,
   `VersionConflict` elsewhere and `StreamSealed` on reload. The `commandHandler` refuses before
   `decide`. On an offloading stream, a load that meets a retired row whose object went first
   fails with the store's error instead (L5).
3. By default purge leaves objects named by rows outside the fence alone. This covers rows
   of another stream id, another member or a stream begun under the id after the purge closed.
   Opting into `deleteForeign` can also delete the corresponding versions in a named
   source table, even if the source still uses them (D14, L11).
   The fence protects fresh uploads made by a replacement stream.
   After reading a row's pointer, the call must see its own fence token again before deleting
   that version (D27). For strays it must see event 1 absent. It can also delete a version
   when the store lists it, no row of the partition references it, and it is
   older than the in-flight age. A retired row can name a deleted version until the purge
   finishes (D26, L5).
4. A purge interrupted anywhere (a failure, a timeout, an interruption, `maxRows`) finishes when
   called again with the same foreign deletion policy. Remaining rows still hold their
   pointers, even if the versions have gone. Once a call has seen or committed
   a fence it stays with that token. It leaves a replacement alone and reports `recreated`,
   even if the replacement is sealed or another purge has fenced it (D28, D32).
5. `append`, `appendOp`, `commandHandler`, `writeSnapshot` and every read send exactly the
   requests they sent at `v1.52.0`. The fence adds no read, write or condition to them.
   `commandHandler`'s one change is in what it computes: a load that shows a seal is refused
   before its events are folded (D30).
6. Only the stream's rows are deleted: rows of its partition with one of its three types, in
   their sort-key ranges (D10). Foreign versions are kept and reported by default. The opt-in
   deletes only the exact versions eligible under D14 and never lists a foreign prefix.
7. A stream that doesn't offload needs no `BlobStore`, and is purged under either
   `escapeKeys` setting.
8. A `VersionConflict` from `expectedVersion` means the call wrote nothing, to the table or the
   store (D5). The first write is the first table write committed or store `delete` sent.

**Not promised** (each is a named limit in §9).

- A non-cooperative writer is not stopped (L1). An old token on a stray snapshot or
  a head above a gap can block later purges after id reuse (L2, L4).
- A failed purge is not undone. Once the fence commits, the stream is retired and the only
  recovery is to finish the purge (D26, L5).
- Projections, read models, their tombstones and outbox items are not touched, and their change
  feed consumers must be past the stream before it is purged (L6).
- Mid-purge, readers see a sealed stream with a gap, and the head (or a lagging snapshot's version)
  reads as its seal (L7).
- Rows of the stream stored under another key text are not found, and on a table not rekeyed
  after an `escapeKeys` change the partition can hold another id's rows, which purge deletes as
  `read` returns them (L8).
- Backups, point-in-time recovery, exports and the DynamoDB stream's 24-hour records
  keep what they hold until they expire. S3 replicas keep their versions until a purge or sweep in that region
  frees them (L9, L18).
- A call that has yet to see or commit a fence targets the stream it finds (L12, L17).
- A young version no row named is left for the sweep or a later call (L10).
- Command idempotency doesn't survive the purge: its sentinels are the stream's rows (L14).
- The store step at the end isn't bounded by `maxRows` (L16).
- Eventually consistent reads can return a deleted row for a moment after the purge.

## 2. Scoping decisions

| # | Decision | Verdict | Recommendation | Alternatives | Why |
|---|---|---|---|---|---|
| D1 | Operation and placement | **in** | `stream.purge(streamId, options?)` on `EventStream` (`R = DynamoClient \| TableConfig`) and `BoundEventStream` (`R = never`), as the issue suggests. | A `BlobGc` operation; a table operation (`db.tables.T.purgeStream`). | The stream knows which rows and object versions belong to each piece. `BlobGc` frees objects and never deletes rows. |
| D2 | What stops an append while the purge runs | **in** | The marker that `append` already checks stops writers. The opening transaction marks the head `__edd_sealed__ = true`, a distinct oldest event `false` (preserving a real seal) and any snapshot `true`. It also writes the purge token (D32) and checks event `H + 1` is absent (§4.2). | (a) No fence, a documented limit. (b) A new purge attribute every append checks. (c) Delete with no marks, head down or oldest first. (d) A placeholder row at `H + 1`. (e) rekey's move pattern alone (mark event 1). | (a) leaves a hole any stale writer refills, and a head-down purge reuses versions. (b) changes every append's request, which this design must not (§1.5). (c) fails as §4.3 shows. (d) stops even `"none"` writers at the head, but reads that take the newest row (`currentVersion`, a `Limit: 1` head read) and the change feed would meet a row that isn't an event. (e) `__edd_moved__` is rekey's own guard, and no append reads it. The shape of rekey's flip (one transaction conditioned on the head + 1 being absent) is kept. |
| D3 | `true` on the head, `false` on the oldest event | **in** | The head's `true` is a seal: a racing writer gets `StreamSealed`, and loads report the seal. The oldest event's `false` fails the contiguity check (`attribute_not_exists(#sealed)`) but is not read as a seal (`=== true`, `EventStore.ts:3811`, `5856`; `sealedVersionOf`, `1849`). | `true` on both; another value on the head. | With `true` on the oldest event, readers take the oldest marked event as the seal (`5854–5857`), so every load would report a seal at version 1 and log events past it. Any value but `true` on the head makes a racing writer's failure a `VersionConflict`, which `commandHandler` retries until its schedule ends. At the base release, only `EventStore.ts` reads this marker. Reads and `sealedVersionOf` check its value. Append conditions and rekey's flip check its presence. The flip tests the head (`6680–6683`), which carries `true`. |
| D4 | What a writer sees | **in** | During the purge: `StreamSealed` at the head, at the version below it (its first put lands on the head) and at the snapshot proof; `VersionConflict` elsewhere, then `StreamSealed` on reload; the whole matrix is §4.8. After it: an append at version 0 creates a new stream. A call that saw the old fence leaves the new stream and reports `recreated` (D28, D32). `StreamSealed`'s JSDoc and the seal guide say a purge in progress seals the stream for good, and the id is free once the purge completes. | Refuse appends to a purged id for ever (a tombstone row). | A tombstone is a row left behind by a purge that is meant to leave nothing, and every append would have to check it. |
| D5 | Optional `expectedVersion` | **in** | Compared with the head before the call writes anything, on each pass until its first committed table write or first store `delete` sent: a different head is `VersionConflict { expectedVersion, actualVersion }`, with nothing written by that call. Not compared on a purge in progress, nor on a stream with no event, nor after the call's first write (a retry after a later lost race doesn't compare). | Compare on every read, after the call's writes included; none (always purge what is there). | A caller can refuse to start purging a stream that moved. Once fenced, the stream is retired whatever the caller passes (D26), so refusing to go on saves nothing, and a non-cooperative straggler landed above the fence would refuse every later call. Comparing only before the call's first write is what keeps "nothing written" true (§1.8). |
| D6 | The order rows are deleted in | **in** | Fence the stream. Delete events `L + 1 … H − 1` in ascending order, piece by piece, then command sentinels. Close by deleting the oldest event, the head and the snapshot in one transaction, guarded as read. Check that `H + 1` is absent. If the last read found no snapshot, check that its key still holds no row of the stream's snapshot type (§4.4). | Head down; oldest first, ends included; descending middle. | Ascending keeps one invariant all the way: every event left unmarked has its successor. No cooperative writer can then land. The ends go last because they carry the fence, and one transaction makes the stream disappear at once. |
| D7 | Pieces by `TransactWriteItems` | **in** | One transaction per piece: at most 99 deletes (contiguous ascending events, or sentinels) and one `ConditionCheck` that the oldest event still holds the mark and token the call saw (§4.4). | `BatchWriteItem`, 25 deletes a request, unprocessed items retried (`Entity.purge`'s, `Entity.ts:17978–18044`). | A batch's deletes land in no set order, and an unprocessed item can stay while its successor is gone, through the backoff and, when retries run out, until the next call. In that hole a writer at an unmarked event with no successor passes its contiguity check and lands as many events as the hole is wide, with its `additionalItems`, a sentinel and an unconditional inline snapshot replacing the fenced one: an `expectedVersion` taken from a lagging read model is enough, no stream load needed. One transaction per piece keeps §4.3's invariant at every moment, and its check binds the piece to the fence, so a stale call can't delete rows under a different fence (D32). Cost: a transactional delete costs twice the write units of a plain one, on a rare operation, in a quarter of the requests; a `TransactionConflict` with a writer touching the oldest event is a lost race (D23). |
| D8 | Objects before rows for every named version | **in** | Select every named own version, even a young one, plus the foreign versions D14 permits. When there is at least one, confirm the guard (D27) and wait for `BlobStore.delete` to succeed before sending the row transaction. This includes the closing and strays. A version already gone counts as deleted. | Rows first, then a listing or a sweep. | An interruption can leave some versions gone, but their pointers survive until the transaction. A retry reads the pointers without loading the objects and can repeat the idempotent delete. A listing after row deletion cannot find foreign versions, a store may lack `list`, and the age rule would retain young uploads. Retired rows can be unreadable until completion (D26, L5). |
| D9 | The store step | **changed from issue** | A call reaches the end when its closing committed, it cleared the strays of a stream with no event, or it found the fence gone. On a store with `list`, take `now` first, then make one consistent read of the whole partition, paged to the end, for the refs `R` any row holds. List the stream's own family under the current prefix and each earlier prefix an own pointer on a deleted row named. Delete each listed version outside `R` that a row this call deleted named or that is older than the in-flight age at `now`. With or without `list`, finish with the final consistent read of the stream's rows (§4.5). No live-row bracket. | The issue's confirm-read bracket (a `GetItem` of the live row before and after). | A stream has no live row to bracket: after the closing transaction there is none, and the stream sweep already reads a stream's partition unbracketed (`BlobGc.ts:1297`), since events are immutable and a snapshot write uploads afresh, so no row can come to hold an existing version. Taking `now` before the reference read keeps a row written during a long read from losing its upload. The final read does the bracket's other job: a row that appears meanwhile is seen. |
| D10 | What the stream's rows are | **in** | What its reads select: rows of the stream's partition with one of its three types (`<stream>.event`, `<stream>.snapshot`, `<stream>.command`), in their sort-key ranges. A stream index's attributes are on its event items and go with them. | Every row of the partition. | Delete by stream id, never by partition (the issue): another member's rows can share a partition key text, and their rows are theirs. |
| D11 | An own-row check | **out** | None: purge deletes what reads select, as every operation addresses what the current key text composes. | rekey's `streamKeys` readings: refuse a row none of whose readings composes the partition key (the first draft's `[EDD-9197]`); an exact comparison of the stored `streamId` text. | No operation checks whose row it finds (CLAUDE.md "Nothing is promised until `rekey` finishes"): on a table switched to `escapeKeys: true` and not rekeyed, `read` returns another id's rows from the partition and `append` conflicts with them, and purge deletes the same rows (L8). `streamKeys` composes under the 1.36, 1.37 and escaped schemas, machinery that belongs to `rekey` alone, and it answers `"ambiguous"` where readings disagree. An offloading stream can't meet such rows: offloading requires escaped text, and `rekey` refuses to move a pointer row. The guide says to run `rekey` to completion first. |
| D12 | Projections, read models, tombstones, outbox items, head-proof records, `loadState` records | **out** | Not touched. The guides give the order: append a closing (erasure) event with `seal: true`, mapped to the projection's `removal`; wait until every consumer of the table's change feed has acknowledged its checkpoint past the stream's last record (not only until projection rows show the head) and command redeliveries have stopped; delete or reset any head-proof record; then purge. | Purge drives the projections' `removal`. | Purge doesn't know which projections read a stream: they're separate definitions, often on other tables or services. Projections take `INSERT` records only (`EventProjection.ts`), so a purge's `MODIFY` and `REMOVE` records don't reach them. A record delivered again after its event is purged fails, even one already applied, since an eager projection decodes before it checks what was applied (L6). |
| D13 | Rows under another key text | **out** | Not found: purge reads the partition the current setting composes, as every operation does (CLAUDE.md "Nothing is promised until `rekey` finishes"). The guide says to run `rekey` to completion first. | Look under every form too. | A second read under other texts is the fallback the key-text contract forbids. An offloading stream can't have such rows, since offloading requires escaped text and `rekey` refuses to move a pointer row. |
| D14 | Foreign versions | **in** | Keep and report them in `foreign` by default. With `deleteForeign: { fromTables: [source] }`, require a nonempty version id and an exact match between the trailing `HASHED_KEY_BYTES` of the key and `BlobKeys.objectKey("", target)` for one named physical table. Use the row's stored partition and sort keys, `STREAM_FAMILY_SK` and the attribute holding the pointer (`data` or `state`). Only the leading prefix can differ. Delete just that pinned version through the current store. Count successful deletes in `versions.deleted`, including absent versions. Report skipped refs in `foreign`. Never list a foreign prefix. | Accept any key ending in three hashes. | A planted pointer can have valid hashes for another table, stream, row or attribute. The full match restricts deletion to the named sources and the corresponding field (L11). An empty version would omit `VersionId` on S3 and add a delete marker. |
| D15 | A store without `list` | **in** | Only the versions selected by D8 are deleted. Nothing else is found. | Refuse to purge an offloading stream on such a store. | Matches `Entity.purge` (`GcSupport.purgeVersions`). The versions rows name are all of a healthy stream's objects. |
| D16 | Streams that don't offload | **in** | A stream that stopped offloading requires a `BlobStore` only to delete selected versions (D8). If no store is present, fail before deleting their rows. A piece that retains all its refs needs no store, but any pointer still prompts the final own-family cleanup when a store with `list` is available. A missing required store or a store failure is a `ValidationError` caused by the `BlobStoreError`. | Delete such rows and leave their objects; let the `BlobStoreError` through. | Leaving objects contradicts "gone by request". A `ValidationError` caused by the store's error is what a read of such a row already gives (`EventProjection.ts:579–585`), and it keeps a non-offloading stream's error channel as it is (`StreamWriteErrors<TOffloaded>` has no `BlobStoreError` there). |
| D17 | Bounded and resumable | **changed from issue** | `maxRows`, the most rows a call deletes in pieces (middle events, sentinels, and the strays of a stream with no event). The fence, the closing transaction (at most three rows) and the store step don't count. No cursor: each call reads where the stream stands, and the fence is the state. A caller can also bound a call by time (`Effect.timeout`), since an interrupted call is safe (§1.4). | The issue's `maxEvents`; a cursor in the report. | Command sentinels are rows too, and each costs a write. A cursor would be a second record of the progress the table already holds. Since nothing a caller passes says where to start, it can't widen a purge or skip a row, and replaying a call is just another call. |
| D18 | When `complete` is `true` | **in** | When the call reaches the end (D9) and the final read finds no rows of the stream, or finds event 1 after closing or losing the fence. Event 1 means `recreated: true`, including when a stray token blocks a purge (L2, L4). Rows remaining without event 1 mean `complete: false`. Young unnamed versions left for the sweep count in `versions.retainedYoung` and allow completion. | `true` only when the store holds nothing of the stream either; `complete: false` for a re-created stream. | A caller looping on `complete` must not go on to purge a stream someone began after the purge closed, so a re-creation ends the purge and says so. A young unnamed version can be a racing upload of a writer creating the stream anew, which no purge may delete. `Entity.purge` leaves the same versions. |
| D19 | The report | **in** | `{ complete, recreated, rows: { events, snapshots, commands }, versions: { listed, deleted, retainedYoung }, foreign }`, counted for this call as processed (§3.3). | A `SweepReport`; a field naming the call that committed the closing. | A `SweepReport`'s `marked` and `busy` mean nothing here, and it has no row counts. The names follow `SweepReport` where they mean the same. Which call closed shows in the requests, and nothing a caller does depends on it. |
| D20 | Errors and requirements | **in** | Error channel: `DynamoClientError \| ValidationError \| VersionConflict \| TransactionCancelled \| StreamWriteErrors<TOffloaded>`. An offloading stream with no store dies `[EDD-9115]` at first use (and `EventStore.bind` at bind), as every stream operation does through `checked`. Escaped text is checked before anything is read (D31). One `Capacity.operation` entry point, `EventStream.purge`, with a case in `ConsumedCapacity.coverage.test.ts`. | `Entity.purge`'s typed `BlobStoreError` (`NotProvided`). A new tagged error. | A stream's operations share one store check, and purge is one of them. Every outcome is an existing error: a moved head is the `VersionConflict` a stream already raises, a refusal is a `ValidationError` with a code, and a transaction still cancelled by throttling after the backoff, or cancelled for another non-race reason the diagnosis doesn't name, is the `TransactionCancelled` `append` and `transactWrite` report. |
| D21 | New diagnostic codes | **in** | `[EDD-9196]`, invalid options, a `ValidationError`, allocated in `DESIGN.md`. #315 adds `[EDD-9199]` (D33). No other. | A code for a row of another stream id (`[EDD-9197]`, dropped with D11 before it left this branch); defects. | Options are the caller's input, and a caller's value is never a defect. Every other refusal is an existing error. |
| D22 | The issue's prefix helper | **out** | Dropped. | Export a function returning a stream's object prefix. | It would make the hashed key scheme public API, tied to the pointer codec. A caller deleting under it skips the in-flight age and `R`, so it can delete a racing writer's upload that a row then names. Purge covers what it was for. |
| D23 | Lost races and other cancellations | **in** | Judge in order. Any `ConditionalCheckFailed`, then any `TransactionConflict` without one, is a lost race. Read the ends again (§4.4 step 2), up to three attempts per transaction (`GUARDED_TRANSACTION_ATTEMPTS`). At the limit, confirm the fence before reporting `complete: false` (§4.4). If every reason is absent, `None`, `ThrottlingError` or `ProvisionedThroughputExceeded`, with at least one of the last two, resend the same transaction without re-reading, with jittered exponential backoff from 100 ms, five retries as for `Batch.write`. Exhaustion or any other cancellation propagates after D29 as a diagnosed `ValidationError` or `TransactionCancelled`. | Every cancellation a lost race, or immediate failure on throttling. | A transaction cancelled by throttling wrote nothing and still checks the fence on retry. A loop on `!complete` would retry it without backoff. Reporting a permanent rejection (an item too large to mark) as incomplete would hide it. |
| D24 | Appends and reads unchanged, pinned | **in** | A test records every request `append`, `appendOp` (inside another append's `additionalItems`), `commandHandler` (each head proof, sealing, idempotent, inline snapshot), `writeSnapshot` and the reads send, against a fixture generated once from the published 1.52.0 and never regenerated, with random values (write tokens, `ClientRequestToken`) masked and a fixed clock. | Review only. | §1.5 is the promise that lets this design fence with no change to append. Only a pinned fixture keeps it. |
| D25 | Not on `DynamoClient.make` or `BlobGc` | **out** | Streams are bound through `EventStore.bind`, and `BlobGc` doesn't delete rows. | | Nothing asked for, nothing gained. |
| D26 | The fence is the point of no return | **in** | From the fence's commit the stream is retired: sealed for good, losing its middle a piece at a time, each piece's objects before its rows. A failed or abandoned purge is recovered only by finishing it; nothing restores the stream. The guide says so, and says to quiesce writers and consumers first. | Keep each row's references durably until its guarded delete commits, so a failed purge leaves every remaining row readable. | After the first piece the stream's middle is gone whatever the order, so a failed purge never leaves a stream worth keeping readable. Durable references would be a second record of progress the table already holds, for rows the caller asked to destroy. |
| D27 | Objects only after the fence is seen again | **in** | Only if a piece has versions to delete, or is about to be refused (D33), re-read the oldest event (a consistent `GetItem`) after reading the pointers and require the same mark and token. The transaction checks the fence even for a piece with no object deletes. The closing reads the head and snapshot first, the oldest event last, and checks the same token on all of them. With no event, require event 1 absent. | Require exclusive purges and no reuse until every call returns. | Even a piece read after id reuse cannot pass the check with the old token. Once the check passes, a later re-creation writes fresh object versions. The deletes name only the exact versions read. |
| D28 | Strays of a stream with no event, and re-creation | **in** | A transaction deleting strays also checks event 1 is absent. A stream begun meanwhile cancels it. A call that holds a token and finds the oldest event without it also stops. In either case leave the new stream intact and report `recreated: true` when the final read sees event 1. | Delete strays unconditionally or compare the replacement's head with `expectedVersion`. | The new stream keeps its snapshot and idempotency even if it used the same command ids. Once a call knows its fence, a new stream's version is irrelevant to that purge. |
| D29 | Write diagnosis and table keys | **in** | Every purge write (fence, pieces, closing, strays) goes through `diagnoseFailure` with the request sent (`SentWrite`), the stream's key attributes and targets naming each item: once before the race mapping with `only: ["RepeatedItem"]`, once after it. The fence's `Update`s set only `__edd_sealed__` and `__edd_pt__`, and the purge joins `NoTableKeyWrites.test.ts`. No limit is pre-checked. | Map cancellations by reason only. | CLAUDE.md (#144): DynamoDB's rejections are diagnosed, never pre-checked, and every new write builder joins the table-key test. The purge's requests never repeat a key (the closing sends one `Delete` when `L = H`), but the rule doesn't depend on that. |
| D30 | `commandHandler` refuses a sealed load before folding | **in** | In `loadUnchecked` (`EventStore.ts:8492–8587`), a load whose events or `readLatest` show a seal skips the `evolve` fold and goes to `refuseSealed`. The requests are the same. | Unchanged (it folds every loaded event, then refuses), a named limit. | Mid-purge a load returns the oldest event, the head and what is left between, so a reducer that needs every event can throw before the seal is reported, turning the promised `StreamSealed` into a defect. A sealed stream's fold is discarded anyway. `failIfCommitted` is untouched, and `checkStateUse`'s after-load check (`EventStore.ts:8897`, before `refuseSealed`) still runs, though on a sealed load there is no fold for it to catch changing a shared `initialState`. A `loadState` record without a `sealedVersion` still reaches `decide`; its append is then refused by the fence under the default proof, and not at all under the non-cooperative ones (L1). |
| D31 | Escaped text for an unbound offloading stream | **in** | `purge` of an unbound stream that offloads, on a schema without `escapeKeys: true`, fails with the `ValidationError` `[EDD-9146]` unbound writes give, before anything is read (`OffloadWrite.unescapedKeysError`). A bound one is refused at bind, as now. | Rely on the first-use check. | The first-use check covers the store only (`runtimeStoreCheck`, `EventStore.ts:360–380`), and unbound writes raise `[EDD-9146]` where they route an upload (`routeItem`, `4374–4398`), which a purge never does. The family prefix it lists is hashed from the key text, so the requirement holds for every operation that frees objects. |
| D32 | Identify the purge with a token | **in** | Write one fresh `__edd_pt__` on every row of the opening fence, including rows already sealed. A call that finds a fence adopts its token. Pin the first token seen or committed through retries, extensions, object checks, pieces and closing. Only purge reads or writes it as a condition. | Rely on seals, versions or timestamps. | Each can recur under a reused id. A replacement has no purge token or has its own. The existing write-token generator supplies 128 random bits without changing any append or read request. |
| D33 | Refuse to delete a row whose foreign version would be left (#315) | **in** | `onForeign: "report" \| "fail"`, default `"report"` (D14 unchanged, the same requests). With `"fail"`, a piece, the strays or the closing that holds a pointer D14 would retain fails before any of its objects or rows is deleted: a `ValidationError` `[EDD-9199]` whose `cause` is the tagged `UncoveredForeignVersions { refs }`. A piece or the strays first confirms the guard of D27, so a stale call reports the replacement stream (`recreated`) and not its refs. The closing has already checked every token. | Check the whole stream before the fence. Put the setting inside `deleteForeign`. A new member of the error channel. Skip the row and go on. | `report.foreign` is returned at the end, so an interruption, a later failure or a second purge finishing first loses the only record of the object. A row that stays keeps its pointer, and every later call finds it. A check before the fence reads the whole stream once more, and a stream still open can change after it. `deleteForeign` requires a table name, and failing on every foreign version needs none. `CompressorNotRegistered` already surfaces an opt-in refusal as a `cause`, which leaves every caller's error handling compiling. Skipping a row breaks §4.3's ascending order. |

## 3. Public API

### 3.1 The operation

~~~ts
interface EventStream<TEvent, TStreamIdFields, TMetadata, TState, /* … */ TOffloaded> {
  /**
   * Delete one stream's events, snapshot, command sentinels and its own
   * offloaded versions. To delete matching pinned foreign versions, name
   * their source tables in `deleteForeign.fromTables`. Bound the pieces
   * with `maxRows` and call again until `complete`. The fence retires the
   * stream for good. See the guide's "Purging a stream".
   */
  purge(
    streamId: StreamIdInput<TStreamIdFields>,
    options?: PurgeOptions,
  ): Effect.Effect<
    PurgeReport,
    | DynamoClientError
    | ValidationError
    | VersionConflict
    | TransactionCancelled
    | StreamWriteErrors<TOffloaded>,
    DynamoClient | TableConfig
  >
}

// BoundEventStream: the same with R = never, through EventStore.bind's `provide`.
~~~

`purge` is a method in both interfaces, listed by hand in `BoundEventStream` and in
`EventStore.bind`'s object (`EventStore.ts:7300`). In `makeStream`'s object it is
`checked(named("purge", purge))`: `checked` runs the stream's first-use store and codec checks
(`[EDD-9115]`, `[EDD-9078]`) and `named` opens `Capacity.operation("EventStream.purge", {
target: streamName })`. It uploads nothing, so it isn't `rooted`. The `[EDD-9146]` check of
D31 is the purge's own first step.

### 3.2 Options

~~~ts
interface PurgeOptions {
  /** At most this many rows deleted in pieces (events between the ends, command sentinels, strays). Default: no bound. */
  readonly maxRows?: number | undefined
  /** Start purging only while the head is this version (`VersionConflict` otherwise, nothing written). Not compared once a purge is in progress, nor on a stream with no event (an id never written, or a purge already closed: `complete: true`), nor after the call's first write (a table write committed or a store `delete` sent). */
  readonly expectedVersion?: number | undefined
  /**
   * For a copy or restore, name the physical source tables whose versions
   * may be deleted. Require a nonempty version id and the exact object key
   * hashes for this row and attribute under a named table. Prefixes may differ.
   * Omit to keep all foreign versions. This can delete live source data.
   * Use the same sources on every call, including retries.
   */
  readonly deleteForeign?: { readonly fromTables: ReadonlyArray<string> } | undefined
  /**
   * What to do with a row naming a foreign version `deleteForeign` doesn't cover.
   * `"report"` (default) deletes the row and lists the ref in the report.
   * `"fail"` keeps the row and fails (`[EDD-9199]`), once the stream is fenced (D33).
   */
  readonly onForeign?: "report" | "fail" | undefined
}
~~~

When given, `maxRows` must be a positive safe integer and `expectedVersion` a non-negative
safe integer. `deleteForeign` requires a nonempty `fromTables` array of nonempty physical
table names. Each name must be a string without U+0000, the separator in the blob key
scheme. `onForeign` is `"report"` or `"fail"`. Invalid options fail with `ValidationError`
(`[EDD-9196]`) before anything is read.

### 3.3 The report

~~~ts
interface PurgeReport {
  /** The purge is finished (§4.7, D18). Call again while false. */
  readonly complete: boolean
  /** The final read found event 1 after closing or losing the fence. Stop purging this id. */
  readonly recreated: boolean
  /** Rows this call's committed transactions deleted. */
  readonly rows: { readonly events: number; readonly snapshots: number; readonly commands: number }
  /** Own versions listed, all successful deletes (including opted-in foreign refs), and young unnamed versions left. */
  readonly versions: { readonly listed: number; readonly deleted: number; readonly retainedYoung: number }
  /** Foreign refs kept, including empty versions and keys that match no named source for this row and attribute. */
  readonly foreign: ReadonlyArray<BlobRef>
}
~~~

Every count is what this call processed: a row is counted when a transaction of this call that
deletes it commits, and a version when this call's `delete` of it succeeds. A delete of an absent
row or ref succeeds without saying whether it was there (`BlobStoreContract.ts:187–188`), so two
calls racing over the same rows can both count them, and a call resumed after an interruption
counts again what the interrupted one deleted. `versions.deleted` includes foreign versions
when opted in, even ones already gone. `foreign` lists the refs the call retained from
committed row deletes. Even with `fromTables`, it reports every foreign ref with an empty
version or a key that fails D14's provenance check. These skips add nothing to
`versions.deleted`.
`listed` and `retainedYoung` come from listing the stream's own family
(`GcSupport.purgeVersions` returns them beside what it deleted).

Exported as `EventStore.PurgeOptions` and `EventStore.PurgeReport`.

### 3.4 Errors

| Error | When |
|---|---|
| `ValidationError` `[EDD-9196]` | An invalid bound, a `deleteForeign` without a valid `fromTables` array or an unknown `onForeign` (§3.2). Nothing read. |
| `ValidationError` `[EDD-9146]` | An unbound stream that offloads, on a schema without `escapeKeys: true` (D31). Nothing read. |
| `ValidationError` `[EDD-9199]`, `cause`: `UncoveredForeignVersions { refs }` | `onForeign: "fail"`, and the piece, the strays or the closing names foreign versions no `fromTables` entry covers (D33). `refs` lists that piece's only. None of its objects or rows is deleted. The stream is fenced and earlier pieces may be gone. |
| `VersionConflict { expectedVersion, actualVersion }` | `expectedVersion` given, the stream has a head at another version, no purge in progress and no write by this call (D5). |
| `ValidationError`, `cause`: `BlobStoreError` | On a stream that stopped offloading, a missing store for a selected delete or a failed delete leaves the piece's rows in place. A failed final listing can follow committed row deletes (D16). |
| `BlobStoreError` | The store's `delete` or `list` failed, on an offloading stream. That piece's rows aren't deleted, though some of its versions may be (L5). |
| `ValidationError` (diagnosed) | DynamoDB rejected a purge write for a reason the diagnosis names, such as an event too close to the item size limit to take the token and marker (L15). Not retried. |
| `TransactionCancelled` | Throttling after five retries, or another non-race cancellation the diagnosis doesn't name. |
| other `DynamoClientError` | As any operation. |
| defect `[EDD-9115]` | An offloading stream with no store, at first use (as every stream operation). |

## 4. Protocol

### 4.1 What an append already checks

The seal stops writers through the conditions they already send (§1.5). Only purge checks
the token.

| Writer | Conditions it sends | Stopped by |
|---|---|---|
| any append at `expectedVersion = 0` (the one-event `PutItem` included) | each event put `attribute_not_exists(pk)` (`EventStore.ts:4788`) | event 1 existing |
| default, at `v > 0`, with events | contiguity check on event `v`: `attribute_exists(#pk) AND attribute_not_exists(#sealed)` (`4896–4906`); event puts `v + 1 …` absent | event `v` missing, event `v` holding the marker (any value), or event `v + 1` existing |
| `headProof: "snapshot"` at `v > 0` | snapshot put `#asOfVersion = :v AND attribute_not_exists(#sealed)` (`4862–4875`); event puts | snapshot not at `v`, snapshot holding the marker, or event `v + 1` existing |
| `headProof: "snapshot"` at `0` | snapshot put `attribute_not_exists(pk)`; event puts | a snapshot existing, or event 1 existing |
| `headProof: { additionalItem }`, `"none"` | the event puts only | event `v + 1` existing |
| a zero-event append (side writes, a sentinel) | the sentinel's `attribute_not_exists(pk)` | nothing on the stream |
| `writeSnapshot` | `attribute_not_exists(#pk) OR #asOfVersion < :v` (`5563`) | nothing the purge can write |

A failed contiguity check, first event put or snapshot proof returns the item (`ALL_OLD`), and
`streamAppendVerdict` (`1917`) makes it `StreamSealed` when the item's marker is `true`,
`VersionConflict` otherwise.

### 4.2 The fence

The opening `TransactWriteItems` uses a fresh `__edd_pt__` (`S`, 32 hex digits) from
`makeWriteToken`, the Web Crypto source of an append's write token. Each update requires
`attribute_exists(#pk) AND attribute_not_exists(#pt)`. A seal already present on an event
or snapshot still needs a token. The same `:token` goes on every row.

| Item | Request | Why |
|---|---|---|
| head `H` | `Update SET #sealed = :true, #pt = :token` | a writer at `H` fails its contiguity check and is told `StreamSealed` |
| event `H + 1` | `ConditionCheck attribute_not_exists(#pk)` | the head read is still the head |
| oldest `L` (when `L ≠ H`) | `Update SET #sealed = if_not_exists(#sealed, :false), #pt = :token` | a writer at `L` fails its contiguity check once `L + 1` is deleted, and a real seal keeps its `true` |
| snapshot (when present) | `Update SET #sealed = :true, #pt = :token` | a snapshot-proof writer fails even once the next event is gone |

A call holds the token once the transaction commits or it reads one on a fenced row.
Two simultaneous openers cannot overwrite one another. The loser discards its proposed
token, reads again and adopts the winner's. A complete fence needs no write. To mark a new
head or a replacement snapshot (L1, L2), use the **same token** and check the oldest
event's mark and token in that transaction. This check prevents a delayed extension from
marking a later stream. A missing or different token on the oldest event ends this call's
work on the stream (§4.7).

A conditional failure or transaction conflict is a lost race. Read again, up to three
attempts. Pure throttling (D23) resends the same request up to five times with jittered
exponential backoff from 100 ms. Exhaustion and other failures are diagnosed and propagated
(D29, L15). The updates preserve every pointer, so the reaper frees nothing on their
`MODIFY` records.

`__edd_pt__` is a stream-owned attribute (EDD-9064). Keep it out of the event envelope,
data, metadata, snapshot state, decoded stream images and projections, including raw
selections. Index `INCLUDE` lists stay unchanged. A raw DynamoDB row carries the token
through a rekey like the seal. GC reads only pointers.

### 4.3 Why ascending, and the ends last

The fence holds as long as every event that is left and unmarked has its successor. With `L`
and `H` marked and events `L + 1 … j` deleted, the stream holds `{L} ∪ {j + 1 … H}`:

- version 0: event 1 (`L`) exists;
- `v = L`: event `L` holds the marker;
- `j + 1 ≤ v < H`: event `v + 1` exists;
- `v = H`: event `H` is marked `true`;
- any `v` between `L + 1` and `j`: event `v` is gone;
- snapshot proof: the snapshot is marked.

Each piece deletes `L + 1 … j` for the next `j` in one transaction, so the stream goes from one
such state to the next with nothing in between: no cooperative writer can land at any moment, not
only between pieces. The closing transaction deletes `L`, `H` and the snapshot at once: from one
consistent read to the next the stream is fenced or gone, never open. Other orders break it:

- **Head down** moves the head back: `H − 1` becomes an unmarked head, and an append reuses
  version `H`.
- **Oldest first, ends included:** deleting event 1 lets an append at version 0 write event 1
  again.
- **Descending middle:** after `H − 1` goes, `H − 2` is unmarked with no successor, and a
  stale writer at `H − 2` lands `H − 1`.
- **Ascending in batches:** a batch's deletes land in no set order, so for a while (and until the
  next call, when its retries run out) an unprocessed event can stay with its successor gone, and
  a writer at it lands events up to the next row left (D7).

Edge cases: `H = 1` marks one event `true` and closes with it and the snapshot; `H = 2` has
no middle; a stream that already has a gap (only a non-cooperative writer makes one) is fenced at
its ends only (L4).

### 4.4 A call, step by step

All reads are consistent, and every query follows `LastEvaluatedKey` to the end of its range,
through pages its filter leaves empty.

1. **Refusals:** options (`[EDD-9196]`); an unbound offloading stream on unescaped text
   (`[EDD-9146]`, D31). Nothing read.
2. **The ends:** a reverse `Query` of the event range with `Limit: 1` (head), a `GetItem` of the
   snapshot, then a forward `Query` with `Limit: 1` (oldest), last.
3. **Identify the fence.** If the oldest read finds no event, go to step 8. If the head
   read was empty but an event has since appeared, leave it and go to step 9. Otherwise
   keep the first token seen on the head, snapshot or oldest event, in read order, unless
   the call already holds one. If the oldest event lacks that token, go to step 9 (D28).
   The reads can straddle a close and re-creation.
4. **`expectedVersion`** against the head before the first write on an unfenced stream (D5).
5. **Fence** if a mark or token is missing (§4.2). Keep a token read or committed across
   all retries. Discard a proposed token if the opening transaction loses the race.
6. **Pieces**, while rows are left between the ends or among the sentinels and `maxRows` allows:
   - a forward `Query` of `sk BETWEEN event(L + 1) AND event(H − 1)` **only when
     `H − L ≥ 2`**, then of the command sentinels (`begins_with(sk, commandSkPrefix)`),
     collecting up to 99 rows or what `maxRows` leaves, projected to the keys, the type,
     `version` and `data` (the attribute that can hold a pointer). Build
     `commandSkPrefix = DynamoSchema.composeKey(schema, commandKeyLabel, [], keyOptions) + "#"`
     beside `composeCommandSk`. Both use the same `resolveKeyPrefix` under every casing and either
     escape setting. The command id follows the separator.
   - select the refs to delete under D8 and D14. Only when that set is nonempty,
     read `L` with `GetItem`. A changed mark or a missing or different token sends the
     call back to step 2 (D27). Otherwise resolve the store and delete the selected
     versions, even young ones. Wait for success before sending the transaction.
     Count successful deletes even if the transaction loses a race. Report retained
     foreign refs only if the transaction commits.
   - with `onForeign: "fail"`, a piece that would retain a foreign ref stops here instead:
     read `L` with `GetItem` as above, go back to step 2 if the guard changed, else fail
     (D33). No store is resolved and nothing of the piece is deleted, eligible versions included.
   - one `TransactWriteItems`: a `Delete` per row, and `ConditionCheck` on `L`,
     `#sealed = :mark AND #pt = :token` with the mark the call saw (`false`, or a real
     seal's `true` kept by `if_not_exists`).

   If `maxRows` is spent with rows left, confirm the same fence before returning
   `complete: false`. A loop on that result would otherwise target the replacement.
7. **Closing:** read the ends again (head, snapshot, oldest last). Check the marks and
   the held token on every row before deleting any of their object versions. A changed head
   or replacement snapshot under the same fence sends the call to step 2 to extend the
   fence and drain again. With `onForeign: "fail"`, a foreign ref to retain on any of these rows
   fails the call here (D33). Then delete the versions of `L`, `H` and the snapshot under D8, followed
   by one `TransactWriteItems`. Each `Delete` requires `#pt = :token` as well as its mark
   (`L` as read, `H` true, one delete when `L = H`). The snapshot also checks `#asOfVersion`
   and `#timestamp` as read. If the last read found no snapshot, put a `ConditionCheck`
   with `attribute_not_exists(#pk) OR #type <> :snapshotType` on its key. As in the read,
   only `__edd_e__` equal to this stream's snapshot type counts. Another member's row
   stays untouched and permits closing. A snapshot that appears meanwhile, even one
   another purge has already marked with this token, cancels the closing.
   Re-read and fence it if needed, then delete it with the ends. A separate
   `ConditionCheck` requires `H + 1` absent.
8. **No event** (at the start, or after the closing). Read any remaining command sentinels
   and snapshot like a piece. Before deleting any versions, check for event 1 with
   `GetItem`. Its presence stops the deletes (D27). Apply D8, then send one `TransactWriteItems` of
   up to 99 `Delete`s (the snapshot's guarded as read) and `ConditionCheck` event 1
   `attribute_not_exists(#pk)`. Event 1 present, read or by a cancellation: step 9 with
   `recreated: true` (D28).
9. **Store step** (§4.5) when a store is in context and the stream offloads or any row held a
   pointer, including a retained foreign one. Retaining refs alone requires no store.
10. **Final read:** one `Query` of the stream's rows (its three types), deciding `complete` and
    `recreated` (D18, §4.7).
11. **Report.**

A lost race in steps 5 to 8 (D23) goes back to step 2, up to three attempts per transaction.
After the last attempt or at the row bound, a consistent `GetItem` checks the oldest event's
mark and token (for strays, event 1's absence). If that check fails, go to step 9. If it
passes, or the call could not open a fence and holds no token, return `complete: false`.

A call after an interruption between steps 7 and 11 finds no event and goes through steps
8 to 11. `StreamPurge` uses the stream's key composers (`composeStreamPk`, the event and
snapshot sort keys and `commandSkPrefix`).

### 4.5 The store step

On a store with `list`, every call that reaches step 9 runs these steps.

1. `now` is taken.
2. One `Query` of the whole partition, every type, paged to the end: `R` is every pointer any
   row holds, in any attribute.
3. `list` under the stream's family prefix, `(offload.prefix ?? store.prefix) + P/F/` with `F`
   the family hash of the empty family sort key (`STREAM_FAMILY_SK`), and under each leading
   prefix an own pointer on a row this call deleted named (`GcSupport.leadingPrefix`).
   A foreign ref never contributes a prefix, even when opted in.
4. Delete each listed version not in `R` that a row this call deleted named, or that was last
   modified before `now` minus the in-flight age (`GcSupport.purgeVersions`, which returns what it
   listed, deleted and kept as young). A younger unnamed one is `retainedYoung`.

On a store without `list`, skip steps 1 to 4. There is nothing to read or list because the
named versions went with their pieces (D8, D15). The final read (§4.4 step 10) runs on every stream.

Why the age rule is enough here: a row written after step 2 began is a new append or snapshot,
and it names a version uploaded for it, at most `maxUploadAge` before the row, so younger than the
cutoff, which step 4 keeps; taking `now` before the reference read keeps that true however long the
read takes. A row naming an old version would have to be a copy, and `rekey` refuses to move a
pointer row. A table of the same name in another account or region sharing the bucket breaks the
rule (L9).

### 4.6 The stream's rows

Reads select a stream's rows by partition key, sort-key range and `__edd_e__`, never by the
stored `streamId` (`buildEventsQuery`, `readLatest`'s range). So whatever `read` returns is
what `append` conflicts with, and that is what purge deletes: under the partition key the current
setting composes, the events in the event range, the snapshot at its key and the sentinels under
`<label>.command#`, each with its type. Another member's rows sharing the partition key text are
never touched. Rows another id stored there under another key text are the stream's as far as
every operation is concerned, until `rekey` has run (D11, L8).

### 4.7 Resumption, parallel calls and re-creation

The table holds the progress. A resumed call adopts the standing fence's token. Each
piece and the closing are bound to it. Strays are bound to the absence of event 1.
D27 checks the binding after the pointer read and before deleting named versions.
The token identifies the fence. The caller supplies `deleteForeign` on each call.
Use the same policy on every parallel call and retry (L11).

- **Two calls on one fence** can process the same pieces. Deletes of absent rows succeed,
  so both may count them (§3.3). One closing commits. The other call reads again, finds
  no event and finishes through steps 8 to 11.
- **A call paused after seeing a fence** keeps that token. If another call closes and the
  id is reused, the new oldest event has either no token (even when it seals the stream)
  or another purge's token. Neither passes a piece, closing, fence extension or D27 check.
  On a lost race the call reads again. It never adopts a second token or compares the
  replacement's version to its own `expectedVersion`.
- **After closing or losing the fence**, the final read treats event 1 as a stream begun at version 0
  (`complete: true, recreated: true`, left intact). A token on a stray snapshot or a head
  above a gap can also trigger this outcome (L2, L4). Without event 1, any rows remaining
  are strays (`complete: false`) for the next call.
- **Before seeing or committing a fence**, a call targets the stream it finds, as does
  a new call (L12, L17). `expectedVersion` checks a live head until the first write (D5).
  A call finding a purge in progress continues it even if a non-cooperative writer added
  a later event.

### 4.8 What readers and writers see

Writers, on a fenced stream with `L = 1` (`false`), `H` (`true`), a marked snapshot, and pieces
deleted up to `j` (none yet: `j = L`):

| Writer | Verdict |
|---|---|
| default append at `H` | `StreamSealed { sealedVersion: H }`: the contiguity check returns `H` |
| at `H − 1`, deleted or not | `StreamSealed { H }`: its first put lands on `H` and returns it (`streamAppendVerdict`, `1917`) |
| at `v` with `j < v < H − 1` | `VersionConflict`: the put of `v + 1` meets an unmarked event |
| at a deleted `v < H − 1` | `VersionConflict`: the contiguity check finds no event |
| at `L` | `VersionConflict` (the marker is `false`); `StreamSealed { H }` when `L + 1 = H` |
| at 0 (the one-event `PutItem` included) | `VersionConflict` (event 1 returned, `false`); `StreamSealed { 1 }` when `H = 1` |
| `headProof: "snapshot"`, any version | `StreamSealed`: `{ H }` when its first put lands on `H`, else `{ the snapshot's asOfVersion }` (the snapshot proof fails on the marker) |
| a nested `appendOp` (in another append's `additionalItems`) | its own stream's verdict, as above, naming that stream |
| a replayed idempotent command | `DuplicateCommand`, which outranks the rest |
| `commandHandler`, verified load | `StreamSealed { H }` before `decide` and without folding (D30) |
| `commandHandler`, `verifySnapshot: false` | `StreamSealed { asOfVersion }` while the event at the snapshot's version is left, else the verified read's `StreamSealed { H }` |
| `headProof: "none"` or `{ additionalItem }` | lands (L1) |

On an offloading stream, a load (`commandHandler`'s included, eager by default) that meets a
retired row whose object went first fails with the store's error before any of these verdicts
(L5). A `headProof: "snapshot"` writer whose snapshot a `writeSnapshot` replaced passes its proof
(L2).

Readers:

| Who | During the purge | After |
|---|---|---|
| `read` / `readFrom` | the events left, the head with `sealed: true`, a gap where pieces went | `[]` (consistent) |
| `readLatest` (verified) | the seal at `H` (the oldest event marked `true`, `5854–5857`; `L`'s `false` is no seal) | `snapshot: None`, version 0 |
| `readLatest` (`verifySnapshot: false`) | the snapshot is marked, so it names the event at the snapshot's `asOfVersion` as the seal (`5745–5777`) while that event is left; once it's gone, the verified read | as above |
| `currentVersion` | `H` | 0 |
| `commandHandler` | `StreamSealed` before `decide` (`refuseSealed`, `8467`), the fold skipped (D30) | a new stream from version 0 |
| a custom replay, a projection's gap-fill | a gap (L6, L7) | — |
| an eager read of a retired row whose objects went first | the store's failure (L5) | — |
| projections | the `MODIFY` and `REMOVE` records are ignored | see L6 |
| `BlobGc` reaper | event records skipped (`BlobGc.ts:808`); the snapshot's `REMOVE` frees a version already deleted | — |
| an eventually consistent read | may lag the purge | may return a deleted row for a moment |

## 5. Failures and interruptions

Before the fence commits, a failure leaves the stream as it was. From then on the stream is
retired (D26): a failure leaves less of it, never more, and the next call finishes the job.

| Where it stops | What is left | The next call |
|---|---|---|
| before the fence commits | the stream as it was | fences and goes on |
| after the fence | a sealed stream, nothing deleted | reads the fence, deletes from `L + 1` |
| after a piece's store deletes, before its transaction | retired rows naming deleted versions (L5) | reads the pointers and repeats the deletes, counting absent versions, then deletes the rows |
| after a piece or the closing commits, even if its answer is lost | those rows and all versions selected by D8 are gone | continues from the remaining rows or runs the store step |
| a store `delete` that removed some versions and failed (`BlobStoreError`, or `ValidationError` on a stream that doesn't offload) | the piece's rows, some naming deleted versions (L5) | as above |
| a piece's transaction cancelled by a lost race | the piece | (within the call) reads the ends again and goes on |
| a piece's transaction cancelled because the fence is gone | another call closed the purge | With no event, steps 8 to 11. A replacement is left intact, with `recreated: true` (D28, D32). |
| `onForeign: "fail"` refused a piece, the strays or the closing (D33) | its rows and all their versions, under the fence | refuses the same refs, or goes on once `fromTables` covers them or `onForeign` is `"report"` |
| `maxRows` spent with rows left under the same fence | `complete: false` | goes on from `L + 1` |
| after the closing's store deletes, before its transaction | `L`, `H`, the snapshot naming deleted versions (L5) | deletes them again, then closes |
| closing transaction cancelled by a lost race | as before it, a version or two of the ends' objects gone | reads again and extends the same fence if needed. A new token ends the attempt (§4.7) |
| after the closing, in the store step (a `list` or `delete` failure) | no row; versions the step hadn't deleted yet | finds no event, runs steps 8 to 11 |
| any conditional failure, then any transaction conflict | lost race | re-read the ends, up to three attempts. Check the fence before returning `complete: false` (§4.4) |
| pure throttling (D23) | the transaction wrote nothing | resend it with jittered exponential backoff from 100 ms, up to five retries |
| a diagnosed rejection (L15), exhausted throttling or another non-race cancellation (`TransactionCancelled`) | whatever earlier steps did | propagate the error to the caller |
| `VersionConflict` (`expectedVersion`) | whatever earlier calls left; nothing by this call | the caller decides: another `expectedVersion`, or none |
| a timeout or interruption anywhere | as the row above it; a write already sent may still land, bound like any other | as that row |

## 6. Test plan

Unit tests run on the in-memory table (`test/helpers/InMemoryTables.ts`) and `BlobStore.layerMemory()`
(fault injection, `inspect`); connected tests on DynamoDB Local and MinIO, under
`escapeKeys: true` for every offloading stream and under both settings for a stream that
doesn't offload. Interleavings are forced with `test/helpers/GatedClient.ts` (a request held
before it is sent, or its answer held after), never left to timing. Every test that builds an
Effect runs it (`unrun-effects-guard`).

### 6.1 Unit: `test/EventStore.purge.test.ts`

1. **A whole stream, no offload:** 250 events, an inline snapshot, idempotency sentinels.
   After one call: `complete: true`, `recreated: false`, the counts, no row in the partition,
   and consistent `read`, `readFrom`, `readLatest` (both modes), `currentVersion` and
   `readSnapshot` answer as for a stream never written. No `BlobStore` in context.
2. **The request sequence** of a whole purge, recorded: the ends (head, snapshot, oldest last),
   the fence, ascending piece transactions (99 deletes and the check on `L`), the sentinel
   pieces, the closing transaction, the final read; every transaction's items and conditions
   exactly as §4.2 and §4.4.
3. **Fence marks:** after the fence, the head holds `{BOOL: true}`, event 1 `{BOOL: false}`,
   the snapshot `{BOOL: true}`. All marked rows share a fresh token. A real seal's `true`
   on event 1 stays and becomes the mark each piece checks. For both `H = 1` and `H = 2` the requests contain no middle query.
4. **The writer verdicts of §4.8**, each with the purge held after the fence and after each
   piece: every row of the table, the small-stream cases (`H = 1`, `H = 2`, `L + 1 = H`), a nested
   `appendOp` through another append's `additionalItems` (public `transactWrite` refuses it), a
   replayed idempotent command (`DuplicateCommand`), and `commandHandler` with and without a
   snapshot, verified and `verifySnapshot: false`. Nothing lands.
5. **`commandHandler` on a gapped, sealed stream (D30):** a reducer that throws on a missing
   event gets `StreamSealed`, not a defect, with exactly the requests it sent before; on an
   unsealed stream the fold is unchanged.
6. **Non-cooperative writers** (the documented outcome): a `headProof: "none"` append at `H`
   before the closing lands `H + 1`; the closing is cancelled, the call marks `H + 1`, deletes the
   old head as a piece and finishes. One appending past a closed purge leaves an event the final
   read finds: `complete: false`, and the next call purges it.
7. **`writeSnapshot` during the purge** replaces the snapshot or creates the first one
   after the last read. The late snapshot joins the fence and the retried closing deletes
   it with the ends. Check that a closing with no snapshot allows a different type at its
   key and leaves that row intact.
8. **`expectedVersion`:** equal → purged; different → `VersionConflict { actualVersion }` with
   no write request; a stream with no event passes; a purge in progress is continued whatever its
   head (a straggler above the fence doesn't refuse the next call); a stream re-created after a
   closed purge is refused at another head and purged at the same head (L12).
9. **`maxRows`:** `maxRows: 10` on 250 events and 12 sentinels returns `complete: false` until
   the call that closes, and the calls' counts add up to the stream's rows.
10. **Options:** `maxRows` 0, -1, 1.5, `NaN`, a string (untyped); `expectedVersion` -1, 1.5 →
    `[EDD-9196]`, no request sent. Reject malformed `deleteForeign`, a missing, empty or
    non-array `fromTables`, and an invalid source name before any read too.
11. **Interruption** at every request of a purge (held by the gated client and interrupted before
    it is sent, and after it is sent with its answer held), then a second call: `complete: true`
    and the end state of test 1, every time.
12. **Parallel calls:** two purges of one stream at once both succeed with the end state of
    test 1; the recorded requests hold exactly one committed closing transaction.
13. **Re-creation:** an append at version 0 landing between the closing and the final read →
    `complete: true`, `recreated: true`, the new stream whole; a loop on `complete` stops. On a
    stream of sentinels only, and on one of a snapshot only, an append at 0 landing before the
    strays' transaction cancels it: the new event 1 and its sentinel are left, `recreated: true`.
14. **A stale call:** a purge held after reading a piece while another purge finishes and the id is
    re-created deletes no row of the new stream (the check on `L` cancels it) and reports
    `recreated: true` at both the same and another head. Hold a purge of a fenced one-event
    stream with `expectedVersion: 1` after the closing's store deletes. Another purge closes,
    the id is re-created at version 2 and the held call reports `recreated: true` without
    raising `VersionConflict`.
15. **Diagnosis:** a fence `Update` over the item size limit (an event too close to 400 KB
    for the token and marker) is a diagnosed `ValidationError` naming the event, sent once, with nothing deleted; inject
    a throttle through `gatedClient`'s `around` on a piece, the fence and the closing. Each
    is resent after backoff and the purge completes. On the `TestClock`, throttle every attempt
    and expect `TransactionCancelled` after six sends. `ThrottlingError` beside
    `ConditionalCheckFailed` is a race.
16. **Table keys:** the purge joins `test/NoTableKeyWrites.test.ts` (the fence's `Update`s write
    only `__edd_sealed__` and `__edd_pt__`).
17. **Capacity:** `EventStream.purge` is one root operation with `target` the stream name; a
    case in `test/ConsumedCapacity.coverage.test.ts`.
18. **Types** (`test/EventStore.purge.types.test.ts`): `BlobStoreError` in the error channel
    only for an offloading stream; `R = never` on the bound stream; `PurgeOptions` refuses
    unknown keys and boolean `deleteForeign`, and accepts a readonly `fromTables` array on both handles.
19. **Transaction conflicts:** inject `None` beside `TransactionConflict` through `gatedClient`
    at the fence, a piece, the closing and a strays' transaction. Each re-reads the ends and
    retries, three attempts, then `complete: false`.
20. **Sentinel prefixes:** purge streams with `casing: "uppercase"`, `"preserve"` on a mixed-case
    stream name and an inherited uppercase schema. Each deletes its sentinels and completes.
21. **Purge token:** race two openers, resume two calls on one standing fence, and pause
    a call across reuse between end reads, before an extension, at the row bound and on
    the last retry. Check the token is reserved, absent from reads, raw selections,
    decoded images and projection input, and never added to a stream index's projection.
    Rekey a fenced inline stream and resume the same purge.

### 6.2 Unit: `test/EventStore.purge.offload.test.ts`

Shaped like `test/Entity.purge.offload.test.ts`:

1. **Inline and offloaded events, offloaded snapshot:** every own version the rows named is
   deleted and no row is left; listing the family afterwards finds nothing.
2. **An unreferenced version older than the in-flight age** (a stray uploaded under the family
   prefix, clock moved past it) is deleted; a **younger** one (an upload left unsettled by a
   rollback the store's fault injection fails, or a stray put straight into the family prefix) is
   kept (`retainedYoung: 1`), and a later purge call after the in-flight age, or
   `gc.sweepPartition`'s two passes a grace apart, frees it.
3. **Store failures, each on its own:** a `delete` failing on a piece (`BlobStoreError`, that
   piece's rows still there); a `delete` that removes some versions and then fails (the rows left
   name deleted versions, an eager read of one fails with the store's error, the next call
   finishes); a closing cancelled after its objects went (a non-cooperative writer at `H`, the
   retry finishes); a `list` failing in the store step after the closing committed (the error, no
   row left, the next call runs the store step and completes).
4. **Interruption inside a middle piece and inside the closing.** Include young own and
   foreign versions in each, with `deleteForeign: { fromTables: [source] }`. Stop after each partial store
   delete, after all deletes before the transaction, and after the transaction commits.
   At every stop check the surviving rows and exact versions. Retry with the same option.
   No version a deleted row named remains, even without a listing. Also resume between pieces.
5. **Objects of rows outside the fence survive:** a non-cooperative append landing during the purge
   keeps its version until its own row is purged; a re-created stream's versions are all in the
   store and readable after the paused call of 6.1.14 and the re-creation of 6.1.13.
6. **A store without `list`** deletes only the named versions, leaves an old stray and sends
   no unfiltered query for partition references.
7. **A restored table.** Delete own versions and report and keep foreign refs by default.
   With `deleteForeign: { fromTables: [source] }`, delete exactly the eligible foreign versions
   the rows name, even under a different prefix, and count one already gone. A list naming
   only another table keeps and reports every foreign ref. Adding a name to the caller's
   array mid-purge cannot expand that call's permissions. Check that a different version
   of the same key survives, that only the stream's own prefix is listed and that named
   deletes also work without `list`. A store failure
   on a foreign-only piece leaves its row for retry. An opted-in call stalled across id
   reuse must leave the foreign versions of a newly fenced copy intact. Interrupt a
   purge of a copied snapshot with no events after deleting its version, then resume.
   In a mixed batch, retain and report a foreign pointer with an empty version, a key
   missing its object hash or a filename after the hashes. Plant valid keys for another
   table, stream, family, row sort key or attribute. Also try the right object hash under
   a different partition and family. Check the exact refs sent, deletion counts, the
   retained refs and that each target remains current on MinIO.
8. **A stream that stopped offloading** (definition without `external`, rows with own pointers):
   with a store in context the versions go; without one, a `ValidationError` whose `cause` is the
   `BlobStoreError`, the row left; a store `delete` failing, the same `ValidationError`.
   With only retained foreign pointers, no extra event read and no store required.
   With a store supplied, still list the own family at the end.
9. **No store, offloading stream:** `[EDD-9115]` defect at first use; `EventStore.bind`
   refuses at bind.
10. **Unescaped text, offloading stream:** unbound, a `ValidationError` `[EDD-9146]` with no
    request sent; bound, refused at bind.
11. **A leading prefix change:** rows written under an old `offload.prefix` have their
    versions deleted, and strays under it found when a row of the call named it.
12. **Reused id:** a seal on a lone event still requires the version check. A purge token
    lets another call resume regardless of that version. Stall a closing, a sentinel piece
    and the read before freeing objects. A second call closes and a single sealing event
    reuses the id, with or without a snapshot and sentinel. Repeat with a middle
    piece, a closing and D27 under another purge's fence at matching ends. Assert the
    replacement rows, exact versions and eager reads survive, and the old call reports
    `recreated: true`.
13. **GC:** the reaper ignores the fence updates. A partition sweep keeps all versions
    named by the fenced rows, even past the in-flight age.
14. **Concurrent snapshot fence.** Stall a closing that read no snapshot. Have a second
    purge stamp a new offloaded snapshot and stop. The first call retries the closing,
    deletes the snapshot's version and removes all fenced rows together. The id can
    be reused and purged again.
15. **A key-per-write store** (memory only). Delete both named and older listed own
    objects with empty versions.
16. **`onForeign: "fail"` (#315).** On a restored stream, refuse a middle piece, the closing (a
    ref on the oldest event, the head and the snapshot, each alone) and a stray snapshot. Each
    time check the error, its exact refs, the surviving rows and every version, own and covered
    ones in the same piece included. Repeat the call for the same refs, then name the missing
    table and complete with no version left. Cover part of a piece's refs with `fromTables`;
    an empty version and a mismatched key, refused with every table named and reported once
    the option is dropped. `"fail"` with nothing to retain completes as the default does and
    sends the same requests, and so does `"report"` given explicitly. A refusal needs no store on a stream
    that stopped offloading. A call stalled across id reuse reports `recreated: true`, not the
    replacement's refs. Reproduce the issue: interrupt a call after its transaction commits,
    under `"report"` the ref is in no later report, under `"fail"` the row is still there.
    An invalid value is `[EDD-9196]` before any read.

### 6.3 Pinned requests: `test/EventStore.purge-quiet-requests.test.ts`

Every request of `append` (version 0, `> 0`, each head proof, `seal`, idempotency, inline
snapshot, `additionalItems`), `appendOp` inside another append's `additionalItems`,
`commandHandler` (after-append and inline snapshots, `verifySnapshot: false`, a sealed stream),
`writeSnapshot`, `read`, `readFrom`, `readLatest`, `currentVersion`, `readSnapshot` and
`readIndex` on a recording table, compared byte for byte with
`test/fixtures/stream-requests-1.52.0.json`, generated once from the published 1.52.0 and never
regenerated. The run uses a fixed clock, and the random values (each single-event put's
`__edd_wt__`, a transaction's `ClientRequestToken`) are masked in the fixture and in the
comparison alike.

### 6.4 Connected: `test/connected.eventstore-purge.test.ts`

On DynamoDB Local (and MinIO for offload): tests 6.1.1, 6.1.3, 6.1.4, 6.1.6 to 6.1.9,
6.1.10 (invalid `fromTables`), 6.1.11 (interrupted at three points), 6.1.12 (the second closing
cancelled) to 6.1.15, one case of 6.1.20, the races and reads of 6.1.21, 6.2.1 to 6.2.8, 6.2.16
and 6.2.11 to 6.2.14, each under
`escapeKeys: true`, and 6.1.1 also under `escapeKeys` off. The racing tests run real concurrent
fibers through the gated client and assert only the documented outcomes: no event lands past the
fence from a cooperative writer, and no version a row outside the fence names is deleted.

## 7. Docs to update

- `guides/blob-offload.mdx`: "EventStore streams" (the line "removed only by purge" gets the
  operation's name) and a new "Purging a stream" beside "Purge", with an example region; the IAM
  table's `s3:ListBucketVersions` and `s3:DeleteObjectVersion` rows and the writer role ("if it
  purges") name stream purges too; the distinct-table-name-or-bucket requirement for copies
  (L9) repeated there. "Purging a stream" also covers:
  - Pieces of `min(99, what maxRows leaves)` rows and backoff inside the call on throttling.
    Use `maxRows` over several calls for a long stream on a busy partition.
  - `expectedVersion` as in §3.2, including no event, a purge in progress and the first write.
  - The source table names in `deleteForeign.fromTables`, the row, attribute and version
    requirements, skipped refs in `report.foreign` and the same sources on every call.
    Scope `s3:DeleteObjectVersion` to the prefixes the purge may clear.
  - Shared stream ids and casing (L8), Global Tables (L18), and purge in the "GC per region"
    bullet under "Global Tables and replication".
  - The table permissions `dynamodb:Query`, `dynamodb:GetItem`, `dynamodb:UpdateItem` (fence),
    `dynamodb:DeleteItem` and `dynamodb:ConditionCheckItem` (pieces, closing and strays). Warn
    that a role with UpdateItem but no DeleteItem can retire a stream it can't finish purging.
    Recommend a separate purge role from append-only writers.
- `guides/lifecycle.mdx`: "Purge" gains prose only on streams, with the point of no return
  (D26) and a link to "Purging a stream" in the blob-offload guide. No new snippet.
- `tutorials/event-sourcing.mdx` (~line 1592, "Large event payloads"): the purge, with the
  order: a closing event with `seal: true`; writers stopped and their in-flight requests settled;
  every change feed consumer's checkpoint past the stream's last record and redeliveries stopped;
  head-proof records deleted or reset; purge, looping while `!complete` and stopping on
  `recreated`.
- `tutorials/event-sourcing.mdx` ~line 2167, `EventStore.ts:1048`, `DESIGN.md` ~line 7784 and
  `docs/designs/eventstore-head-proof-none.md` §"Why it is safe": "nothing deletes events, so the
  head only grows" becomes "only a purge deletes events": a version read before a purge must not
  be appended at after it with `headProof: "none"`.
- `StreamSealed`'s JSDoc (`packages/schema/src/Errors.ts`) and `stream-seal.md` §3.3: a purge
  in progress seals the stream; once it completes the id is free. The seal guide: `commandHandler`
  refuses a sealed load before folding (D30).
- `reference/api-reference.mdx`: `purge`, `PurgeOptions`, `PurgeReport`.
- `docs/designs/blob-offload.md`: §11.3's rule table ("removed only by purge" names
  `stream.purge`), §11.6 (a stream paragraph pointing here), the GC table, §17's IAM table.
- `DESIGN.md` §12: a "Purging a stream" subsection (the contract, §1 of this document).
- `CLAUDE.md` "EventStore Operations" and `.claude/rules/eventstore.md` cover the seal, token,
  ascending pieces, the check before object deletes, id reuse and unchanged append requests.
  Add D30 to "Command path order" and the store step to `.claude/rules/storage.md`.
- `examples/guide-blob-offload.ts` (region `purge-stream`) and `examples/event-sourcing.ts`
  (or the tutorial's example) for every new snippet; doctest sync.

## 8. Implementation steps

1. `EventStore.ts`: `PurgeOptions`, `PurgeReport`, the interface methods, `purge` in
   `makeStream` (wrapped `checked(named(...))`, its first step the `[EDD-9146]` check of D31)
   and in `bind`. Register `__edd_pt__` as stream-owned and hide it before decoding query
   results, including explicit raw selections, without changing any read request.
2. The purge itself, in a new `internal/StreamPurge.ts` taking what it needs from the stream (key
   composers, types, the snapshot key, the offload info and `makeWriteToken`). Its requests
   go through `Capacity.client`, every SDK call with the abort signal. Every
   write is wrapped with `diagnoseFailure` twice (`only: ["RepeatedItem"]` before the race
   mapping, everything after). Judge cancellations in D23 order. Any conditional failure, then
   some `TransactionConflict` without one (`Entity.isTransactionConflict`'s rule), means a lost
   race. Retry pure throttling unchanged with backoff, then propagate other or exhausted
   cancellations. Use `commandSkPrefix = DynamoSchema.composeKey(schema, commandKeyLabel, [], keyOptions) + "#"`
   built beside `composeCommandSk` in `EventStore.ts`. The purge calls no `KeyComposer`
   function itself; if it ever does, it joins `KeyFormInvariant.test.ts`'s `SOURCES`.
3. The store step through `GcSupport` (`familySegment`, `leadingPrefix`, `listAll`,
   `purgeVersions`, `pointerOf`), with `StreamGcSupport`'s prefix. `purgeVersions` returns
   `{ listed, deleted, retainedYoung }` from its one listing (`Entity.purge` ignores the new
   fields); the caller takes `now` before the reference read.
4. `commandHandler`: in `loadUnchecked`, skip the fold when the load shows a seal (D30).
5. Join `NoTableKeyWrites.test.ts` and `ConsumedCapacity.coverage.test.ts`.
6. Tests §6, fixtures generated once from the published 1.52.0.
7. Docs §7, examples, doctest.
8. Changeset (minor); the registry row `EDD-9196` is already in `DESIGN.md`.

## 9. Named limits

- **L1. Non-cooperative writers aren't stopped.** `headProof: "none"` writers holding a version
  read before the fence, `headProof: { additionalItem }` writers, a `loadState` record without a
  `sealedVersion` under either, releases before 1.33.0 and writers outside `append` can land an
  event during a purge: at the head (the closing sees it and re-fences) or in a gap (the final read
  sees it, `complete: false`). After a purge they can append into the empty id at a version past a
  gap. Stop such writers and let every request already sent settle before purging: an append's
  `PutItem` resent by the SDK after a lost reply, landing once the purge has deleted its row,
  re-creates the event naming a version the purge deleted. Delete or reset a head-proof record
  first. A seal on event 1 alone carries no purge token and does not skip `expectedVersion`.
- **L2. `writeSnapshot` isn't seal-aware.** During a purge it can replace the fenced snapshot
  with an unmarked one. One at the head then lets a `headProof: "snapshot"` writer at `H` pass its
  proof and land `H + 1` until the next attempt re-fences (the closing transaction's check on
  `H + 1` sees it), which is the residual `writeSnapshot`'s own JSDoc describes for a seal. One
  delayed past the purge's end recreates a snapshot row, with its object, for a stream with no
  events, and `readLatest` answers from it. Stop snapshot jobs and let an after-append snapshot
  settle before purging. A later call removes the stray while event 1 is absent.
  The closing checks for a row of the snapshot type at its key (§4.4), so a concurrent purge cannot leave
  a token on a newly arrived snapshot by closing around it. If an old token is already
  present on a stray snapshot when the id is reused, the mismatch can block subsequent
  purges just like a fenced head above a gap (L4).
- **L3. Zero-event appends and sentinels** landing after the sentinel pieces are found by the
  final read (`complete: false`); with a re-created stream they stay with it.
- **L4. A stream with a gap** (made only by a non-cooperative writer) is fenced at its ends; an
  event below the gap is open until deleted, and with event 1 gone an append at version 0 isn't
  stopped (its stream is then reported as `recreated`). If the old fenced head survives
  above the gap, even a fresh call can see its token before reading the new event 1.
  A mismatch with the oldest event is indistinguishable from reads across a close and
  reuse. The call stops with `complete: true, recreated: true` and leaves the rows alone.
  Later calls can do the same until the stray head or snapshot (L2) is removed or
  replaced. Inspect the rows before reusing an id with a gap.
- **L5. Retired rows naming deleted versions.** Between a piece's store deletes and its
  transaction, after a store `delete` that removed some versions and failed, after a cancelled
  closing, and for as long as a failed purge isn't finished, rows of the fenced stream name
  versions already deleted: an eager read of one fails with the store's error, and so does a
  `commandHandler` load that meets one, before it can report the seal. Finish the purge (D26).
- **L6. Projections and the change feed.** A record of the stream delivered after its event is
  purged fails: an eager projection decodes before it checks what was already applied
  (`EventProjection.ts:1760–1830`), so even an already-applied record is a store failure, always
  reported, which holds its shard; and a lagging projection that has to gap-fill (not a `latest`
  source, and not a batch already covering the events it needs, `ProjectionEngine.ts:2156–2174`)
  fails on the events that are gone. A record is delivered again after an unrelated failure earlier
  in its batch, so a projection row showing the head isn't enough. On the polled change feed a held
  shard is not recovered when its records leave the stream after 24 hours: the read fails with
  `ChangeFeedTrimmed` (`ChangeFeed.ts:658–700`); a Lambda trigger follows its own retry and age
  settings. A projection row that kept its checkpoint (a `removal` tombstone keeps it) takes a
  re-created stream's first events as already applied (`ProjectionEngine.ts:2156`). Purge once
  every consumer's checkpoint is past the stream's last record, and don't reuse a purged stream id
  behind a projection. Other change-feed consumers see a `MODIFY` per fenced row and a `REMOVE` per
  deleted row.
- **L7. Mid-purge readers.** `read`, `readFrom`, a custom replay or a `loadState` built on them see
  a sealed stream with a gap, and a reducer folding it can fail (only `commandHandler` refuses
  before folding, D30). `readLatest().seal`, `event.sealed` and `StreamSealed.sealedVersion` point
  at whatever the head was, or, from an unverified load, at the event of a lagging snapshot's
  version while it is left, which an application that gives the sealing event meaning (a
  changeover's closing event) misreads. Append a closing (erasure) event with `seal: true` before
  purging, so the head's mark is the seal it already holds, and stop readers that replay.
- **L8. Rows under another key text** are not found, and a later `rekey` can move them into the
  purged partition. On a table switched to `escapeKeys: true` and not rekeyed, the partition
  `foo bar` composes can hold rows the id `foo%20bar` stored under the old text: `read` returns
  them, `append` conflicts with them, and purge deletes them (D11). Run `rekey` to completion
  first, and not alongside a purge. Ids composing one key are one stream and purge deletes
  it whole. With escaping off, `("a#b", "c")` and `("a", "b#c")` share a key. Use
  `escapeKeys: true` or keep `#` out of ids. With either setting the default lowercase casing
  merges `Ab3x` and `aB3X`. For case-sensitive ids use `casing: "preserve"` from the first
  write. Changing casing moves the keys.
- **L9. Copies that outlive the purge:** backups, point-in-time recovery, exports, the change
  feed's records and S3 retention keep the data until they expire (`blob-offload.md` §11.8).
  S3 replicas keep their versions until a purge or sweep in that region frees them (L18). A table of the same name in another account or region that uses the
  same bucket computes the same hashes, so its versions look like this table's own, and the store
  step deletes those older than the in-flight age that this table's rows don't reference: give
  copies another table name or bucket, as §11.8 already requires.
- **L10. Store strays:** a young version no row named (in flight, or a crashed upload less than
  the in-flight age old) is left for a sweep or a later call; strays under a leading prefix no row
  the call deleted named are left for `sweepStore`; a store without `list` never finds a stray.
- **L11. Foreign versions.** By default a call keeps and reports the foreign versions
  named by rows it deletes. Adding a source table after a row is gone cannot recover
  its pointer. Use the same `deleteForeign.fromTables` on every call, including retries
  and concurrent purges. Name a source only if it and every other copy can lose these
  versions. Purge recomputes all three hashes for the named table and this row's
  partition key, stream family, sort key and attribute (D14). The prefix may differ.
  The check cannot tell which versions a live source still uses. Scope
  `s3:DeleteObjectVersion` to the prefixes the role may clear. Purge never lists
  foreign prefixes or discovers unreferenced foreign versions.

  A foreign ref with an empty version or a hash mismatch always stays in `foreign`,
  even when opted in. On S3 an empty version omits `VersionId`, which
  can hide the current object behind a delete marker. The S3 store refuses uploads
  with a missing, empty or `"null"` version id, including writes to unversioned and
  suspended buckets. A key-per-write store legitimately pins an immutable key with
  `version: ""` (`blob-offload.md` §12.4). Purge still deletes those **own** objects,
  both from pointers and from its own family listing.
  `report.foreign` is lost with a call that doesn't return: one interrupted after a piece
  committed, one that fails later, or one that returns after another purge finished. Pass
  `onForeign: "fail"` when the list matters (D33). It refuses after the fence, so the stream is
  already retired. It names one piece's refs at a time, and several missing tables can take
  several calls. A ref that no table can cover (above) is refused on every call. Finishing
  with `onForeign: "report"` deletes the later pieces too, and the error names none of their refs.
  First record every ref the stream still names with lazy reads (`data.ref`, `state.ref`). A call without the option, or an earlier
  release, still deletes such rows, so use it on every call.
- **L12. A call purges the live stream it finds.** A stream re-created between two calls looks
  like any live stream: without `expectedVersion` the next call purges it, and with it,
  only one re-created at the same head. A non-cooperative writer's event past a closed purge
  refuses a later call that passes `expectedVersion` (`VersionConflict` with that event's
  version): purge it without, once you've looked.
- **L13. A writer that keeps landing past the fence** keeps a call from completing (three attempts
  each, then `complete: false`).
- **L14. Idempotency is forgotten with the sentinels.** A command redelivered after its sentinel
  is deleted runs again: during the purge it gets `StreamSealed`, after it it decides against an
  empty stream and can create it anew. Purge once redeliveries have stopped (the sentinels' TTL is
  the usual window).
- **L15. An item too large for the fence.** The token takes 42 bytes (`__edd_pt__` and 32
  hex digits), plus 15 bytes for `__edd_sealed__` and a `BOOL` when the marker was absent.
  If this takes an event or snapshot past 400 KB, DynamoDB rejects the transaction.
  The purge reports a diagnosed `ValidationError` naming the item. A stream whose opening
  fence cannot fit needs manual cleanup.
- **L16. The store step isn't bounded by `maxRows`.** On a store with `list`, the finishing call
  reads the whole partition and lists the family into memory (`GcSupport.listAll`). Its time and
  memory grow with the rows left in the partition and the family's versions, normally few, since
  each piece deleted its own. A call timed out there makes no progress on the next attempt either,
  so give the finishing call room.
- **L17. A call paused before seeing or committing a fence.** The call can still open a
  fence on a replacement at the same head. Like a fresh or redelivered call (L12), it has
  no token identifying the earlier stream. Keep the id unused until such calls and
  redeliveries have stopped. Pass `expectedVersion` to guard against a different live head.
- **L18. Global Tables.** On a multi-Region eventually consistent table, conditions are local and
  last-writer-wins replication can restore a deleted event. Stop writers in every region, let
  replication settle and purge in one region. Version-id deletes free only that region's bucket.
  After the row deletes replicate, run `purge` with each other region's store. With no event it
  reaches steps 8–9, deleting listed family versions older than the in-flight age and leaving
  younger ones. That region's `gc.sweepPartition` or `sweepStore` also works. Without `list` these
  versions aren't found (L10). Other regions cannot discover foreign versions from deleted
  rows, since the purge never lists a foreign prefix (L11).

## 10. Owner decisions

Recorded 2026-12-20. Every scoping decision in §2, D1 to D31, is accepted as written, with these
answers to §11's questions:

1. **Eager projections are not changed.** A store failure on a purged stream's version stays a
   held record; L6 stays a named limit, and the guide's order (a sealing erasure event, every
   consumer's checkpoint past the stream, then purge) avoids it.
2. **`maxRows` has no default**, as `Entity.purge`; `Effect.timeout` is the bound.
3. **D30 ships in this change:** `commandHandler` refuses a sealed load before folding its events,
   with the same requests.
4. **No own-row check (D11 stays out).** Purge deletes what reads select under the current key
   text, with no comparison of the stored `streamId` and no `rekey` readings. L8 stays a named
   limit, and the guide says to run `rekey` to completion before purging and not alongside it.

The design review of 2026-12-20 (findings C3 to C12) amends the design: throttling cancellations
are resent with backoff (D23), a Global Tables limit, the IAM actions a purging role needs, the
first store delete counted as a call's first write (D5), and the test-plan and wording fixes.
They are applied with the implementation.

The owner approved D32 after implementation review. A purge token distinguishes a standing
fence from an ordinary seal and protects an id reused after a call has seen that fence.

**Issue amended 2026-12-20: foreign option and per-piece order for every named version.**
D8 and D14 apply to the closing as well as every piece. The default preserves foreign
versions. Explicit opt-in frees eligible versions before the rows that name them.

**Round 3.** The owner approved fixing T1, T2, T-R1 and T-R2 (§13). For T2 the owner
requires `fromTables` provenance for each pinned foreign version (D14). D6 guards an
absent snapshot by type at closing. D16 and D27 require store work and the extra guard
read only for selected deletes within a piece.

**#315, 2026-12-21.** The owner accepted D33: a top-level `onForeign`, the refusal as the `cause` of a
`ValidationError`, a check per piece after the fence, only the failing piece's refs, a permanent
refusal of refs no table covers, and the guard re-read before failing. `Entity.purge`, which skips
foreign versions without reporting them, is a separate matter (since fixed: `blob-offload.md` §11.6).

## 11. Open questions

1. Should an eager projection treat a store failure on a version that no longer exists, for a
   stream with no row, as a skip rather than a held record (L6)? That is a projection change, out
   of this issue's scope, and the guide's order avoids it.
2. Should `maxRows` have a default (say 1,000) so a caller under a time limit gets a bounded call
   without asking? Recommended: no default, matching `Entity.purge`, with `Effect.timeout` safe.
3. D30 changes `commandHandler` for every sealed stream, not only one being purged: a sealed load
   is refused without its fold. Should it ship in this change, or separately? Recommended: in this
   change, since it is what makes the purge's `StreamSealed` promise hold for reducers that need
   every event, and it changes no request.
4. D11 reverses the first draft, which refused another id's rows (`[EDD-9197]`) on the view that
   deleting someone else's data is worse than refusing. Purge is the one operation that deletes a
   whole partition's worth of rows by key: should it be an exception to "no operation checks whose
   row it finds", with a single comparison of the stored `streamId` text and no historical forms?
   Recommended: no; the key-text contract and "run `rekey` first" cover it (L8).

## 12. What was checked

At `3be3a777`:

- `EventStore.ts`: `runtimeStoreCheck` 360–380 (store only); `SEALED_ATTRIBUTE` 1793;
  `WRITE_TOKEN_ATTRIBUTE` 1795–1806 (random per single-event put); `sealedVersionOf` 1849;
  `streamAppendVerdict` 1917–1956 (the first put's returned item decides `StreamSealed`);
  `checked` / `named` / `rooted` 3464–3496; `routeItem` and its `[EDD-9146]` 4374–4398; event puts
  4779–4797; snapshot proof 4851–4876; contiguity check 4896–4906; `sendAppendPut` 4137–4190;
  `writeSnapshot` 5514 (its monotonic condition 5563); `readLatest`'s unverified path 5745–5777
  and its seal 5854–5871; a read's `sealed` 3811; `headProof: "none"`'s premise 1048;
  `gcSupport` 6172–6193; rekey's `streamKeys` 6218–6297 (the 1.36, 1.37 and escaped schemas,
  `"ambiguous"`) and stream move 6201–6859; the wrapped operations 6861–6913; `bind` 7195–7363
  (`[EDD-9146]` at bind 7250–7256); `refuseSealed` 8467; `loadUnchecked` 8492–8587 (folds before
  the seal is checked).
- `Entity.ts`: `isTransactionConflict` 682; `purgeOffloaded` 9412–9476; `purge` 17627–18066 (batch
  retries 18033, `diagnoseFailure` on its batches 17997–18022).
- `internal/GcSupport.ts` (ownership, `confirmRead`, `listAll` 395–416, `purgeVersions` 493–519
  returning a count, `StreamGcSupport`), `internal/BlobKeys.ts` 114–134 (hashes over the table
  name, not account or bucket; `STREAM_FAMILY_SK`; object key per row sort key),
  `BlobGc.ts` 284–290 (public `sweepPartition`), 808–825 (event rows skipped) and 1297–1332 (the
  private, unbracketed stream sweep), `internal/BlobStoreContract.ts` 187–188 (`delete`, absent
  refs succeed), `blob/S3BlobStore.ts` 1058–1100 (`DeleteObjects` per chunk, some versions deleted
  when it fails), `internal/BlobLedger.ts` 1365–1385 and 1560–1586 (a provably cancelled upload is
  rolled back).
- `internal/WriteDiagnosis.ts` 1195–1233 (a cancellation's validation reasons diagnosed),
  1763–1810 (`diagnoseFailure`, `RepeatedItem` before a site's race mapping);
  `internal/TransactWriteOps.ts` 436–446 (public `transactWrite` refuses `appendOp`);
  `test/NoTableKeyWrites.test.ts`; `test/helpers/GatedClient.ts`; `test/helpers/RecordingTable.ts`
  254–258 (its `onRequest` hook only records).
- `internal/ProjectionEngine.ts` 2078 (`gapError`), 2146–2185 (`runOf`: `latest` and covered
  batches read nothing, `alreadyApplied`); `internal/EventProjection.ts` 579–586 (store failures
  always reported), 1760–1830 (decoding before `applyBatch`), `INSERT` only;
  `change-feed/ChangeFeed.ts` 650–715 (`ChangeFeedTrimmed`), 899–905.
- `docs/designs/blob-offload.md` §4.5, §11 (§11.8: copies need another table name or bucket), §17;
  `stream-seal.md` §5; `eventstore-head-proof-none.md`.
- `SEALED_ATTRIBUTE` / `__edd_sealed__`: read only in `EventStore.ts` across every package's
  `src` (workflow, geo, change feed, projections, `BlobGc` included).
- `DESIGN.md` registry: no code at or above 9196 on `main`, `feat/305-aggregate-list-ranges`
  (`f5be109f`) or any other local branch.

## 13. Review dispositions

An adversarial review (R1 to R14) was checked finding by finding against the code. Each was real,
or partly real; none was dismissed outright. Where the report's remedy was machinery for a case
unlikely in practice, the case became a named limit instead.

| Finding | Verdict | What changed |
|---|---|---|
| R1. Batch deletes let a stale writer reuse versions | Real. The hole takes a whole append (several events, side writes, a sentinel, a snapshot replacing the fenced one), not one event, and an `expectedVersion` from a lagging read model reaches it with no stream load. | D7: pieces are transactions, so the fence is whole at every moment. The batch hole limit and the batch-or-transaction open question are gone. |
| R2. A delayed purge can destroy a re-created stream | Real for both rows and objects, under concurrent purges or a call paused across another's close. | D7, D27 and D32 require the same token for pieces, closing and object deletes. L17 covers a call still without a fence. |
| R3. The no-event path can delete a new stream's sentinel | Real, narrow. | D28: strays are deleted in transactions checking event 1 is absent, and a re-creation is left and reported. |
| R4. Resumption and `expectedVersion` can't tell a new stream from a straggler | Real: a straggler above the fence refused the next call, a same-head re-creation was purged, and a retry after progress could raise the "nothing written" conflict. | D5 compares only before a call's first write, never on a purge in progress; `recreated` ends a loop on `complete` (D18); §1.4, §1.8 and L12 say what remains. |
| R5. Objects first can leave rows unreadable after a failed purge | Real: §1.3 overstated it. The proposed durable references are rejected: a failed purge never leaves a usable stream. | D26 makes the fence the point of no return; §1.3 is restated for rows outside the fence; L5; §5 and 6.2.3 split partial store success, a cancelled closing and a failure after the closing. |
| R6. A sealed stream with gaps is unsafe to replay | Real: `commandHandler` folds before refusing. Partly wrong on `loadState`: only the pre-decide refusal is skipped, the append's own check still refuses under the default proof. | D30 refuses before folding; §4.8 gives verified and unverified seals apart; §1.1 is qualified for consistent reads; L7 covers other readers. |
| R7. Cancellations hide permanent rejections; no write diagnosis | Real. The near-400 KB example is extremely unlikely, but the policy was wrong for any non-conditional reason. | D23 judges conditional failures then transaction conflicts as races, retries pure throttling with backoff and propagates other or exhausted cancellations; D29 diagnoses every write and joins `NoTableKeyWrites`; `TransactionCancelled` in the channel (D20); L15. |
| R8. `checked` doesn't enforce escaped keys; store failures on a stream that stopped offloading | Real, both. | D31 checks `[EDD-9146]` before anything is read; D16 makes every store failure there a `ValidationError` with its cause. |
| R9. `streamKeys` brings historical key handling into purge | Real, and the check itself broke the rule that no operation checks whose row it finds. | D11 is out, `[EDD-9197]` is removed from `DESIGN.md` (never released), L8 is extended. |
| R10. Test outcomes contradict the code | Real, all six: `H − 1` gives `StreamSealed`, `DuplicateCommand` outranks, `transactWrite` refuses `appendOp`, random tokens, rolled-back uploads, private `sweepStreamPartition` and a recording hook that can't interrupt. | §4.8's matrix; §6 rewritten (gated client, `additionalItems`, masked fixtures, fault injection, public `sweepPartition`). |
| R11. Counts the APIs can't establish | Real. | §3.3 defines counts as processed per call; `purgeVersions` returns its listing's decision (step 3 of §8); the closing is asserted from recorded requests. |
| R12. Projection progress isn't readiness | Real: decoding precedes the already-applied check, and trimming fails the polled feed. | D12 and L6: consumers' checkpoints past the stream's last record; the gap-fill claim qualified. |
| R13. `maxRows` leaves the store step unbounded | Real. | D9 takes `now` first and pages to the end; L16. |
| R14. Same-named tables sharing a bucket; a lost-reply put resent after a purge | Real, operational. | L9 and L1. |
| C3. Throttled cancellations | Accepted | D20, D23 and §§4–8 distinguish races, throttling with five retries, and rejections. |
| C4. Global Tables | Named limit | L9 and L18 require quiescence and per-region cleanup. |
| C5. Test-plan gaps | Accepted | §§4, 6 and 8 cover mixed conflict reasons, cased sentinel prefixes, connected races and MinIO listing. |
| C6. Purge role | Accepted | §7 lists the table permissions and warns about a partial grant. |
| C7. Conflict after store deletes | Accepted | D5 stops comparing at the first store delete sent or table write committed. |
| C8. Stale piece under another fence | Fixed by the purge token | D7 and D32 bind the piece to the oldest event's mark and token. |
| C9. Inverted middle range | Accepted | §4.4 skips the query for adjacent or identical ends. |
| C10. Ids sharing one key | Named limit | L8 and §7 cover delimiters and casing. |
| C11. No-event version check | Accepted | §§3.2 and 7 spell out when the comparison is skipped. |
| C12. Lifecycle example | Accepted | §7 calls for prose and a link only. |

### Implementation review, 2026-12-20

| Finding | Verdict | What changed |
|---|---|---|
| IR-S1. Different ids can compose the same key | Rejected | The key-text contract applies to purge (L8). The owner declined an own-row check (§10.4). |
| IR-S2. A delayed purge can delete a newly created stream | **S2: fixed by the purge token** | D32 binds each call to the first fence it sees or commits. D27 checks that same token before object deletes. L12 and L17 cover calls that have seen no fence. |
| IR-C1. A stale closing reopens a fenced replacement's middle | Fixed by the purge token | The closing checks the token on both ends and the snapshot (§4.4). |
| Re-review R1. A stale piece deletes a replacement's middle by key | Fixed by the purge token | The piece checks the token on the oldest event in the same transaction. A new fence has a fresh token (§4.7). |
| IR-C2. Redundant partition read on a store without `list` | Accepted | The reference read moved inside the `list` branch (D9, §4.5, L16). |
| IR-C3. A conflict can precede `recreated` | Superseded by D32 | A call that has seen the token recognizes a replacement before comparing live versions (D28). |
| IR-C4. Missing store checked before escaped keys | Rejected | Matches unbound `append`. Sections 3.1 and 3.4 give the order. |
| IR-C5. Unconsumed changeset | Rejected for this step | Release sequencing is decided at PR time. |
| Issue amendment, 2026-12-20. Foreign versions and interruption within a piece | Accepted | D8 and D14 cover every named own version and eligible opt-in foreign version before the row transaction. Sections 3 and 6 cover counts, retries, copies and interruptions. |

### Round 3

| Finding | Verdict | What changed |
|---|---|---|
| T1. Empty foreign versions can hide a current object | Fixed | D14 retains and reports these refs. L11 explains why own immutable keys still work. The MinIO test checks that the current version stays current. |
| T2. A planted pointer can target an unrelated library object | **T2: closed by fromTables provenance** | D14 compares all three hashes with the key for the same row and attribute under a named source table. Mismatches stay in `foreign`. L11 covers live sources and prefix permissions. |
| T-R1. A closing can leave a snapshot with an old token | Fixed at closing | D6 and §4.4 check for the stream's snapshot type at its key, allowing unrelated rows. A late snapshot joins the retried closing, even if another call fenced it. L2 and L4 cover pre-existing stray tokens and gaps. D32 still protects a replacement from a purge that saw the old fence. |
| T-R2. A piece retaining all refs reads the fence and requires a store | Fixed | D16 and D27 select refs before the extra read and store lookup. Retained refs are reported on commit. A supplied store can still list the own family (§4.5). |
