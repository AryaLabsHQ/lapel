import { expect, mock, test } from "bun:test"
import { mkdtempDisposableSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { createContext, Script } from "node:vm"
import { Extension } from "@lapeljs/core"
import { build, plan } from "@lapeljs/core/build"
import { Effect } from "effect"
import { handoffKey } from "../../src/browser/activation.ts"

const matches = ["https://example.test/*"]
const scripting = { scripting: "Load the reader after a click" }
const hosts = { "https://*.example.test/*": "Read articles" }

interface Options {
  /** Written into the script declaration as is, so a test can pass an invalid value. */
  readonly activation?: object | null
  readonly world?: "isolated" | "main"
  readonly worker?: object
  readonly start?: string
  readonly reader?: string
}

/** Entries belong to one declaration, so each case gets its own project. */
async function project(
  path: string,
  { activation, world = "isolated", worker, start, reader }: Options,
) {
  const files = {
    "extension.ts": `
      import { Extension } from "@lapeljs/core"
      import { Effect } from "effect"
      import { Reader, Loader } from "./resources.ts"
      export default Extension.make("Notes", { name: "Notes", version: "1" },
        Effect.gen(function* () { yield* Reader; ${worker ? "yield* Loader" : ""} }))`,
    "resources.ts": `
      import * as Chrome from "@lapeljs/core/chrome"
      export const Reader = Chrome.ContentScript("Reader", ${JSON.stringify({
        entry: "./reader.ts",
        injection: "automatic",
        world,
        matches,
        runAt: "document_start",
        ...(activation !== undefined && { activation }),
      })})
      export const Loader = Chrome.Worker("Loader", ${JSON.stringify({ entry: "./worker.ts", ...worker })})`,
    "reader.ts":
      reader ??
      `
      import { Effect } from "effect"
      import { Reader } from "./resources.ts"
      export default Reader.implement(Effect.sync(() => { document.title = "article opened" }))`,
    "worker.ts": `
      import { Effect } from "effect"
      import { Loader } from "./resources.ts"
      export default Loader.implement(Effect.void)`,
    "start.ts":
      start ??
      `
      import * as Activation from "@lapeljs/core/chrome/activation"
      import { Effect } from "effect"
      export default Activation.make(({ close, start }) =>
        Effect.sync(() => (document.title ? start() : close())))`,
  }
  for (const [file, source] of Object.entries(files)) writeFileSync(join(path, file), source)
  const entry = join(path, "extension.ts")
  const loaded: { default: Extension.Definition } = await import(entry)
  return Extension.at(loaded.default, pathToFileURL(entry).href)
}

const temporary = () => mkdtempDisposableSync(join(import.meta.dir, "activation-"))
const inline = { entry: "./start.ts", load: "inline" }
const injected = { entry: "./start.ts", load: "worker" }

async function failure(options: Options) {
  using temp = temporary()
  const extension = await project(temp.path, options)
  return await Effect.runPromise(Effect.flip(plan(extension)))
}

test("invalid activations and missing access fail while planning", async () => {
  for (const activation of [
    null,
    { entry: "./start.ts" },
    { entry: " ", load: "inline" },
    { entry: "./start.ts", load: "lazy" },
  ]) {
    expect(await failure({ activation })).toMatchObject({ details: { code: "LAPEL_ACTIVATION" } })
  }
  for (const [options, message] of [
    [{ activation: inline, world: "main" }, "Only isolated scripts"],
    [{ activation: { ...inline, entry: "./reader.ts" } }, "must default-export Activation.make"],
    [{ activation: injected }, "include a Chrome.Worker"],
    [{ activation: injected, worker: { hosts } }, "grant scripting"],
    [{ activation: injected, worker: { permissions: scripting } }, "do not cover"],
    [
      {
        activation: injected,
        worker: { permissions: scripting, hosts: { "http://example.test/*": "Read" } },
      },
      "do not cover https://example.test/*",
    ],
  ] satisfies [Options, string][]) {
    const error = await failure(options)
    expect(error.message).toContain(message)
    expect(error.details).toMatchObject({ code: "LAPEL_ACTIVATION" })
  }
})

test("an inline activation ships in the script's own file with an unchanged manifest", async () => {
  using plain = temporary()
  using early = temporary()
  const before = await Effect.runPromise(plan(await project(plain.path, {})))
  const extension = await project(early.path, { activation: inline })
  const after = await Effect.runPromise(plan(extension))
  expect(after.manifest).toEqual(before.manifest)

  const outdir = join(early.path, "dist")
  await Effect.runPromise(build(extension, { outdir }))
  const files = Array.from(new Bun.Glob("**/*.js").scanSync(outdir))
  expect(files).toEqual(["content/Reader.js"])
  const source = await Bun.file(join(outdir, "content/Reader.js")).text()
  // The guard comes first, so a second injection cannot redeclare the wrapped script.
  expect(source.indexOf("lapel:loaded:Reader")).toBeLessThan(
    source.indexOf("const __LAPEL_FULL_SCRIPT__"),
  )
})

test("a worker load keeps the full script in a file that no page can request", async () => {
  using temp = temporary()
  const extension = await project(temp.path, {
    activation: injected,
    worker: { permissions: scripting, hosts },
  })
  const graph = await Effect.runPromise(plan(extension))
  expect(graph.manifest.permissions).toEqual(["scripting"])
  expect(graph.manifest.host_permissions).toEqual(Object.keys(hosts))
  expect(graph.manifest).not.toHaveProperty("web_accessible_resources")
  expect(graph.manifest.content_scripts?.map(({ js }) => js)).toEqual([["content/Reader.js"]])

  const outdir = join(temp.path, "dist")
  await Effect.runPromise(build(extension, { outdir }))
  const text = (file: string) => Bun.file(join(outdir, file)).text()
  expect(await text("content/Reader.js")).not.toContain("article opened")
  expect(await text("content/Reader.full.js")).toContain("article opened")
  expect(await text("worker.js")).toContain("content/Reader.full.js")
})

test("a worker-loaded script that fails to start closes its activation", async () => {
  using temp = temporary()
  const extension = await project(temp.path, {
    activation: injected,
    worker: { permissions: scripting, hosts },
    reader: `
      import { Effect } from "effect"
      import { Reader } from "./resources.ts"
      if (globalThis.broken === "module") throw new Error("broken module")
      export default Reader.implement(Effect.sync(() => {
        if (globalThis.broken === "setup") throw new Error("broken setup")
        globalThis.opened = true
      }))`,
  })
  const outdir = join(temp.path, "dist")
  await Effect.runPromise(build(extension, { outdir }))
  const script = new Script(await Bun.file(join(outdir, "content/Reader.full.js")).text())
  const key = Symbol.for(handoffKey("Reader"))
  for (const broken of ["module", "setup", undefined]) {
    const close = mock(() => {})
    const handoff = { value: undefined, active: () => true, close, onClose: () => {} }
    const context = createContext({
      AbortController,
      clearTimeout,
      queueMicrotask,
      setImmediate,
      setTimeout,
      broken,
    })
    Reflect.set(context, key, handoff)
    const inject = () => script.runInContext(context)
    if (broken) expect(inject).toThrow(`broken ${broken}`)
    else inject()
    expect(close).toHaveBeenCalledTimes(broken ? 1 : 0)
    expect(context.opened).toBe(broken ? undefined : true)
    // The offer is taken once, whether or not the script starts.
    expect(Reflect.has(context, key)).toBe(false)
  }
})

test("the build refuses an activation that brings in resource declarations", async () => {
  using temp = temporary()
  const extension = await project(temp.path, {
    activation: inline,
    start: `
      import * as Activation from "@lapeljs/core/chrome/activation"
      import { Effect } from "effect"
      import { Reader } from "./resources.ts"
      export default Activation.make(({ start }) =>
        Effect.sync(() => { if (Reader.matches.length) start() }))`,
  })
  const outdir = join(temp.path, "dist")
  const error = await Effect.runPromise(Effect.flip(build(extension, { outdir })))
  expect(error).toMatchObject({
    _tag: "PlanError",
    details: { code: "LAPEL_ACTIVATION", resource: "Reader", field: "activation" },
  })
  expect(await Bun.file(join(outdir, "manifest.json")).exists()).toBe(false)
})
