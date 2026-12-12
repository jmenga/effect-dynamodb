import {
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteObjectsCommand,
  ListObjectVersionsCommand,
  PutBucketVersioningCommand,
  S3Client,
} from "@aws-sdk/client-s3"
import { it } from "@effect/vitest"
import {
  Clock,
  Config,
  Data,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Schema,
  Stream,
} from "effect"
import { Activity } from "effect/workflow"
import { BlobGc, type BlobRef, BlobStore, DynamoClient } from "effect-dynamodb"
import * as S3BlobStore from "effect-dynamodb/blob/s3"
import { describe, expect } from "vitest"
import { DynamoWorkflow, WorkflowDriver } from "../src/index.js"
import { workId } from "../src/internal/Protocol.js"
import { describeConnected, fixture, until } from "./helpers/Connected.js"
import { layout, lostReply, puts, requireService, timings } from "./helpers/ConnectedClient.js"
import { frozenAt } from "./helpers/ControlledClock.js"
import { replayEvidence, replayHydration, replayRoutes } from "./helpers/ReplayHydration.js"
import { Job, routes } from "./helpers/WorkerWorkflows.js"

const config = Effect.runSync(
  Config.all({
    endpoint: Config.String("S3_ENDPOINT").pipe(Config.withDefault("http://localhost:9000")),
    accessKeyId: Config.String("S3_ACCESS_KEY_ID").pipe(Config.withDefault("minioadmin")),
    secretAccessKey: Config.String("S3_SECRET_ACCESS_KEY").pipe(Config.withDefault("minioadmin")),
  }),
)
const describeBlobs = (await requireService(
  "MinIO",
  new URL("/minio/health/live", config.endpoint).href,
))
  ? describeConnected
  : describe.skip
class BucketRequestFailed extends Data.TaggedError("BucketRequestFailed")<{
  readonly cause: unknown
}> {}

