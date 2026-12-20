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
after interruption and repeat while `complete` is false.

When a load shows a seal, `commandHandler` now refuses the command before
folding the events. This keeps a partial purge from passing a history with
gaps to the reducer. Existing writers and readers send the same requests.
