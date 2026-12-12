import {
  type AttributeValue,
  TransactionCanceledException,
  type TransactWriteItemsCommandInput,
} from "@aws-sdk/client-dynamodb"
import { Config, ConfigProvider, Data, Effect, Layer } from "effect"
import { DynamoClient, type DynamoClientError, DynamoError } from "effect-dynamodb"

export const readConfig = <A>(config: Config.Config<A>) =>
  Effect.runSync(
    config.pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv())),
  )

export const endpoint = Config.String("DYNAMODB_ENDPOINT").pipe(
  Config.withDefault("http://localhost:8000"),
)

export class ConnectedServiceUnavailable extends Data.TaggedError("ConnectedServiceUnavailable")<{
  readonly service: string
}> {}

export async function requireService(service: string, url: string, method = "GET") {
  const available = await fetch(url, { method, signal: AbortSignal.timeout(1000) }).then(
    (response) => response.ok || (method === "POST" && response.status === 400),
    () => false,
  )
  if (available) return true
  const { ci, skip } = readConfig(
    Config.all({
      ci: Config.String("CI").pipe(Config.withDefault("false")),
      skip: Config.Boolean("WORKFLOW_SKIP_UNAVAILABLE_LOCAL").pipe(Config.withDefault(false)),
    }),
  )
  if (skip && ci !== "true" && ci !== "1") return false
  throw new ConnectedServiceUnavailable({ service })
}

export const clientLayer = Layer.unwrap(
  endpoint.pipe(
    Effect.map((endpoint) =>
      DynamoClient.layer({
        endpoint,
        region: "us-east-1",
        credentials: { accessKeyId: "local", secretAccessKey: "local" },
        maxAttempts: 1,
      }),
    ),
  ),
)

export type Item = Record<string, AttributeValue>
export type Request = TransactWriteItemsCommandInput
export const puts = (request: Request, entity: string) =>
  (request.TransactItems ?? []).flatMap(({ Put }) =>
    Put?.Item?.__edd_e__?.S === `Wf1${entity}` ? [Put.Item] : [],
  )

type Phase = "before" | "after"
type Hook = (phase: Phase, request: Request) => Effect.Effect<void, DynamoClientError>
export function intercept(raw: DynamoClient["Service"], hook: Hook) {
  return DynamoClient.of({
    ...raw,
    transactWriteItems: (input) =>
      hook("before", input).pipe(
        Effect.andThen(raw.transactWriteItems(input)),
        Effect.tap(() => hook("after", input)),
      ),
  })
}

export const cancelledRead = (...codes: string[]) =>
  new DynamoError({
    operation: "TransactGetItems",
    cause: new TransactionCanceledException({
      $metadata: { httpStatusCode: 400 },
      message: "Transaction cancelled",
      CancellationReasons: codes.map((Code) => ({ Code })),
    }),
  })

export class LostReply extends Data.TaggedError("LostReply") {}
export const lostReply = () =>
  new DynamoError({ operation: "TransactWriteItems", cause: new LostReply() })

export const route = { current: "1", supported: ["1"] }
export const layout = { shards: 2, slices: 2 }
export const timings = {
  leaseMs: 1500,
  renewMs: 200,
  skewMs: 20,
  watchMs: 25,
  activationSliceMs: 8000,
  handoffReserveMs: 450,
}
