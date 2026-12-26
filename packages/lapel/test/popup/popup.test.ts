import { expect, test } from "bun:test"
import { mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createContext, Script } from "node:vm"
import { Effect } from "effect"
import * as Action from "../../src/action.ts"
import { build, plan } from "../../src/build/index.ts"
import { legacyScript } from "../../src/chrome/script.ts"

import { Extension } from "../../src/index.ts"
import { Local } from "./page.ts"
import { Other, Panel } from "./panel.ts"

const extension = (
  roots: Extension.Definition["roots"],
  icons?: Readonly<Record<number, string>>,
) => Extension.make("Demo", { name: "Example", version: "1", ...(icons && { icons }) }, roots)
const failure = (roots: Extension.Definition["roots"]) =>
  Effect.runPromise(Effect.flip(plan(extension(roots))))

test("a popup root resolves its exact contract and nested local bindings without a worker", async () => {
  const graph = await Effect.runPromise(plan(extension(Panel, { 16: "icons/small.png" })))
  expect(graph.manifest.background).toBeUndefined()
  expect(graph.manifest.icons).toEqual({ 16: "icons/small.png" })
  expect(graph.manifest.permissions).toEqual(["activeTab", "scripting", "storage"])
  expect(graph.manifest.action).toEqual({
    default_title: "A <title> & text",
    default_popup: "popup.html",
  })
  expect(graph.popup?.bindings).toEqual(["Client/Article/Read"])
  expect(graph.scripts[0]?.actions).toEqual([
    { id: "Article/Local", exportName: "Local", bindings: ["Storage/flag/read"], remote: false },
    { id: "Article/Read", exportName: "ReadPage", bindings: ["Local/Article/Local"], remote: true },
  ])
  const invalid = await Effect.runPromise(Effect.flip(plan(extension(Panel, { 16: "../bad.png" }))))
  expect(invalid.message).toContain("Icons")
})

test("planning rejects a second popup, mismatched contracts, and cross-script local calls", async () => {
  expect((await failure(Effect.all([Panel, Other]))).message).toContain("Only one popup")
  expect((await failure(Other)).message).toContain("shared contract")
  const different = legacyScript("Other", {
    entry: import.meta.url,
    injection: "on-demand",
    world: "isolated",
  })
  const bad = different.action(
    "Read",
    {},
    Effect.gen(function* () {
      yield* Action.local(Local)
      return () => Effect.void
    }),
  )
  expect((await failure(bad)).message).toContain("across scripts")
})

test("compiled popup keeps page code isolated, and sibling calls share a private endpoint", async () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "fixture-"))
  const outdir = join(temp.path, "dist")
  await Effect.runPromise(build(extension(Panel), { outdir }))
  const read = (file: string) => readFileSync(join(outdir, file), "utf8")
  expect(read("popup.html")).toContain("A &lt;title&gt; &amp; text")
  expect(read("popup.html")).toContain('href="popup.css"')
  expect(read("popup.css")).toContain("#root")
  expect(read("popup.js")).toContain("popup result")
  expect(read("popup.js")).not.toContain("private handler only")
  expect(read("popup.js")).not.toContain(import.meta.dir)
  const content = read("content/Article.js")
  expect(content).not.toContain("popup result")
  type Receiver = (
    message: unknown,
    sender: chrome.runtime.MessageSender,
    reply: (value: unknown) => void,
  ) => boolean | undefined
  let receive: Receiver | undefined
  const document = { title: "" }
  const context = createContext({
    URL,
    document,
    chrome: {
      runtime: {
        id: "demo",
        onMessage: {
          addListener: (handler: Receiver) => {
            receive = handler
          },
        },
      },
    },
  })
  new Script(content).runInContext(context)
  const send = (action: string, payload: string) => {
    if (!receive) throw new Error("Missing content receiver")
    const reply = Promise.withResolvers<unknown>()
    const accepted = receive(
      { _tag: "lapel/Action", action, payload },
      { id: "demo" },
      reply.resolve,
    )
    return accepted ? reply.promise : undefined
  }
  expect(send("Article/Local", "2")).toBeUndefined()
  expect(document.title).toBe("")
  expect(await send("Article/Read", "2")).toEqual({ _tag: "Success", value: "3" })
  expect(document.title).toBe("private handler only")
  expect(await send("Article/Read", "2")).toEqual({ _tag: "Success", value: "4" })
  expect(await send("Article/Read", "-3")).toEqual({ _tag: "Failure", error: "-3" })
})

test("build copies a declared popup icon and preserves the last build when an icon is missing", async () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "icons-"))
  const publicDir = join(temp.path, "public")
  const outdir = join(temp.path, "dist")
  const options = { outdir, publicDir }
  const icon = "icons/small.png"
  // A solid 16 × 16 PNG.
  const bytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFUlEQVR4nGNgaEolDY1qGNUwfDUAAGq/5wFXrLtXAAAAAElFTkSuQmCC",
    "base64",
  )
  mkdirSync(join(publicDir, "icons"), { recursive: true })
  writeFileSync(join(publicDir, icon), bytes)
  await Effect.runPromise(build(extension(Panel, { 16: icon }), options))
  const manifest = readFileSync(join(outdir, "manifest.json"), "utf8")
  expect(JSON.parse(manifest).icons).toEqual({ 16: icon })
  expect(readFileSync(join(outdir, icon))).toEqual(bytes)

  const missing = build(extension(Panel, { 16: "icons/missing.png" }), options)
  const error = await Effect.runPromise(Effect.flip(missing))
  expect(error._tag).toBe("BuildError")
  expect(error.message).toContain("Missing public icon: icons/missing.png")
  expect(readFileSync(join(outdir, "manifest.json"), "utf8")).toBe(manifest)
  expect(readFileSync(join(outdir, icon))).toEqual(bytes)
})
