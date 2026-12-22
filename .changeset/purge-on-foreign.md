---
"effect-dynamodb": minor
"@effect-dynamodb/schema": minor
"@effect-dynamodb/geo": minor
"@effect-dynamodb/workflow": minor
"@effect-dynamodb/language-service": minor
---

Add `onForeign: "fail"` to `stream.purge` (#315). If a piece names a foreign version that `deleteForeign.fromTables` doesn't cover, the purge stops before deleting any of that piece's rows or objects. The stream is already fenced. The `ValidationError` (`EDD-9199`) carries an `UncoveredForeignVersions` cause with that piece's uncovered refs. Use the option on every call. The default, `"report"`, still deletes the rows and returns the refs in `report.foreign`.
