import { existsSync, readFileSync, realpathSync } from "node:fs"
import { dirname, join, relative, resolve, sep } from "node:path"
import { Effect } from "effect"
import { build } from "../build/index.ts"
import { BrowserBundles, type BundleInputs } from "../build/inputs.ts"
import type { TargetName } from "../target.ts"
import { load } from "./load.ts"

const listed = 8

export interface SizedFile {
  readonly file: string
  readonly bytes: number
  readonly gzip: number
  /** The largest packages and project files, by their bytes in this file. */
  readonly inputs: readonly { readonly name: string; readonly bytes: number }[]
}

/** The nearest directory with a named package.json. */
function owner(path: string): { readonly root: string; readonly name: string } | undefined {
  for (let root = dirname(path); root !== dirname(root); root = dirname(root)) {
    const manifest = join(root, "package.json")
    if (!existsSync(manifest)) continue
    const { name } = JSON.parse(readFileSync(manifest, "utf8"))
    if (typeof name === "string") return { root, name }
  }
}

function group({ inputs }: BundleInputs, project: string) {
  const own = owner(join(project, "extension.ts"))?.root
  const totals = new Map<string, number>()
  for (const [path, bytes] of Object.entries(inputs)) {
    if (!bytes) continue
    const found = owner(path)
    // Name project files by path and everything else by package, so no home directory leaks.
    const name =
      found && found.root !== own ? found.name : relative(project, path).split(sep).join("/")
    totals.set(name, (totals.get(name) ?? 0) + bytes)
  }
  return [...totals]
    .map(([name, bytes]) => ({ name, bytes }))
    .sort((a, b) => b.bytes - a.bytes || (a.name < b.name ? -1 : 1))
    .slice(0, listed)
}

/** Build into `outdir`, which the caller owns and removes, and measure every script and style. */
export const measure = Effect.fn("Lapel.size")(function* (
  entry: string,
  target: TargetName,
  outdir: string,
) {
  const extension = yield* load(entry)
  const bundles: BundleInputs[] = []
  const graph = yield* build(extension, {
    target,
    outdir,
    publicDir: join(dirname(resolve(entry)), "public"),
  }).pipe(Effect.provideService(BrowserBundles, bundles))
  const project = realpathSync(dirname(resolve(entry)))
  const files = bundles
    .map((bundle): SizedFile => {
      const contents = readFileSync(join(outdir, bundle.file))
      return {
        file: bundle.file,
        bytes: contents.length,
        gzip: Bun.gzipSync(contents).length,
        inputs: group(bundle, project),
      }
    })
    .sort((a, b) => (a.file < b.file ? -1 : 1))
  return { graph, files }
})

const kilobytes = (bytes: number) => `${(bytes / 1000).toFixed(1)} kB`

export function describeSizes(files: readonly SizedFile[]) {
  const rows = files.flatMap(({ file, bytes, gzip, inputs }) => [
    [file, kilobytes(bytes), `${kilobytes(gzip)} gzip`],
    ...inputs.map((input) => [`  ${input.name}`, kilobytes(input.bytes), ""]),
  ])
  const width = (column: number) => Math.max(0, ...rows.map((row) => row[column]?.length ?? 0))
  const [name, size] = [width(0), width(1)]
  return rows
    .map(([a = "", b = "", c = ""]) => `${a.padEnd(name)}  ${b.padStart(size)}  ${c}`.trimEnd())
    .join("\n")
}
