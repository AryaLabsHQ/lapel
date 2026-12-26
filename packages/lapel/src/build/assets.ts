import { lstatSync, readdirSync, readFileSync } from "node:fs"
import { join, resolve, sep } from "node:path"
import type { Plan } from "../plan.ts"

export function withAssets(
  generated: ReadonlyMap<string, string>,
  graph: Plan,
  publicDir: string | undefined,
  outdir: string,
) {
  const files = new Map<string, string | Uint8Array>(generated)
  const names = new Set([...generated.keys()].map((name) => name.toLowerCase()))
  function visit(dir: string, prefix: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue
      const name = prefix + entry.name
      const path = join(dir, entry.name)
      if (name.includes("\\")) throw new Error(`Invalid public asset path: ${name}`)
      if (entry.isDirectory()) {
        visit(path, `${name}/`)
      } else {
        if (!entry.isFile()) throw new Error(`Expected a regular public asset: ${name}`)
        if (names.has(name.toLowerCase())) throw new Error(`Conflicting output file: ${name}`)
        names.add(name.toLowerCase())
        files.set(name, readFileSync(path))
      }
    }
  }
  if (publicDir !== undefined) {
    const root = resolve(publicDir)
    if (resolve(outdir) === root || resolve(outdir).startsWith(root + sep)) {
      throw new Error("The output directory must be outside the public directory")
    }
    const current = lstatSync(root, { throwIfNoEntry: false })
    if (current) {
      if (!current.isDirectory()) throw new Error(`Expected a public directory at ${root}`)
      visit(root, "")
    }
  }
  for (const icon of Object.values(graph.manifest.icons ?? {})) {
    if (!files.has(icon) || generated.has(icon)) throw new Error(`Missing public icon: ${icon}`)
  }
  return files
}
