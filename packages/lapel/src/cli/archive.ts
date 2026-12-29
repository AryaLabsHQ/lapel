import { lstatSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { Effect } from "effect"
import { CliError } from "effect/cli"
import { zipSync } from "fflate"
import { build } from "../build/index.ts"
import { readOutput } from "../build/output.ts"
import type { Plan } from "../plan.ts"
import type { TargetName } from "../target.ts"
import { load } from "./load.ts"

export const compile = Effect.fn("Lapel.compileCommand")(function* (
  name: "build" | "zip",
  entry: string,
  target: TargetName,
  outdir: string,
) {
  const extension = yield* load(entry)
  const graph = yield* build(extension, {
    target,
    package: name === "zip",
    outdir,
    publicDir: join(dirname(resolve(entry)), "public"),
  })
  const path =
    name === "zip"
      ? yield* Effect.try({
          try: () => archive(outdir, graph.manifest),
          catch: (cause) => new CliError.UserError({ cause }),
        })
      : undefined
  return { graph, path }
})

export function archive(outdir: string, manifest: Plan["manifest"]) {
  const files = readOutput(outdir)
  const actual = files.get("manifest.json")
  if (
    !actual ||
    JSON.stringify(JSON.parse(new TextDecoder().decode(actual))) !== JSON.stringify(manifest)
  ) {
    throw new Error(
      "The manifest changed after the build. Check the selected target and output directory.",
    )
  }
  const names = [...files.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const entries = Object.fromEntries(names)
  // ZIP stores dates in local time. Pin the same calendar fields in every timezone.
  const bytes = zipSync(entries, { mtime: new Date(2000, 0, 1) })
  const hash = new Bun.CryptoHasher("sha256").update(bytes).digest("hex").slice(0, 12)
  // The manifest version is validated as dot-separated integers, so it is safe in a file name.
  const path = `${outdir}-${manifest.version}-${hash}.zip`
  const current = lstatSync(path, { throwIfNoEntry: false })
  if (!current) {
    writeFileSync(path, bytes, { flag: "wx" })
  } else if (!current.isFile() || !readFileSync(path).equals(bytes)) {
    throw new Error(`Refusing to overwrite ${path}`)
  }
  return path
}
