import { lstatSync, readdirSync, readFileSync } from "node:fs"
import { join, resolve, sep } from "node:path"
import type { BunPlugin } from "bun"
import type { Plan } from "../plan.ts"
import { resolveThroughParent } from "./paths.ts"

const pathKey = (path: string) => path.normalize("NFC").toLowerCase()

function contains(root: string, path: string) {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep)
}

function decode(path: string) {
  try {
    return decodeURI(path)
  } catch {
    throw new Error(`Invalid escape in stylesheet url(${path})`)
  }
}

/** Leave a root-relative url() in a page's stylesheet alone when public/ ships that file. */
export const publicAssets = (publicDir: string | undefined): BunPlugin => ({
  name: "lapel-public-assets",
  setup(build) {
    if (publicDir === undefined) return
    const root = resolve(publicDir)
    build.onResolve({ filter: /^\/(?!\/)/ }, ({ path, kind }) => {
      if (kind !== "url-token") return
      const [name = ""] = decode(path).split(/[?#]/, 1)
      const file = join(root, name)
      // Hidden files stay out of the package, so a reference to one is a broken link.
      if (name.includes("/.") || !contains(root, file)) return
      if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) return
      return { path, external: true }
    })
  },
})

export function withAssets(
  generated: ReadonlyMap<string, string>,
  graph: Plan,
  publicDir: string | undefined,
  outdir: string,
) {
  const files = new Map<string, string | Uint8Array>(generated)
  // Each prefix must denote the same directory on case-sensitive and case-insensitive hosts.
  const names = new Map<string, string>()
  function reserve(name: string, directory: boolean) {
    const key = pathKey(name)
    const previous = names.get(key)
    if (previous !== undefined && (!directory || previous !== `${name}/`)) {
      throw new Error(`Conflicting output file or directory: ${name} and ${previous}`)
    }
    names.set(key, directory ? `${name}/` : name)
  }
  for (const name of generated.keys()) {
    const parts = name.split("/")
    for (let i = 1; i < parts.length; i++) reserve(parts.slice(0, i).join("/"), true)
    reserve(name, false)
  }
  function visit(dir: string, prefix: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue
      const name = prefix + entry.name
      const path = join(dir, entry.name)
      if (name.includes("\\")) throw new Error(`Invalid public asset path: ${name}`)
      reserve(name, entry.isDirectory())
      if (entry.isDirectory()) {
        visit(path, `${name}/`)
      } else {
        if (!entry.isFile()) throw new Error(`Expected a regular public asset: ${name}`)
        files.set(name, readFileSync(path))
      }
    }
  }
  if (publicDir !== undefined) {
    const root = resolve(publicDir)
    // Reject before the first build creates directories that a later build would copy.
    if (
      contains(root, resolve(outdir)) ||
      contains(pathKey(resolveThroughParent(root)), pathKey(resolveThroughParent(outdir)))
    ) {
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
