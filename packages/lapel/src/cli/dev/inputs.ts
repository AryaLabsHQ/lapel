import { realpathSync } from "node:fs"
import { basename, dirname, relative, resolve, sep } from "node:path"
import { Schema } from "effect"
import { digest, type snapshot } from "../revision.ts"

type Source = ReturnType<typeof snapshot>

export const Inventory = Schema.Struct({
  tests: Schema.Array(Schema.String),
  fingerprint: Schema.String,
})
export type Inventory = typeof Inventory.Type

// Keep paths in the fingerprint even for tests. Adding or deleting a module
// can change the resolution of an otherwise unchanged extension import.
export function fingerprint(files: Source["files"], tests: readonly string[]) {
  const ignored = new Set(tests)
  return digest(
    JSON.stringify(
      Object.entries(files).map(([path, hash]) => (ignored.has(path) ? [path] : [path, hash])),
    ),
  )
}

// The catalog runs in a separate process. Its dependencies may also belong
// to the planner or any browser bundle, including browser-only export paths.
export function inventory(entry: string, source: Source, browser: ReadonlySet<string>): Inventory {
  const root = realpathSync(dirname(entry))
  const installed = new Set(
    [...browser, ...Object.keys(require.cache)].map((path) =>
      relative(root, resolve(path)).split(sep).join("/"),
    ),
  )
  const dependencies = new Map<string, string[]>()
  for (const [file, parents] of Object.entries(source.importers)) {
    for (const parent of parents) {
      const children = dependencies.get(parent) ?? []
      children.push(file)
      dependencies.set(parent, children)
    }
  }
  installed.add(basename(entry))
  const catalog = new Set(["lapel.tests.ts"])
  for (const inputs of [installed, catalog]) {
    for (const parent of inputs) {
      for (const child of dependencies.get(parent) ?? []) inputs.add(child)
    }
  }
  const tests = [...catalog].filter(
    (path) => /\.[cm]?[tj]sx?$/.test(path) && !path.startsWith("public/") && !installed.has(path),
  )
  return { tests, fingerprint: fingerprint(source.files, tests) }
}
