/**
 * Binding a normalised Z-order sort key to its owner's fields (#171): each declared dimension
 * resolved against its field (`[EDD-9087]`, `[EDD-9088]`), the bit budget checked (`[EDD-9089]`)
 * and the address laid out. Shared by `Entity.make` and both `Aggregate.make`s (an aggregate's
 * Z-order list, #305), so a half binds one way whoever declares it.
 *
 * @internal
 */

import type { ZOrderSkPart } from "../KeyComposer.js"
import {
  type BoundDimension,
  bindDimension,
  MAX_ADDRESS_BITS,
  MAX_DIMENSION_BITS,
  makeLayout,
} from "./ZOrderCurve.js"
import { type DimensionField, resolveDimension } from "./ZOrderDimension.js"

/**
 * Bind a normalised Z-order sort key to an owner's fields: resolve each declared dimension against
 * its field (`[EDD-9087]`, `[EDD-9088]`), check the bit budget (`[EDD-9089]`) and lay the address
 * out. `owner` names the declaration in messages; an entity's is `Entity "E": index "x"`.
 */
export const bindZOrderHalf = (
  entityType: string,
  indexName: string,
  half: ZOrderSkPart,
  fieldOf: (field: string) => DimensionField,
  owner = `Entity "${entityType}": index "${indexName}"`,
): ZOrderSkPart => {
  const bound: Array<BoundDimension> = []
  for (const declared of half.zorderHalf.dimensions) {
    const { spec, storage, fromKeyForm } = resolveDimension(
      entityType,
      indexName,
      declared,
      fieldOf(declared.field),
      owner,
    )
    const limit = MAX_DIMENSION_BITS[spec.kind]
    if (spec.bits > limit) {
      throw new Error(
        `[EDD-9089] ${owner} dimension ` +
          `"${spec.field}" needs ${spec.bits} bits; a ${dimensionLabel(spec.kind)} dimension ` +
          `takes at most ${limit}. ${
            spec.kind === "int" || spec.kind === "float"
              ? "Widen its step or narrow its range."
              : spec.kind === "string"
                ? "Lower its bytes."
                : "Lower its bits."
          }`,
      )
    }
    bound.push(bindDimension(spec, storage, fromKeyForm))
  }
  const layout = makeLayout(bound)
  if (layout.bits > MAX_ADDRESS_BITS) {
    throw new Error(
      `[EDD-9089] ${owner} interleaves ${layout.bits} bits; ` +
        `a Z-order address takes at most ${MAX_ADDRESS_BITS} (${MAX_ADDRESS_BITS / 8} bytes). ` +
        `Coarsen a dimension's step or drop a dimension.`,
    )
  }
  return { ...half, zorderHalf: { ...half.zorderHalf, layout } }
}

const dimensionLabel = (kind: BoundDimension["spec"]["kind"]): string =>
  kind === "int" || kind === "float" ? "range" : kind === "dateTime" ? "date-time" : kind
