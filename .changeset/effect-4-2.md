---
"effect-dynamodb": minor
"@effect-dynamodb/schema": minor
"@effect-dynamodb/geo": minor
"@effect-dynamodb/language-service": minor
---

Require Effect 4.2: the `effect` peer range is now `^4.2.0`. Upgrade `effect`, and the `@effect/*` packages you use, with it. Nothing stored has to move.

- **A cookie jar is stored as Effect 4.1 held it, on any Effect.** Effect 4.2 holds a `Cookies` jar's cookies as a list, where 4.1 keyed them by name. A jar is still written with its cookies keyed by name, native or packed, so it is stored, compared and keyed as every earlier release stored it on 4.1. A jar Effect 4.1 couldn't hold (two cookies of one name for different paths or domains, or one named `__proto__`) is stored as 4.2's list. Jars 1.47 stored as lists on Effect 4.2 read back as the same jars and are written keyed by name the next time their item is; until then an equality condition or filter on that attribute doesn't match them. An aggregate `update` that sets the same cookies in another order writes nothing.
- **A transformation over a jar** (`Schema.RecordFromCookies`) on an aggregate reads the jar it stored: the stored map is rebuilt as a jar before Effect's transformation runs. On Effect 4.2 it died reading every such aggregate.
- **Effect's own codec changes reach what's stored.** `Schema.NumberFromString` / `Schema.FiniteFromString` write `-0` as `"-0"` (4.1 wrote `"0"`); keys composed from such a field don't change. `StringFromBase64`, `StringFromBase64Url` and `StringFromHex` refuse an unpaired surrogate; a date string is parsed as 4.2 parses it; `Schema.toCodecIso(Schema.Cookies)` encodes a list. The upgrading guide lists each.
- Effect 4.2's runtime fixes reach the library without code changes: the semaphore drain fix (change feed, upload ledger, geo), cheaper `Effect.forEach` / `Effect.all` / `Effect.provideService`, and a faster `Equal.equals`.
