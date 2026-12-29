import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { Data, Effect, Schema } from "effect"
import type { Host } from "../binding.ts"
import { handoffKey } from "../browser/activation.ts"
import { supports } from "../capability.ts"
import { Revision } from "../cli/trace-protocol.ts"
import { sessionDefines } from "../chrome/page-sessions.ts"
import type { Definition } from "../extension.ts"
import {
  type ActivationPlan,
  type NewTabPlan,
  type Plan,
  PlanError,
  type PopupPlan,
  plan,
  type ScriptPlan,
} from "../plan.ts"
import { directKey } from "../safari/direct.ts"
import type { TargetName } from "../target.ts"
import { publicAssets, withAssets } from "./assets.ts"
import { BrowserBundles, BrowserInputs, type BundleInputs } from "./inputs.ts"
import { writeOutput } from "./output.ts"
import { contentHashes, requirePackaged, type Script, splits, startupChunks } from "./split.ts"

export class BuildError extends Data.TaggedError("BuildError")<{
  readonly outdir: string
  readonly message: string
  readonly cause: unknown
}> {}

// Free names in generated bundles. Bun keeps them unbound and out of its own locals.
const fullScript = "__LAPEL_FULL_SCRIPT__"
const handoff = "__LAPEL_HANDOFF__"

function activationEntry(id: string, { entry, load }: ActivationPlan) {
  const inline = load === "inline"
  return `
    import { ${inline ? "startActivation" : "requestScript, startActivation"} } from "../browser/activation.ts"
    import activation from ${JSON.stringify(fileURLToPath(entry))}
    startActivation(activation, ${inline ? fullScript : `requestScript(${JSON.stringify(id)})`})
  `
}

