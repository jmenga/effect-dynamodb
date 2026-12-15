/**
 * Unit tests' SHA-256, answered at once (a `setupFiles` entry of `vitest.config.ts`).
 *
 * Web Crypto's `digest` resolves on Node's thread pool, outside the TestClock's control, and the
 * engine digests a target for its telemetry on nearly every operation. A test that moves the
 * clock while a drive awaits one moves it by however many steps the digest took, so on a loaded
 * machine a tight budget was spent at random and the drive returned `WorkflowDeadline`. Here the
 * digest is computed synchronously, with the same bytes, and handed back already resolved, so
 * time moves only where a test moves it. Other algorithms, and the connected configs, keep the
 * real one.
 */
import { createHash } from "node:crypto"

const subtle = globalThis.crypto.subtle
const digest = subtle.digest.bind(subtle)

Object.defineProperty(subtle, "digest", {
  configurable: true,
  writable: true,
  value: (algorithm: AlgorithmIdentifier, data: BufferSource): Promise<ArrayBuffer> => {
    const name = typeof algorithm === "string" ? algorithm : algorithm.name
    if (name.toUpperCase() !== "SHA-256") return digest(algorithm, data)
    const bytes = ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : new Uint8Array(data)
    const hash = createHash("sha256").update(bytes).digest()
    return Promise.resolve(hash.buffer.slice(hash.byteOffset, hash.byteOffset + hash.byteLength))
  },
})
