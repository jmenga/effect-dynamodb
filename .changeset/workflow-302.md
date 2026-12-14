---
"@effect-dynamodb/workflow": minor
"effect-dynamodb": patch
---

Workflows can run an activation hook before each activation claims an execution (#302). Set `activation` on the store's options and provide `ActivationHook.layer(onActivation, { tables })`. The hook is told why the execution is being claimed, how the previous activation ended (its owner died, it yielded at its deadline, was interrupted, suspended, or was parked) and whether the workflow's journal has moved on since, with counts of the owner deaths and idle yields in a row. It answers `ActivationHook.Continue` to run the body or `ActivationHook.Park` to park the execution without running any of it, and either answer can carry transaction items on your own tables, which commit atomically with the claim or the park. A parked execution stays parked until it is resumed or interrupted. A hook that fails, times out or returns something the engine can't send defers the work by `activation.retryMs` (`EDD-9193`, `EDD-9194`). Deploy this release to every process that uses the workflow table before you set `activation`: processes on earlier releases (1.49.0 to 1.50.1) run bodies without the hook and drop the header's new progress fields when they write it.

`effect-dynamodb`: `Transaction.isTooManyItems(error)` tells you whether a failed transaction was refused for holding more items than DynamoDB allows, without reading its message.