function contentEntry(script: ScriptPlan, direct: readonly string[]) {
  if (script.automatic?.world === "main")
    return `
      import { startMain } from "../browser/main-world.ts"
      import content from ${JSON.stringify(fileURLToPath(script.entry))}
      startMain(content.setup)
    `
  if (script.automatic) {
    const start = script.activation ? "startActivated" : "startContent"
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
      import { ${start} } from "../browser/${script.activation ? "activation" : "startup"}.ts"
      import content from ${JSON.stringify(fileURLToPath(script.entry))}
      ${start}(${script.shadow ? `Effect.provideService(${setup}, ShadowRenderer, renderer)` : setup}${script.activation ? `, ${handoff}` : ""})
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

interface Bundle {
  readonly file: string
  readonly source: string
  readonly host: Host
  /** Code around the bundle, which Bun leaves as written. */
  readonly wrap?: { readonly banner: string; readonly footer: string }
  /** Leave out the development hooks: the page shares these globals, or only an activation runs here. */
  readonly bare?: true
  /** A dedicated worker, which has neither extension APIs nor development hooks. */
  readonly compute?: true
  /** The id of a page that loads modules later, in files of their own where `split` is set. */
  readonly lazy?: { readonly page: string; readonly split: boolean }
  /** Runs before an extension page's own script, and without Effect. */
  readonly startup?: true
  /** A startup script has begun work that this script can take over. */
  readonly prepared?: boolean
  readonly commands?: readonly string[]
  readonly relayContent?: boolean
  /** Every binding the plan grants this script. */
  readonly bindings: readonly string[]
}

interface Output {
  readonly files: Map<string, string>
  readonly inputs: Set<string> | undefined
  readonly bundles: BundleInputs[] | undefined
  readonly target: TargetName
  readonly publicDir: string | undefined
  readonly revision: string | undefined
  readonly nonce: string | undefined
}

/** An inline activation puts two bundles in one file. Report that file once. */
function addInputs(bundles: BundleInputs[] | undefined, { file, inputs }: BundleInputs) {
  const index = bundles?.findIndex((bundle) => bundle.file === file) ?? -1
  const existing = bundles?.[index]
  if (!bundles || !existing) return bundles?.push({ file, inputs })
  const total: Record<string, number> = { ...existing.inputs }
  for (const [input, bytes] of Object.entries(inputs)) total[input] = (total[input] ?? 0) + bytes
  bundles[index] = { file, inputs: total }
}

async function bundle(
  output: Output,
  {
    file,
    source: contents,
    host,
    wrap,
    bare,
    compute,
    lazy,
    startup,
    prepared = false,
    commands = [],
    relayContent = true,
    bindings,
  }: Bundle,
) {
  const { files, inputs, bundles, target, nonce } = output
  const revision = bare || compute || startup ? undefined : output.revision
  const entry = `${import.meta.dir}/generated.ts`
  const platform = fileURLToPath(new URL("../browser/platform.ts", import.meta.url))
  const page = !startup && (host === "popup" || host === "newtab")
  const split = lazy?.split === true
  const classic =
    compute || host === "content" || (host === "worker" && supports({ name: target }, "eventPage"))
  let source = contents
  if (revision !== undefined) {
    if (!Schema.is(Revision)(revision)) throw new Error("Expected a SHA-256 development revision")
    const safari = target === "safari" && !!nonce
    const trace = safari
      ? host === "content"
        ? "safariContentTrace"
        : `safariTrace(${JSON.stringify(nonce)},${relayContent})`
      : `consoleTrace(${JSON.stringify(nonce)})`
    source = `
      import {installTrace, consoleTrace} from "../browser/trace.ts"
      ${safari ? 'import {safariTrace, safariContentTrace} from "../browser/safari-trace.ts"' : ""}
      ${page ? 'import { MessageLog } from "effect/ui"' : ""}
      globalThis.__LAPEL_DEV_REVISION__=${JSON.stringify(revision)}
      globalThis.__LAPEL_TRACE__=installTrace(${JSON.stringify({ host, revision })},${JSON.stringify(commands)},${page ? "MessageLog.MessageLog" : "undefined"},${trace})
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
    ...(page && { plugins: [publicAssets(output.publicDir)] }),
    // Effect UI selects its development and hot-reload hooks by import condition.
    ...(revision === undefined ? { conditions: ["production"] } : {}),
    minify: true,
    define: {
      "process.env.NODE_ENV": JSON.stringify(revision === undefined ? "production" : "development"),
      // Planning has loaded every page entry by now, and with it every query declaration.
      "globalThis.__LAPEL_NO_QUERIES__": String(!globalThis.__LAPEL_QUERIES_DECLARED__),
      "globalThis.__LAPEL_PREPARED__": String(prepared),
      ...sessionDefines(bindings),
      ...(revision === undefined ? { "globalThis.__LAPEL_TRACE__": "undefined" } : {}),
      ...(classic ? { "import.meta": JSON.stringify({ url: `lapel:///${file}` }) } : {}),
    },
    metafile: true,
    ...(split && {
      splitting: true,
      naming: { entry: "[name].[ext]", chunk: `${host}/[name]-[hash].[ext]` },
    }),
    // Even module service workers cannot use top-level await. Bundling
    // startup as an IIFE makes Bun reject it anywhere in the import graph.
    format: page ? "esm" : "iife",
    ...wrap,
  })
  const chunks = result.outputs.filter(({ kind }) => kind === "chunk")
  // The page's stylesheet already includes the styles that its lazy modules import.
  const [artifact, css, ...rest] = result.outputs.filter(
    ({ kind, path }) => kind !== "chunk" && !(split && /^\.\/.+\/.+\.css$/.test(path)),
  )
  if (
    artifact?.kind !== "entry-point" ||
    rest.length ||
    (css && (!page || !css.path.endsWith(".css"))) ||
    !result.metafile ||
    (!split &&
      (chunks.length ||
        Object.values(result.metafile.outputs).some(({ imports }) => imports.length)))
  ) {
    throw new Error(`${file} must bundle into a single self-contained script`)
  }
  const { inputs: sources, outputs } = result.metafile
  if (inputs) for (const path of Object.keys(sources)) inputs.add(path)
  const scripts = await Promise.all(
    [artifact, ...chunks].map(async (output): Promise<Script> => ({
      path: local(output.path),
      hash: output.hash,
      text: await output.text(),
    })),
  )
  if (lazy) requirePackaged(scripts, lazy.page, sources)
  const preloads = split ? startupChunks(result.metafile, lazy.page, artifact.path) : []
  const rename = split ? contentHashes(scripts) : (text: string) => text
  const style = file.replace(/\.js$/, ".css")
  const named = (path: string) =>
    path === artifact.path ? file : path === css?.path ? style : rename(local(path))
  for (const { path, text } of scripts)
    files.set(path === local(artifact.path) ? file : rename(path), rename(text))
  if (css) files.set(style, await css.text())
  const parts = Object.entries(outputs)
    .map(([path, { inputs: used }]) => ({
      file: named(path),
      // Bun reports inputs relative to the working directory.
      inputs: Object.fromEntries(
        Object.entries(used).map(([input, { bytesInOutput }]) => [resolve(input), bytesInOutput]),
      ),
    }))
    .filter((part) => files.has(part.file))
  for (const part of parts) addInputs(bundles, part)
  return { parts, preloads: preloads.map(named).sort() }
}

