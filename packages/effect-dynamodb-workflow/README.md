# @effect-dynamodb/workflow

A DynamoDB backend for Effect 4.2 workflows, activities, durable timers,
callbacks, and queues. Install it with the matching release of
`effect-dynamodb`.

```sh
pnpm add @effect-dynamodb/workflow effect-dynamodb effect@^4.2.0
```

Create a dedicated table from `Table.definition(DynamoWorkflow.makeStore().table)`.
Supply its name to `store.table.layer({ name })`, configure revision routes in
`store.layer({ routes })`, and register handlers with `Workflow.toLayer`.
Keep pinned revisions available while older executions drain.

Run `WorkflowDriver.use((driver) => driver.run())` in a scoped worker or invoke `Lambda.scheduled`
on a recurring trigger. Streams with `NEW_AND_OLD_IMAGES` and SQS can deliver
hints to reduce latency. Scheduled sweeps recover dropped hints and clocks
that become due. Use `DynamoWorkflow.queueConsumer` for bounded queue workers
or Effect's `DurableQueue.makeWorker` for long-running workers.

An optional activation hook (`ActivationHook.layer` with `store.layer({ activation })`)
runs before each claim. It can park an execution that keeps dying or yielding
without progress, and commit the application's own writes in the claim's
transaction. Return `stream.appendOp(...)` in the `writes` of `Continue` or
`Park` to append events atomically with that decision. Deploy this release
to every process that uses the table before turning on the hook.

`DynamoWorkflow.currentActivation` identifies the activation running your
code, even after it loses ownership. Include `DynamoWorkflow.activationFence`
in your own DynamoDB transaction to prevent a stale worker from overwriting
its successor's work. Keep the write idempotent because it can run again.

Deploy writers in one region with bounded clock skew. Activities and queue
handlers may repeat after process death. Use stable idempotency keys and a
durable downstream deduplication mechanism for external effects. Optional
versioned blob storage supports larger payloads. Workflow retention leaves a
permanent marker for forgotten execution IDs.

See the [workflow guide](https://jmenga.github.io/effect-dynamodb/guides/workflows/)
for provisioning, configuration, Lambda wiring, and the runnable DynamoDB
Local example. The connected suites require their emulators. For an
opt-in local skip, set `WORKFLOW_SKIP_UNAVAILABLE_LOCAL=true`.
