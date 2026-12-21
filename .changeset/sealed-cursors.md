---
"effect-dynamodb": minor
"@effect-dynamodb/schema": minor
"@effect-dynamodb/geo": minor
"@effect-dynamodb/workflow": minor
"@effect-dynamodb/language-service": minor
---

Seal page cursors with application keys so clients cannot read the key of a filtered-out row or alter a position unnoticed. Provide `CursorSealing.layer` or `layerConfig` beside the client layer. Set `requireSealedCursors: true` on `DynamoClient.make` to fail at bind if no sealing key reached the client.

For rolling deployments, give all readers the keys before choosing a sealing key. Use `acceptUnsealed: true` while old cursors are still in use. Without the layer, cursors keep their existing format.

Set `compress: true` to shorten sealed cursors when possible. Leave it off when caller-chosen and hidden keys can share a cursor, since its length can reveal matches.

On plain queries and scans, `count()` now resumes from a `startFrom` cursor. Previously it counted from the beginning.
