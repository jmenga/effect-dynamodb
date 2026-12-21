---
"effect-dynamodb": minor
"@effect-dynamodb/schema": minor
"@effect-dynamodb/geo": minor
"@effect-dynamodb/workflow": minor
"@effect-dynamodb/language-service": minor
---

Add `stream.purge(streamId, options?)` on bound and unbound EventStore streams.
It retires one stream and deletes its events, snapshot, command sentinels and
own offloaded object versions. Stop writers and drain consumers first. Use
`expectedVersion` to guard the start and `maxRows` to bound each call. Resume
after interruption and repeat while `complete` is false. Once a call sees or
commits a purge fence, it leaves a replacement stream and its objects alone.
Wait for calls that have yet to see a fence and for redeliveries to stop
before reusing the id.

Each piece and the closing delete named versions before their rows, even
for recent uploads. A copied or restored table keeps and reports foreign
versions by default. To also delete pinned versions from a retired source,
pass `deleteForeign: { fromTables: [source] }` on every call. The key hashes
must match the same row and attribute under a named physical table. The
leading prefix may differ. Empty version ids and mismatched keys stay in
`report.foreign`. Only name sources whose versions no other copy needs.

When a load shows a seal, `commandHandler` now refuses the command before
folding the events. This keeps a partial purge from passing a history with
gaps to the reducer. Existing writers and readers send the same requests.
