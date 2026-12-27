import { fileURLToPath } from "node:url"
import { Data, Effect, Schema } from "effect"
import { supports } from "../capability.ts"
import { Revision } from "../cli/trace-protocol.ts"
import type { Definition } from "../extension.ts"
import { type Plan, PlanError, plan, type ScriptPlan } from "../plan.ts"
import { directKey } from "../safari/direct.ts"
import type { TargetName } from "../target.ts"
import { withAssets } from "./assets.ts"
import { BrowserInputs } from "./inputs.ts"
import { writeOutput } from "./output.ts"

export class BuildError extends Data.TaggedError("BuildError")<{
  readonly outdir: string
  readonly message: string
  readonly cause: unknown
}> {}

function contentEntry(script: ScriptPlan, direct: readonly string[]) {
  if (script.automatic) {
    const setup = `content.setup${script.entries ? `(${JSON.stringify(script.entries)})` : ""}`
    return `
      ${
        script.shadow
          ? `
        import { Effect } from "effect"
        import { ShadowRenderer } from "../chrome/host.ts"
        import * as renderer from "../chrome/shadow-renderer.ts"
      `
          : ""
      }
      import { startContent } from "../browser/startup.ts"
      import content from ${JSON.stringify(fileURLToPath(script.entry))}
      startContent(${script.shadow ? `Effect.provideService(${setup}, ShadowRenderer, renderer)` : setup})
    `
  }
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
    ${direct.length ? 'import { installDirect } from "../safari/direct.ts"' : ""}
    import * as content from ${JSON.stringify(fileURLToPath(script.entry))}
    const endpoints = new Map()
    ${endpoints.join("\n")}
    installContent(${JSON.stringify(script.id)}, [${receivers.join(",")}])
    ${direct.length ? `installDirect(${JSON.stringify(script.id)}, endpoints, ${JSON.stringify(direct)})` : ""}
  `
}

async function bundle(
  files: Map<string, string>,
  inputs: Set<string> | undefined,
  target: TargetName,
  file: string,
  source: string,
  revision?: string,
  nonce?: string,
  scriptId?: string,
  commands: readonly string[] = [],
  relayContent = true,
) {
  const entry = `${import.meta.dir}/generated.ts`
  const platform = fileURLToPath(new URL("../browser/platform.ts", import.meta.url))
  const host = scriptId !== undefined ? "content" : file === "popup.js" ? "popup" : "worker"
  const classic =
    host === "content" || (host === "worker" && supports({ name: target }, "eventPage"))
  if (revision !== undefined) {
    if (!Schema.is(Revision)(revision)) throw new Error("Expected a SHA-256 development revision")
    const safari = target === "safari" && !!nonce
    const output = safari
      ? host === "content"
        ? "safariContentTrace"
        : `safariTrace(${JSON.stringify(nonce)},${relayContent})`
      : `consoleTrace(${JSON.stringify(nonce)})`
    source = `
      import {installTrace, consoleTrace} from "../browser/trace.ts"
      ${safari ? 'import {safariTrace, safariContentTrace} from "../browser/safari-trace.ts"' : ""}
      ${host === "popup" ? 'import { MessageLog } from "effect/ui"' : ""}
      globalThis.__LAPEL_DEV_REVISION__=${JSON.stringify(revision)}
      globalThis.__LAPEL_TRACE__=installTrace(${JSON.stringify({ host, revision })},${JSON.stringify(commands)},${host === "popup" ? "MessageLog.MessageLog" : "undefined"},${output})
      ${source}
    `
  }
  const result = await Bun.build({
    entrypoints: [entry],
    // Resolve the platform once for every import in this bundle, including the user's modules.
    files: {
      [entry]: source,
      [platform]: `export * from "../${target}/runtime.ts"`,
    },
    target: "browser",
    // Effect UI selects its development and hot-reload hooks by import condition.
    ...(revision === undefined ? { conditions: ["production"] } : {}),
    minify: true,
    define: {
      "process.env.NODE_ENV": JSON.stringify(revision === undefined ? "production" : "development"),
      ...(revision === undefined ? { "globalThis.__LAPEL_TRACE__": "undefined" } : {}),
      ...(classic ? { "import.meta": JSON.stringify({ url: `lapel:///${file}` }) } : {}),
    },
    metafile: true,
    // Even module service workers cannot use top-level await. Bundling
    // startup as an IIFE makes Bun reject it anywhere in the import graph.
    format: host === "popup" ? "esm" : "iife",
    ...(scriptId !== undefined && {
      // Reinjection must guard even the imported modules' initializers.
      banner: `{const key = Symbol.for(${JSON.stringify(`lapel:loaded:${scriptId}`)}); if (!globalThis[key]) {`,
      footer: "globalThis[key] = true; }}",
    }),
  })
  const [artifact, css] = result.outputs
  if (
    artifact?.kind !== "entry-point" ||
    result.outputs.length > 2 ||
    (css && (host !== "popup" || !css.path.endsWith(".css"))) ||
    !result.metafile ||
    Object.values(result.metafile.outputs).some((output) => output.imports.length > 0)
  ) {
    throw new Error(`${file} must bundle into a single self-contained script`)
  }
  if (inputs) for (const path of Object.keys(result.metafile.inputs)) inputs.add(path)
  files.set(file, await artifact.text())
  if (css) files.set("popup.css", await css.text())
}