/** Guard an isolated script against reinjection, including its imported modules' initializers. */
const guard = (id: string) => ({
  banner: `{const key = Symbol.for(${JSON.stringify(`lapel:loaded:${id}`)}); if (!globalThis[key]) {`,
  footer: "globalThis[key] = true; }}",
})

const declarationModule = fileURLToPath(new URL("../resource.ts", import.meta.url))

/**
 * Bundle an activation and the full script it can start. Neither shares modules with the other, so
 * nothing in the full script runs early. V8 only pre-parses a function that has not been called.
 */
async function deferredScript(output: Output, script: ScriptPlan, activation: ActivationPlan) {
  const { id, file } = script
  const full = {
    file: activation.file ?? file,
    host: "content" as const,
    source: contentEntry(script, []),
    bindings: (script.entries ?? []).flatMap((entry) => entry.bindings),
  }
  const early = {
    file,
    host: "content" as const,
    source: activationEntry(id, activation),
    bindings: [],
    bare: true as const,
  }
  const run = `(${handoff}) => {`
  const { banner, footer } = guard(id)
  const bundleEarly = async (deferred = "") => {
    const { parts } = await bundle(output, {
      ...early,
      wrap: { banner: banner + deferred, footer },
    })
    // A declaration brings in Schema and the browser APIs, which defeats a small entry.
    if (parts.some(({ inputs }) => inputs[declarationModule]))
      throw new PlanError({
        message: `The activation for ${id} imports a resource declaration or @lapeljs/core/chrome. Import only @lapeljs/core/chrome/activation, use "import type" for types and pass values through start.`,
        details: { code: "LAPEL_ACTIVATION", resource: id, field: "activation" },
      })
  }
  if (activation.load === "worker") {
    const key = JSON.stringify(handoffKey(id))
    // Take the handoff once. Without one the document declined or already runs this script. The
    // activation cannot catch a failure here, so end its listeners before the error leaves.
    await bundle(output, {
      ...full,
      wrap: {
        banner: `{const key = Symbol.for(${key}), handoff = globalThis[key]; if (handoff) {delete globalThis[key]; try {(${run}`,
        footer: "})(handoff)} catch (error) {handoff.close(); throw error}}}",
      },
    })
    await bundleEarly()
    return
  }
  await bundle(output, { ...full, wrap: { banner: `const ${fullScript} = ${run}`, footer: "};" } })
  await bundleEarly(output.files.get(file))
}

