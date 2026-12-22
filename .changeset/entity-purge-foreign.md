---
"effect-dynamodb": minor
"@effect-dynamodb/schema": minor
"@effect-dynamodb/geo": minor
"@effect-dynamodb/workflow": minor
"@effect-dynamodb/language-service": minor
---

On a copied or restored table, `Entity.purge(key)` now logs the foreign object versions it leaves before deleting any rows. Pass `{}` to also get the refs in `report.foreign`. With `onForeign: "fail"`, purge refuses before any delete and lists the refs in the `ValidationError`'s `ForeignVersionsFound` cause (`EDD-9200`).

A test fake typed as `purge`'s own type (`vi.fn<Docs["purge"]>()`, `Pick<Docs, "purge">`) no longer compiles with `() => Effect.void`, because `purge` is now overloaded. Cast the fake, or type it as the key-only function your code calls.

Multi-item operations now refuse `purge`, `restore`, `getVersion` and `deleted.get` (`EDD-9202`). Previously a purge could delete just the live row, and a read could return the live item.
