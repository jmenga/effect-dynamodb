---
paths:
  - "packages/effect-dynamodb/src/ConsumedCapacity.ts"
  - "packages/effect-dynamodb/src/internal/Capacity.ts"
  - "packages/effect-dynamodb/test/**/*{Capacity,capacity}*"
---

# Consumed Capacity (#174, `docs/designs/consumed-capacity.md`, `guides/consumed-capacity.mdx`, DESIGN §16)

Each bullet records a contract or a past regression; when behaviour here changes, update this file.

- **Off by default; opt in with `ConsumedCapacity.layer({ level?, spans?, onOperation? })`.** Off = no `ReturnConsumedCapacity`, same input object, no spans. On = no type changes, `R = never` kept. Setting read at run time from the fiber; a client bound while it is in context keeps it (`disabled` included).
- **One choke point.** Library code gets the client via `Capacity.client` (instrumented view of whatever `DynamoClient` is in context — decorated and mocked clients included). New library operations need an entry point: wrap the public terminal with `Capacity.operation(name, { target, index }, effect)` (or `operationStream`); otherwise their requests show up as an implicit `DynamoClient.<Command>` root and `test/ConsumedCapacity.coverage.test.ts` fails. Add the case there.
- **Entity ops: scope in `_exec`, never in `_run`** — `TransactPlan` and internal compositions call `_run`. Query terminals are delegates (scope only when none is live).
- **Nesting.** One observer report per ROOT operation; nested library ops charge every open ancestor (inclusive totals), get a span with `effect_dynamodb.nested = true`, and appear in the root's `nested`. The observer runs under a "suppressed" sentinel — nothing it runs is flagged or reported. Work outliving its scope (forked out) is never lost: a closing scope hands its open children to its parent, or re-roots them (clearing what it already counted, so nothing double counts); a request whose every scope closed mid-flight reports as `DynamoClient.<Command>`.
- **Bind sites use `Capacity.detachContext`** (omits the current operation and `Tracer.ParentSpan`); a new bind site must too. Fibers forked into a long-lived scope start `Capacity.detached`.
- **Keep `CursorSeal.Setting` across `detachContext` (#309)** like `Reporting`, including an explicit disabled setting. `paginateInternal` carries it to deferred stream preparation. Open before any request and seal after the final one, inside the existing operation. Refusals count zero requests. Never put a cursor, its contents or key material in logs, span attributes, events or reports.
- **Failures** count as requests; SDK errors carry no `ConsumedCapacity`, so they add `unreportedRequests`. Only mark a failure with `markNotSent` when the client never sent the request. This covers recorded writes in `TransactPlan`, measurement refusals and the workflow's pre-send budget refusal (via internal `Transaction.markNotSent`). These failures count as no request and allow the upload ledger to delete objects. Never mark an ambiguous outcome. DynamoDB Local returns `CapacityUnits` only and does not double transactional writes.
