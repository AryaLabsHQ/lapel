import { expect, test } from "bun:test"
import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { build } from "@lapeljs/core/build"
import { Effect } from "effect"
import { BrowserBundles, BrowserInputs, type BundleInputs } from "../../src/build/inputs.ts"
import type { TargetName } from "../../src/target.ts"
import { snapshot } from "../../src/cli/revision.ts"
import { project, workspace } from "../cli/browser-surfaces-project.ts"
import { deferredProject } from "./workspace.ts"

function output(outdir: string) {
  const names = readdirSync(outdir, { recursive: true, withFileTypes: true })
    .filter((item) => item.isFile() && item.name !== ".lapel")
    .map((item) => join(item.parentPath, item.name))
  return new Map(
    names.sort().map((path) => [path.slice(outdir.length + 1), readFileSync(path, "utf8")]),
  )
}

async function compile(cwd: string, target: TargetName = "chrome") {
  const source = pathToFileURL(join(cwd, "extension.ts")).href
  const { default: definition } = await import(source)
  const outdir = join(cwd, `out-${target}`)
  const bundles: BundleInputs[] = []
  const inputs = new Set<string>()
  const error = await Effect.runPromise(
    build({ ...definition, source }, { outdir, target }).pipe(
      Effect.provideService(BrowserBundles, bundles),
      Effect.provideService(BrowserInputs, inputs),
      Effect.as(undefined),
      Effect.catch((error) => Effect.succeed(error)),
    ),
  )
  return { error, bundles, inputs, files: error ? new Map<string, string>() : output(outdir) }
}

const edit = (cwd: string, file: string, from: string, to: string) => {
  const path = join(cwd, file)
  const text = readFileSync(path, "utf8")
  expect(text).toContain(from)
  writeFileSync(path, text.replaceAll(from, to))
}
const plain = (name: string) => name.replace(/-[0-9a-f]{8}\.js$/, ".js")
/** The files that contain some text, without content hashes. */
const holding = (files: ReadonlyMap<string, string>, text: string) =>
  [...files].flatMap(([name, body]) => (body.includes(text) ? [plain(name)] : []))

