/**
 * Wrote `entity-zorder-within-1.50.1.json` once, at the 1.50.1 Z-order planner (untouched on the
 * #305 branch until this fixture was recorded). Kept so the fixture's provenance is readable; never
 * run again. Run from `packages/effect-dynamodb`: `npx tsx test/fixtures/record-entity-zorder-pin.ts`.
 */

import { writeFileSync } from "node:fs"
import { Effect } from "effect"
import { capture, jsonShaped } from "../helpers/EntityZOrderPin.js"

const cases = {
  off: jsonShaped(Effect.runSync(capture(false))),
  on: jsonShaped(Effect.runSync(capture(true))),
}
writeFileSync(
  new URL("./entity-zorder-within-1.50.1.json", import.meta.url),
  `${JSON.stringify({ version: "1.50.1", cases }, null, 2)}\n`,
)
