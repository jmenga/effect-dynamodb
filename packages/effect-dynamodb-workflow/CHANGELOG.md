# @effect-dynamodb/workflow

## 1.50.0

### Minor Changes

- [`4cf8134`](https://github.com/jmenga/effect-dynamodb/commit/4cf81348934d419bbba7e684956bbe8fd491f4f2) Thanks [@mixja](https://github.com/mixja)! - Each workflow activation stays in its driver's trace and links to the workflow's admission, previous activation, and wake signal when available. Activations and their descendants use the stored admission sampling decision, with a sampled wake signal enabling sampling for that activation. Executions without a stored origin follow the driver. Child workflows inherit the parent activation's decision at admission. `workflow.delay_ms` reports the time between the work becoming due and the activation starting, using the ticket or the prior lease expiry plus skew. Tracing uses the existing DynamoDB requests.

## 1.49.0

### Minor Changes

- [`a13031f`](https://github.com/jmenga/effect-dynamodb/commit/a13031fce13785bdc7b964d504b4aa4a466a87ae) Thanks [@mixja](https://github.com/mixja)! - Add `@effect-dynamodb/workflow`, a durable workflow engine for Effect workflows on DynamoDB ([#295](https://github.com/jmenga/effect-dynamodb/issues/295)). It implements Effect's `WorkflowEngine` and `PersistedQueueStore` over the public ORM, with revision-pinned admission, fenced leases, recorded activity exits, durable clocks and scheduled `Activity.retry`, deferred callbacks before start, paged child-workflow delivery, cooperative and hard interrupts, opt-in retention, and optional S3 offload. Fenced finalizer activities can run on completion and after cooperative cancellation. Keep historical result codecs registered for the full retention horizon. Use `DurableQueue.process` for workflow-owned work. Generic `PersistedQueue.take` requires an independent consumer and is refused inside a workflow or a queue handler using the backend’s decorated factory. A `WorkflowDriver` recovers work from a sharded due index. Its recurring sweep reports partial failures and backs off between empty passes up to a configurable `maxIdleIntervalMs`. Lambda adapters drive it from a schedule, DynamoDB Streams or SQS. See the workflows guide for provisioning, IAM, operating limits and telemetry.

- Cancellation takeover replays recorded workflow signals to reconstruct compensation. Child admission rechecks the caller’s authority after payload encoding. Claim and handoff snapshot retries respect the activation’s handoff reserve. An interrupted finite queue handler refunds its attempt and lets the queue walk advance to later items.