test("a split page packages optional modules apart from what it loads first", async () => {
  using temp = workspace()
  const cwd = deferredProject(temp.path)
  const { error, files, bundles, inputs } = await compile(cwd)
  expect(error).toBeUndefined()
  expect([...files.keys()].map(plain)).toEqual([
    "compute/Highlighter.js",
    "manifest.json",
    "newtab-startup.js",
    "newtab.css",
    "newtab.html",
    "newtab.js",
    "newtab/details.js",
    "newtab/exporter.js",
    "newtab/generated.js",
    "popup.html",
    "popup.js",
    "popup/exporter.js",
    "popup/generated.js",
  ])
  expect(holding(files, "synchronized")).toEqual(["compute/Highlighter.js"])
  expect(holding(files, "details-from-lazy-module")).toEqual(["newtab/details.js"])
  expect(holding(files, "exported-by-lazy-module")).toEqual([
    "newtab/exporter.js",
    "popup/exporter.js",
  ])
  // The browser learns about shared startup code from the page, and of nothing optional.
  const preloads = [...(files.get("newtab.html") ?? "").matchAll(/modulepreload" href="([^"]+)"/g)]
  expect(preloads.map(([, href = ""]) => [plain(href), files.has(href)])).toEqual([
    ["newtab/generated.js", true],
  ])
  expect(files.get("newtab.css")).toContain("#details")
  // Preparation comes first and brings in none of the split page's scripts.
  expect(files.get("newtab.html")).toMatch(/startup\.js.*stylesheet.*modulepreload.*newtab\.js/s)
  expect(files.get("newtab-startup.js")).not.toMatch(/\bimport\b/)

  // Size reports and the dev watcher see every packaged file and its sources.
  expect(new Set(bundles.map(({ file }) => file))).toEqual(
    new Set([...files.keys()].filter((name) => /\.(js|css)$/.test(name))),
  )
  for (const name of ["details.ts", "exporter.ts", "grammar.ts", "highlighter.ts", "details.css"])
    expect([...inputs].some((path) => path.endsWith(`/${name}`))).toBe(true)
  const { files: tracked } = snapshot(join(cwd, "extension.ts"))
  expect(Object.keys(tracked)).toContain("grammar.ts")
  expect(Object.keys(tracked)).toContain("details.ts")
})

test("the same sources give the same files in any directory", async () => {
  using temp = workspace()
  const [first, second] = await Promise.all(
    ["first", "a-longer-second-name"].map((name) => compile(deferredProject(temp.path, name))),
  )
  expect(first?.error).toBeUndefined()
  expect(second?.files).toEqual(first?.files as Map<string, string>)
})

test("a page without lazyModules keeps its modules in one script", async () => {
  using temp = workspace()
  const cwd = deferredProject(temp.path)
  edit(cwd, "resources.ts", "  lazyModules: true,\n", "")
  const { error, files } = await compile(cwd)
  expect(error).toBeUndefined()
  expect([...files.keys()]).toEqual([
    "compute/Highlighter.js",
    "manifest.json",
    "newtab-startup.js",
    "newtab.css",
    "newtab.html",
    "newtab.js",
    "popup.html",
    "popup.js",
  ])
  expect(files.get("newtab.html")).not.toContain("modulepreload")
  expect(holding(files, "details-from-lazy-module")).toEqual(["newtab.js"])
})

const popup = (setup: string) => `
  import * as Browser from "@lapeljs/core/browser"
  import { Effect } from "effect"
  import { Panel } from "./resources.ts"
  ${setup}
`
const small = {
  "resources.ts": `
    import { Action } from "@lapeljs/core"
    import * as Browser from "@lapeljs/core/browser"
    import { Schema } from "effect"
    export const Doubler = Browser.ComputeWorker("Doubler", {
      entry: "./doubler.ts",
      actions: { double: Action.make({ payload: Schema.Int, success: Schema.Int }) },
    })
    export const Panel = Browser.Popup("Panel", { title: "P", entry: "./popup.ts", lazyModules: true })
  `,
  "doubler.ts": `
    import { Effect } from "effect"
    import { Doubler } from "./resources.ts"
    export default Doubler.implement({ double: (value) => Effect.succeed(value * 2) })
  `,
  "feature.ts": `export const feature = "packaged-feature"`,
  "popup.ts": popup(`
    const Feature = Browser.lazy("Feature", () => import("./feature.ts"))
    export default Panel.mount((root) =>
      Effect.map(Effect.orDie(Feature), ({ feature }) => void (root.textContent = feature)))
  `),
  "extension.ts": `
    import { Extension } from "@lapeljs/core"
    import * as Chrome from "@lapeljs/core/chrome"
    import * as Safari from "@lapeljs/core/safari"
    import { Panel } from "./resources.ts"
    export default Extension.make(
      "Small", { name: "Small", version: "1", targets: [Chrome.Target(), Safari.Target()] }, Panel,
    )
  `,
}

test("identical modules keep a file each", async () => {
  using temp = workspace()
  const feature = "export const cache = new Map()"
  const cwd = project(temp.path, "twins", {
    ...small,
    "a.ts": feature,
    "b.ts": feature,
    "popup.ts": popup(`
      const load = (name) => Browser.lazy(name, () => name === "a" ? import("./a.ts") : import("./b.ts"))
      export default Panel.mount(() =>
        Effect.asVoid(Effect.orDie(Effect.zip(load("a"), load("b")))))
    `),
  })
  const { error, files } = await compile(cwd)
  expect(error).toBeUndefined()
  expect(holding(files, "new Map;export{")).toEqual(["popup/a.js", "popup/b.js"])
})

/** An icon package, whose side-effect-free barrel lets Bun skip the exports a page doesn't use. */
function icons(cwd: string, extra: Readonly<Record<string, string>> = {}) {
  const dir = join(cwd, "node_modules/fixture-icons")
  mkdirSync(dir, { recursive: true })
  const names = ["Home", "Search", "Unused"]
  const files = {
    "package.json": JSON.stringify({
      name: "fixture-icons",
      type: "module",
      sideEffects: false,
      exports: { ".": "./index.js" },
    }),
    "index.js": names.map((name) => `export { ${name} } from "./${name}.js"`).join("\n"),
    ...Object.fromEntries(
      names.map((name) => [`${name}.js`, `export const ${name} = "icon-${name}"`]),
    ),
    ...extra,
  }
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text)
}
const barrel = {
  ...small,
  "feature.ts": `import { Search } from "fixture-icons"\nexport const feature = Search`,
  "popup.ts": popup(`
    import { Home } from "fixture-icons"
    const Feature = Browser.lazy("Feature", () => import("./feature.ts"))
    export default Panel.mount((root) =>
      Effect.map(Effect.orDie(Feature), ({ feature }) => void (root.textContent = Home + feature)))
  `),
}

test("a split page and its lazy module can share a side-effect-free package barrel", async () => {
  using temp = workspace()
  const cwd = project(temp.path, "barrel", barrel)
  icons(cwd)
  const { error, files } = await compile(cwd)
  expect(error).toBeUndefined()
  expect(holding(files, "icon-Home")).toEqual(["popup.js"])
  expect(holding(files, "icon-Search")).toEqual(["popup/feature.js"])
  expect(holding(files, "icon-Unused")).toEqual([])
})

test("a package barrel cannot bring in remote code", async () => {
  using temp = workspace()
  const cwd = project(temp.path, "remote-barrel", barrel)
  icons(cwd, {
    "Search.js": `export const Search = () => import("https://cdn.example.test/search.js")`,
  })
  const { error } = await compile(cwd)
  expect(error).toMatchObject({ _tag: "PlanError", details: { code: "LAPEL_LAZY_MODULE" } })
  expect(error?.message).toContain("Cannot package https://cdn.example.test/search.js")
})

test("Safari keeps lazy modules in the page's script", async () => {
  using temp = workspace()
  const cwd = project(temp.path, "safari", small)
  const { error, files } = await compile(cwd, "safari")
  expect(error).toBeUndefined()
  expect(holding(files, "packaged-feature")).toEqual(["popup.js"])
  expect([...files.keys()].filter((name) => name.includes("/"))).toEqual([])
})

test("a guarded compute action is omitted from Safari and bound on Chrome", async () => {
  using temp = workspace()
  const cwd = project(temp.path, "guarded", {
    ...small,
    "popup.ts": `
      import * as Browser from "@lapeljs/core/browser"
      import { Effect, Schema } from "effect"
      import { UiSchema } from "effect/ui"
      import { Html } from "effect/ui/html"
      import { Doubler, Panel } from "./resources.ts"
      const Feature = Browser.lazy("Feature", () => import("./feature.ts"))
      const Message = UiSchema.TaggedEnum({ Done: { text: Schema.String } })
      const commands = Panel.commands(Message, {
        Run: {
          uses: { double: Browser.whenSupported(Browser.Capability.computeWorker, Doubler.double) },
          run: ({ double }) => Effect.gen(function* () {
            const { feature } = yield* Feature
            return Message.Done({ text: feature + (double ? yield* double(2) : "none") })
          }).pipe(Effect.orDie),
        },
      }, { onDefect: () => Message.Done({ text: "defect" }) })
      const component = Html.component({ name: "P", model: Schema.String, message: Message }).make({
        init: ($) => $.set("").run(commands.Run.make()),
        update: { Done: (_, { text }) => text },
        view: (h, text) => h.p(text),
      })
      export default Panel.implement({ component, commands })
    `,
  })
  const chrome = await compile(cwd)
  expect(chrome.error).toBeUndefined()
  expect(chrome.files.has("compute/Doubler.js")).toBe(true)
  const safari = await compile(cwd, "safari")
  expect(safari.error).toBeUndefined()
  expect([...safari.files.keys()].filter((name) => name.startsWith("compute"))).toEqual([])
})

test.each([
  [
    "a static import undoes the split",
    `import { feature } from "./feature.ts"
     const Feature = Browser.lazy("Feature", () => import("./feature.ts"))
     export default Panel.mount(() => Effect.asVoid(Effect.orDie(Effect.as(Feature, feature))))`,
    "is also imported statically",
  ],
  [
    "a remote module",
    `const load = () => import("https://cdn.example.test/feature.js")
     const Feature = Browser.lazy("Feature", () => import("./feature.ts"))
     export default Panel.mount(() => Effect.asVoid(Effect.promise(load).pipe(Effect.zip(Feature), Effect.orDie)))`,
    "Cannot package https://cdn.example.test/feature.js",
  ],
  [
    "nothing to load later",
    "export default Panel.mount(() => Effect.void)",
    "Expected a dynamic import of a local module",
  ],
])("lazyModules rejects %s", async (_, setup, message) => {
  using temp = workspace()
  const cwd = project(temp.path, "invalid", { ...small, "popup.ts": popup(setup) })
  const { error } = await compile(cwd)
  expect(error).toMatchObject({ _tag: "PlanError", details: { code: "LAPEL_LAZY_MODULE" } })
  expect(error?.message).toStartWith("Panel: ")
  expect(error?.message).toContain(message)
  // Without a split, only code from outside the package matters.
  const { error: safari } = await compile(cwd, "safari")
  if (message.startsWith("Cannot package")) expect(safari?.message).toContain(message)
  else expect(safari).toBeUndefined()
})

test("a compute worker cannot use top-level await", async () => {
  using temp = workspace()
  const cwd = project(temp.path, "await", small)
  writeFileSync(
    join(cwd, "extension.ts"),
    small["extension.ts"]
      .replace("{ Panel }", "{ Doubler }")
      .replace(/Panel,\n/, "Doubler,\n")
      .replace(", Safari.Target()", ""),
  )
  expect((await compile(cwd)).error).toBeUndefined()
  const next = project(temp.path, "await-invalid", small)
  writeFileSync(join(next, "extension.ts"), readFileSync(join(cwd, "extension.ts")))
  appendFileSync(join(next, "doubler.ts"), "\nawait Promise.resolve()\n")
  expect((await compile(next)).error).toMatchObject({ _tag: "BuildError" })
})
