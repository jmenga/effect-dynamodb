/**
 * Wrote `aggregate-list-requests-1.50.1.json` once, at the published 1.50.1 source (the branch base
 * of #305, before any source change). Kept so the fixture's provenance is readable; never run
 * again. Run from `packages/effect-dynamodb`: `npx tsx test/fixtures/record-aggregate-list-requests.ts`.
 */

import { writeFileSync } from "node:fs"
import { Effect } from "effect"
import { run, SCENARIOS } from "../helpers/AggregateListRequestScenarios.js"

const cases: Record<string, unknown> = {}
for (const escape of ["off", "on"] as const) {
  for (const scenario of SCENARIOS) {
    cases[`escapeKeys ${escape}: ${scenario.name}`] = Effect.runSync(run(escape, scenario))
  }
}
writeFileSync(
  new URL("./aggregate-list-requests-1.50.1.json", import.meta.url),
  `${JSON.stringify({ version: "1.50.1", cases }, null, 2)}\n`,
)
