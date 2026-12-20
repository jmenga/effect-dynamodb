# Design: purging an event stream (#308)

**Status:** proposed. Every scoping decision in §2 is a recommendation; §10 is left for the
owner's verdicts.
**Decision asked for:** add `stream.purge(streamId, options?)` to `EventStream` and
`BoundEventStream`: it deletes one stream's events, snapshot and command sentinels and frees
their offloaded objects, bounded and resumable, behind a fence made only of what `append`
already checks.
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
- **Fence:** the marks a purge writes so no cooperative writer can land an event while it
  deletes (§4.2).
- **Piece:** the rows one call deletes between two reads, at most `maxRows` in a call.
- **Own / foreign version, in-flight age:** as in `blob-offload.md` §11.2 and §11.4. A
  version is the stream's own when its key's partition and family hashes are the ones this
  table computes; the in-flight age is `maxUploadAge` + 15 minutes.

## 1. Guarantees

**Promised.**

1. After a call that reports `complete: true`, no event, snapshot or command sentinel of the
   stream id is left in its partition, and every own version a deleted row named is deleted.
   `read`, `readFrom`, `readLatest`, `currentVersion` and `readSnapshot` answer as for a
   stream that never existed.
2. While a purge is in progress, no cooperative writer that loads the stream lands an event: a
   writer at the head gets `StreamSealed`, any other gets `VersionConflict` and, reloading,
   `StreamSealed`. A cooperative writer whose load predates the fence can land one event in the
   hole an unprocessed batch item leaves (L4); the purge finds it and the next call purges it.
3. No object a surviving row names is deleted. A version is deleted only when a row this call
   deleted named it and the row was the stream's own, or when the store lists it, no row of the
   partition references it, and it is older than the in-flight age.
4. A purge interrupted anywhere (a failure, a timeout, an interruption, `maxRows`) finishes
   when called again with the same arguments. Nothing it needs is kept outside the table.
5. `append`, `appendOp`, `commandHandler`, `writeSnapshot` and every read send exactly the
   requests they sent at `v1.52.0`. The fence adds no read, write or condition to them.
6. Rows of other stream ids are never deleted: a row whose stored id composes another
   partition key is refused (`[EDD-9197]`), not deleted. Foreign versions are never deleted.
7. A stream that doesn't offload needs no `BlobStore`, and is purged under either
   `escapeKeys` setting.

**Not promised** (each is a named limit in §9).

- A non-cooperative writer is not stopped. Its event is found and the call reports
  `complete: false`, but it can land while the purge runs.
- Projections, read models, their tombstones and outbox items are not touched.
- Rows of the stream stored under another key text are not found.
- Backups, point-in-time recovery, exports, the DynamoDB stream's 24-hour records and S3
  replicas keep what they hold until they expire.
- A young version no row named is left for the sweep or a later call.
- Command idempotency doesn't survive the purge: its sentinels are the stream's rows.
- Mid-purge, the head reads as the stream's seal, whatever event it is.

## 2. Scoping decisions

