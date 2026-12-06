# @effect-dynamodb/workflow

## 1.49.0

### Minor Changes

- [`a13031f`](https://github.com/jmenga/effect-dynamodb/commit/a13031fce13785bdc7b964d504b4aa4a466a87ae) Thanks [@mixja](https://github.com/mixja)! - Add `@effect-dynamodb/workflow`, a durable workflow engine for Effect workflows on DynamoDB ([#295](https://github.com/jmenga/effect-dynamodb/issues/295)). It implements Effect's `WorkflowEngine` and `PersistedQueueStore` over the public ORM: revision-pinned admission, fenced leases with owner epochs and a clock-skew allowance, recorded activity exits, durable clocks and scheduled `Activity.retry`, deferred completion including callbacks before start, child workflows with paged link delivery, cooperative and hard interrupts, opt-in retention, and optional S3 offload. A `WorkflowDriver` recovers work from a sharded due index with a recurring sweep, and Lambda adapters drive it from a schedule, DynamoDB Streams or SQS. See the workflows guide for provisioning, IAM, operating limits and telemetry.
