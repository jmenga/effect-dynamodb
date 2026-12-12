import { type Clock, Effect } from "effect"

/** Freeze the samples used to build a request while keeping bounded waits live. */
export const frozenAt = (clock: Clock.Clock, wall: number, projectedWall = wall): Clock.Clock => {
  const nanos = BigInt(projectedWall) * 1_000_000n
  const monotonic = clock.monotonicTimeNanosUnsafe()
  return {
    currentTimeMillisUnsafe: () => wall,
    currentTimeMillis: Effect.succeed(wall),
    currentTimeNanosUnsafe: () => nanos,
    currentTimeNanos: Effect.succeed(nanos),
    monotonicTimeNanosUnsafe: () => monotonic,
    monotonicTimeNanos: Effect.succeed(monotonic),
    sleep: (duration) => clock.sleep(duration),
  }
}
