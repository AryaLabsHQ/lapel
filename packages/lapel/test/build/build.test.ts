import { expect, test } from "bun:test"
import { mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createContext, Script } from "node:vm"
import { Effect } from "effect"
import { build } from "../../src/build/index.ts"
import * as Chrome from "../../src/chrome/index.ts"
import * as Extension from "../../src/extension.ts"
import { Page } from "./methods.ts"
import { Mark } from "./page.ts"

const shortcut = Chrome.Command(
  "mark-page",
  {
    description: "Mark page",
    shortcut: { default: "Ctrl+Shift+Y" },
  },
  Mark,
)
const extension = Extension.make("Shortcut", { name: "Shortcut", version: "1.0.0" }, shortcut)

function injectTwice(content: string) {
  const document = { title: "" }
  const id = "reader"
  type Listener = (
    message: unknown,
    sender: chrome.runtime.MessageSender,
    respond: (reply: unknown) => void,
  ) => boolean | undefined
  const listeners: Listener[] = []
  const context = createContext({
    chrome: {
      runtime: { id, onMessage: { addListener: (listener: Listener) => listeners.push(listener) } },
    },
    document,
  })
  const script = new Script(content)
  script.runInContext(context)
  script.runInContext(context)
  expect(listeners).toHaveLength(1)
  const [receive] = listeners
  if (!receive) throw new Error("Content listener was not installed")
  return { document, receive, sender: { id } }
}

test("a bundled method calls local siblings but exposes only planned remote receivers", async () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "build-"))
  const outdir = join(temp.path, "dist")
  const next = Chrome.Command("next", { description: "Next article" }, Page.Next)
  const definition = Extension.make("Reader", { name: "Reader", version: "1" }, next)
  const graph = await Effect.runPromise(
    build(Extension.at(definition, import.meta.url), { outdir }),
  )
  expect(graph.manifest.permissions).toEqual(["activeTab", "scripting"])
  expect(graph.scripts[0]?.actions.map(({ id, remote }) => ({ id, remote }))).toEqual([
    { id: "Article/Next", remote: true },
    { id: "Article/Read", remote: false },
  ])

  const content = readFileSync(join(outdir, "content/Article.js"), "utf8")
  expect(content).not.toContain(import.meta.dir)
  // Importing Action from the root package must not pull planning and manifest code into pages.
  expect(content).not.toContain("LAPEL_ENTRY_LOAD")
  expect(content).not.toContain("browser_specific_settings")
  expect(content).not.toContain("minimum_chrome_version")
  const { document, sender, receive } = injectTwice(content)
  const request = (action: string, payload: unknown) => ({ _tag: "lapel/Action", action, payload })
  for (const action of ["Article/Unused", "Article/Read"]) {
    expect(receive(request(action, "4"), sender, () => {})).toBeUndefined()
  }
  const nextReply = async (payload: unknown) => {
    const response = Promise.withResolvers<unknown>()
    expect(receive(request("Article/Next", payload), sender, response.resolve)).toBe(true)
    return response.promise
  }
  expect(await nextReply({})).toMatchObject({ _tag: "Defect" })
  expect(document.title).toBe("")
  expect(await nextReply(null)).toEqual({ _tag: "Success", value: "5" })
  expect(document.title).toBe("read")
  expect(await nextReply(null)).toEqual({
    _tag: "Failure",
    error: { _tag: "AlreadyRead", index: "6" },
  })
})

test("rebuilds a standalone worker and a classic script that initializes once per document", async () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "build-"))
  const outdir = join(temp.path, "dist")
  const read = (path: string) => readFileSync(join(outdir, path), "utf8")
  const graph = await Effect.runPromise(build(extension, { outdir }))
  const manifest = JSON.parse(read("manifest.json"))
  expect(manifest.background).toEqual({ service_worker: "worker.js", type: "module" })
  const command = graph.commands.find((c) => c.name === "mark-page")
  if (!command) throw new Error("Missing mark-page command")
  const worker = read(manifest.background.service_worker)
  const content = read(command.file)
  expect(worker).not.toContain("content module loaded")
  expect(content).not.toContain("import.meta")
  for (const source of [worker, content]) {
    expect(source).not.toContain(import.meta.dir)
    expect(source).not.toContain("file://")
    expect(source).not.toContain("eval(")
  }
  const { document } = injectTwice(content)
  expect(document.title).toBe("content module loaded")
  await Effect.runPromise(build(extension, { outdir }))
  expect(read(command.file)).toBe(content)
  expect(read("worker.js")).toBe(worker)
})

test("a Chrome worker cannot defer registration with top-level await", async () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "build-"))
  const { Delayed } = await import("./async-worker.ts")
  const definition = Extension.make("Delayed", { name: "Delayed", version: "1" }, Delayed)
  const failure = await Effect.runPromise(Effect.flip(build(definition, { outdir: temp.path })))
  expect(failure._tag).toBe("BuildError")
  if (!(failure.cause instanceof AggregateError)) throw failure
  expect(failure.cause.errors.map(String).join("\n")).toMatch(/top-level await/i)
})

test("an unowned output directory raises BuildError without modifying user files", async () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "build-"))
  const path = join(temp.path, "manifest.json")
  writeFileSync(path, "existing manifest")
  const failure = await Effect.runPromise(Effect.flip(build(extension, { outdir: temp.path })))
  expect(failure).toMatchObject({ _tag: "BuildError", outdir: temp.path })
  expect(failure.message).toContain("unrecognized")
  expect(readFileSync(path, "utf8")).toBe("existing manifest")
})
