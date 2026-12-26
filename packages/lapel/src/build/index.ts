import { fileURLToPath } from "node:url"
import { Data, Effect, Schema } from "effect"
import { Revision } from "../cli/trace-protocol.ts"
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
  const endpoints = script.actions.map(({ exportName, id, bindings }) => {
    const key = JSON.stringify(id)
    const action =
      exportName === "default" ? `content.default.actions[${key}]` : `content.${exportName}`
    return `endpoints.set(${key}, ${action}.endpoint(${JSON.stringify(bindings)}, endpoints))`
  })
  const receivers = script.actions
    .filter((a) => a.remote)
    .map(({ id }) => `endpoints.get(${JSON.stringify(id)})`)
  return `
    import { installContent } from "../browser/content.ts"
    import * as content from ${JSON.stringify(fileURLToPath(script.entry))}
    const endpoints = new Map()
    ${endpoints.join("\n")}
    installContent(${JSON.stringify(script.id)}, [${receivers.join(",")}])
  `
}

async function bundle(
  files: Map<string, string>,
  file: string,
  source: string,
  revision?: string,
  scriptId?: string,
  commands: readonly string[] = [],
) {
  const entry = `${import.meta.dir}/generated.ts`
  if (revision !== undefined) {
    if (!Schema.is(Revision)(revision)) throw new Error("Expected a SHA-256 development revision")
    const host = scriptId ? "content" : file === "popup.js" ? "popup" : "worker"
    source = `
      import {installTrace} from "../browser/trace.ts"
      ${host === "popup" ? 'import { MessageLog } from "effect/ui"' : ""}
      globalThis.__LAPEL_DEV_REVISION__=${JSON.stringify(revision)}
      globalThis.__LAPEL_TRACE__=installTrace(${JSON.stringify({ host, revision })},${JSON.stringify(commands)}${host === "popup" ? ",MessageLog.MessageLog" : ""})
      ${source}
    `
  }
  const result = await Bun.build({
    entrypoints: [entry],
    files: { [entry]: source },
    target: "browser",
    // Effect UI selects its development and hot-reload hooks by import condition.
    ...(revision === undefined ? { conditions: ["production"] } : {}),
    minify: true,
    define: {
      "process.env.NODE_ENV": JSON.stringify(revision === undefined ? "production" : "development"),
      ...(revision === undefined ? { "globalThis.__LAPEL_TRACE__": "undefined" } : {}),
      ...(scriptId ? { "import.meta": JSON.stringify({ url: `lapel:///${file}` }) } : {}),
    },
    metafile: true,
    ...(scriptId === undefined
      ? { format: "esm" as const }
      : {
          format: "iife" as const,
          // Chrome injects a classic script. Guard even the imported modules' initializers.
          banner: `{const key = Symbol.for(${JSON.stringify(`lapel:loaded:${scriptId}`)}); if (!globalThis[key]) {`,
          footer: "globalThis[key] = true; }}",
        }),
  })
  const [artifact, css] = result.outputs
  if (
    artifact?.kind !== "entry-point" ||
    result.outputs.length > 2 ||
    (css && (file !== "popup.js" || !css.path.endsWith(".css"))) ||
    !result.metafile ||
    Object.values(result.metafile.outputs).some((output) => output.imports.length > 0)
  ) {
    throw new Error(`${file} must bundle into a single self-contained script`)
  }
  files.set(file, await artifact.text())
  if (css) files.set("popup.css", await css.text())
}

async function compile(graph: Plan, revision?: string) {
  const files = new Map<string, string>()
  files.set("manifest.json", `${JSON.stringify(graph.manifest, null, 2)}\n`)
  const workerFile = graph.manifest.background?.service_worker
  if (workerFile) {
    const worker = `
      import { installWorker } from "../browser/worker.ts"
      installWorker(${JSON.stringify(graph.commands)}, ${JSON.stringify(graph.menus)})
    `
    await bundle(files, workerFile, worker, revision)
  }
  for (const script of graph.scripts) {
    await bundle(files, script.file, contentEntry(script), revision, script.id)
  }
  if (graph.popup) {
    const { entry, exportName, title, bindings, styles } = graph.popup
    const native = exportName === "default"
    const captureTab = graph.bindings.some((edge) => edge.operation === "document-rpc")
    const css = styles?.map((style) => `import ${JSON.stringify(fileURLToPath(style))}`).join("\n")
    const setup = native ? "setupPanel(panel)" : "panel.setup"
    await bundle(
      files,
      "popup.js",
      `
      ${css ?? ""}
      ${native ? 'import { setupPanel } from "../browser/panel.ts"' : ""}
      import { installPopup } from "../browser/popup.ts"
      import { ${exportName} as panel } from ${JSON.stringify(fileURLToPath(entry))}
      installPopup(${setup}, ${JSON.stringify(bindings)}${native ? `, ${captureTab}` : ""})
    `,
      revision,
      undefined,
      graph.bindings.filter((edge) => edge.operation === "command").map((edge) => edge.to),
    )
    files.set(
      "popup.html",
      `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${Bun.escapeHTML(title)}</title>
${files.has("popup.css") ? '<link rel="stylesheet" href="popup.css">' : ""}
<script type="module" src="popup.js"></script>
</head>
<body><div id="root"></div></body>
</html>
`,
    )
  }
  return files
}

export const build = Effect.fn("Lapel.build")(function* (
  extension: Definition,
  {
    outdir,
    publicDir,
    devRevision,
  }: { readonly outdir: string; readonly publicDir?: string; readonly devRevision?: string },
): Effect.fn.Return<Plan, PlanError | BuildError> {
  const graph = yield* plan(extension)
  const onError = (cause: unknown) => new BuildError({ outdir, cause, message: String(cause) })
  const files = yield* Effect.tryPromise({ try: () => compile(graph, devRevision), catch: onError })
  yield* Effect.try({
    try: () => writeOutput(outdir, withAssets(files, graph, publicDir, outdir)),
    catch: onError,
  })
  return graph
})

export { type Plan, PlanError, plan } from "../plan.ts"
