import { existsSync, readdirSync } from "node:fs"
import { join, resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { extractFromFile } from "../src/extract.js"
import { verifySyncForPage } from "../src/sync.js"
import { examples } from "./examples.js"

const DOCS_DIR = resolve(import.meta.dirname, "../../docs/src/content/docs")

/**
 * Discover all MDX files that have region-attributed code blocks.
 */
function findSyncablePages(): Array<{ mdxPath: string; slug: string }> {
  const pages: Array<{ mdxPath: string; slug: string }> = []

  function walk(dir: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(fullPath)
      } else if (entry.name.endsWith(".mdx")) {
        const page = extractFromFile(fullPath)
        const hasRegions = page.blocks.some(
          (b) => b.region !== undefined && b.example !== undefined,
        )
        if (hasRegions) {
          pages.push({ mdxPath: fullPath, slug: page.slug })
        }
      }
    }
  }

  if (existsSync(DOCS_DIR)) walk(DOCS_DIR)
  return pages
}

describe("Doc snippet sync", () => {
  const pages = findSyncablePages()

  if (pages.length === 0) {
    it("no syncable pages found yet (add region attributes to MDX code blocks)", () => {
      // Placeholder — will be replaced as pages get region attributes
    })
    return
  }

  for (const { mdxPath, slug } of pages) {
    it(`${slug} — snippets match example regions`, () => {
      const result = verifySyncForPage(mdxPath, (file) => {
        const matches = examples.filter((example) => example.file === file)
        if (matches.length !== 1)
          expect.fail(`Expected one example named ${file}, found ${matches.length}`)
        return matches[0]!.path
      })

      for (const check of result.checks) {
        if (!check.matches) {
          expect.fail(
            `Region "${check.region}" at line ${check.lineNumber} does not match ` +
              `example ${check.example}.\n\n` +
              `--- Doc snippet ---\n${check.docContent}\n\n` +
              `--- Example region ---\n${check.exampleContent}`,
          )
        }
      }
    })
  }
})
