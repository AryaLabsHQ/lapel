import { fileURLToPath } from "node:url"
import { Data, Effect } from "effect"
import type { Definition } from "../extension.ts"
import { type Plan, type PlanError, plan, type ScriptPlan } from "../plan.ts"
import { withAssets } from "./assets.ts"
import { writeOutput } from "./output.ts"

export class BuildError extends Data.TaggedError("BuildError")<{
  readonly outdir: string
  readonly message: string
  readonly cause: unknown
}> {}

function contentEntry(script: ScriptPlan) {
  const exports = script.actions.map(({ exportName }, i) => `${exportName} as action${i}`)
  const endpoints = script.actions.map(
    ({ bindings }, i) => `action${i}.endpoint(${JSON.stringify(bindings)})`,
  )
  return `
    import { installContent } from "../browser/content.ts"
    import { ${exports.join(",")} } from ${JSON.stringify(fileURLToPath(script.entry))}
    installContent(${JSON.stringify(script.id)}, [${endpoints.join(",")}])
  `
}

async function bundle(file: string, source: string, scriptId?: string) {
  const entry = `${import.meta.dir}/generated.ts`
  const result = await Bun.build({
    entrypoints: [entry],
    files: { [entry]: source },
    target: "browser",
    minify: true,
    metafile: true,
    ...(scriptId === undefined
      ? { format: "esm" as const }
      : {
          format: "iife" as const,
          // Chrome injects a classic script. Guard even the imported modules' initializers.
          define: { "import.meta": JSON.stringify({ url: `lapel:${file}` }) },
          banner: `{const key = Symbol.for(${JSON.stringify(`lapel:loaded:${scriptId}`)}); if (!globalThis[key]) {`,
          footer: "globalThis[key] = true; }}",
        }),
  })
  const [artifact] = result.outputs
  if (
    artifact?.kind !== "entry-point" ||
    result.outputs.length !== 1 ||
    !result.metafile ||
    Object.values(result.metafile.outputs).some((output) => output.imports.length > 0)
  ) {
    throw new Error(`${file} must bundle into a single self-contained script`)
  }
  return artifact.text()
}

async function compile(graph: Plan) {
  const files = new Map<string, string>()
  files.set("manifest.json", `${JSON.stringify(graph.manifest, null, 2)}\n`)
  const workerFile = graph.manifest.background?.service_worker
  if (workerFile) {
    const worker = `
      import { installWorker } from "../browser/worker.ts"
      installWorker(${JSON.stringify(graph.commands)})
    `
    files.set(workerFile, await bundle(workerFile, worker))
  }
  for (const script of graph.scripts) {
    files.set(script.file, await bundle(script.file, contentEntry(script), script.id))
  }
  return files
}

export const build = Effect.fn("Lapel.build")(function* (
  extension: Definition,
  { outdir, publicDir }: { readonly outdir: string; readonly publicDir?: string },
): Effect.fn.Return<Plan, PlanError | BuildError> {
  const graph = yield* plan(extension)
  const onError = (cause: unknown) => new BuildError({ outdir, cause, message: String(cause) })
  const files = yield* Effect.tryPromise({ try: () => compile(graph), catch: onError })
  yield* Effect.try({
    try: () => writeOutput(outdir, withAssets(files, graph, publicDir, outdir)),
    catch: onError,
  })
  return graph
})

export { type Plan, PlanError, plan } from "../plan.ts"
