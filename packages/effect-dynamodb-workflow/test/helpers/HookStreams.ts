import { Schema } from "effect"
import { DynamoModel, DynamoSchema, Entity, EventStore, Table } from "effect-dynamodb"

export class Recorded extends Schema.TaggedClass<Recorded>()("Recorded", {
  value: Schema.String,
}) {}

export const history = (table: Table.Table) =>
  EventStore.makeStream({
    table,
    streamName: "History",
    events: [Recorded],
    streamId: { composite: ["id"] },
    snapshot: { schema: Schema.Struct({ value: Schema.String }), mode: "inline" },
  })

export class Document extends Schema.Class<Document>("Document")({
  id: Schema.String,
  data: Schema.Uint8Array,
}) {}
export const Documents = Entity.make({
  entityType: "Document",
  model: DynamoModel.configure(Document, { data: { storedAs: DynamoModel.External() } }),
  primaryKey: { pk: { field: "pk", composite: ["id"] }, sk: { field: "sk", composite: [] } },
})
export const Files = Table.make({
  schema: DynamoSchema.make({ name: "files", version: 1, escapeKeys: true }),
  entities: { Documents },
})
export const Archive = EventStore.makeStream({
  table: Files,
  streamName: "Archive",
  events: [Recorded],
  streamId: { composite: ["id"] },
  storedAs: { data: DynamoModel.Packed({ format: "json", external: { threshold: 1 } }) },
})
