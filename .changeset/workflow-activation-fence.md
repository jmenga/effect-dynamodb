---
"@effect-dynamodb/workflow": minor
"effect-dynamodb": minor
---

Protect a workflow's DynamoDB writes after a takeover and append events with an activation hook (#306).

- Include the check returned by `DynamoWorkflow.activationFence` in your transaction or a stream's `additionalItems`. After another worker claims the execution, DynamoDB refuses transactions carrying the previous activation's check. Build a new fence on each retry and keep the write idempotent. `DynamoWorkflow.currentActivation` returns an optional `DynamoWorkflow.CurrentActivation` for logging and attribution. Reading it alone protects nothing.
- Return a stream's `appendOp` in `ActivationHook.Continue` or `ActivationHook.Park` to commit its events, optional inline snapshot and seal with the decision. Declare the stream's table on the hook layer.
- Deferral warnings now include `workflow.problem` or `workflow.cause` and, when available, a library code in `workflow.defect`. A budget stop before the send now rolls back uploaded objects. An offloaded entity put without a configured `BlobStore` now defers with `CallerItemsRefused`.

**Upgrading.** `ActivationHook.Write` now includes `EventStore.StreamAppendOp`. Public `Transaction.transactWrite` still rejects stream appends. Give arrays you forward to it the narrower type `ReadonlyArray<Transaction.TransactWriteOp | Transaction.TransactWriteUpdateOp>`.

Provide `BlobStore`, `Compression` and `ShardLayouts` to the hook layer. Its handler and unbound items no longer use the driver's storage services. Bound clients and streams keep their own services. Bind streams when building the layer to catch missing services at startup.
