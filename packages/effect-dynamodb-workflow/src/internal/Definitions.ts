import { Schema } from "effect"
import { DynamoModel, DynamoSchema, Entity, Table } from "effect-dynamodb"
import { indexName } from "./Protocol.js"

const text = Schema.String
const integer = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const flag = Schema.Boolean
const optional = Schema.optional
const x = { workflowName: text, executionId: text }
const q = { queueName: text, itemId: text }
const traceContext = Schema.Struct({ traceId: text, spanId: text, sampled: flag })

const execution = Schema.Struct({
  ...x,
  revision: integer,
  state: Schema.Literals(["ready", "running", "parked", "hardStop", "terminal", "forgotten"]),
  handlerRevision: optional(text),
  wire: optional(integer),
  epoch: optional(integer),
  owner: optional(text),
  leaseUntil: optional(integer),
  pending: optional(Schema.Literals(["none", "automatic", "explicit"])),
  cancel: optional(Schema.Literals(["none", "cooperative", "delivering"])),
  failedPark: optional(flag),
  pins: optional(integer),
  terminalKind: optional(Schema.Literals(["complete", "fault", "interruptedHard"])),
  settledAt: optional(integer),
  forgetAt: optional(integer),
  inDone: optional(flag),
  outDone: optional(flag),
  cancelChildren: optional(flag),
  originTrace: optional(traceContext),
  activationTrace: optional(traceContext),
  pendingTrace: optional(traceContext),
  // The activation hook's predecessor and journal marker (#302). All optional, so
  // rows of earlier releases (1.49.0 to 1.50.1) decode; `lastEnd` is plain text, so a later
  // release's ending does too.
  lastOwner: optional(text),
  lastEnd: optional(text),
  journal: optional(integer),
  claimJournal: optional(integer),
  stallDeaths: optional(integer),
  stallYields: optional(integer),
})

const result = Schema.Struct({
  ...x,
  wire: integer,
  kind: text,
  data: Schema.Unknown,
})
const deferred = Schema.Struct({
  ...x,
  deferredName: text,
  wire: integer,
  completionId: text,
  writerRun: optional(text),
  writerFiber: optional(integer),
  exit: Schema.Unknown,
})
const clock = Schema.Struct({
  ...x,
  clockName: text,
  deferredName: text,
  clockId: text,
  state: Schema.Literals(["pending", "fired", "retired"]),
  deadline: optional(integer),
})
const ticketSchema = Schema.Struct({
  workId: text,
  generation: text,
  kind: Schema.Literals([
    "run",
    "clock",
    "in",
    "out",
    "forget",
    "collect",
    "settle",
    "queue",
    "queueCompleted",
    "queueFailed",
  ]),
  target: Schema.Tuple([text, text]),
  clockName: optional(text),
  lane: text,
  slice: integer,
  due: integer,
  revocationEpoch: optional(integer),
  readyReason: optional(Schema.Literals(["wake", "handoff"])),
  signalTrace: optional(traceContext),
  stage: optional(
    Schema.Literals(["invocation", "activity", "signal", "deferred", "clock", "in", "out"]),
  ),
  cursor: optional(text),
})
const sweepCursor = Schema.Struct({
  lane: text,
  slice: integer,
  revision: integer,
  fingerprint: text,
  cutoff: optional(integer),
  position: optional(text),
  buffer: optional(
    Schema.Array(
      Schema.Union([
        Schema.Struct({ v: Schema.Literal(1), workId: text, generation: text }),
        Schema.Struct({ poison: text }),
      ]),
    ),
  ),
  offset: optional(integer),
  pageEnd: optional(text),
  end: optional(flag),
})
const parent = Schema.Struct({ ...x, parentWorkflow: text, parentId: text, linkId: text })
const child = Schema.Struct({ ...x, childWorkflow: text, childId: text, linkId: text })
const storedLayout = Schema.Struct({
  namespace: text,
  version: integer,
  shards: integer,
  slices: integer,
  sliceHash: text,
  indexName: text,
})

type Defined<T, K extends keyof T> = { readonly [P in K]-?: Exclude<T[P], undefined> }