const request = <A>(send: (abortSignal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({ try: send, catch: (cause) => new BucketRequestFailed({ cause }) })

const versioned = Effect.gen(function* () {
  const bucket = `wf295-${crypto.randomUUID()}`
  const admin = yield* Effect.acquireRelease(
    Effect.sync(
      () =>
        new S3Client({
          endpoint: config.endpoint,
          region: "us-east-1",
          forcePathStyle: true,
          credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
        }),
    ),
    (client) => Effect.sync(() => client.destroy()),
  )
  const list = request((abortSignal) =>
    admin.send(new ListObjectVersionsCommand({ Bucket: bucket }), { abortSignal }),
  )
  yield* Effect.acquireRelease(
    request((abortSignal) =>
      admin.send(new CreateBucketCommand({ Bucket: bucket }), { abortSignal }),
    ),
    () =>
      Effect.gen(function* () {
        const { Versions, DeleteMarkers } = yield* list
        const objects = [...(Versions ?? []), ...(DeleteMarkers ?? [])].map(
          ({ Key, VersionId }) => ({ Key: Key!, VersionId: VersionId! }),
        )
        if (objects.length)
          yield* request((abortSignal) =>
            admin.send(
              new DeleteObjectsCommand({
                Bucket: bucket,
                Delete: { Objects: objects },
              }),
              { abortSignal },
            ),
          )
        yield* request((abortSignal) =>
          admin.send(new DeleteBucketCommand({ Bucket: bucket }), { abortSignal }),
        )
      }).pipe(Effect.orDie),
  )
  yield* request((abortSignal) =>
    admin.send(
      new PutBucketVersioningCommand({
        Bucket: bucket,
        VersioningConfiguration: { Status: "Enabled" },
      }),
      { abortSignal },
    ),
  )
  const blobs = yield* S3BlobStore.make({ bucket, client: admin, prefix: "workflow/" })
  return { blobs, list }
})

describeBlobs("Versioned MinIO workflow offload", () => {
  it.live(
    "rolls back a canceled upload, preserves an ambiguous committed result, and isolates missing-version hydration",
    () =>
      Effect.gen(function* () {
        const s3 = yield* versioned
        const store = DynamoWorkflow.makeStore({ ...layout, external: { threshold: 64 } })
        const env = yield* fixture(store, { ...timings, routes, retentionMs: 0 })
        const blobs: BlobRef[] = []
        let hydration = 0
        const service = BlobStore.layer({
          ...s3.blobs,
          put: (input) =>
            s3.blobs.put(input).pipe(
              Effect.tap((ref) =>
                Effect.sync(() => {
                  blobs.push(ref.ref)
                }),
              ),
            ),
          get: (ref, options) =>
            Stream.suspend(() => {
              hydration++
              return s3.blobs.get(ref, options)
            }),
        })
        const registration = Job.toLayer(({ value }) =>
          Activity.make({
            name: "copy",
            success: Schema.String,
            execute: Effect.succeed(value),
          }),
        )
        const live = registration.pipe(
          Layer.provideMerge(env.backend().pipe(Layer.provide(service))),
        )
        const ready = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const original = { id: "offload", mode: "inline", value: "lost-".repeat(100_000) }
        const winner = { ...original, value: "wins-".repeat(100_000) }
        let starting = true
        env.faults.hook = (at, req) =>
          Effect.gen(function* () {
            if (at !== "before" || !starting || !puts(req, "Invocation").length) return
            starting = false
            yield* Deferred.succeed(ready, undefined)
            yield* Deferred.await(release)
          })
        const abandoned = yield* Job.execute(original, { discard: true }).pipe(
          Effect.provide(live),
          Effect.forkScoped,
        )
        yield* Deferred.await(ready)
        const canceled = blobs[0]!
        expect((yield* s3.list).Versions?.map((row) => row.VersionId)).toEqual([canceled.version])
        const id = yield* Job.execute(winner, { discard: true }).pipe(Effect.provide(live))
        yield* Deferred.succeed(release, undefined)
        expect(yield* Fiber.join(abandoned)).toBe(id)
        const versions = (yield* s3.list).Versions ?? []
        expect(versions).toHaveLength(1)
        expect(versions[0]?.VersionId).not.toBe(canceled.version)
        expect(env.faults.refused.some((req) => puts(req, "Invocation").length > 0)).toBe(true)
        let lost = 0
        env.faults.hook = (at, req) =>
          at === "after" &&
          puts(req, "RunResult").some((row) => row.kind?.S === "complete") &&
          lost++ === 0
            ? Effect.fail(lostReply())
            : Effect.void
        yield* Effect.gen(function* () {
          const driver = yield* WorkflowDriver
          expect(yield* driver.drive(yield* env.run(Job._tag, id))).toBe("advanced")
          expect(lost).toBe(1)
          expect(yield* Job.execute(original)).toBe(winner.value)
          const result = blobs.at(-1)!
          expect((yield* s3.list).Versions?.map((row) => row.VersionId)).toContain(result.version)
          const gc = yield* BlobGc.make({
            entities: {
              Invocation: store.table.entities.Invocation,
              RunResult: store.table.entities.RunResult,
              ActivityExit: store.table.entities.ActivityExit,
            },
          }).pipe(
            Effect.provide(
              Layer.mergeAll(
                Layer.succeed(DynamoClient, env.raw),
                service,
                store.table.layer({ name: env.name }),
              ),
            ),
          )
          yield* Stream.runCollect(gc.sweepStore())
          expect((yield* s3.list).Versions?.map((row) => row.VersionId)).toContain(result.version)
          yield* s3.blobs.delete([result])
          const poll = yield* Job.poll(id).pipe(Effect.exit)
          expect(Exit.isFailure(poll) && poll.cause.reasons[0]).toMatchObject({
            _tag: "Die",
            defect: { _tag: "WorkflowStorageError" },
          })
          expect(hydration).toBeGreaterThan(0)
          const stored = yield* env.rows("RunResult")
          expect(stored).toHaveLength(1)
          expect(stored[0]?.kind?.S).toBe("complete")
          const key = { workflowName: Job._tag, executionId: id }
          yield* driver.drive(yield* env.ticket(workId("in", key)))
          yield* driver.drive(yield* env.ticket(workId("out", key)))
          yield* Effect.sleep(timings.skewMs + 1)
          expect(yield* driver.forget(key)).toBe("marked")
          const beforeCollection = hydration
          for (let pass = 0; pass < 16; pass++) {
            const next = yield* env.ticket(workId("collect", key)).pipe(Effect.option)
            if (Option.isNone(next)) break
            yield* driver.drive(next.value)
          }
          expect(hydration).toBe(beforeCollection)
          expect(yield* env.rows("Invocation")).toHaveLength(0)
          expect(yield* env.rows("ActivityExit")).toHaveLength(0)
          expect(yield* Job.poll(id)).toEqual(Option.none())
          const clock = yield* Clock.Clock
          const afterUploadWindow = Date.now() + 48 * 3600 * 1000
          const sweep = (at: number) =>
            Stream.runCollect(gc.sweepStore()).pipe(
              Effect.provideService(Clock.Clock, frozenAt(clock, at)),
            )
          expect((yield* s3.list).Versions).toHaveLength(2)
          yield* sweep(afterUploadWindow)
          expect((yield* s3.list).Versions).toHaveLength(2)
          yield* sweep(afterUploadWindow + 48 * 3600 * 1000)
          expect((yield* s3.list).Versions ?? []).toHaveLength(0)
        }).pipe(Effect.provide(live))
      }).pipe(Effect.scoped),
  )
})

describeBlobs("Replay hydration failures on DynamoDB and MinIO", () => {
  for (const evidence of replayEvidence) {
    it.live(`recovers ${evidence} replay after a MinIO hydration defect`, () =>
      Effect.gen(function* () {
        const s3 = yield* versioned
        const store = DynamoWorkflow.makeStore({ ...layout, external: { threshold: 128 } })
        const env = yield* fixture(store, { ...timings, routes: replayRoutes })
        let broken = false
        const service = BlobStore.layer({
          ...s3.blobs,
          get: (ref, options) =>
            broken ? Stream.die("private blob diagnostic") : s3.blobs.get(ref, options),
        })
        yield* replayHydration(evidence, env.backend().pipe(Layer.provide(service)), {
          run: env.run,
          rows: env.rows,
          expire: (id) =>
            Effect.gen(function* () {
              const header = yield* env.header(id)
              yield* until(
                Effect.sync(() => Date.now()),
                (now) => now > Number(header.leaseUntil?.N) + timings.skewMs,
              )
            }),
          breakReader: (value) => {
            broken = value
          },
        })
      }).pipe(Effect.scoped),
    )
  }
})
