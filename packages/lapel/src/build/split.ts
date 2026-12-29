import { resolve, sep } from "node:path"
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

/** Check what a split page loads later, and return the shared scripts it loads at startup. */
export function startupChunks({ inputs, outputs }: BuildMetafile, page: string, entry: string) {
  const invalid = (message: string, source?: string) =>
    new PlanError({
      message: `${page}: ${message}`,
      details: {
        code: "LAPEL_LAZY_MODULE",
        resource: page,
        field: "lazyModules",
        ...(source !== undefined && { source: pathToFileURL(resolve(source)).href }),
      },
    })
  for (const [source, { imports }] of Object.entries(inputs))
    for (const { path, kind, external } of imports)
      // A stylesheet can refer to a file in public/. Everything a script imports is bundled.
      if (external && kind !== "url-token" && !Object.hasOwn(outputs, path))
        throw invalid(`Cannot package ${path}. Import a local module instead.`, source)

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
  if (!lazy.length) throw invalid("Expected a dynamic import of a local module")
  // A dependency may do this on purpose. In a project it silently undoes the split.
  const eager = lazy.find(
    (source) => owned.has(source) && !resolve(source).includes(`${sep}node_modules${sep}`),
  )
  if (eager !== undefined)
    throw invalid(
      `${eager} is also imported statically, so it loads with the page. Keep only its dynamic import.`,
      eager,
    )
  startup.delete(entry)
  return [...startup].sort()
}
