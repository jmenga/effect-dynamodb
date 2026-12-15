/**
 * An entity's Z-order `.within()` queries keep their requests, cursors and `explain` when the
 * Z-order planner core is shared with `Aggregate.list` (#305 design §5.4): values recorded from the
 * 1.50.1 source before the core moved (`fixtures/record-entity-zorder-pin.ts`), a cursor it handed
 * out resumed here.
 */

import { readFileSync } from "node:fs"
import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { capture, jsonShaped } from "./helpers/EntityZOrderPin.js"

const fixture = JSON.parse(
  readFileSync(new URL("./fixtures/entity-zorder-within-1.50.1.json", import.meta.url), "utf8"),
) as { readonly cases: Record<"off" | "on", { readonly cursors: ReadonlyArray<string | null> }> }

describe("entity Z-order .within() keeps 1.50.1's requests, cursors and explain", () => {
  for (const escapeKeys of [false, true]) {
    it.effect(`escapeKeys ${escapeKeys ? "on" : "off"}`, () =>
      Effect.gen(function* () {
        const expected = fixture.cases[escapeKeys ? "on" : "off"]
        expect(jsonShaped(yield* capture(escapeKeys))).toStrictEqual(expected)
        const resumed = jsonShaped(yield* capture(escapeKeys, expected.cursors[0]!))
        expect(resumed).toStrictEqual(expected)
      }),
    )
  }
})
