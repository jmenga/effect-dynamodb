---
"effect-dynamodb": patch
---

`restore` gives a unique constraint's reservation its `ttl` again. It wrote the reservation without one, so a time-bounded reservation became permanent once its item was soft-deleted and restored. The full `ttl` now counts from the restore, with or without `preserveUnique`. Reservations already restored without an expiry stay as they are until the item releases them.
