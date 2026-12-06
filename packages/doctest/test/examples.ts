import { readdirSync } from "node:fs"
import { join, resolve } from "node:path"

export const examplePackages = ["effect-dynamodb", "effect-dynamodb-workflow"].map((name) => ({
  name,
  cwd: resolve(import.meta.dirname, "../..", name),
}))

export const examples = examplePackages.flatMap(({ name, cwd }) =>
  readdirSync(join(cwd, "examples"))
    .filter((file) => file.endsWith(".ts") && !file.startsWith("_"))
    .sort()
    .map((file) => ({ name, cwd, file, path: join(cwd, "examples", file) })),
)
