import { Context, Effect, Layer, Option } from "effect"
import { PersistedQueue } from "effect/persistence"
import { WorkflowEngine } from "effect/workflow"
import { BlobStore, type DynamoClient, type TableConfig } from "effect-dynamodb"
import * as ActivationHook from "./ActivationHook.js"
import { type DriverError, WorkflowConfigError } from "./Errors.js"
import { definitions } from "./internal/Definitions.js"
import { delivery } from "./internal/Delivery.js"
import { driver } from "./internal/Driver.js"
import { makeEngine } from "./internal/Engine.js"
import { execution } from "./internal/Execution.js"
import { type HookInternals, internalsOf } from "./internal/HookInternals.js"
import {
  type ActivationOptions,
  configError,
  indexName,
  type Layout,
  layoutOf,
  type Options,
  settings,
  sliceHash,
} from "./internal/Protocol.js"
import { makeQueueFactory, queues } from "./internal/QueueStore.js"
import { registrations } from "./internal/Registration.js"
import { results } from "./internal/Results.js"
import { signals } from "./internal/Signals.js"
import {
  bindStorage,
  conflicts,
  operation,
  type Storage,
  type StoreTable,
} from "./internal/Storage.js"
import { supervisor } from "./internal/Supervisor.js"
import { WorkflowDriver } from "./WorkflowDriver.js"

export type {
  ActivationOptions,
  Layout,
  Options,
  PayloadLimits,
  Route,
} from "./internal/Protocol.js"
export { queueConsumer } from "./internal/QueueConsumer.js"
export { forRevision } from "./internal/Registration.js"

type StoreLayer<R> = Layer.Layer<
  | WorkflowEngine.WorkflowEngine
  | WorkflowDriver
  | PersistedQueue.PersistedQueueStore
  | PersistedQueue.PersistedQueueFactory,
  DriverError,
  DynamoClient | TableConfig | R
>

export type Backend<B> = {
  readonly table: StoreTable
  /**
   * Configuring `activation` puts `ActivationHook.Hook` in the layer's
   * requirements. Options typed as plain `Options` don't show it, so
   * acquisition also fails with `WorkflowConfigError` (`EDD-9187`, setting
   * `activation`) when the hook is missing or wasn't built by
   * `ActivationHook.layer`.
   *
   * Two plain overloads, not a generic, so an object literal keeps its
   * excess-property checks: a misspelled `activation` is a compile error
   * rather than a store without its hook.
   */
  readonly layer: {
    (
      options: Options & { readonly activation: ActivationOptions },
    ): StoreLayer<B | ActivationHook.Hook>
    (options: Options): StoreLayer<B>
  }
}

/** Builds the claim-aware upstream queue factory for the workflow store. */
export const layerQueue = Layer.effect(PersistedQueue.PersistedQueueFactory, makeQueueFactory)

const namespace = "engine"

function validateLayout(storage: Storage, layout: ReturnType<typeof layoutOf>) {
  const { entities: e, snapshot, commit } = storage
  const desired = { namespace, version: 1, ...layout, sliceHash, indexName }
  const read = snapshot("Layout", namespace, e.Layout.get({ namespace }))
  return operation(
    "Layout",
    namespace,
    conflicts(
      "Layout",
      namespace,
      Effect.gen(function* () {
        const [existing] = yield* read
        if (existing) {
          if (
            existing.version !== desired.version ||
            existing.shards !== desired.shards ||
            existing.slices !== desired.slices ||
            existing.sliceHash !== desired.sliceHash ||
            existing.indexName !== desired.indexName
          ) {
            return yield* configError("layout")
          }
          return true
        }
        return (yield* commit("Layout", namespace, [e.Layout.create(desired)], {
          reconciled: read.pipe(
            Effect.map(
              ([row]) =>
                row?.version === desired.version &&
                row.shards === desired.shards &&
                row.slices === desired.slices &&
                row.sliceHash === desired.sliceHash &&
                row.indexName === desired.indexName,
            ),
          ),
        }))
          ? true
          : undefined
      }),
    ),
  )
}

export function makeStore(options?: Layout & { readonly external?: false }): Backend<never>
export function makeStore(
  options: Layout & { readonly external: { readonly threshold?: number } },
): Backend<BlobStore>
export function makeStore(
  options: Layout & { readonly external?: false | { readonly threshold?: number } } = {},
): Backend<BlobStore> {
  const layout = layoutOf(options)
  const threshold = options.external ? (options.external.threshold ?? 65536) : undefined
  if (threshold !== undefined && (!Number.isSafeInteger(threshold) || threshold < 0)) {
    throw new WorkflowConfigError({ operation: "makeStore", setting: "external.threshold" })
  }
  const table = definitions(layout.shards, threshold === undefined ? undefined : { threshold })
  return {
    table,
    layer: ((options: Options) =>
      Layer.effectContext(
        Effect.gen(function* () {
          const resolved = yield* settings(options, threshold !== undefined)
          if (threshold !== undefined) yield* BlobStore
          // The hook is never silently off, and a provided one is read only with `activation`.
          let hook: HookInternals | undefined
          if (resolved.activation) {
            const provided = yield* Effect.serviceOption(ActivationHook.Hook)
            hook = Option.isSome(provided) ? internalsOf(provided.value) : undefined
            if (!hook) return yield* configError("activation")
          }
          const storage = yield* bindStorage(table, resolved, layout.slices)
          yield* validateLayout(storage, layout)
          const transitions = execution(storage, hook)
          const callbacks = signals(storage, transitions)
          const registry = registrations(resolved)
          const reader = results(transitions, registry, resolved.watchMs)
          const owners = supervisor(storage, transitions, callbacks, registry, reader)
          const engine = makeEngine(storage, transitions, callbacks, registry, reader, owners)
          const queue = queues(storage, transitions, layout.slices)
          const factory = yield* makeQueueFactory.pipe(
            Effect.provideService(PersistedQueue.PersistedQueueStore, queue.store),
          )
          const work = yield* driver(
            storage,
            transitions,
            callbacks,
            delivery(storage, transitions),
            owners,
            reader,
            layout,
            queue,
            table,
          )
          return Context.make(WorkflowEngine.WorkflowEngine, engine).pipe(
            Context.add(WorkflowDriver, work),
            Context.add(PersistedQueue.PersistedQueueStore, queue.store),
            Context.add(PersistedQueue.PersistedQueueFactory, factory),
          )
        }),
      )) as Backend<BlobStore>["layer"],
  }
}
