import { posix, resolve, sep } from "node:path"
import { pathToFileURL } from "node:url"
import type { BuildMetafile } from "bun"
import { PlanError } from "../resource.ts"
import type { TargetName } from "../target.ts"

/** Safari keeps lazy modules in the page's script until an installed extension can be checked. */
export const splits = {
  chrome: true,
  firefox: true,
  safari: false,
} satisfies Record<TargetName, boolean>

type Inputs = BuildMetafile["inputs"]

export interface Script {
  /** Relative to the output directory. */
  readonly path: string
  readonly hash: string | null
  readonly text: string
}

const transpiler = new Bun.Transpiler({ loader: "js" })

function invalid(page: string, message: string, source?: string) {
  return new PlanError({
    message: `${page}: ${message}`,
    details: {
      code: "LAPEL_LAZY_MODULE",
      resource: page,
      field: "lazyModules",
      ...(source !== undefined && { source: pathToFileURL(resolve(source)).href }),
    },
  })
}

/**
 * Refuse a script that would load code from outside the package. Read the scripts themselves, since
 * the metafile also lists imports that Bun has removed.
 */
export function requirePackaged(scripts: readonly Script[], page: string, inputs: Inputs) {
  const files = new Set(scripts.map(({ path }) => path))
  for (const script of scripts)
    for (const { path } of transpiler.scanImports(script.text)) {
      if (files.has(posix.join(posix.dirname(script.path), path))) continue
      const [source] =
        Object.entries(inputs).find(([, { imports }]) =>
          imports.some((item) => item.external && item.path === path),
        ) ?? []
      throw invalid(page, `Cannot package ${path}. Import a local module instead.`, source)
    }
}
/** Check what a split page loads later, and return the shared scripts it loads at startup. */
export function startupChunks({ outputs }: BuildMetafile, page: string, entry: string) {
  const startup = new Set([entry])
  const owned = new Set<string>()
  for (const name of startup) {
    const output = outputs[name]
    if (!output) throw new Error(`${page} refers to a missing script: ${name}`)
    for (const { path, kind } of output.imports) if (kind === "import-statement") startup.add(path)
    for (const source of Object.keys(output.inputs)) owned.add(source)
  }
  const lazy = Object.entries(outputs).flatMap(([name, { entryPoint }]) =>
    entryPoint && !startup.has(name) && name.endsWith(".js") ? [entryPoint] : [],
  )
  if (!lazy.length) throw invalid(page, "Expected a dynamic import of a local module")
  // A dependency may do this on purpose. In a project it silently undoes the split.
  const eager = lazy.find(
    (source) => owned.has(source) && !resolve(source).includes(`${sep}node_modules${sep}`),
  )
  if (eager !== undefined)
    throw invalid(
      page,
      `${eager} is also imported statically, so it loads with the page. Keep only its dynamic import.`,
      eager,
    )
  startup.delete(entry)
  return [...startup]
}

/**
 * Bun's hashes cover source paths relative to the working directory, so a build elsewhere would name
 * the same scripts differently. Replace each one, wherever it appears, by a hash of the script.
 */
export function contentHashes(scripts: readonly Script[]) {
  const hashes = new RegExp(scripts.flatMap(({ hash }) => hash ?? []).join("|"), "g")
  const copies = new Map<string, number>()
  const stable = new Map(
    scripts.map(({ hash, text }) => {
      const content = text.replace(hashes, "")
      // Two modules can compile to the same script and still need an instance each.
      const copy = copies.get(content) ?? 0
      copies.set(content, copy + 1)
      return [hash, Bun.SHA256.hash(`${copy} ${content}`, "hex").slice(0, 8)]
    }),
  )
  return (text: string) => text.replace(hashes, (hash) => stable.get(hash) ?? hash)
}
