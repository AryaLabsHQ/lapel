import { readFileSync } from "node:fs"
import { join, posix } from "node:path"
import { Schema } from "effect"
import type { Scenario } from "../testing/benchmark.ts"

const Files = Schema.optionalKey(Schema.Array(Schema.String))
const Manifest = Schema.Struct({
  version: Schema.String,
  action: Schema.optionalKey(Schema.Struct({ default_popup: Schema.optionalKey(Schema.String) })),
  chrome_url_overrides: Schema.optionalKey(
    Schema.Struct({ newtab: Schema.optionalKey(Schema.String) }),
  ),
  content_scripts: Schema.optionalKey(Schema.Array(Schema.Struct({ js: Files, css: Files }))),
})
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Manifest))

export const readManifest = (outdir: string) =>
  decode(readFileSync(join(outdir, "manifest.json"), "utf8"))

const scanner = new Bun.Transpiler({ loader: "js" })

/** The scripts and styles an HTML page names. */
function linked(html: string) {
  const files: string[] = []
  const add = (path: string | null) => {
    if (path) files.push(path)
  }
  new HTMLRewriter()
    .on("script[src]", { element: (script) => add(script.getAttribute("src")) })
    .on('link[rel~="modulepreload"], link[rel~="stylesheet"]', {
      element: (link) => add(link.getAttribute("href")),
    })
    .transform(html)
  return files
}

/** The address in the package of the page that a scenario opens. */
export function scenarioPage(outdir: string, kind: "newTab" | "popup") {
  const { action, chrome_url_overrides } = readManifest(outdir)
  return kind === "newTab" ? chrome_url_overrides?.newtab : action?.default_popup
}

/**
 * What a build loads with the scenario's page, read from the files themselves so that any build
 * can be compared. Dynamic imports and dedicated workers load later and stay out.
 */
export function startupSize(outdir: string, { kind, id }: Pick<Scenario, "kind" | "id">) {
  const pending: string[] = []
  // An address on another origin isn't part of the package.
  const add = (from: string, path: string) => {
    const url = URL.parse(path, `file:///${from}`)
    if (url?.protocol === "file:") pending.push(decodeURIComponent(url.pathname.slice(1)))
  }
  if (kind === "content") {
    const scripts = readManifest(outdir).content_scripts ?? []
    const file = `content/${id}.js`
    const own = scripts.filter(({ js }) => js?.includes(file))
    // Another framework names its files differently. Count every script it registers.
    for (const { js = [], css = [] } of own.length ? own : scripts)
      for (const path of [...js, ...css]) add("", path)
  } else {
    const page = scenarioPage(outdir, kind)
    if (!page) return
    // The address can carry a query or fragment for the page's own use.
    const [file = ""] = page.split(/[?#]/)
    for (const path of linked(readFileSync(join(outdir, file), "utf8"))) add(file, path)
  }
  const files = new Map<string, { bytes: number; gzip: number }>()
  for (const path of pending) {
    const file = posix.normalize(path)
    if (files.has(file)) continue
    const contents = readFileSync(join(outdir, file))
    files.set(file, { bytes: contents.length, gzip: Bun.gzipSync(contents).length })
    if (!/\.m?js$/.test(file)) continue
    for (const { kind, path } of scanner.scanImports(contents))
      if (kind === "import-statement") add(file, path)
  }
  if (!files.size) return
  const total = (size: "bytes" | "gzip") =>
    [...files.values()].reduce((sum, file) => sum + file[size], 0)
  return {
    bytes: total("bytes"),
    gzip: total("gzip"),
    files: [...files].map(([file, size]) => ({ file, ...size })),
  }
}
export type StartupSize = NonNullable<ReturnType<typeof startupSize>>
