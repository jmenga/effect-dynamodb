/**
 * An aggregate's Z-order list (#305, `docs/designs/aggregate-list-ranges.md` §6.1): the list config
 * normalised (a Z-order `sk` as a {@link ZOrderSkPart} carrying its derived `composite`, so every
 * check reading the list's composites reads its prefix composites and dimensions), and bound to the
 * values the root row stores. Shared by both `Aggregate.make`s, so the pure one refuses what the
 * operational one refuses.
 *
 * @internal
 */

import { Schema } from "effect"
import { getEncoding } from "../DynamoModel.js"
import {
  type IndexDefinition,
  isZOrderHalf,
  type KeyPart,
  normalizeZOrderSk,
  type ZOrderSkPart,
} from "../KeyComposer.js"
import { optionalField, type ResolvedSystemFields, resolveFieldEncoding } from "./EntitySchemas.js"
import { ownValue } from "./OwnNames.js"
import { bindZOrderHalf } from "./ZOrderBinding.js"
import type { DimensionField } from "./ZOrderDimension.js"

/** A list config as declared: a composite sort key, or a Z-order one (`prefix` / `zorder`). */
export interface DeclaredListConfig {
  readonly index: string
  readonly name: string
  readonly pk: { readonly field: string; readonly composite: ReadonlyArray<string> }
  readonly sk: {
    readonly field: string
    readonly composite?: ReadonlyArray<string> | undefined
    readonly zorder?: unknown
    readonly prefix?: unknown
  }
  readonly cardinality?: number | undefined
}

/**
 * A list config normalised: `sk.composite` is always there (a Z-order list's derived one: its prefix
 * composites, then its dimensions), and a Z-order `sk` carries its half (unbound until
 * {@link bindListIndex}).
 */
export interface NormalizedListConfig {
  readonly index: string
  readonly name: string
  readonly pk: { readonly field: string; readonly composite: ReadonlyArray<string> }
  readonly sk: KeyPart | ZOrderSkPart
  readonly cardinality?: number | undefined
}

/** How messages name a list: `Aggregate "Order" list "orderSearch"`. */
export const listOwner = (aggregate: string, list: { readonly name: string }): string =>
  `Aggregate "${aggregate}" list "${list.name}"`

/** Run `f`, naming the list at the head of a coded error it throws (`[EDD-xxxx] <owner>: …`). */
const naming = <A>(owner: string, f: () => A): A => {
  try {
    return f()
  } catch (error) {
    const coded = error instanceof Error ? /^\[(EDD-\d{4})\] ([\s\S]*)$/.exec(error.message) : null
    if (coded === null || coded[2]!.startsWith(owner)) throw error
    throw new Error(`[${coded[1]}] ${owner}: ${coded[2]}`)
  }
}

/** Is a list config's sort key a Z-order key? */
export const isZOrderList = (
  list: NormalizedListConfig | undefined,
): list is NormalizedListConfig & { readonly sk: ZOrderSkPart } =>
  list !== undefined && isZOrderHalf(list.sk)

/**
 * Normalise a list config (§6.1 step 2): a composite `sk` as it is; a Z-order one through the
 * normaliser entities use (`[EDD-9086]` / `[EDD-9087]`, named for the list). A sharded list
 * (`cardinality`) with a Z-order `sk` is `[EDD-9086]` (step 5): a sharded list can't be planned.
 */
export const normalizeListConfig = (
  aggregate: string,
  list: DeclaredListConfig | undefined,
): NormalizedListConfig | undefined => {
  if (list === undefined) return undefined
  const sk = list.sk
  if (sk.zorder === undefined && sk.prefix === undefined) {
    return list as NormalizedListConfig
  }
  const owner = listOwner(aggregate, list)
  const half = naming(owner, () => normalizeZOrderSk(list.index, sk))
  if (list.cardinality !== undefined) {
    throw new Error(
      `[EDD-9086] ${owner}: a sharded list (cardinality ${list.cardinality}) can't have a Z-order ` +
        "sort key. A sharded list is read partition by partition with no order across them, so " +
        "nothing could bound its dimensions. Drop cardinality, or keep a composite sort key.",
    )
  }
  return { ...list, sk: half }
}

