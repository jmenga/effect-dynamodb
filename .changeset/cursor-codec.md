---
"effect-dynamodb": minor
"@effect-dynamodb/schema": minor
"@effect-dynamodb/geo": minor
"@effect-dynamodb/language-service": minor
---

Add cursor codecs: the application decides what a page cursor is. Nothing changes without one: the default `plain` codec hands out the same cursor text as every earlier release.

- **Why.** A page stopped by `maxPages`, `pageSize` or the 1 MB page resumes from DynamoDB's `LastEvaluatedKey`, the last row examined. Under a filter that can be a row the filter hid, and the cursor is readable base64 JSON, so handing it to a client disclosed that row's key. A plain cursor is also bound to nothing: offered to another partition or key range it failed as DynamoDB's own `ValidationException`, or resumed from an unrelated position.
- **`CursorCodec.sealed({ keys })`** (`CursorCodec.layerSealed`, from options or `Config`) encrypts and authenticates every cursor with AES-256-GCM through Web Crypto, a fresh random nonce per cursor, keys from the application, with key ids for rotation. The cursor is opaque, and a changed one is refused. The only codec that closes the disclosure.
- **`CursorCodec.bound()`** adds a digest of the query and scope to the plain position, with no key: it catches a cursor offered to another query or scope, but the position stays readable.
- **Bound to the query.** Under `bound` and `sealed`, a cursor is bound to its table, index, entity types, partition, sort key conditions and direction (not the filter, `limit`, `pageSize` or `maxPages`), and to a scope: `.cursorScope(scope)` on a query (`list({ cursorScope })`) or `CursorCodec.withScope(scope)` per request. A client never keeps the scope it was bound under.
- **Refused before anything is sent.** A cursor the codec won't open fails the terminal with the existing `ValidationError` (`[EDD-9094]`) and a new optional field, `cursorProblem`: `malformed`, `forged`, `unknownKey`, `otherQuery`, `otherScope` or `contextUnsupported`. No error type widens.
- **`.cursorContext(text)`** (`list({ cursorContext })`) carries application text in the cursor, read back with `CursorCodec.contextOf(cursor)`: for example the bound of a key range computed from the clock on the first page, so later pages read the same range. Under the `plain` codec it is refused (`[EDD-9194]`).
- Covers every query terminal (entity, collection, scan; plain, `.within()` and sharded) and `Aggregate.list`. The `maxPages` contract is unchanged: a short or empty page still returns a cursor while more remains. New guide: Cursors.
