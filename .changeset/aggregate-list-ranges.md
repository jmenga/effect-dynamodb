---
"effect-dynamodb": minor
"@effect-dynamodb/schema": minor
"@effect-dynamodb/geo": minor
"@effect-dynamodb/workflow": minor
"@effect-dynamodb/language-service": minor
---

An aggregate's `list` can bound its sort key and read a Z-order list (#305). `list(key, { within })` bounds any list sort key composite as an entity accessor's `.within()` does: one key condition when the composites before the bound are given, a skip-scan when they aren't (`maxSkips` caps the probes), and a key value after a gap is read through the key. `list.sk: { field, prefix?, zorder }` declares the list's sort key as a Z-order key, typed from the root model on both `Aggregate.make`s, composed on every root write; `within` then bounds any combination of its dimensions (`in` for literals) and `zorder` picks the strategy. `explainList(key, options)` returns the plan without sending anything, and `onRequest` reports each request sent to the list index, probes included. A bounded call pages with a cursor that resumes only the same search (`EDD-9094` otherwise); on a sharded list `within` and `zorder` are refused (`EDD-9104`). A list call without `within` on a list declared as before sends the same requests and cursors as it did in 1.50.1 and 1.51.0, except a call over a date list composite, which now composes the key a write stored (below).

Adopting a Z-order list is a new index on new attributes, deployed in a maintenance window, then `rekey`: it writes each root's list key where it's missing or differs, counts a list attribute a root's values no longer compose in `listKeysLeft` without removing it, and reports a root a dimension can't place as an `uncomposable` conflict. See the aggregates and upgrading guides.

Fixed: a `list` call over a date in the list key that a write keys through its encoder (an epoch under `DynamoModel.storedAs`, a `Schema.DateTimeZoned` in its own zone) composed the date's UTC ISO text, a key no write composed, and returned nothing: without `within` as a partition key value, a sort key value, with `prefix: true` or after a gap, and with `within` as a partition key value. Every list call now composes the key the write stored, given the date or its stored form, and an epoch after a gap is compared with the number the row stores. Only those calls send different requests, and each of them found nothing before. A date stored as UTC ISO text sends what it did.

Fixed: an entity's Z-order range over `Schema.optional(Schema.NumberFromString)` or `Schema.optional(Schema.BigIntFromString)` was refused at `Entity.make` (`EDD-9088`). It binds to the number the field holds, as an aggregate list's does, and answers every bound as a `Schema.optionalKey` field does. No other entity request changes.
