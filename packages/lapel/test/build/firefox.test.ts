import { expect, mock, test } from "bun:test"
import { mkdtempDisposableSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { createContext, Script } from "node:vm"
import { Effect } from "effect"
import * as Browser from "../../src/browser/index.ts"
import type { Menus, WebExtension } from "../../src/browser/platform.ts"
import { build } from "../../src/build/index.ts"
import * as Extension from "../../src/extension.ts"
import * as Firefox from "../../src/firefox/index.ts"
import { Mark } from "./page.ts"

const extension = Extension.make(
  "Editor",
  { name: "Editor", version: "1", targets: [Firefox.Target({ id: "editor@lapel.example" })] },
  Effect.all([
    Browser.Command("mark-page", { description: "Mark page" }, Mark),
    Browser.ContextMenu("mark-frame", { title: "Mark frame", contexts: ["frame"] }, Mark),
  ]),
)

function event<E>() {
  type Listener = E extends { addListener(listener: infer L): void } ? L : never
  const listeners: Listener[] = []
  return {
    addListener: (listener: Listener) => listeners.push(listener),
    listener() {
      if (listeners.length !== 1 || !listeners[0])
        throw new Error("Expected one synchronous listener")
      return listeners[0]
    },
  }
}

test("Firefox event page installs menu and command routes and sends only to the injected document", async () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "firefox-"))
  const outdir = join(temp.path, "dist")
  const graph = await Effect.runPromise(build(extension, { outdir, target: "firefox" }))
  expect(graph.manifest.background).toEqual({ scripts: ["worker.js"] })
  const read = (file: string) => readFileSync(join(outdir, file), "utf8")
  const worker = read("worker.js")
  const content = read("content/Page.js")
  for (const code of [worker, content]) {
    expect(code).not.toMatch(/\bchrome\.|chrome:\/\/|import\.meta|file:\/\//)
    expect(code).not.toContain(import.meta.dir)
  }
  const onMessage = event<WebExtension["runtime"]["onMessage"]>()
  const id = "editor@lapel.example"
  const document = { title: "" }
  const page = createContext({ browser: { runtime: { id, onMessage } }, document })
  const script = new Script(content)
  script.runInContext(page)
  script.runInContext(page)
  const receive = onMessage.listener()

  const onCommand = event<WebExtension["commands"]["onCommand"]>()
  const onInstalled = event<WebExtension["runtime"]["onInstalled"]>()
  const onClicked = event<Menus["onClicked"]>()
  const created = Promise.withResolvers<void>()
  const removeAll = mock(async () => {})
  const create = mock<Menus["create"]>((item, callback) => {
    callback()
    created.resolve()
    return item.id
  })
  const executeScript = mock<WebExtension["scripting"]["executeScript"]>(async ({ target }) =>
    target.frameIds.map((frameId) => ({ frameId, documentId: `doc-${frameId}` })),
  )
  const sendMessage = mock<WebExtension["tabs"]["sendMessage"]>(async (_, request) => {
    const reply = Promise.withResolvers<unknown>()
    if (!receive(request, { id }, reply.resolve)) throw new Error("Message was not accepted")
    return reply.promise
  })
  let badge = Promise.withResolvers<string>()
  const browser = {
    runtime: { onInstalled },
    commands: { onCommand },
    menus: { onClicked, removeAll, create },
    action: { setBadgeText: async ({ text }: { text: string }) => badge.resolve(text) },
    scripting: { executeScript },
    tabs: { sendMessage },
  }
  new Script(worker).runInContext(createContext({ browser }))
  const command = onCommand.listener()
  const click = onClicked.listener()
  expect(removeAll).not.toHaveBeenCalled()
  onInstalled.listener()()
  await created.promise
  expect(removeAll).toHaveBeenCalledTimes(1)
  expect(create.mock.calls[0]?.[0]).toEqual({
    id: "mark-frame",
    title: "Mark frame",
    contexts: ["frame"],
  })

  click({ menuItemId: "mark-frame", frameId: 8 }, { id: 51 })
  expect(await badge.promise).toBe("")
  expect(executeScript.mock.calls[0]?.[0]).toEqual({
    target: { tabId: 51, frameIds: [8] },
    files: ["content/Page.js"],
    world: "ISOLATED",
  })
  expect(sendMessage.mock.calls[0]?.[2]).toEqual({ documentId: "doc-8" })
  badge = Promise.withResolvers<string>()
  command("mark-page", { id: 78 })
  expect(await badge.promise).toBe("")
  expect(sendMessage.mock.calls[1]?.[0]).toBe(78)
  expect(sendMessage.mock.calls[1]?.[2]).toEqual({ documentId: "doc-0" })
  expect(document.title).toBe("content module loaded marked marked")

  badge = Promise.withResolvers<string>()
  click({ menuItemId: "mark-frame", frameUrl: "https://frame.example" }, { id: 51 })
  expect(await badge.promise).toBe("!")
  expect(executeScript).toHaveBeenCalledTimes(2)

  for (const error of [new Error("script failed"), undefined]) {
    badge = Promise.withResolvers<string>()
    executeScript.mockResolvedValueOnce([{ frameId: 0, documentId: "doc-0", error }])
    command("mark-page", { id: 78 })
    expect(await badge.promise).toBe("!")
  }
  expect(executeScript).toHaveBeenCalledTimes(4)
  expect(sendMessage).toHaveBeenCalledTimes(2)

  badge = Promise.withResolvers<string>()
  sendMessage.mockRejectedValueOnce(new Error("Document navigated"))
  command("mark-page", { id: 78 })
  expect(await badge.promise).toBe("!")
  expect(executeScript).toHaveBeenCalledTimes(5)
  expect(sendMessage).toHaveBeenCalledTimes(3)
  expect(document.title).toBe("content module loaded marked marked")
})