/** Bun names outputs relative to the output directory. */
const local = (path: string) => path.replace(/^\.\//, "")

const attribute = (name: string, value: string | undefined) =>
  value === undefined ? "" : ` ${name}="${Bun.escapeHTML(value)}"`

async function extensionPage(
  output: Output,
  graph: Plan,
  name: "popup" | "newtab",
  { id, entry, exportName, mount, title, bindings, styles, startup, lazyModules }: PopupPlan,
  { html, description }: Partial<Pick<NewTabPlan, "html" | "description">> = {},
) {
  const native = exportName === "default" && !mount
  const captureTab =
    name === "popup" && graph.bindings.some((edge) => edge.operation === "document-rpc")
  const css = styles?.map((style) => `import ${JSON.stringify(fileURLToPath(style))}`).join("\n")
  const setup = native ? "setupPanel(panel)" : "panel.setup"
  const { preloads } = await bundle(output, {
    file: `${name}.js`,
    host: name,
    ...(lazyModules && { lazy: { page: id, split: splits[output.target] } }),
    source: `
      ${css ?? ""}
      ${native ? 'import { setupPanel } from "../browser/panel.ts"' : ""}
      import { installPopup } from "../browser/popup.ts"
      import { ${exportName} as panel } from ${JSON.stringify(fileURLToPath(entry))}
      installPopup(${setup}, ${JSON.stringify(bindings)}, ${native ? captureTab : "undefined"}, ${JSON.stringify(name)})
    `,
    commands: graph.bindings
      .filter(
        (edge) => edge.operation === "command" && (edge.host === "newtab") === (name === "newtab"),
      )
      .map((edge) => edge.to),
    relayContent: !graph.manifest.background,
    prepared: !!startup,
    bindings,
  })
  if (startup)
    await bundle(output, {
      file: `${name}-startup.js`,
      host: name,
      startup: true,
      source: `
        import { prepare } from "../browser/prepare.ts"
        prepare(${JSON.stringify(startup)})
      `,
      bindings: [],
    })
  const { files } = output
  files.set(
    `${name}.html`,
    `<!doctype html>
<html${attribute("lang", html?.lang ?? "en")}${attribute("class", html?.class)}>
<head>
<meta charset="utf-8">
${startup ? `<script src="${name}-startup.js"></script>\n` : ""}<meta name="viewport" content="width=device-width, initial-scale=1">
${description === undefined ? "" : `<meta name="description"${attribute("content", description)}>\n`}<title>${Bun.escapeHTML(title)}</title>
${files.has(`${name}.css`) ? `<link rel="stylesheet" href="${name}.css">` : ""}
${preloads.map((chunk) => `<link rel="modulepreload" href="${chunk}">\n`).join("")}<script type="module" src="${name}.js"></script>
</head>
<body><div id="root"></div></body>
</html>
`,
  )
}

async function compile(graph: Plan, options: Omit<Output, "files" | "target">) {
  const files = new Map<string, string>()
  const target = graph.target.name
  const output: Output = { ...options, files, target }
  files.set("manifest.json", `${JSON.stringify(graph.manifest, null, 2)}\n`)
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
    const deferred = graph.scripts.flatMap(({ id, automatic, activation }) =>
      automatic && activation?.file
        ? [
            {
              id,
              file: activation.file,
              matches: automatic.matches,
              broadAccess: automatic.broadAccess,
            },
          ]
        : [],
    )
    const injection = deferred.length
      ? `
      import { installInjection } from "../chrome/injection.ts"
      installInjection(${JSON.stringify(deferred)})
    `
      : ""
    await bundle(output, {
      file: workerFile,
      host: "worker",
      source: routes + injection + worker,
      bindings: (graph.worker?.entries ?? []).flatMap((entry) => entry.bindings),
    })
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
    if (script.activation) {
      await deferredScript(output, script, script.activation)
      continue
    }
    await bundle(output, {
      file: script.file,
      host: "content",
      source: contentEntry(script, direct),
      bindings: [...script.actions, ...(script.entries ?? [])].flatMap((entry) => entry.bindings),
      // Chrome injects a main-world file once. A guard there would add a page-visible global.
      ...(script.automatic?.world === "main" ? { bare: true } : { wrap: guard(script.id) }),
    })
  }
  for (const { entry, file } of graph.compute ?? [])
    await bundle(output, {
      file,
      host: "worker",
      compute: true,
      source: `
        import { installCompute } from "../browser/compute.ts"
        import worker from ${JSON.stringify(fileURLToPath(entry))}
        installCompute(worker.routes)
      `,
      bindings: [],
    })
  if (graph.popup) await extensionPage(output, graph, "popup", graph.popup)
  if (graph.newTab) await extensionPage(output, graph, "newtab", graph.newTab, graph.newTab)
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
  const onError = (cause: unknown) =>
    cause instanceof PlanError ? cause : new BuildError({ outdir, cause, message: String(cause) })
  const inputs = yield* BrowserInputs
  const bundles = yield* BrowserBundles
  const files = yield* Effect.tryPromise({
    try: () =>
      compile(graph, {
        inputs,
        bundles,
        publicDir,
        revision: devRevision,
        nonce: devTraceNonce,
      }),
    catch: onError,
  })
  yield* Effect.try({
    try: () => writeOutput(outdir, withAssets(files, graph, publicDir, outdir)),
    catch: onError,
  })
  return graph
})

export { type Plan, PlanError, plan } from "../plan.ts"
