/**
 * What a composite's value can be in the keys its rows are written under (`KeyComposer.CompositeValues`),
 * judged from the model: shared by `rekey`'s key spaces and an aggregate list's skip-scan choice
 * with `escapeKeys` off (#305 design §5.2), which needs to know whether a composite's key text can
 * hold the delimiter.
 *
 * @internal
 */

import {
  type DynamoEncoding,
  getEncoding,
  isConfiguredModel,
} from "@effect-dynamodb/schema/DynamoModel.js"
import {
  keyFormLiterals,
  keyFormValueKind,
} from "@effect-dynamodb/schema/internal/CompositeCodec.js"
import {
  isSelfDateSchema,
  optionalField,
  resolveFieldEncoding,
} from "@effect-dynamodb/schema/internal/EntitySchemas.js"
import { getSchemaFields } from "@effect-dynamodb/schema/internal/SchemaAccessors.js"
import type * as KeyComposer from "@effect-dynamodb/schema/KeyComposer.js"
import type { Schema } from "effect"

/**
 * The date encoding a composite field is stored under, when the library writes its text: a
 * `DynamoModel` date schema's own, or, for an Effect date schema the entity stores by its own
 * encoding (`Schema.DateTimeUtc`, `Schema.Date`, `Schema.DateTimeZoned`), the default or its
 * `storedAs` override; for an optional field, its value's. `undefined` for a field that is no date,
 * and for a date with a codec of its own (a transform to a date, `Schema.DateTimeUtcFromString`
 * included), whose text the library doesn't know: it may hold any text, as 1.40.0 took it.
 */
const dateEncodingOf = (
  field: Schema.Top,
  override: DynamoEncoding | undefined,
): DynamoEncoding | undefined => {
  const known = (schema: Schema.Top) =>
    getEncoding(schema) !== undefined || isSelfDateSchema(schema)
  if (known(field)) return resolveFieldEncoding(field, override) ?? undefined
  const inner = optionalField(field)?.inner
  if (inner === undefined || !known(inner)) return undefined
  return resolveFieldEncoding(inner, override) ?? undefined
}

/**
 * What a composite of `model` can be in the keys its rows are written under
 * (`KeyComposer.CompositeValues`), by its schema: the key text of its literals (a literal union), of
 * `true` and `false` (a boolean), a number's or bigint's key text, or, with `dates`, a date's the
 * library encodes (`dateEncodingOf`: an epoch's number, or ISO text); any other field (a string, a
 * date with a codec of its own, a field the model doesn't declare) may hold any text, `#` included.
 */
export const compositeValues =
  (model: unknown, dates = true) =>
  (composite: string): KeyComposer.CompositeValues => {
    if (model === undefined || model === null) return "open"
    const schema = isConfiguredModel(model) ? (model.model as Schema.Top) : (model as Schema.Top)
    const fields = getSchemaFields(schema)
    if (fields === undefined || !Object.hasOwn(fields, composite)) return "open"
    const field = fields[composite]!
    if (dates) {
      const configured = isConfiguredModel(model) ? model.attributes : undefined
      const date = dateEncodingOf(
        field,
        configured !== undefined && Object.hasOwn(configured, composite)
          ? configured[composite]!.encoding
          : undefined,
      )
      if (date !== undefined) {
        return date.storage !== "string"
          ? "number"
          : date.domain === "DateTime.Zoned"
            ? "zonedDate"
            : "date"
      }
    }
    const literals = keyFormLiterals(field)
    if (literals !== undefined) return { values: literals }
    const kind = keyFormValueKind(field)
    if (kind === "number" || kind === "bigint") return "number"
    if (kind === "boolean") return { values: [true, false] }
    return "open"
  }