async function compile(
  graph: Plan,
  inputs: Set<string> | undefined,
  revision?: string,
  nonce?: string,
) {
  const files = new Map<string, string>()
  files.set("manifest.json", `${JSON.stringify(graph.manifest, null, 2)}\n`)
  const target = graph.target.name
  const background = graph.manifest.background
  const workerFile = background?.service_worker ?? background?.scripts?.[0]
  if (workerFile) {
    const routes =
      graph.commands.length || graph.menus.length
        ? `
      import { installWorker } from "../browser/worker.ts"
      ${target === "safari" ? 'import { directInvocation } from "../safari/direct.ts"' : ""}
      installWorker(${JSON.stringify(graph.commands)}, ${JSON.stringify(graph.menus)}${target === "safari" ? ", directInvocation" : ""})
    `
        : ""
    const worker = graph.worker
      ? `
      import { start } from "../browser/startup.ts"
      import worker from ${JSON.stringify(fileURLToPath(graph.worker.entry))}
      start(worker.setup${graph.worker.entries ? `(${JSON.stringify(graph.worker.entries)})` : ""})
    `
      : ""
    await bundle(files, inputs, target, workerFile, routes + worker, revision, nonce)
  }
  const invocations = new Map<string, string>()
  for (const route of [...graph.commands, ...graph.menus]) {
    if (route.invocation) invocations.set(route.action, route.invocation)
  }
  for (const script of graph.scripts) {
    const direct: string[] = []
    for (const { id } of script.actions) {
      const invocation = invocations.get(id)
      if (!invocation) continue
      direct.push(id)
      // The final expression returns a synchronous receipt from the isolated world.
      const key = JSON.stringify(directKey(script.id))
      files.set(invocation, `globalThis[Symbol.for(${key})](${JSON.stringify(id)})\n`)
    }
    await bundle(
      files,
      inputs,
      target,
      script.file,
      contentEntry(script, direct),
      revision,
      nonce,
      script.id,
    )
  }
  if (graph.popup) {
    const { entry, exportName, title, bindings, styles } = graph.popup
    const native = exportName === "default" && !graph.popup.mount
    const captureTab = graph.bindings.some((edge) => edge.operation === "document-rpc")
    const css = styles?.map((style) => `import ${JSON.stringify(fileURLToPath(style))}`).join("\n")
    const setup = native ? "setupPanel(panel)" : "panel.setup"
    await bundle(
      files,
      inputs,
      target,
      "popup.js",
      `
      ${css ?? ""}
      ${native ? 'import { setupPanel } from "../browser/panel.ts"' : ""}
      import { installPopup } from "../browser/popup.ts"
      import { ${exportName} as panel } from ${JSON.stringify(fileURLToPath(entry))}
      installPopup(${setup}, ${JSON.stringify(bindings)}${native ? `, ${captureTab}` : ""})
    `,
      revision,
      nonce,
      undefined,
      graph.bindings.filter((edge) => edge.operation === "command").map((edge) => edge.to),
      !workerFile,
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
    devTraceNonce,
    target,
    package: packaging,
  }: {
    readonly outdir: string
    readonly publicDir?: string
    readonly devRevision?: string
    readonly devTraceNonce?: string
    readonly target?: TargetName
    /** Enforce submission metadata before replacing an existing build for packaging. */
    readonly package?: boolean
  },
): Effect.fn.Return<Plan, PlanError | BuildError> {
  const graph = yield* plan(extension, target)
  if (
    packaging &&
    graph.target.name === "firefox" &&
    !graph.manifest.browser_specific_settings?.gecko?.data_collection_permissions
  ) {
    return yield* new PlanError({
      message: "Declare dataCollection in Firefox.Target before packaging the extension",
      details: {
        code: "LAPEL_FIREFOX_DATA_COLLECTION",
        field: "dataCollection",
        target: "firefox",
      },
    })
  }
  const onError = (cause: unknown) => new BuildError({ outdir, cause, message: String(cause) })
  const inputs = yield* BrowserInputs
  const files = yield* Effect.tryPromise({
    try: () => compile(graph, inputs, devRevision, devTraceNonce),
    catch: onError,
  })
  yield* Effect.try({
    try: () => writeOutput(outdir, withAssets(files, graph, publicDir, outdir)),
    catch: onError,
  })
  return graph
})

export { type Plan, PlanError, plan } from "../plan.ts"
