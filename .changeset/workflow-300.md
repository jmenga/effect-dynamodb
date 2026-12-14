---
"@effect-dynamodb/workflow": patch
---

A running workflow no longer loses its execution to a slow header read. If a read of the execution header was sent before the lease was renewed and only answered after the renewal committed, it carried the old lease. Once the clock had passed that old lease, the activation treated itself as no longer the owner and stopped, and the execution then waited for its own renewed lease to run out before anyone could pick it up again. That read is now checked against the lease this activation renewed, and only when the header still names the same owner and epoch. A header naming another owner or epoch, or a renewed lease that has really expired, still stops the activation.
