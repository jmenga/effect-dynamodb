# @effect-dynamodb/workflow

## 1.49.0

### Minor Changes

- [`a13031f`](https://github.com/jmenga/effect-dynamodb/commit/a13031fce13785bdc7b964d504b4aa4a466a87ae) Thanks [@mixja](https://github.com/mixja)! - Add `@effect-dynamodb/workflow`, a durable workflow engine for Effect workflows on DynamoDB ([#295](https://github.com/jmenga/effect-dynamodb/issues/295)). It implements Effect's `WorkflowEngine` and `PersistedQueueStore` over the public ORM: revision-pinned admission, fenced leases with owner epochs and a clock-skew allowance, recorded activity exits, durable clocks and scheduled `Activity.retry`, deferred completion including callbacks before start, child workflows with paged link delivery, cooperative and hard interrupts, opt-in retention, and optional S3 offload. A `WorkflowDriver` recovers work from a sharded due index with a recurring sweep, and Lambda adapters drive it from a schedule, DynamoDB Streams or SQS. See the workflows guide for provisioning, IAM, operating limits and telemetry.

- Run fenced finalizer activities after ordinary completion as well as delivered cooperative interruption. Recovery after delivered cancellation replays stored evidence and finalizers while fencing fresh body work.
- Keep executions recoverable when replay encounters a storage, blob hydration, or codec failure. Driver diagnostics stay out of stored workflow outcomes.
- Require independent consumers for generic queue takes. An interrupted finite queue handler releases its claim for retry, and a stored interrupt-only deferred outcome is exposed as a catchable defect.
- Preserve application schema defects as activity outcomes under the workflow’s capture and suspension settings. Report failures from the backend codec boundary as wire errors.
- Retry transient transactional read conflicts in place so a worker can record completed activity work without repeating it.
- Bind redrive to its first observed queue failure. Protect replacement incarnations and later failed deliveries.
- Use registration-layer application services for workflow handlers, codecs and finite queue consumers, with the worker’s live clock and telemetry context.
- Preserve unsupported result wire versions during wake, cancellation, settlement and retention. Keep historical codecs registered throughout result retention.
- Distribute work independently across logical slices and physical shards. The layout check rejects the prerelease FNV slice hash. Use a fresh table when upgrading from that build.
- Reduce sweep requests by reserving slot groups and only saving cursor progress needed for recovery. Recurring sweeps back off when idle with a configurable `maxIdleIntervalMs`.
- Report deadline handoffs that replay cached activity evidence without starting a fresh activity. Bound queue cleanup to one page per eligible state and slice per call, with continuation across calls on the same backend.