export type Header = typeof execution.Type
export type TraceContext = typeof traceContext.Type
export type ActiveHeader = Header &
  Defined<
    Header,
    | "handlerRevision"
    | "wire"
    | "epoch"
    | "pending"
    | "cancel"
    | "failedPark"
    | "pins"
    | "inDone"
    | "outDone"
    | "cancelChildren"
  >
export type ResultRow = typeof result.Type
export type DeferredRow = typeof deferred.Type
export type ClockRow = typeof clock.Type
export type Ticket = typeof ticketSchema.Type
export type CursorRow = typeof sweepCursor.Type
export type ParentRow = typeof parent.Type
export type ChildRow = typeof child.Type

const namespace = DynamoSchema.make({
  name: "workflow",
  version: 1,
  casing: "preserve",
  escapeKeys: true,
})

const duePrimary = {
  pk: { field: "pk", composite: ["workId"] },
  sk: { field: "sk", composite: [] },
} as const

const dueIndex = {
  name: indexName,
  pk: { field: "duePk", composite: ["lane", "slice"] },
  sk: { field: "dueSk", composite: ["due"] },
} as const

// Keep the exact query composites while naming the normalized index through
// the core peer, so packed declarations resolve with pnpm hoisting disabled.
type DueIndexes = {
  readonly primary: typeof duePrimary
  readonly byDue: Entity.IndexDefinition & {
    readonly collection: unknown
    readonly pk: Pick<typeof dueIndex.pk, "composite">
    readonly sk: Pick<typeof dueIndex.sk, "composite">
  }
}

function dueDefinition(
  shards: number,
): Entity.Entity<
  typeof ticketSchema,
  "Wf1DueWork",
  DueIndexes,
  undefined,
  undefined,
  undefined,
  undefined
> {
  return Entity.make({
    entityType: "Wf1DueWork",
    model: ticketSchema,
    primaryKey: duePrimary,
    indexes: { byDue: { ...dueIndex, ...(shards === 1 ? {} : { shards }) } },
  })
}