| # | Decision | Verdict | Recommendation | Alternatives | Why |
|---|---|---|---|---|---|
| D1 | Operation and placement | **in** | `stream.purge(streamId, options?)` on `EventStream` (`R = DynamoClient \| TableConfig`) and `BoundEventStream` (`R = never`), as the issue suggests. | A `BlobGc` operation; a table operation (`db.tables.T.purgeStream`). | Every other per-stream operation is on the stream, and purge deletes rows first and objects only as part of that. `BlobGc` frees objects and never deletes rows. |
| D2 | What stops an append while the purge runs | **in** | A fence made of the marker `append` already checks: the head gets `__edd_sealed__ = true`, the oldest event `__edd_sealed__ = false` and the snapshot `true`, in one opening transaction that also checks event `H + 1` is absent (§4.2). | (a) No fence, a documented limit. (b) A new purge attribute every append checks. (c) Delete with no marks, head down or oldest first. (d) A placeholder row at `H + 1`. (e) rekey's move pattern alone (mark event 1). | (a) leaves a hole any stale writer refills, and a head-down purge reuses versions. (b) changes every append's request, which this design must not (§1.5). (c) fails as §4.3 shows. (d) stops even `"none"` writers at the head, but reads that take the newest row (`currentVersion`, a `Limit: 1` head read) and the change feed would meet a row that isn't an event. (e) `__edd_moved__` is rekey's own guard, and no append reads it. The shape of rekey's flip (one transaction conditioned on the head + 1 being absent) is kept. |
| D3 | `true` on the head, `false` on the oldest event | **in** | The head's `true` is a seal: a racing writer gets `StreamSealed`, and loads report the seal. The oldest event's `false` fails the contiguity check (`attribute_not_exists(#sealed)`) but is not read as a seal (`=== true`, `EventStore.ts:3811`, `5856`; `sealedVersionOf`, `1849`). | `true` on both; another value on the head. | With `true` on the oldest event, readers take the oldest marked event as the seal (`5854–5857`), so every load would report a seal at version 1 and log events past it. Any value but `true` on the head makes a racing writer's failure a `VersionConflict`, which `commandHandler` retries until its schedule ends. Nothing else reads the marker: it appears only in `EventStore.ts` (a grep of every package's `src`), read by value in reads and `sealedVersionOf`, and by presence only in append's conditions and rekey's flip, which tests the head's (`6680–6683`), and the head carries `true`. |
| D4 | What a writer sees | **in** | During the purge: `StreamSealed` at the head or the snapshot proof, `VersionConflict` elsewhere, then `StreamSealed` on reload. After it: an append at version 0 creates a new stream. `StreamSealed`'s JSDoc and the seal guide say a purge in progress seals the stream for good, and the id is free once the purge completes. | Refuse appends to a purged id for ever (a tombstone row). | A tombstone is a row left behind by a purge that is meant to leave nothing, and every append would have to check it. |
| D5 | Optional `expectedVersion` | **in** | Compared with the head before anything is written, on every call: a different head is `VersionConflict { expectedVersion, actualVersion }`, with nothing written. A stream with no event passes, so a call after the closing transaction finishes the store step. | None (always purge what is there). | A caller can refuse to purge a stream that moved, and a loop re-running the purge refuses a stream re-created at another head. |
| D6 | The order rows are deleted in | **in** | Fence; then events `L + 1 … H − 1` in ascending order, piece by piece; then command sentinels; then the oldest event, the head and the snapshot in one closing transaction, guarded as read, which also checks `H + 1` is absent (§4.3). | Head down; oldest first, ends included; descending middle. | Ascending keeps one invariant all the way: every event left unmarked has its successor. No cooperative writer can then land. The ends go last because they carry the fence, and one transaction makes the stream disappear at once. |
| D7 | Middle rows by `BatchWriteItem` | **in** (see open question 1) | 25 deletes a request, chunks in ascending order, unprocessed items retried as `Entity.purge` does (`Entity.ts:18033`), then `DynamoError` "purge again to finish". | `TransactWriteItems` of up to 100 contiguous deletes, which keeps the invariant of §4.3 at every moment. | A batch's deletes land in no set order, and an unprocessed item can stay while its successor is gone: through the retry backoff and, when the retries run out (throttling, the likeliest cause), until the next call. In that hole an event is unmarked with no successor. Only a writer whose load predates the fence can use it, on its first send: a writer that loads during the purge sees the seal. Its event is found by the closing read (§4.7, `complete: false`) and purged by the next call, and no version a surviving row names is deleted (§1.3). So the hole costs another call, where transactions would double the write cost of every purge's middle rows. Named limit L4. |
| D8 | Objects before rows | **in** | For each piece: the own versions its rows name are deleted (`BlobStore.delete`), then the rows. The closing transaction's three rows likewise. Nothing is deleted from the store before the fence commits. | Rows first, objects once every row is gone (`Entity.purge`'s order). | One row names each stream object: an event's object key is its own row's (`BlobKeys.ts`, object hash over the row's sort key), and so is the snapshot's. A version deleted early is therefore one no other row can need. A re-run reads the row again and deletes the version again (`delete` of an absent ref succeeds). Rows first, interrupted, leaves the objects named by nothing: a store without `list` never finds them, and one with `list` keeps any less than the in-flight age old. The cost is a window in which a row of a fenced stream points at a deleted object (L6). |
| D9 | The store step | **changed from issue** | Only in the call that finishes: one consistent read of the whole partition for the refs `R` any row still holds; list the stream's family prefix and each leading prefix a row this call deleted named; delete each listed version not in `R` that this call named or that is older than the in-flight age; then one more consistent read of the stream's rows to decide `complete` (§4.5). No live-row bracket. | The issue's confirm-read bracket (a `GetItem` of the live row before and after). | A stream has no live row to bracket: after the closing transaction there is none, and `sweepStreamPartition` already reads a stream's partition unbracketed (`BlobGc.ts:1297`), since events are immutable and a snapshot write uploads afresh, so no row can come to hold an existing version. The read after the listing does the bracket's other job: a row that appears meanwhile is seen. |
| D10 | What the stream's rows are | **in** | What its reads select: rows of the stream's partition with one of its three types (`<stream>.event`, `<stream>.snapshot`, `<stream>.command`), in their sort-key ranges. A stream index's attributes are on its event items and go with them. | Every row of the partition. | Delete by stream id, never by partition (the issue): another member's rows can share a partition key text, and their rows are theirs. |
| D11 | The own-row check | **in** | A row's stored `streamId` must have a reading that composes this partition key under the current key text (rekey's `streamKeys` reading, `EventStore.ts` rekey handler). A row with none is refused, `[EDD-9197]`. Ids that fold to one key (`"ABC"` and `"abc"` under lowercase casing) are one stream and pass. | No check: delete what reads select. An exact match on the stored id text. | Without a check, purging `foo bar` on a table switched to `escapeKeys: true` without `rekey` deletes the stream `foo%20bar` stored there under the old text. Deleting another person's data is worse than refusing. An exact text match would refuse a stream whose writers spelled the id in two casings. The check reads only rows the purge reads anyway. |
| D12 | Projections, read models, tombstones, outbox items, head-proof records, `loadState` records | **out** | Not touched. The guides give the order: append a closing (erasure) event with `seal: true`, mapped to the projection's `removal`; wait for every projection to pass the head and for command redeliveries to stop; delete or reset any head-proof record; then purge. | Purge drives the projections' `removal`. | Purge doesn't know which projections read a stream: they're separate definitions, often on other tables or services. Projections take `INSERT` records only (`EventProjection.ts`), so a purge's `MODIFY` and `REMOVE` records don't reach them. The consequences are named limit L7. |
| D13 | Rows under another key text | **out** | Not found: purge reads the partition the current setting composes, as every operation does (CLAUDE.md "Nothing is promised until `rekey` finishes"). The guide says to run `rekey` to completion first. | Look under every form too. | A second read under other texts is the fallback the key-text contract forbids. An offloading stream can't have such rows, since offloading requires escaped text and `rekey` refuses to move a pointer row. |
| D14 | Foreign versions | **changed from issue** | Kept, as `Entity.purge` keeps them. The report lists every foreign ref a deleted row named (`foreign: ReadonlyArray<BlobRef>`), so a caller who knows the source is gone can `BlobStore.delete(report.foreign)` itself. No option. | The issue's option to delete them (`foreign: "delete"`). | A foreign version is another table's own, and that table may still hold the row naming it (a restored copy's source). Being table-local is what makes GC safe (`blob-offload.md` §11.2), and an option would make it a flag. The refs give the caller the same power, in its own code, with its own knowledge. |
| D15 | A store without `list` | **in** | Only the versions deleted rows named are deleted. Nothing else is found. | Refuse to purge an offloading stream on such a store. | Matches `Entity.purge` (`GcSupport.purgeVersions`). The versions rows name are all of a healthy stream's objects. |
| D16 | Streams that don't offload | **in** | No `BlobStore` is needed and none is asked for. Rows holding a pointer anyway (a stream whose `external` was turned off) have their own versions deleted through the store in context (`Effect.serviceOption`, as reads resolve them), and with none, the call fails with a `ValidationError` whose `cause` is the `BlobStoreError`, before it deletes that row. | Delete such rows and leave their objects. | Leaving objects contradicts "gone by request". A `ValidationError` caused by the store's error is what a read of such a row already gives (`EventProjection.ts:579–585`), and it keeps a non-offloading stream's error channel as it is. |
| D17 | Bounded and resumable | **changed from issue** | `maxRows`, the most rows a call deletes in pieces (middle events and sentinels). The fence and the closing transaction (at most three rows) don't count. No cursor: each call reads where the stream stands, and the fence is the state. A caller can also bound a call by time (`Effect.timeout`), since an interrupted call is safe (§1.4). | The issue's `maxEvents`; a cursor in the report. | Command sentinels are rows too, and each costs a write. A cursor would be a second record of the progress the table already holds. Since nothing a caller passes says where to start, it can't widen a purge or skip a row, and replaying a call is just another call. |
| D18 | When `complete` is `true` | **in** | When this call committed the closing transaction (or met a stream with no row) and the read after the store step found no row of the stream. Young unnamed versions left for the sweep don't make it `false`: `versions.retainedYoung` counts them, and a call made after the in-flight age frees them. | `true` only when the store holds nothing of the stream either. | A young unnamed version can be a racing upload of a writer creating the stream anew, which no purge may delete. `Entity.purge` leaves the same versions. |
| D19 | The report | **in** | `{ complete, rows: { events, snapshots, commands }, versions: { listed, deleted, retainedYoung }, foreign }`, counted for this call. | A `SweepReport`. | A `SweepReport`'s `marked` and `busy` mean nothing here, and it has no row counts. The names follow `SweepReport` where they mean the same. |
| D20 | Errors and requirements | **in** | Error channel: `DynamoClientError \| ValidationError \| VersionConflict \| StreamWriteErrors<TOffloaded>`. An offloading stream with no store dies `[EDD-9115]` at first use (and `EventStore.bind` at bind), as every stream operation does through `checked`. Escaped text is `[EDD-9146]`, already raised for any operation of an offloading stream. One `Capacity.operation` entry point, `EventStream.purge`, with a case in `ConsumedCapacity.coverage.test.ts`. | `Entity.purge`'s typed `BlobStoreError` (`NotProvided`). A new tagged error. | A stream's operations share one store check, and purge is one of them. Every outcome is an existing error: a moved head is the `VersionConflict` a stream already raises, and a refusal is a `ValidationError` with a code. |
| D21 | New diagnostic codes | **in** | `[EDD-9196]`, invalid options, and `[EDD-9197]`, a row of another stream id, both `ValidationError`s, allocated in `DESIGN.md` in this commit. | Defects. | Both are the caller's input or data, and a caller's value is never a defect. |
| D22 | The issue's prefix helper | **out** | Dropped. | Export a function returning a stream's object prefix. | It would make the hashed key scheme public API, tied to the pointer codec. A caller deleting under it skips the in-flight age and `R`, so it can delete a racing writer's upload that a row then names. Purge covers what it was for. |
| D23 | A writer that keeps landing past the fence | **in** | The fence and the closing transaction are each retried from a fresh read, three attempts in all (`GUARDED_PUT_ATTEMPTS`), then the call returns `complete: false` with what it did. | A new error. | Only a non-cooperative writer gets past the fence, and the caller has to stop it. An error would add nothing the report doesn't say. |
| D24 | Appends and reads unchanged, pinned | **in** | A test records every request `append`, `appendOp`, `commandHandler` (each head proof, sealing, idempotent, inline snapshot), `writeSnapshot` and the reads send, against a fixture generated once from the published 1.52.0 and never regenerated. | Review only. | §1.5 is the promise that lets this design fence with no change to append. Only a pinned fixture keeps it. |
| D25 | Not on `DynamoClient.make` or `BlobGc` | **out** | Streams are bound through `EventStore.bind`, and `BlobGc` doesn't delete rows. | | Nothing asked for, nothing gained. |

## 3. Public API

### 3.1 The operation

~~~ts
interface EventStream<TEvent, TStreamIdFields, TMetadata, TState, /* … */ TOffloaded> {
  /**
   * Delete one stream's events, snapshot and command sentinels, and the
   * offloaded objects they name. Bounded by `maxRows`; call again until
   * `complete`. See the guide's "Purging a stream".
   */
  purge(
    streamId: StreamIdInput<TStreamIdFields>,
    options?: PurgeOptions,
  ): Effect.Effect<
    PurgeReport,
    DynamoClientError | ValidationError | VersionConflict | StreamWriteErrors<TOffloaded>,
    DynamoClient | TableConfig
  >
}

// BoundEventStream: the same with R = never, through EventStore.bind's `provide`.
~~~

`purge` is a method in both interfaces, listed by hand in `BoundEventStream` and in
`EventStore.bind`'s object (`EventStore.ts:7300`). In `makeStream`'s object it is
`checked(named("purge", purge))`: `checked` runs the stream's first-use store and codec checks
(`[EDD-9115]`, `[EDD-9078]`) and `named` opens `Capacity.operation("EventStream.purge", {
target: streamName })`. It uploads nothing, so it isn't `rooted`.

### 3.2 Options

~~~ts
interface PurgeOptions {
  /** At most this many rows deleted in pieces (events between the ends, command sentinels). Default: no bound. */
  readonly maxRows?: number | undefined
  /** Purge only while the head is this version (`VersionConflict` otherwise, nothing written). */
  readonly expectedVersion?: number | undefined
}
~~~

`maxRows` must be a positive safe integer and `expectedVersion` a non-negative safe integer;
anything else is a `ValidationError` with `[EDD-9196]`, before anything is read.

### 3.3 The report

~~~ts
interface PurgeReport {
  /** No row of the stream is left (§4.7). Call again while false. */
  readonly complete: boolean
  /** Rows this call deleted. */
  readonly rows: { readonly events: number; readonly snapshots: number; readonly commands: number }
  /** This call's store work: own versions listed, deleted (named and listed), and left as young. */
  readonly versions: { readonly listed: number; readonly deleted: number; readonly retainedYoung: number }
  /** Refs of other tables' versions that rows this call deleted named. Never deleted. */
  readonly foreign: ReadonlyArray<BlobRef>
}
~~~

Exported as `EventStore.PurgeOptions` and `EventStore.PurgeReport`.

### 3.4 Errors

| Error | When |
|---|---|
| `ValidationError` `[EDD-9196]` | An option out of range. Nothing read. |
| `VersionConflict { expectedVersion, actualVersion }` | `expectedVersion` given and the stream's head is another version. Nothing written by that call. |
| `ValidationError` `[EDD-9197]` | A row of another stream id in the partition (§4.6). |
| `ValidationError`, `cause`: `BlobStoreError` | A row holding a pointer on a stream that doesn't offload, and no store in context (D16). That row's piece isn't deleted. |
| `BlobStoreError` | The store's `delete` or `list` failed, on an offloading stream. That piece's rows aren't deleted. |
| `DynamoError` "purge again to finish" | A batch's unprocessed items outlasted the retries. |
| other `DynamoClientError` | As any operation. |
| defect `[EDD-9115]` | An offloading stream with no store, at first use (as every stream operation). |

## 4. Mechanism

### 4.1 What an append already checks

The fence may use only these conditions (§1.5):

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

One `TransactWriteItems`, sent when a call finds a mark missing (the first call, or one after a
writer got past the fence):

| Item | Request | Why |
|---|---|---|
| head `H` | `Update SET #sealed = :true`, `attribute_exists(#pk)` | a writer at `H` fails its contiguity check and is told `StreamSealed`; loads report the seal at `H` |
| event `H + 1` | `ConditionCheck attribute_not_exists(#pk)` | the head read is still the head |
| oldest `L` (when `L ≠ H`) | `Update SET #sealed = if_not_exists(#sealed, :false)`, `attribute_exists(#pk)` | a writer at `L` fails its contiguity check once `L + 1` is deleted; `if_not_exists` keeps a real seal's `true` |
| snapshot (when present) | `Update SET #sealed = :true`, `attribute_exists(#pk)` | a snapshot-proof writer fails at any version, even once the event after its version is gone |

An item already marked is left out; a stream already fenced sends nothing. A cancellation is a
lost race (the head moved, the snapshot went or changed): the call reads again and re-fences, three
attempts in all (D23). The `Update`s set one attribute, so a pointer an item holds is unchanged,
and the reaper, given their `MODIFY` records, frees nothing.

### 4.3 Why ascending, and the ends last

The fence holds as long as every event that is left and unmarked has its successor. With `L`
and `H` marked and events `L + 1 … j` deleted, the stream holds `{L} ∪ {j + 1 … H}`:

- version 0: event 1 (`L`) exists;
- `v = L`: event `L` holds the marker;
- `j + 1 ≤ v < H`: event `v + 1` exists;
- `v = H`: event `H` is marked `true`;
- any `v` between `L + 1` and `j`: event `v` is gone;
- snapshot proof: the snapshot is marked.

So no cooperative writer can land between two batches, and the closing transaction deletes
`L`, `H` and the snapshot at once: from one consistent read to the next the stream is fenced or
gone, never open. Other orders break it:

- **Head down** moves the head back: `H − 1` becomes an unmarked head, and an append reuses
  version `H`.
- **Oldest first, ends included:** deleting event 1 lets an append at version 0 write event 1
  again.
- **Descending middle:** after `H − 1` goes, `H − 2` is unmarked with no successor, and a
  stale writer at `H − 2` lands `H − 1`.

Edge cases: `H = 1` marks one event `true` and closes with it and the snapshot; `H = 2` has
no middle; a stream that already has a gap (only a non-cooperative writer makes one) is fenced at
its ends only (L5).

### 4.4 A call, step by step

All reads are consistent.

1. **Options** (`[EDD-9196]`).
2. **The ends:** a reverse `Query` of the event range with `Limit: 1` (head), a forward one
   (oldest), a `GetItem` of the snapshot. Each row passes the own-row check (§4.6).
3. **`expectedVersion`** against the head (D5).
4. **Fence** if a mark is missing (§4.2).
5. **Pieces**, while rows are left and `maxRows` allows:
   - a forward `Query` of `sk BETWEEN event(L + 1) AND event(H − 1)`, then of the command
     sentinels (`begins_with(sk, <label>.command#)`), limited to what `maxRows` leaves;
     projected to the keys, the type, `streamId`, `version` and `data` (the attribute that
     can hold a pointer);
   - the own-row check on each row;
   - `BlobStore.delete` of the own versions the piece's rows name; foreign refs go to the
     report;
   - `BatchWriteItem` deletes, 25 a request, in ascending order.

   If `maxRows` is spent with rows left, the call returns `complete: false`.
6. **Closing:** the own versions of `L`, `H` and the snapshot (`data`, `state`) deleted
   from the store, then one `TransactWriteItems`: `Delete L` (`attribute_exists(#sealed)`),
   `Delete H` (`#sealed = :true`), `Delete snapshot` (`#asOfVersion` and `#timestamp` as
   read), `ConditionCheck H + 1` absent. A stream with no event but a snapshot left sends a
   conditional `DeleteItem` of it. A cancellation reads again from step 2 (D23); a snapshot a
   `writeSnapshot` replaced meanwhile has its new version deleted on the next attempt.
7. **Store step** (§4.5) when a store is in context and the stream offloads or any row held a
   pointer; otherwise only the closing read.
8. **Report.**

A stream with no row at all goes straight to step 7, so a call after an interruption between
steps 6 and 8 finishes.

### 4.5 The store step

Only in the call that finishes (step 6 committed, or nothing was found):

1. One `Query` of the whole partition, every type: `R` is every pointer any row holds, in
   any attribute. If a row of the stream is among them, the step stops and `complete` is
   `false`.
2. `list` under the stream's family prefix, `(offload.prefix ?? store.prefix) + P/F/` with `F`
   the family hash of the empty family sort key (`STREAM_FAMILY_SK`), and under each leading
   prefix a row this call deleted named (`GcSupport.leadingPrefix`).
3. Delete each listed version not in `R` that this call named or that is older than the
   in-flight age (`GcSupport.purgeVersions`). A younger one is `retainedYoung`.
4. One more `Query` of the stream's rows (its three types): `complete` is `true` if there
   are none.

On a store without `list`, steps 1 to 3 are skipped: the named versions are already deleted
(D8, D15). Step 4 runs on every stream.

Why the age rule is enough here: a row written after step 1 is a new append or snapshot, and it
names a version uploaded for it, so younger than the in-flight age, which step 3 keeps. A row
naming an old version would have to be a copy, and `rekey` refuses to move a pointer row.

### 4.6 The stream's rows and the own-row check

Reads select a stream's rows by partition key, sort-key range and `__edd_e__`, never by the
stored `streamId` (`buildEventsQuery`, `readLatest`'s range). So whatever `read` returns is
what `append` conflicts with, and that is what purge deletes. The check adds one thing: a row
whose stored `streamId` has no reading that composes this partition key under the current key
text was written by another id under other text, and is refused with `[EDD-9197]`. A reading is
rekey's (`streamKeys`): each split of the stored text at `#` and each numeric reading.

- Met on the head, the oldest event or the snapshot: refused in step 2, before the fence.
- Met on a later row: the call stops before deleting that piece. Rows earlier pieces deleted
  passed the check, and the fence stays. `rekey` then moves the other id's rows (it finds them
  under text the setting no longer composes for their id) and leaves this stream's, which are at
  their current text; purge again once it has finished, never alongside it (L8). Only a writer
  outside `append` makes this layout: another id's rows under old text are the stream's oldest,
  so they are normally met on the ends.

A table whose keys were always escaped never has such a row: escaped text is injective up to
casing.

### 4.7 Resumption and `complete`

The table is the state. A call reads the ends, sees the fence (or writes it), deletes from
`L + 1` upwards and closes when nothing is left between the ends. Two calls in parallel delete the
same rows; deletes are idempotent and the closing transaction is guarded, so one of them closes
and the other finds nothing.

`complete` (D18) is decided by step 4 of §4.5. After the closing transaction the old stream is
gone, and a row that appears is a straggler (a non-cooperative writer's event, a zero-event
append's sentinel, a late `writeSnapshot`) or a new stream under the id. The call can't tell
them apart, so both make `complete` `false`. With `expectedVersion`, the next call refuses a
new stream (`VersionConflict`) and purges a straggler.

### 4.8 What readers and writers see

| Who | During the purge | After |
|---|---|---|
| `read` / `readFrom` | the events left, the head with `sealed: true`, a gap where the middle was | `[]` |
| `readLatest` (verified) | the seal at `H` (the oldest event marked `true`, `5854–5857`) | `snapshot: None`, version 0 |
| `readLatest` (`verifySnapshot: false`) | the snapshot is marked, so it reads event `asOfVersion` as the seal; gone, it falls back to the verified read | as above |
| `currentVersion` | `H` | 0 |
| `commandHandler` | `StreamSealed` before `decide` (`refuseSealed`, `8467`) | a new stream from version 0 |
| an eager read of an offloaded row whose objects went before the row | the store's failure (L6) | — |
| projections | the `MODIFY` and `REMOVE` records are ignored | see L7 |
| `BlobGc` reaper | event records skipped (`BlobGc.ts:808`); the snapshot's `REMOVE` frees a version already deleted | — |

## 5. Failures and interruptions

| Where it stops | What is left | The next call |
|---|---|---|
| before the fence commits | the stream as it was | fences and goes on |
| after the fence | a sealed stream, nothing deleted | reads the fence, deletes from `L + 1` |
| after a piece's store deletes, before its rows | rows of a fenced stream naming deleted versions (L6) | reads them again, deletes the versions again (idempotent), then the rows |
| partway through a piece's batches | some of the piece's rows; where an unprocessed row is left below a deleted one, a hole a writer whose load predates the fence can land one event in (L4) | finds the rest, and any event landed in the hole, and purges them |
| the retries run out | as above; `DynamoError` "purge again to finish" | as above |
| `maxRows` spent | the rows not reached; `complete: false` | goes on from `L + 1` |
| after the closing store deletes, before the transaction | `L`, `H`, the snapshot naming deleted versions | deletes them again, then closes |
| closing transaction cancelled | as before it; a writer got past the fence or `writeSnapshot` replaced the snapshot | re-read, re-fence, close (three attempts, then `complete: false`) |
| after the closing transaction, before or during the store step | no row; strays in the store | finds no row, runs the store step |
| `[EDD-9197]` on the ends | the stream as it was | refuses again until `rekey` moves the other id's rows |
| `[EDD-9197]` on a later row | a fenced stream, part deleted | as above |
| `VersionConflict` (`expectedVersion`) | whatever earlier calls left, fenced or not | the caller decides: another `expectedVersion`, or none |
| `BlobStoreError` | the piece's rows | retries the piece |

## 6. Test plan

Unit tests run on the in-memory table (`test/helpers/InMemoryTables.ts`) and `BlobStore.layerMemory()`
(fault injection, `inspect`); connected tests on DynamoDB Local and MinIO, under
`escapeKeys: true` for every offloading stream and under both settings for a stream that
doesn't offload. Every test that builds an Effect runs it (`unrun-effects-guard`).

### 6.1 Unit: `test/EventStore.purge.test.ts`

1. **A whole stream, no offload:** 250 events, an inline snapshot, idempotency sentinels.
   After one call: `complete: true`, the counts, no row in the partition, and `read`,
   `readFrom`, `readLatest` (both modes), `currentVersion` and `readSnapshot` answer as for a
   stream never written. No `BlobStore` in context.
2. **The request sequence** of a whole purge, recorded: ends, fence, ascending pieces, sentinels,
   closing transaction, closing read; the fence and closing transactions' items and conditions
   exactly as §4.2 and §4.4.
3. **Fence marks:** after the fence, the head holds `{BOOL: true}`, event 1 `{BOOL: false}`,
   the snapshot `{BOOL: true}`; a real seal's `true` on event 1 stays; `H = 1`; `H = 2`.
4. **Racing writers during the purge**, the purge paused after the fence and after each piece:
   a default append at the head → `StreamSealed { sealedVersion: H }`; at a middle version →
   `VersionConflict`; at 1 → `VersionConflict`; at 0 → `VersionConflict`; `headProof:
   "snapshot"` → `StreamSealed`; `commandHandler` → `StreamSealed` before `decide`, with
   and without a snapshot, verified and `verifySnapshot: false`. Nothing lands.
5. **Non-cooperative writers** (the documented outcome): a `headProof: "none"` append at `H`
   before the closing transaction lands `H + 1`; the closing transaction is cancelled, the
   call re-fences `H + 1` and finishes. One filling a middle hole after its piece: the closing
   read finds it, `complete: false`, the next call purges it.
6. **`writeSnapshot` during the purge** replaces the snapshot: re-fenced, its new version
   deleted, purge completes.
7. **`expectedVersion`:** equal → purged; different → `VersionConflict { actualVersion }`,
   no request after the reads; a stream with no event passes; a re-created stream at another head
   is refused on the next call.
8. **`maxRows`:** `maxRows: 10` on 250 events and 12 sentinels returns `complete: false` until
   the call that closes, and the calls' counts add up to the stream's rows.
9. **Options:** `maxRows` 0, -1, 1.5, `NaN`, a string (untyped); `expectedVersion` -1, 1.5 →
   `[EDD-9196]`, no request sent.
10. **Own-row check:** a partition holding rows another id stored under the other key text →
    `[EDD-9197]`, nothing written; ids differing only in case under lowercase casing are one
    stream and are purged; met on a middle row, the call stops before that piece.
11. **Interruption** at every request of a purge (an `onRequest` hook interrupting the fiber
    before and after each send), then a second call: `complete: true` and the end state of
    test 1, every time.
12. **Parallel calls:** two purges of one stream at once both succeed; one reports the closing
    transaction, the end state is test 1's.
13. **Capacity:** `EventStream.purge` is one root operation with `target` the stream name; a
    case in `test/ConsumedCapacity.coverage.test.ts`.
14. **Types** (`test/EventStore.purge.types.test.ts`): `BlobStoreError` in the error channel
    only for an offloading stream; `R = never` on the bound stream; `PurgeOptions` refuses
    unknown keys.

### 6.2 Unit: `test/EventStore.purge.offload.test.ts`

Shaped like `test/Entity.purge.offload.test.ts`:

1. **Inline and offloaded events, offloaded snapshot:** every own version the rows named is
   deleted and no row is left; listing the family afterwards finds nothing.
2. **An unreferenced version older than the in-flight age** (a stray uploaded under the family
   prefix, clock moved past it) is deleted; a **younger** one is kept (`retainedYoung: 1`) and a
   later `gc.sweepStreamPartition` (or a purge call after the in-flight age) frees it.
3. **Objects before rows:** a store `delete` failure on a piece fails the call with
   `BlobStoreError` and that piece's rows are still there; the next call finishes.
4. **Interrupted after a piece's store deletes, before its rows**, and **after the closing
   transaction, before the store step**: the next call finishes, `complete: true`, nothing left.
5. **A racing append's objects survive:** a non-cooperative append landing during the purge keeps
   its version until its own row is purged; a cancelled writer's upload, young, is
   `retainedYoung`.
6. **A store without `list`:** only the named versions are deleted; an old stray is left.
7. **A restored table:** rows naming the source table's keys; own versions deleted, foreign refs
   listed in `report.foreign` and still in the store.
8. **A stream that stopped offloading** (definition without `external`, rows with pointers):
   with a store in context the versions go; without one, `ValidationError` whose `cause` is the
   `BlobStoreError`, the row left.
9. **No store, offloading stream:** `[EDD-9115]` defect at first use; `EventStore.bind`
   refuses at bind.
10. **A leading prefix change:** rows written under an old `offload.prefix` have their
    versions deleted, and strays under it found when a row of the closing call named it.

### 6.3 Pinned requests: `test/EventStore.purge-quiet-requests.test.ts`

Every request of `append` (version 0, `> 0`, each head proof, `seal`, idempotency, inline
snapshot, `additionalItems`), `appendOp` inside `transactWrite`, `commandHandler`
(after-append and inline snapshots, `verifySnapshot: false`), `writeSnapshot`, `read`,
`readFrom`, `readLatest`, `currentVersion`, `readSnapshot` and `readIndex` on a recording
table, compared byte for byte with `test/fixtures/stream-requests-1.52.0.json`, generated once
from the published 1.52.0 and never regenerated.

### 6.4 Connected: `test/connected.eventstore-purge.test.ts`

On DynamoDB Local (and MinIO for offload): tests 6.1.1, 6.1.3, 6.1.4, 6.1.5, 6.1.7, 6.1.8,
6.1.10, 6.1.11 (interrupted at three points) and 6.2.1 to 6.2.7, each under `escapeKeys: true`,
and 6.1.1 and 6.1.10 also under `escapeKeys` off. The racing tests use real concurrent fibers
and assert only the documented outcomes: no event lands past the fence from a cooperative writer,
and no version a surviving row names is deleted.

## 7. Docs to update

- `guides/blob-offload.mdx`: "EventStore streams" (the line "removed only by purge" gets the
  operation's name) and a new "Purging a stream" beside "Purge", with an example region; the IAM
  table's `s3:ListBucketVersions` and `s3:DeleteObjectVersion` rows and the writer role ("if it
  purges") name stream purges too.
- `guides/lifecycle.mdx`: "Purge" gains streams.
- `tutorials/event-sourcing.mdx` (~line 1592, "Large event payloads"): the purge, with the
  order: a closing event with `seal: true`, projections caught up and redeliveries stopped,
  head-proof records, purge, loop on `complete`.
- `tutorials/event-sourcing.mdx` ~line 2167, `EventStore.ts:1048`, `DESIGN.md` ~line 7784 and
  `docs/designs/eventstore-head-proof-none.md` §"Why it is safe": "nothing deletes events, so the
  head only grows" becomes "only a purge deletes events": a version read before a purge must not
  be appended at after it with `headProof: "none"`.
- `StreamSealed`'s JSDoc (`packages/schema/src/Errors.ts`) and `stream-seal.md` §3.3: a purge
  in progress seals the stream; once it completes the id is free.
- `reference/api-reference.mdx`: `purge`, `PurgeOptions`, `PurgeReport`.
- `docs/designs/blob-offload.md`: §11.3's rule table ("removed only by purge" names
  `stream.purge`), §11.6 (a stream paragraph pointing here), the GC table, §17's IAM table.
- `DESIGN.md` §12: a "Purging a stream" subsection (the contract, §1 of this document).
- `CLAUDE.md` "EventStore Operations" and `.claude/rules/eventstore.md`, `storage.md`: one
  bullet each (fence from the seal marker, ascending order, objects first, no change to append).
- `examples/guide-blob-offload.ts` (region `purge-stream`) and `examples/event-sourcing.ts`
  (or the tutorial's example) for every new snippet; doctest sync.

## 8. Implementation steps

1. `EventStore.ts`: `PurgeOptions`, `PurgeReport`, the interface methods, `purge` in
   `makeStream` (wrapped `checked(named(...))`) and in `bind`.
2. The purge itself, in a new `internal/StreamPurge.ts` taking what it needs from the stream
   (key composers, types, the snapshot key, the offload info, `streamKeys`), so `EventStore.ts`
   grows by the wiring only. Its requests go through `Capacity.client`, every SDK call with the
   abort signal.
3. The store step through `GcSupport` (`familySegment`, `leadingPrefix`, `listAll`,
   `purgeVersions`, `pointerOf`), with `StreamGcSupport`'s prefix.
4. Export `streamKeys` from the rekey handler for the own-row check (no copy).
5. Tests §6, fixtures generated once from the published 1.52.0.
6. Docs §7, examples, doctest.
7. Changeset (minor), registry rows already in `DESIGN.md`.

## 9. Named limits

- **L1. Non-cooperative writers aren't stopped.** `headProof: "none"` writers holding a version
  read before the fence, `headProof: { additionalItem }` writers, releases before 1.33.0 and
  writers outside `append` can land an event during a purge: at the head (the closing transaction
  sees it and re-fences) or in a hole (the closing read sees it, `complete: false`). After a purge
  they can append into the empty id at a version past a gap. Delete or reset a head-proof record
  before purging, and stop such writers.
- **L2. `writeSnapshot` isn't seal-aware.** During a purge it can replace the fenced snapshot
  with an unmarked one. One at the head then lets a `headProof: "snapshot"` writer at `H` pass its
  proof and land `H + 1` until the next attempt re-fences (the closing transaction's check on
  `H + 1` sees it), which is the residual `writeSnapshot`'s own JSDoc describes for a seal. One
  delayed past the purge's end recreates a snapshot row, with its object, for a stream with no
  events, and `readLatest` answers from it. Stop snapshot jobs and let an after-append snapshot
  settle before purging; a later call removes it.
- **L3. Zero-event appends and sentinels** landing after the sentinel piece are found by the
  closing read: `complete: false`.
- **L4. A batch's hole.** The deletes of one `BatchWriteItem` land in no set order, and an
  unprocessed item can stay while its successor is gone, through the retries' backoff and, when
  they run out, until the next call. A cooperative writer whose load predates the fence can land
  one event there on its first send. The closing read finds it (`complete: false`) and the next
  call purges it (D7, open question 1).
- **L5. A stream with a gap** (made only by a non-cooperative writer) is fenced at its ends; an
  event below the gap is open until deleted, and with event 1 gone an append at version 0 isn't
  stopped.
- **L6. Dangling pointers on a fenced stream.** Between a piece's store deletes and its row
  deletes, and after a cancelled closing transaction, rows name deleted versions: an eager read
  of them fails with the store's error.
- **L7. Projections and the change feed.** A projection lagging behind the purge gap-fills from
  events that are gone (`ProjectionEngine.ts:2078`, a `ValidationError` for the row), and an eager
  one reading a deleted object is a store failure, always reported (`EventProjection.ts:579`), so
  its shard is held until those records leave the change feed (24 hours). A projection row that
  kept its checkpoint (a `removal` tombstone keeps it) takes a re-created stream's first events as
  already applied (`ProjectionEngine.ts:2156`). Purge after every projection has passed the head,
  and don't reuse a purged stream id behind a projection. Other change-feed consumers see a
  `MODIFY` per fenced row and a `REMOVE` per deleted row.
- **L8. Rows under another key text** are not found, and a later `rekey` can move them into the
  purged partition. Run `rekey` to completion first, and not alongside a purge.
- **L9. Copies that outlive the purge:** backups, point-in-time recovery, exports, the change
  feed's records and S3 replication or retention keep the data until they expire
  (`blob-offload.md` §11.8).
- **L10. Store strays:** a young version no row named (in flight, or a crashed upload less than
  the in-flight age old) is left for a sweep or a later call; strays under a leading prefix no row
  of the closing call named are left for `sweepStore`; a store without `list` never finds a
  stray.
- **L11. Foreign versions** are left (reported in `foreign`).
- **L12. A call after `complete` purges what is there now.** Without `expectedVersion` it purges
  a stream re-created under the id; with it, only one re-created at the same head.
- **L13. A writer that keeps landing past the fence** keeps a call from completing (three attempts
  each, then `complete: false`).
- **L14. Idempotency is forgotten with the sentinels.** A command redelivered after its sentinel
  is deleted runs again: during the purge it gets `StreamSealed`, after it it decides against an
  empty stream and can create it anew. Purge once redeliveries have stopped (the sentinels' TTL is
  the usual window).
- **L15. The fence names an ordinary event as the seal.** Mid-purge, `readLatest().seal`,
  `event.sealed` and `StreamSealed.sealedVersion` point at whatever the head was, which an
  application that gives the sealing event meaning (a changeover's closing event) misreads.
  Append a closing (erasure) event with `seal: true` before purging: the head's mark is then the
  seal it already holds.

## 10. Owner decisions

_None yet._

## 11. Open questions

1. **Middle rows by batch or by transaction (D7).** `BatchWriteItem` costs one write unit a row
   and leaves the hole of L4 while an unprocessed item waits (through the backoff, or until the
   next call when retries run out, which throttling makes likely). One `TransactWriteItems` per
   run of up to 100 contiguous events keeps the fence whole at every moment and needs a quarter of
   the requests, but costs two write units a row, fails whole on a conflict or throttling (retried
   from a fresh read), and adds `TransactionConflict` with a writer touching the same rows.
   Recommended: batches, since the hole needs a writer stale since before the fence and costs one
   more call, not data. The owner may prefer the stronger promise.
2. Should an eager projection treat a store failure on a version that no longer exists, for a
   stream with no row, as a skip rather than a held record (L7)? That is a projection change, out
   of this issue's scope, and the guide's order avoids it.
3. Should `maxRows` have a default (say 1,000) so a caller under a time limit gets a bounded call
   without asking? Recommended: no default, matching `Entity.purge`, with `Effect.timeout` safe.

## 12. What was checked

At `3be3a777`:

- `EventStore.ts`: `SEALED_ATTRIBUTE` 1793; `sealedVersionOf` 1849; `streamAppendVerdict` 1917;
  event puts 4779–4797; snapshot proof 4851–4876; contiguity check 4896–4906; `writeSnapshot`
  5514 (its monotonic condition 5563); `readLatest`'s seal 5745–5780 and 5854–5871; a read's `sealed`
  3811; `headProof: "none"`'s premise 1048; `gcSupport` 6172–6193; rekey's stream move
  6201–6859; the wrapped operations 6861–6913; `bind` 7195–7363; `refuseSealed` 8467.
- `Entity.ts`: `purgeOffloaded` 9412–9476; `purge` 17627–18066 (batch retries 18033).
- `internal/GcSupport.ts` (ownership, `confirmRead`, `purgeVersions`, `StreamGcSupport`),
  `internal/BlobKeys.ts` (`STREAM_FAMILY_SK`, object key per row sort key),
  `BlobGc.ts` 808–825 (event rows skipped) and 1297–1332 (unbracketed stream sweep),
  `internal/BlobStoreContract.ts` 188 (`delete`, absent refs succeed), `blob/S3BlobStore.ts` 478.
- `internal/ProjectionEngine.ts` 2078 (`gapError`), 2146–2185 (`alreadyApplied`);
  `internal/EventProjection.ts` 579–586 (store failures always reported), `INSERT` only.
- `docs/designs/blob-offload.md` §4.5, §11, §17; `stream-seal.md` §5; `eventstore-head-proof-none.md`.
- `SEALED_ATTRIBUTE` / `__edd_sealed__`: read only in `EventStore.ts` across every package's
  `src` (workflow, geo, change feed, projections, `BlobGc` included).
- `DESIGN.md` registry: no code at or above 9196 on `main`, `feat/305-aggregate-list-ranges`
  (`f5be109f`) or any other local branch.
