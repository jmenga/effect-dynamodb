/** Repository-owned modules and their literal imports, shared by the #309 guards. */
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"

export const packages = fileURLToPath(new URL("../../../", import.meta.url))
export const roots = readdirSync(packages)
  .map((name) => join(packages, name))
  .filter((root) => existsSync(join(root, "src")))

export const sources = (directory: string): string[] =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name)
    if (entry.name === "node_modules") return []
    if (entry.isDirectory()) return sources(path)
    return /\.[mc]?[jt]sx?$/.test(path) ? [path] : []
  })

export const parse = (file: string, text = readFileSync(file, "utf8")) =>
  ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)

export const imports = (file: ts.SourceFile) => {
  const result: Array<{ node: ts.Node; specifier: string }> = []
  function visit(node: ts.Node) {
    let spec: ts.Node | undefined
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) spec = node.moduleSpecifier
    else if (ts.isExternalModuleReference(node)) spec = node.expression
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      spec = node.argument.literal
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    ) {
      spec = node.arguments[0]
    }
    if (spec && ts.isStringLiteralLike(spec)) result.push({ node, specifier: spec.text })
    ts.forEachChild(node, visit)
  }
  visit(file)
  return result
}

/** NodeNext relative specifiers use the emitted extension in the source. */
export const resolved = (file: string, specifier: string) => {
  const path = resolve(dirname(file), specifier)
  const source = path.replace(/\.([mc]?)jsx?$/, ".$1ts")
  return [source, `${source}x`, path, `${path}.ts`, `${path}.tsx`, join(path, "index.ts")].find(
    (candidate) => /\.[mc]?[jt]sx?$/.test(candidate) && existsSync(candidate),
  )
}
