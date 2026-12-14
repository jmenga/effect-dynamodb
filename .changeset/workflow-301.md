---
"@effect-dynamodb/workflow": patch
---

A worker that abandoned uninterruptible work now admits work again once that work has exited. When an activation's body or a finite queue consumer outlasted its bounded shutdown, the worker refused every later activation, queue consumption, hint, sweep and Lambda invocation with `WorkflowDeadline` operation `WorkerHealth` until the process restarted or the runtime was rebuilt, even after the abandoned work had finished. It now refuses only while that work is still running; its handler authority was already closed when it was abandoned. An activation interrupted while it waited for its body to retire left the worker healthy while that body kept running; it now holds the worker unhealthy the same way. Work that never exits still keeps the worker unhealthy, so disposing and rebuilding the runtime on `WorkerHealth` remains the advice for Lambda and long-running hosts.
