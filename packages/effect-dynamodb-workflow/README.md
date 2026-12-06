# @effect-dynamodb/workflow

Durable Effect workflows backed by DynamoDB. This package uses Effect 4.2 and
the matching release of `effect-dynamodb`.

`DynamoWorkflow.makeStore()` defines the table and its due-work index.
Provision the table from its definition, then supply its physical name through
`store.table.layer({ name })`. Build the engine with `store.layer({ routes })`
and install the workflow registrations before running a worker. Use
`DynamoWorkflow.forRevision` to register handlers for draining revisions.

Fork `WorkflowDriver.run()` in your worker's scope, or call `sweep()` on a
recurring trigger. A dispatcher can send hints to reduce latency. The sweep
recovers durable work when hints are lost. Activities that call external
systems should use an idempotency key.

Keep durable names unique within each workflow. Reserve the `Activity.retry/`,
`DurableClock/`, and `DurableQueue/` prefixes for Effect's generated names.

Engine infrastructure failures surface as defects through Effect's workflow
API. Driver and management operations expose typed errors.
