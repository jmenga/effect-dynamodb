/**
 * The BoundQuery combinators a chain passes through on its way to a terminal:
 * each returns the query it was called on, refined. The one list for every
 * feature that walks a chain back to its accessor, so a new combinator is
 * recognised everywhere at once. `.where()` is not here: the operation
 * detector reads its condition.
 */
export const PASS_THROUGH_COMBINATORS: ReadonlySet<string> = new Set([
  "limit",
  "pageSize",
  "reverse",
  "select",
  "maxPages",
  "startFrom",
  "cursorScope",
  "cursorContext",
  "consistentRead",
  "ignoreOwnership",
  "filter",
  "filterBy",
  "onRequest",
  "within",
])
