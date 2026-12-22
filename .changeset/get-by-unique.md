---
"effect-dynamodb": minor
---

Add `getByUnique` to bound entities: `db.entities.Users.getByUnique("email", { email })` returns the item holding a unique constraint value as an `Option`, with strongly consistent reads by default. `None` means no item holds a current reservation of the value, not that the value is free to claim.
