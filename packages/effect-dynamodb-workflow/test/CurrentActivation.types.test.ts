import { Effect, Layer, type Option, Schema } from "effect"
import { Activity, DurableQueue, Workflow, type WorkflowEngine } from "effect/workflow"
import { Batch, Transaction } from "effect-dynamodb"
import { describe, expectTypeOf, it } from "vitest"
import { ActivationHook, DynamoWorkflow } from "../src/index.js"
import { Changes, Job, Saved } from "./helpers/ActivationFence.js"

describe("activation requirements", () => {
  it("discharges the fence requirement in a registered workflow", () => {
    const live = Job.toLayer(() =>
      Effect.gen(function* () {
        yield* DynamoWorkflow.activationFence
        yield* Activity.make({
          name: "save",
          execute: Effect.asVoid(DynamoWorkflow.activationFence),
        })
        yield* Workflow.addFinalizer(() => Effect.asVoid(DynamoWorkflow.activationFence))
        yield* Workflow.withCompensation(Effect.void, () =>
          Effect.asVoid(DynamoWorkflow.activationFence),
        )
      }),
    )
    expectTypeOf<Layer.Services<typeof live>>().toEqualTypeOf<WorkflowEngine.WorkflowEngine>()
  })

  it("keeps WorkflowInstance in hooks and consumers even with a store", () => {
    const store = DynamoWorkflow.makeStore()
    const hook = ActivationHook.layer(() =>
      Effect.map(DynamoWorkflow.activationFence, () => ActivationHook.Continue()),
    )
    const hooked = store.layer({ routes: {}, activation: {} }).pipe(Layer.provide(hook))
    const queue = DurableQueue.make({
      name: "tasks",
      payload: { id: Schema.String },
      idempotencyKey: ({ id }) => id,
    })
    const consumer = DynamoWorkflow.queueConsumer(queue, () =>
      Effect.asVoid(DynamoWorkflow.activationFence),
    ).pipe(Layer.provide(store.layer({ routes: {} })))
    type Instance = WorkflowEngine.WorkflowInstance
    expectTypeOf<Layer.Services<typeof hook>>().toEqualTypeOf<Instance>()
    expectTypeOf<Extract<Layer.Services<typeof hooked>, Instance>>().toEqualTypeOf<Instance>()
    expectTypeOf<Extract<Layer.Services<typeof consumer>, Instance>>().toEqualTypeOf<Instance>()
  })

  it("returns an optional readonly identity without services or errors", () => {
    expectTypeOf(DynamoWorkflow.currentActivation).toEqualTypeOf<
      Effect.Effect<Option.Option<DynamoWorkflow.CurrentActivation>>
    >()
    expectTypeOf<DynamoWorkflow.CurrentActivation>().toEqualTypeOf<{
      readonly workflowName: string
      readonly executionId: string
      readonly revision: string
      readonly owner: string
      readonly epoch: number
    }>()
  })

  it("accepts the fence as a transaction or append item and refuses it in a batch", () => {
    type Fence = Effect.Success<typeof DynamoWorkflow.activationFence>
    expectTypeOf<Fence>().toEqualTypeOf<Transaction.ConditionCheckOp>()
    const writes = (fence: Fence) => {
      const transaction = Transaction.transactWrite([fence])
      const append = Changes.append({ id: "one" }, [new Saved()], 0, { additionalItems: [fence] })
      // @ts-expect-error a batch cannot check ownership
      const batch = Batch.write([fence])
      return [transaction, append, batch]
    }
    expectTypeOf(writes).toBeFunction()
  })
})
