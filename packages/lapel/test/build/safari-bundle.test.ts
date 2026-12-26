import { expect, mock, test } from "bun:test"
import { mkdtempDisposableSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { createContext, Script } from "node:vm"
import { Effect } from "effect"
import { build } from "lapel/build"
import type { Menus, WebExtension } from "../../src/browser/platform.ts"
import fixture from "./safari/extension.ts"

test("Safari bundles a classic event page and injects a single gesture-bound copy receiver", async () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "safari-"))
  const outdir = join(temp.path, "dist")
  const graph = await Effect.runPromise(build(fixture, { outdir, target: "safari", package: true }))
  const read = (file: string) => readFileSync(join(outdir, file), "utf8")
  expect(JSON.parse(read("manifest.json"))).toEqual(graph.manifest)
  expect(graph.manifest.permissions).toEqual(["activeTab", "contextMenus", "scripting"])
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
  const content = classic("content/Page.js")
  const id = "safari-fixture"
  const dataset: Record<string, string> = {}
  type Listener = Parameters<WebExtension["runtime"]["onMessage"]["addListener"]>[0]
  const listeners: Listener[] = []
  const writeText = mock(async (_text: string) => {})
  const page = createContext({
    browser: { runtime: { id, onMessage: { addListener: (f: Listener) => listeners.push(f) } } },
    document: { documentElement: { dataset }, hasFocus: () => true },
    isSecureContext: true,
    navigator: { clipboard: { writeText } },
  })
  content.runInContext(page)
  content.runInContext(page)
  expect(listeners).toHaveLength(1)
  const [receive] = listeners
  if (!receive) throw new Error("Content listener was not installed")
  const request = { _tag: "lapel/Action", action: "Page/Copy", payload: null }
  expect(receive(request, { id: "other" }, () => {})).toBeUndefined()
  expect(writeText).not.toHaveBeenCalled()
  function copy(message: unknown) {
    const reply = Promise.withResolvers<unknown>()
    expect(receive?.(message, { id }, reply.resolve)).toBe(true)
    return reply.promise
  }

  const installed = mock<WebExtension["runtime"]["onInstalled"]["addListener"]>(() => {})
  const clicked = mock<Menus["onClicked"]["addListener"]>(() => {})
  const created = Promise.withResolvers<string>()
  const badge = Promise.withResolvers<string>()
  const removeAll = mock(async () => {})
  const executeScript = mock<WebExtension["scripting"]["executeScript"]>(async () => [
    { frameId: 7, documentId: "selected-document" },
  ])
  const sendMessage = mock<WebExtension["tabs"]["sendMessage"]>((_, message) => copy(message))
  worker.runInNewContext({
    browser: {
      runtime: { onInstalled: { addListener: installed } },
      commands: { onCommand: { addListener: () => {} } },
      contextMenus: {
        onClicked: { addListener: clicked },
        removeAll,
        create: ({ id }: { id: string }, done: () => void) => {
          done()
          created.resolve(id)
        },
      },
      scripting: { executeScript },
      tabs: { sendMessage },
      action: { setBadgeText: async ({ text }: { text: string }) => badge.resolve(text) },
    },
  })
  const install = installed.mock.calls[0]?.[0]
  const click = clicked.mock.calls[0]?.[0]
  if (!install || !click) throw new Error("Missing Safari menu listeners")
  install()
  expect(await created.promise).toBe("copy-menu")
  expect(removeAll).toHaveBeenCalledTimes(1)
  click({ menuItemId: "copy-menu", frameId: 7 }, { id: 42 })
  expect(await badge.promise).toBe("")
  expect(executeScript).toHaveBeenCalledWith({
    target: { tabId: 42, frameIds: [7] },
    files: ["content/Page.js"],
    world: "ISOLATED",
  })
  expect(sendMessage.mock.calls).toEqual([[42, request, { documentId: "selected-document" }]])
  expect(dataset).toEqual({ lapelCount: "1", lapelCopy: "copied" })
  expect(writeText.mock.calls).toEqual([["Lapel Safari fixture"]])

  writeText.mockRejectedValueOnce(new Error("Gesture expired"))
  expect(await copy(request)).toEqual({
    _tag: "Failure",
    error: { _tag: "ClipboardError", reason: "WriteFailed" },
  })
  expect(dataset).toEqual({ lapelCount: "2", lapelCopy: "WriteFailed" })
  expect(writeText).toHaveBeenCalledTimes(2)
})