/**
 * Bind a Z-order list to the values its root row stores (§6.1 steps 3 and 6), as an index
 * definition the composers read: `undefined` for a composite list. Every prefix composite and
 * dimension must be a root model field no edge claims, or a timestamp the aggregate stamps on the
 * root (`[EDD-9088]` otherwise); a dimension binds as `Entity.make` binds it, a date to the
 * encoding the root row stores it in.
 */
export const bindListIndex = (
  aggregate: string,
  list: NormalizedListConfig | undefined,
  rootFields: Readonly<Record<string, Schema.Top>> | undefined,
  edgeNames: ReadonlySet<string>,
  stamps: ResolvedSystemFields,
): IndexDefinition | undefined => {
  if (list === undefined || !isZOrderHalf(list.sk)) return undefined
  const owner = listOwner(aggregate, list)
  // A timestamp the aggregate stamps is one by its resolved name, whatever its encoding: the
  // default (ISO text) resolves to no encoding at all.
  const stamped = (field: string) => field === stamps.createdAt || field === stamps.updatedAt
  const stampEncoding = (field: string) =>
    field === stamps.createdAt
      ? stamps.createdAtEncoding
      : field === stamps.updatedAt
        ? stamps.updatedAtEncoding
        : null
  for (const field of list.sk.composite) {
    const declared = rootFields === undefined ? undefined : ownValue(rootFields, field)
    const stored = (declared !== undefined && !edgeNames.has(field)) || stamped(field)
    if (!stored) {
      throw new Error(
        `[EDD-9088] ${owner}: "${field}" is ${
          edgeNames.has(field)
            ? "an edge, stored on the edge's rows"
            : "not a field of the root model"
        }, so the root row holds no value of it to compose the list's Z-order key from. Name a root ` +
          "model field no edge claims, or a timestamp the aggregate stamps.",
      )
    }
  }
  const fieldOf = (field: string): DimensionField => {
    const declared = rootFields === undefined ? undefined : ownValue(rootFields, field)
    if (declared !== undefined) {
      const optional = optionalField(declared)
      const inner = optional?.inner
      return {
        // An optional field's value is what a dimension classifies (`Schema.optional`'s union with
        // `undefined` would read a `NumberFromString` as its encoded string).
        schema: optional !== undefined && optional.union === undefined ? inner! : declared,
        encoding:
          resolveFieldEncoding(declared, undefined) ??
          (inner === undefined ? null : resolveFieldEncoding(inner, undefined)) ??
          undefined,
      }
    }
    // A stamp the model doesn't declare: a date in the encoding the aggregate stamps it in, ISO
    // text by default.
    return {
      schema: Schema.DateTimeUtc,
      encoding: stampEncoding(field) ?? { storage: "string", domain: "DateTime.Utc" },
    }
  }
  const half = list.sk
  // A prefix date whose stored form drops what its key text holds (`Schema.optional` of an
  // epoch-seconds date: key text is ISO text with milliseconds, the row whole seconds) composes a
  // prefix no read of the row composes again, so a write, a bound and `rekey` would disagree.
  for (const part of half.zorderHalf.prefix) {
    const declared = rootFields === undefined ? undefined : ownValue(rootFields, part.field)
    const optional = declared === undefined ? undefined : optionalField(declared)
    if (
      declared !== undefined &&
      getEncoding(declared) === undefined &&
      optional !== undefined &&
      optional.union === undefined &&
      getEncoding(optional.inner)?.storage === "epochSeconds"
    ) {
      throw new Error(
        `[EDD-9088] ${owner}: prefix composite "${part.field}" is a date the root row stores as ` +
          "whole epoch seconds while its key text holds milliseconds (Schema.optional hides the " +
          "encoding from key text), so the prefix a write composes isn't the one its row reads " +
          "back. Declare it Schema.optionalKey, or bound it as a dimension.",
      )
    }
  }
  const sk = naming(owner, () => bindZOrderHalf(aggregate, list.index, half, fieldOf, owner))
  return {
    index: list.index,
    type: "isolated",
    pk: { field: list.pk.field, composite: [...list.pk.composite] },
    sk,
  }
}
