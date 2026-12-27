import { expect, mock, test } from "bun:test"
import { mkdtempDisposableSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { createContext, Script } from "node:vm"
import { Extension } from "@lapeljs/core"
import * as Browser from "@lapeljs/core/browser"
import { build } from "@lapeljs/core/build"
import * as Chrome from "@lapeljs/core/chrome"
import * as Firefox from "@lapeljs/core/firefox"
import * as Safari from "@lapeljs/core/safari"
import { Effect } from "effect"
import type { Menus, WebExtension } from "../../src/browser/platform.ts"
import { archive } from "../../src/cli/archive.ts"
import fixture from "./safari/extension.ts"
import { Methods } from "./safari-actions.ts"

test("only Safari worker actions get invocation scripts, including case-distinct names", async () => {
  const project = Extension.make(
    "Routes",
    {
      name: "Routes",
      version: "1.0.0",
      targets: [
        Chrome.Target(),
        Firefox.Target({ id: "routes@lapel.example", dataCollection: { required: ["none"] } }),
        Safari.Target(),
      ],
    },
    Effect.all([
      Browser.Command("first", { description: "First" }, Methods.Mark),
      Browser.Command("second", { description: "Second" }, Methods.mark),
    ]),
  )
  using temp = mkdtempDisposableSync(join(import.meta.dir, "safari-"))
  for (const target of ["safari", "chrome", "firefox"] as const) {
    const outdir = join(temp.path, target)
    const graph = await Effect.runPromise(build(project, { outdir, target, package: true }))
    const files = await new Bun.Archive(Bun.file(archive(outdir, graph.manifest))).files()
    const invocations =
      target === "safari"
        ? ["content/invoke/Methods/Mark.js", "content/invoke/Methods/mark.1.js"]
        : []
    expect(graph.commands.flatMap(({ invocation }) => invocation ?? [])).toEqual(invocations)
    expect([...files.keys()].sort()).toEqual([
      "content/Methods.js",
      ...invocations,
      "manifest.json",
      "worker.js",
    ])
    if (target !== "safari") {
      for (const file of files.values())
        expect(await file.text()).not.toMatch(/lapel:direct:|lapel\/DirectReply/)
    }
  }
})

test("Safari bundles a classic event page and injects a single gesture-bound copy receiver", async () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "safari-"))
  const outdir = join(temp.path, "dist")
  const graph = await Effect.runPromise(build(fixture, { outdir, target: "safari", package: true }))
  const read = (file: string) => readFileSync(join(outdir, file), "utf8")
  expect(JSON.parse(read("manifest.json"))).toEqual(graph.manifest)
  expect(graph.manifest.permissions).toEqual(["activeTab", "contextMenus", "scripting"])
  const invocation = "content/invoke/Page/Copy.js"
  expect(graph.commands[0]?.invocation).toBe(invocation)
  expect(graph.menus[0]?.invocation).toBe(invocation)
  const zip = archive(outdir, graph.manifest)
  const files = await new Bun.Archive(Bun.file(zip)).files()
  expect([...files.keys()].sort()).toEqual([
    "content/Page.js",
    invocation,
    "manifest.json",
    "worker.js",
  ])
  expect(await files.get(invocation)?.text()).toEqual(read(invocation))
  expect(graph.bindings).toContainEqual({
    from: "Page/Copy",
    operation: "use",
    to: "Clipboard/write",
    host: "content",
    field: "Copy.uses.write",
    requiresUserGesture: true,
  })

  function classic(file: string) {
    const code = read(file)
    expect(code).not.toMatch(/\bchrome\.|chrome:\/\/|import\.meta|file:\/\/|LAPEL_ENTRY_LOAD/)
    expect(code).not.toContain(import.meta.dir)
    return new Script(code)
  }
  const worker = classic("worker.js")
  const id = "safari-fixture"
  const dataset: Record<string, string> = {}
  type Listener = Parameters<WebExtension["runtime"]["onMessage"]["addListener"]>[0]
  const listeners: Listener[] = []
  const writeText = mock(async (_text: string) => {})
  const page = createContext({
    crypto,
    setTimeout,
    clearTimeout,
    browser: { runtime: { id, onMessage: { addListener: (f: Listener) => listeners.push(f) } } },
    document: { documentElement: { dataset }, hasFocus: () => true },
    isSecureContext: true,
    navigator: { clipboard: { writeText } },
  })
  let created = Promise.withResolvers<string>()
  let badge = Promise.withResolvers<string>()
  const removeAll = mock(async () => {})
  const create = mock<Menus["create"]>(({ id }, done) => {
    done()
    created.resolve(id)
    return id
  })
  const writesAtInjection: number[] = []
  const executeScript = mock<WebExtension["scripting"]["executeScript"]>(
    async ({ target, files }) => {
      const results = files.map((file) => ({
        frameId: target.frameIds[0] ?? -1,
        documentId: "selected-document",
        result: classic(file).runInContext(page),
      }))
      writesAtInjection.push(writeText.mock.calls.length)
      return results
    },
  )
  const replies: unknown[] = []
  const sendMessage = mock<WebExtension["tabs"]["sendMessage"]>(async (_, message) => {
    const reply = Promise.withResolvers<unknown>()
    for (const listener of listeners) {
      if (listener(message, { id }, reply.resolve)) {
        const value = await reply.promise
        replies.push(value)
        return value
      }
    }
    throw new Error("No receiver for the invocation receipt")
  })
  function startEventPage() {
    const installed = mock<WebExtension["runtime"]["onInstalled"]["addListener"]>(() => {})
    const clicked = mock<Menus["onClicked"]["addListener"]>(() => {})
    const commanded = mock<WebExtension["commands"]["onCommand"]["addListener"]>(() => {})
    worker.runInNewContext({
      queueMicrotask,
      browser: {
        runtime: { onInstalled: { addListener: installed } },
        commands: { onCommand: { addListener: commanded } },
        contextMenus: { onClicked: { addListener: clicked }, removeAll, create },
        scripting: { executeScript },
        tabs: { sendMessage },
        action: { setBadgeText: async ({ text }: { text: string }) => badge.resolve(text) },
      },
    })
    expect(installed).not.toHaveBeenCalled()
    expect(clicked).toHaveBeenCalledTimes(1)
    expect(commanded).toHaveBeenCalledTimes(1)
    const click = clicked.mock.calls[0]?.[0]
    const command = commanded.mock.calls[0]?.[0]
    if (!click || !command) throw new Error("Missing Safari listeners")
    return { click, command }
  }
  startEventPage()
  expect(await created.promise).toBe("copy-menu")
  expect(removeAll).toHaveBeenCalledTimes(1)
  expect(create).toHaveBeenCalledTimes(1)

  // A click on a surviving item can wake the event page. Dispatch must not
  // wait for menu replacement and lose the gesture, or drop the next command.
  created = Promise.withResolvers<string>()
  const removing = Promise.withResolvers<void>()
  removeAll.mockReturnValueOnce(removing.promise)
  const { click, command } = startEventPage()
  click({ menuItemId: "copy-menu", frameId: 7 }, { id: 42 })
  expect(await badge.promise).toBe("")
  expect(executeScript).toHaveBeenCalledWith({
    target: { tabId: 42, frameIds: [7] },
    files: ["content/Page.js", invocation],
    world: "ISOLATED",
  })
  expect(sendMessage.mock.calls).toEqual([
    [
      42,
      {
        _tag: "lapel/DirectReply",
        action: "Page/Copy",
        token: expect.stringMatching(/^[a-f0-9]{32}$/),
      },
      { documentId: "selected-document" },
    ],
  ])
  expect(replies).toEqual([{ _tag: "Success", value: null }])
  const listenerCount = listeners.length
  expect(dataset).toEqual({ lapelCount: "1", lapelCopy: "copied" })
  expect(writeText.mock.calls).toEqual([["Lapel Safari fixture"]])

  badge = Promise.withResolvers<string>()
  writeText.mockRejectedValueOnce(new Error("Gesture expired"))
  command("copy-sample", { id: 42 })
  expect(await badge.promise).toBe("!")
  expect(replies[1]).toEqual({
    _tag: "Failure",
    error: { _tag: "ClipboardError", reason: "WriteFailed" },
  })
  expect(dataset).toEqual({ lapelCount: "2", lapelCopy: "WriteFailed" })
  expect(listeners).toHaveLength(listenerCount)
  expect(writesAtInjection).toEqual([1, 2])
  expect(executeScript).toHaveBeenCalledTimes(2)
  expect(sendMessage).toHaveBeenCalledTimes(2)
  expect(writeText).toHaveBeenCalledTimes(2)
  expect(removeAll).toHaveBeenCalledTimes(2)
  expect(create).toHaveBeenCalledTimes(1)
  removing.resolve()
  expect(await created.promise).toBe("copy-menu")
  expect(create).toHaveBeenCalledTimes(2)
})
