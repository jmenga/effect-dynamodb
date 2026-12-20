/** #308 against DynamoDB Local and MinIO. Each case gets a fresh table. */
import {
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteObjectsCommand,
  ListObjectVersionsCommand,
  PutBucketVersioningCommand,
  S3Client,
} from "@aws-sdk/client-s3"
import { Config, Effect } from "effect"
import { afterAll, beforeAll, describe } from "vitest"
import * as S3BlobStore from "../src/blob/s3.js"
import { DynamoClient } from "../src/DynamoClient.js"
import { ClientLayer, dynamoAvailable } from "./helpers/ConnectedHarness.js"
import { type OnTable, suite } from "./helpers/StreamPurge.js"
import { offloadSuite } from "./helpers/StreamPurgeOffload.js"

const available = await dynamoAvailable()
const describeConnected = available ? describe : describe.skip
let sequence = 0

const onTable: OnTable = (body) =>
  Effect.gen(function* () {
    const client = yield* DynamoClient
    const TableName = `stream-purge-${Date.now()}-${sequence++}`
    return yield* Effect.acquireUseRelease(
      client.createTable({
        TableName,
        BillingMode: "PAY_PER_REQUEST",
        KeySchema: [
          { AttributeName: "pk", KeyType: "HASH" },
          { AttributeName: "sk", KeyType: "RANGE" },
        ],
        AttributeDefinitions: [
          { AttributeName: "pk", AttributeType: "S" },
          { AttributeName: "sk", AttributeType: "S" },
        ],
      }),
      () => body(TableName),
      () => client.deleteTable({ TableName }).pipe(Effect.orDie),
    )
  }).pipe(Effect.provide(ClientLayer, { local: true }))

describeConnected("stream purge on DynamoDB Local", () => suite(onTable, true))

const { endpoint, ...credentials } = Effect.runSync(
  Config.all({
    endpoint: Config.String("S3_ENDPOINT").pipe(Config.withDefault("http://localhost:9000")),
    accessKeyId: Config.String("S3_ACCESS_KEY_ID").pipe(Config.withDefault("minioadmin")),
    secretAccessKey: Config.String("S3_SECRET_ACCESS_KEY").pipe(Config.withDefault("minioadmin")),
  }),
)
const s3Available =
  available &&
  (await fetch(endpoint, { signal: AbortSignal.timeout(1000) }).then(
    () => true,
    () => false,
  ))
const describeOffload = s3Available ? describe : describe.skip

describeOffload("stream purge with DynamoDB Local and versioned MinIO", () => {
  const Bucket = `edd-stream-purge-${Date.now()}`
  const admin = new S3Client({ region: "us-east-1", endpoint, forcePathStyle: true, credentials })
  const signal = () => ({ abortSignal: AbortSignal.timeout(10_000) })
  let created = false

  beforeAll(async () => {
    await admin.send(new CreateBucketCommand({ Bucket }), signal())
    created = true
    await admin.send(
      new PutBucketVersioningCommand({ Bucket, VersioningConfiguration: { Status: "Enabled" } }),
      signal(),
    )
  })

  afterAll(async () => {
    try {
      if (!created) return
      for (;;) {
        const out = await admin.send(new ListObjectVersionsCommand({ Bucket }), signal())
        const Objects = [...(out.Versions ?? []), ...(out.DeleteMarkers ?? [])].map((v) => ({
          Key: v.Key!,
          VersionId: v.VersionId,
        }))
        if (Objects.length === 0) break
        const result = await admin.send(
          new DeleteObjectsCommand({ Bucket, Delete: { Objects, Quiet: true } }),
          signal(),
        )
        if (result.Errors?.length) throw new Error(JSON.stringify(result.Errors))
      }
      await admin.send(new DeleteBucketCommand({ Bucket }), signal())
    } finally {
      admin.destroy()
    }
  })

  offloadSuite(onTable, (prefix) => S3BlobStore.layer({ bucket: Bucket, client: admin, prefix }))
})