export function definitions(shards: number, external?: { readonly threshold: number }) {
  const packed = {
    storedAs: external
      ? DynamoModel.Packed({ format: "json", external })
      : DynamoModel.Packed({ format: "json" }),
  }
  const entities = {
    Layout: Entity.make({
      entityType: "Wf1Layout",
      model: storedLayout,
      primaryKey: {
        pk: { field: "pk", composite: ["namespace"] },
        sk: { field: "sk", composite: [] },
      },
    }),
    Execution: Entity.make({
      entityType: "Wf1Execution",
      model: execution,
      primaryKey: {
        pk: { field: "pk", composite: ["workflowName", "executionId"] },
        sk: { field: "sk", composite: [] },
      },
      versioned: { field: "revision" },
    }),
    Invocation: Entity.make({
      entityType: "Wf1Invocation",
      model: DynamoModel.configure(
        Schema.Struct({ ...x, handlerRevision: text, wire: integer, payload: Schema.Unknown }),
        { payload: packed },
      ),
      primaryKey: {
        pk: { field: "pk", composite: ["workflowName", "executionId"] },
        sk: { field: "sk", composite: [] },
      },
    }),
    RunResult: Entity.make({
      entityType: "Wf1RunResult",
      model: DynamoModel.configure(result, { data: packed }),
      primaryKey: {
        pk: { field: "pk", composite: ["workflowName", "executionId"] },
        sk: { field: "sk", composite: [] },
      },
    }),
    ActivityExit: Entity.make({
      entityType: "Wf1ActivityExit",
      model: DynamoModel.configure(
        Schema.Struct({
          ...x,
          activityName: text,
          attempt: integer,
          wire: integer,
          exit: Schema.Unknown,
        }),
        { exit: packed },
      ),
      primaryKey: {
        pk: { field: "pk", composite: ["workflowName", "executionId"] },
        sk: { field: "sk", composite: ["activityName", "attempt"] },
      },
    }),
    SignalReceipt: Entity.make({
      entityType: "Wf1SignalReceipt",
      model: Schema.Struct({ ...x, signalId: text, receiptId: text, wire: integer }),
      primaryKey: {
        pk: { field: "pk", composite: ["workflowName", "executionId"] },
        sk: { field: "sk", composite: ["signalId"] },
      },
    }),
    DeferredExit: Entity.make({
      entityType: "Wf1DeferredExit",
      model: DynamoModel.configure(deferred, { exit: packed }),
      primaryKey: {
        pk: { field: "pk", composite: ["workflowName", "executionId"] },
        sk: { field: "sk", composite: ["deferredName"] },
      },
    }),
    ClockEntry: Entity.make({
      entityType: "Wf1ClockEntry",
      model: clock,
      primaryKey: {
        pk: { field: "pk", composite: ["workflowName", "executionId"] },
        sk: { field: "sk", composite: ["clockName"] },
      },
    }),
    ParentOf: Entity.make({
      entityType: "Wf1ParentOf",
      model: parent,
      primaryKey: {
        pk: { field: "pk", composite: ["workflowName", "executionId"] },
        sk: { field: "sk", composite: ["parentWorkflow", "parentId"] },
      },
    }),
    ChildOf: Entity.make({
      entityType: "Wf1ChildOf",
      model: child,
      primaryKey: {
        pk: { field: "pk", composite: ["workflowName", "executionId"] },
        sk: { field: "sk", composite: ["childWorkflow", "childId"] },
      },
    }),
    DueWork: dueDefinition(shards),
    SweepCursor: Entity.make({
      entityType: "Wf1SweepCursor",
      model: sweepCursor,
      primaryKey: {
        pk: { field: "pk", composite: ["lane", "slice"] },
        sk: { field: "sk", composite: [] },
      },
      versioned: { field: "revision" },
    }),
    SweepTurn: Entity.make({
      entityType: "Wf1SweepTurn",
      model: Schema.Struct({ group: text, revision: integer, nextLane: text, nextSlice: integer }),
      primaryKey: { pk: { field: "pk", composite: ["group"] }, sk: { field: "sk", composite: [] } },
      versioned: { field: "revision" },
    }),
    QueueSequence: Entity.make({
      entityType: "Wf1QueueSequence",
      model: Schema.Struct({
        queueName: text,
        revision: integer,
        lastSequence: integer,
        walkAfter: optional(integer),
        walkThrough: optional(integer),
      }),
      primaryKey: {
        pk: { field: "pk", composite: ["queueName"] },
        sk: { field: "sk", composite: [] },
      },
      versioned: { field: "revision" },
    }),
    QueueItem: Entity.make({
      entityType: "Wf1QueueItem",
      model: Schema.Struct({
        ...q,
        revision: integer,
        incarnation: text,
        seq: integer,
        state: Schema.Literals(["pending", "processing", "completed", "failed"]),
        attempts: integer,
        claimEpoch: integer,
        owner: optional(text),
        leaseUntil: optional(integer),
        visibleAt: optional(integer),
        dueAt: optional(integer),
        delayed: optional(flag),
        settledAt: optional(integer),
        lastFailureKind: optional(text),
        sourceX: optional(Schema.Struct(x)),
        wire: integer,
      }),
      primaryKey: {
        pk: { field: "pk", composite: ["queueName", "itemId"] },
        sk: { field: "sk", composite: [] },
      },
      versioned: { field: "revision" },
    }),
    QueueValue: Entity.make({
      entityType: "Wf1QueueValue",
      model: DynamoModel.configure(
        Schema.Struct({
          ...q,
          incarnation: text,
          wire: integer,
          element: optional(Schema.Unknown),
        }),
        { element: packed },
      ),
      primaryKey: {
        pk: { field: "pk", composite: ["queueName", "itemId"] },
        sk: { field: "sk", composite: [] },
      },
    }),
    QueueOrder: Entity.make({
      entityType: "Wf1QueueOrder",
      model: Schema.Struct({ ...q, seq: integer, incarnation: text }),
      primaryKey: {
        pk: { field: "pk", composite: ["queueName"] },
        sk: { field: "sk", composite: ["seq"] },
      },
    }),
  }
  return Table.make({ schema: namespace, entities })
}
