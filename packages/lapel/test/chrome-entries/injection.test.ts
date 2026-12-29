import { afterEach, expect, mock, test, vi } from "bun:test"
import type { Sender } from "../../src/chrome/channel.ts"
import { installInjection } from "../../src/chrome/injection.ts"

afterEach(() => vi.unstubAllGlobals())

type Listener = (
  message: unknown,
  sender: Sender,
  respond: (injected: boolean) => void,
) => true | undefined

const request = { _tag: "lapel/Activate", script: "Reader" }
const sender = {
  id: "extension",
  url: "https://example.test/read/1",
  origin: "https://example.test",
  frameId: 0,
  documentId: "active",
  documentLifecycle: "active",
  tab: { id: 3, incognito: false, url: "https://example.test/read/2" },
}

function worker() {
  let listener: Listener | undefined
  const executeScript = mock(async (_injection: object): Promise<object[]> => [
    { documentId: "active", frameId: 0 },
  ])
  const runtime = {
    id: "extension",
    onMessage: {
      addListener: (added: Listener) => {
        listener = added
      },
    },
  }
  vi.stubGlobal("chrome", { runtime, scripting: { executeScript } })
  installInjection([
    { id: "Reader", file: "content/Reader.full.js", matches: ["https://example.test/read/*"] },
  ])
  const send = (message: unknown, from: Sender) => {
    const reply = Promise.withResolvers<boolean>()
    if (!listener) throw new Error("Listener was not installed synchronously")
    return listener(message, from, reply.resolve) ? reply.promise : undefined
  }
  return { send, executeScript, runtime }
}

test("the worker injects only the packaged file, into only the document that asked", async () => {
  const { send, executeScript } = worker()
  expect(await send(request, sender)).toBe(true)
  // Chrome withholds the lifecycle and the tab's URL in some versions and grants.
  const { documentLifecycle: _, ...plain } = sender
  expect(await send(request, { ...plain, tab: { id: 3, incognito: true } })).toBe(true)
  expect(executeScript).toHaveBeenCalledTimes(2)
  expect(executeScript).toHaveBeenLastCalledWith({
    target: { tabId: 3, documentIds: ["active"] },
    files: ["content/Reader.full.js"],
    world: "ISOLATED",
    injectImmediately: true,
  })
})

test("another extension, frame, page or document state cannot request a script", () => {
  const { send, executeScript, runtime } = worker()
  const { documentId: _, ...anonymous } = sender
  const { tab: __, ...untabbed } = sender
  for (const from of [
    {},
    { ...sender, id: "other" },
    { ...sender, frameId: 1 },
    { ...sender, url: "https://example.test/private" },
    { ...sender, url: "not a url" },
    { ...sender, url: "https://other.test/read/1", origin: "https://other.test" },
    { ...sender, origin: "https://other.test" },
    { ...sender, documentLifecycle: "prerender" },
    { ...sender, documentLifecycle: "pending_deletion" },
    { ...sender, documentId: "" },
    { ...sender, tab: { ...sender.tab, url: "https://example.test/private" } },
    { ...sender, tab: { ...sender.tab, url: "https://other.test/read/2" } },
    { ...sender, tab: { id: -1, incognito: false } },
    { ...sender, tab: { id: 3 } },
    anonymous,
    untabbed,
  ]) {
    expect(send(request, from)).toBeUndefined()
  }
  for (const message of [
    null,
    "lapel/Activate",
    { _tag: "lapel/Activate" },
    { ...request, script: "Other" },
    { ...request, script: "constructor" },
    { ...request, file: "content/Other.js" },
    { ...request, _tag: "lapel/Worker" },
  ]) {
    expect(send(message, sender)).toBeUndefined()
  }
  runtime.id = ""
  expect(send(request, { ...sender, id: "" })).toBeUndefined()
  expect(executeScript).not.toHaveBeenCalled()
})

test("a failed or misplaced injection reports failure without another attempt", async () => {
  const { send, executeScript } = worker()
  const log = vi.spyOn(console, "log").mockImplementation(() => {})
  try {
    for (const result of [
      [],
      [{ documentId: "next" }],
      [{ documentId: "active" }, { documentId: "active" }],
      [{ documentId: "active", error: { message: "threw" } }],
    ]) {
      executeScript.mockResolvedValueOnce(result)
      expect(await send(request, sender)).toBe(false)
    }
    executeScript.mockRejectedValueOnce(new Error("No document with id active"))
    expect(await send(request, sender)).toBe(false)
    expect(executeScript).toHaveBeenCalledTimes(5)
  } finally {
    log.mockRestore()
  }
})
