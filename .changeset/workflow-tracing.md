---
"@effect-dynamodb/workflow": minor
---

Follow a durable workflow across callers, callbacks, driver invocations, and process restarts. Each activation stays in its driver's trace and links to the workflow's admission, previous activation, and wake signal when available. Trace context is saved in the existing DynamoDB transactions, so tracing adds no database requests.
