import { afterEach, expect, mock, spyOn, test } from "bun:test"
import { Effect, Schema } from "effect"
import { Bindings, resolve } from "../../src/binding.ts"
import { installContent } from "../../src/browser/content.ts"
import { dispatchContent } from "../../src/browser/dispatch.ts"
import { installTrace } from "../../src/browser/trace.ts"
import { installWorker } from "../../src/browser/worker.ts"
import * as Chrome from "../../src/chrome/index.ts"
import { tracePrefix } from "../../src/cli/trace-protocol.ts"
import { Action } from "../../src/index.ts"
import type { Endpoint, Request } from "../../src/protocol.ts"
import { directInvocation, directKey, installDirect } from "../../src/safari/direct.ts"

const route = { name: "mark", action: "Page.Mark", file: "content/Page.js" }
const request: Request = { _tag: "lapel/Action", action: route.action, payload: null }
const sender = { id: "test-extension" }
const document = { frameId: 0, documentId: "original" }
const originalChrome = Object.getOwnPropertyDescriptor(globalThis, "chrome")

afterEach(() => {
  if (originalChrome) Object.defineProperty(globalThis, "chrome", originalChrome)
  else Reflect.deleteProperty(globalThis, "chrome")
})

type Receiver = (
  message: unknown,
  from: chrome.runtime.MessageSender,
  respond: (reply: unknown) => void,
) => boolean | undefined
type Shortcut = (name: string, tab?: Pick<chrome.tabs.Tab, "id">) => void

function browser({
  executeScript = async () => [document],
  sendMessage = async () => {
    throw new Error("Unexpected message")
  },
}: {
  executeScript?: (target: chrome.scripting.ScriptInjection<[], unknown>) => Promise<unknown>
  sendMessage?: (
    tabId: number,
    message: unknown,
    options: chrome.tabs.MessageSendOptions,
  ) => Promise<unknown>
} = {}) {
  const receivers: Receiver[] = []
  const commands: Shortcut[] = []
  const scripting = { executeScript: mock(executeScript) }
  const tabs = { sendMessage: mock(sendMessage) }
  Object.defineProperty(globalThis, "chrome", {
    configurable: true,
    value: {
      runtime: {
        ...sender,
        onMessage: { addListener: (handle: Receiver) => receivers.push(handle) },
      },
      action: { setBadgeText: async () => {} },
      commands: { onCommand: { addListener: (handle: Shortcut) => commands.push(handle) } },
      scripting,
      tabs,
    },
  })
  return { receivers, commands, ...scripting, ...tabs }
}

test("commands inject into the supplied tab and address only the injected document", async () => {
  const sent = Promise.withResolvers<void>()
  const { commands, executeScript, sendMessage } = browser({
    sendMessage: async () => {
      sent.resolve()
      return { _tag: "Success", value: null }
    },
  })
  installWorker([route])
  const [command] = commands
  if (!command) throw new Error("Command listener was not installed synchronously")
  command("other", { id: 23 })
  command(route.name, { id: 42 })
  await sent.promise
  expect(executeScript).toHaveBeenCalledTimes(1)
  expect(executeScript).toHaveBeenCalledWith({
    target: { tabId: 42, frameIds: [0] },
    files: [route.file],
    world: "ISOLATED",
  })
  expect(sendMessage).toHaveBeenCalledWith(42, request, { documentId: "original" })
})

test("navigation during dispatch never retries or redirects to a replacement document", async () => {
  const cause = new Error("The receiving end does not exist")
  const { executeScript, sendMessage } = browser({
    sendMessage: async () => {
      throw cause
    },
  })
  expect(await Effect.runPromise(Effect.flip(dispatchContent(42, route, null)))).toMatchObject({
    _tag: "TransportError",
    stage: "send",
    cause,
  })
  expect(executeScript).toHaveBeenCalledTimes(1)
  expect(sendMessage).toHaveBeenCalledTimes(1)
  expect(sendMessage).toHaveBeenCalledWith(42, request, { documentId: "original" })
})

test("absent tab, denied injection, or absent document cannot send a message", async () => {
  const { sendMessage, executeScript } = browser({
    executeScript: async () => {
      throw new Error("Cannot access this page")
    },
  })
  const failure = (tabId?: number) =>
    Effect.runPromise(Effect.flip(dispatchContent(tabId, route, null)))
  expect(await failure()).toMatchObject({ stage: "tab" })
  expect(await failure(-1)).toMatchObject({ stage: "tab" })
  expect(executeScript).not.toHaveBeenCalled()
  expect(await failure(42)).toMatchObject({ stage: "inject" })
  for (const results of [
    undefined,
    [],
    [{ frameId: 0 }],
    [{ ...document, frameId: 1 }],
    [document, document],
  ]) {
    executeScript.mockResolvedValueOnce(results)
    expect(await failure(42)).toMatchObject({ stage: "document" })
  }
  expect(sendMessage).not.toHaveBeenCalled()
})

test("a typed invocation rejects malformed inputs before injection and never replays a bad reply", async () => {
  const { executeScript, sendMessage } = browser()
  const data = Schema.Struct({ index: Schema.NumberFromString })
  const Page = Chrome.ContentScript("Page", {
    entry: "./page.ts",
    world: "isolated",
    injection: "on-demand",
    actions: { Read: Action.make({ payload: data, success: data, error: data }) },
  })
  const { read } = Effect.runSync(
    Effect.provideService(resolve({ read: Page.Read }, "popup"), Bindings, {
      mode: "live",
      host: "popup",
      tab: Effect.succeed(42),
      allowed: new Set(["Client/Page/Read"]),
    }),
  )
  const invalid = { index: 4, extra: true }
  expect(await Effect.runPromise(Effect.flip(read(invalid)))).toMatchObject({
    _tag: "TransportError",
    stage: "request",
  })
  expect(executeScript).not.toHaveBeenCalled()
  const value = { index: "4", extra: true }
  for (const reply of [
    { _tag: "Success", value },
    { _tag: "Failure", error: value },
  ]) {
    sendMessage.mockResolvedValueOnce(reply)
    expect(await Effect.runPromise(Effect.flip(read({ index: 4 })))).toMatchObject({
      _tag: "TransportError",
      stage: "reply",
    })
  }
  expect(executeScript).toHaveBeenCalledTimes(2)
  expect(sendMessage).toHaveBeenCalledTimes(2)
  expect(sendMessage).toHaveBeenCalledWith(
    42,
    { _tag: "lapel/Action", action: "Page/Read", payload: { index: "4" } },
    { documentId: "original" },
  )
})

test("JSON cannot turn an invalid numeric argument into a void invocation", async () => {
  const { executeScript } = browser()
  for (const payload of [NaN, Infinity]) {
    expect(await Effect.runPromise(Effect.flip(dispatchContent(42, route, payload)))).toMatchObject(
      {
        _tag: "TransportError",
        stage: "request",
      },
    )
  }
  expect(executeScript).not.toHaveBeenCalled()
})

test("malformed replies cannot be mistaken for action results", async () => {
  const { sendMessage } = browser()
  for (const invalid of [
    null,
    {},
    { _tag: "Success" },
    { _tag: "Failure" },
    { _tag: "Defect", message: 42 },
    { _tag: "Success", value: null, error: "unexpected" },
  ]) {
    sendMessage.mockResolvedValueOnce(invalid)
    expect(await Effect.runPromise(Effect.flip(dispatchContent(42, route, null)))).toMatchObject({
      _tag: "TransportError",
      stage: "reply",
    })
  }
})

test("dispatch forwards payloads and preserves declared failures separately from defects", async () => {
  const { sendMessage } = browser()
  const payload = { selection: "hello" }
  const dispatch = dispatchContent(42, route, payload)
  sendMessage.mockResolvedValueOnce({ _tag: "Success", value: 0 })
  expect(await Effect.runPromise(dispatch)).toBe(0)
  expect(sendMessage).toHaveBeenCalledWith(42, { ...request, payload }, { documentId: "original" })
  sendMessage.mockResolvedValueOnce({ _tag: "Failure", error: { reason: "empty" } })
  expect(await Effect.runPromise(Effect.flip(dispatch))).toMatchObject({
    _tag: "ActionFailure",
    error: { reason: "empty" },
  })
  sendMessage.mockResolvedValueOnce({ _tag: "Defect", message: "Invalid payload" })
  expect(await Effect.runPromise(Effect.flip(dispatch))).toMatchObject({
    _tag: "ActionDefect",
    message: "Invalid payload",
  })
})

test("each receiver owns only its actions, checks sender and input, and survives reinjection", async () => {
  const { receivers } = browser()
  const handle = mock<Endpoint["handle"]>((payload) =>
    Effect.succeed({ _tag: "Success", value: String(payload) }),
  )
  const id = crypto.randomUUID()
  const endpoint = { id: route.action, handle }
  installContent(id, [endpoint])
  installContent(id, [endpoint])
  installContent(crypto.randomUUID(), [{ ...endpoint, id: "Other.Read" }])
  expect(receivers).toHaveLength(2)
  const [receive, other] = receivers
  if (!receive || !other) throw new Error("Missing receivers")
  const reply = Promise.withResolvers<unknown>()
  expect(other(request, sender, reply.resolve)).toBeUndefined()
  expect(receive(request, { id: "foreign" }, reply.resolve)).toBeUndefined()
  expect(receive(request, {}, reply.resolve)).toBeUndefined()
  expect(
    receive({ _tag: request._tag, action: route.action }, sender, reply.resolve),
  ).toBeUndefined()
  expect(receive({ ...request, _tag: "other" }, sender, reply.resolve)).toBeUndefined()
  expect(handle).not.toHaveBeenCalled()
  expect(receive({ ...request, payload: 42 }, sender, reply.resolve)).toBe(true)
  expect(await reply.promise).toEqual({ _tag: "Success", value: "42" })
  expect(handle).toHaveBeenCalledTimes(1)
})

const directRoute = { ...route, action: "Page/Copy", invocation: "content/invoke/Page/Copy.js" }

function directEndpoint(handle: Endpoint["handle"]) {
  const { receivers } = browser()
  const id = crypto.randomUUID()
  const { action } = directRoute
  const endpoints = [
    { id: action, handle },
    { id: "Page/PopupOnly", handle },
  ]
  installDirect(id, new Map(endpoints.map((endpoint) => [endpoint.id, endpoint])), [action])
  installDirect(id, new Map(), [])
  expect(receivers).toHaveLength(1)
  const [receive] = receivers
  const invoke = Reflect.get(globalThis, Symbol.for(directKey(id)))
  if (typeof invoke !== "function" || !receive) throw new Error("Missing direct invocation")
  return { invoke, receive }
}

test("a direct Safari command starts immediately and each receipt claims just its own reply", async () => {
  const pending = Promise.withResolvers<void>()
  const handle = mock<Endpoint["handle"]>(() => Effect.die(new Error("private text")))
  handle.mockImplementationOnce(() =>
    Effect.promise(() => pending.promise).pipe(
      Effect.as({ _tag: "Success", value: null } as const),
    ),
  )
  const { invoke, receive } = directEndpoint(handle)
  expect(invoke("Page/PopupOnly")).toBeUndefined()
  expect(handle).not.toHaveBeenCalled()
  const receipt = invoke(directRoute.action)
  expect(handle.mock.calls).toEqual([[null]])
  const other = invoke(directRoute.action)
  expect(receipt.token).not.toBe(other.token)
  const first = Promise.withResolvers<unknown>()
  const second = Promise.withResolvers<unknown>()
  expect(receive(receipt, { id: "foreign" }, first.resolve)).toBeUndefined()
  expect(receive({ ...receipt, extra: true }, sender, first.resolve)).toBeUndefined()
  expect(receive({ ...receipt, action: "Other" }, sender, first.resolve)).toBeUndefined()
  expect(receive(receipt, sender, first.resolve)).toBe(true)
  expect(receive(receipt, sender, second.resolve)).toBeUndefined()
  expect(receive(other, sender, second.resolve)).toBe(true)
  expect(await second.promise).toEqual({
    _tag: "Defect",
    message: "Content action failed unexpectedly",
  })
  pending.resolve()
  expect(await first.promise).toEqual({ _tag: "Success", value: null })
  expect(handle).toHaveBeenCalledTimes(2)
})

test("Safari reserves each reply before reentrant calls and releases expired receipts", () => {
  const handle = mock<Endpoint["handle"]>(() => Effect.succeed({ _tag: "Success", value: null }))
  const { invoke, receive } = directEndpoint(handle)
  const pending = Array.from({ length: 63 }, () => invoke(directRoute.action))
  let nested: unknown = "not attempted"
  handle.mockImplementationOnce(() => {
    nested = invoke(directRoute.action)
    return Effect.succeed({ _tag: "Success", value: null })
  })
  pending.push(invoke(directRoute.action))
  expect(nested).toBeUndefined()
  expect(invoke(directRoute.action)).toBeUndefined()
  expect(handle).toHaveBeenCalledTimes(64)
  const later = Date.now() + 31_000
  using clock = spyOn(Date, "now").mockReturnValue(later)
  for (const receipt of pending) expect(receive(receipt, sender, () => {})).toBeUndefined()
  expect(clock).toHaveBeenCalled()
  const current = invoke(directRoute.action)
  expect(receive(current, sender, () => {})).toBe(true)
})

test("Safari injects synchronously and collects the result from the original document", async () => {
  const receipt = { _tag: "lapel/DirectReply", action: directRoute.action, token: "1".repeat(32) }
  const sent = Promise.withResolvers<void>()
  const { commands, executeScript, sendMessage } = browser({
    executeScript: async () => [document, { ...document, result: receipt }],
    sendMessage: async () => {
      sent.resolve()
      return { _tag: "Success", value: null }
    },
  })
  installWorker([directRoute], [], directInvocation)
  commands[0]?.(directRoute.name, { id: 42 })
  expect(executeScript.mock.calls).toEqual([
    [
      {
        target: { tabId: 42, frameIds: [0] },
        files: [directRoute.file, directRoute.invocation],
        world: "ISOLATED",
      },
    ],
  ])
  await sent.promise
  expect(sendMessage.mock.calls).toEqual([[42, receipt, { documentId: "original" }]])
})

test("a direct injection rejects mismatched documents, script errors and malformed receipts without retry", async () => {
  const receipt = { _tag: "lapel/DirectReply", action: directRoute.action, token: "1".repeat(32) }
  const done = { ...document, result: receipt }
  const { executeScript, sendMessage } = browser()
  const dispatch = dispatchContent(42, directRoute, null, 0, directInvocation)
  for (const invalid of [
    dispatchContent(42, directRoute, "unexpected payload", 0, directInvocation),
    dispatchContent(42, directRoute, null),
    dispatchContent(42, route, null, 0, directInvocation),
  ]) {
    expect(await Effect.runPromise(Effect.flip(invalid))).toMatchObject({ stage: "request" })
  }
  expect(executeScript).not.toHaveBeenCalled()
  const fail = (results: unknown) => {
    executeScript.mockResolvedValueOnce(results)
    return Effect.runPromise(Effect.flip(dispatch))
  }
  for (const results of [
    [done],
    [document, done, done],
    [{ ...document, frameId: 1 }, done],
    [document, { ...done, documentId: "replaced" }],
  ]) {
    expect(await fail(results)).toMatchObject({ stage: "document" })
  }
  expect(await fail([{ ...document, error: undefined }, done])).toMatchObject({ stage: "inject" })
  for (const result of [
    null,
    { ...receipt, token: "bad" },
    { ...receipt, action: "Other" },
    { ...receipt, extra: true },
  ]) {
    expect(await fail([done, { ...document, result }])).toMatchObject({ stage: "reply" })
  }
  expect(sendMessage).not.toHaveBeenCalled()
  executeScript.mockClear()
  expect(await fail([document, done])).toMatchObject({ stage: "send" })
  expect(executeScript).toHaveBeenCalledTimes(1)
  expect(sendMessage).toHaveBeenCalledTimes(1)
})

test("direct content actions root their own redacted development trace", async () => {
  const { action } = directRoute
  const previous = Object.getOwnPropertyDescriptor(globalThis, "__LAPEL_TRACE__")
  const events: string[] = []
  using output = spyOn(console, "debug").mockImplementation((line: string) => {
    events.push(line.slice(tracePrefix.length))
  })
  try {
    const trace = installTrace({ host: "content", revision: "1".repeat(64) })
    globalThis.__LAPEL_TRACE__ = trace
    const handle: Endpoint["handle"] = () =>
      trace.observe(
        "binding",
        "Clipboard/write",
        Effect.succeed({ _tag: "Failure", error: "private text" }),
      )
    const { invoke, receive } = directEndpoint(handle)
    const receipt = invoke(action)
    const response = Promise.withResolvers<unknown>()
    expect(receive(receipt, sender, response.resolve)).toBe(true)
    expect(await response.promise).toEqual({ _tag: "Failure", error: "private text" })
    expect(events.join("")).not.toContain(receipt.token)
    expect(output).toHaveBeenCalled()
    expect(events.join("")).not.toContain("private text")
    const run = events.slice(1).map((line) => JSON.parse(line))
    expect(run.filter(({ root }) => root)).toMatchObject([
      { host: "content", kind: "action", event: "started", id: action },
    ])
    expect(run.at(-1)).toMatchObject({ event: "failed", reason: "Failure" })
    expect(new Set(run.map(({ trace }) => trace)).size).toBe(1)
  } finally {
    if (previous) Object.defineProperty(globalThis, "__LAPEL_TRACE__", previous)
    else Reflect.deleteProperty(globalThis, "__LAPEL_TRACE__")
  }
})

test("a thrown or dying endpoint returns a sanitized defect", async () => {
  const { receivers } = browser()
  const secret = new Error("private text")
  const handle = mock<Endpoint["handle"]>(() => Effect.die(secret))
  installContent(crypto.randomUUID(), [{ id: route.action, handle }])
  const [receive] = receivers
  if (!receive) throw new Error("Missing receiver")
  handle.mockImplementationOnce(() => {
    throw secret
  })
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = Promise.withResolvers<unknown>()
    expect(receive(request, sender, response.resolve)).toBe(true)
    expect(await response.promise).toEqual({
      _tag: "Defect",
      message: "Content action failed unexpectedly",
    })
  }
})

test("Chrome installs menus only on install/update and honors the clicked frame", async () => {
  const finished = Promise.withResolvers<void>()
  const { executeScript, sendMessage } = browser({
    executeScript: async () => [{ frameId: 17, documentId: "child" }],
    sendMessage: async () => ({ _tag: "Success", value: null }),
  })
  const events: string[] = []
  const create = mock((_props: unknown, complete: () => void) => {
    events.push("create")
    complete()
  })
  type Click = (info: Partial<chrome.contextMenus.OnClickData>, tab: { id: number }) => void
  let click: Click | undefined
  let install: (() => void) | undefined
  const badge = mock(async () => {
    finished.resolve()
  })
  Object.assign(chrome, {
    runtime: {
      onInstalled: {
        addListener: (listener: () => void) => {
          install = listener
        },
      },
    },
    contextMenus: {
      onClicked: {
        addListener: (listener: Click) => {
          click = listener
        },
      },
      removeAll: (complete: () => void) => {
        events.push("remove")
        complete()
      },
      create,
    },
    action: { setBadgeText: badge },
  })
  installWorker([], [{ ...route, title: "Copy", contexts: ["frame", "selection"] }])
  if (!click || !install) throw new Error("Missing menu listeners")
  expect(events).toEqual([])
  install()
  expect(events).toEqual(["remove", "create"])
  expect(create.mock.calls[0]?.[0]).toEqual({
    id: route.name,
    title: "Copy",
    contexts: ["frame", "selection"],
  })
  click({ menuItemId: route.name, frameId: 17 }, { id: 42 })
  await finished.promise
  expect(executeScript).toHaveBeenCalledWith({
    target: { tabId: 42, frameIds: [17] },
    files: [route.file],
    world: "ISOLATED",
  })
  expect(sendMessage).toHaveBeenCalledWith(42, request, { documentId: "child" })
  expect(badge).toHaveBeenCalledWith({ tabId: 42, text: "" })
})

test.each([
  ["the clicked frame by default", undefined, { frameId: 17 }, 17],
  ["the top frame for a child click", "top", { frameId: 17 }, 0],
  ["the top frame without a frame id", "top", { frameUrl: "https://frame.example" }, 0],
] as const)("a menu action runs in %s", async (_, frame, info, frameId) => {
  const finished = Promise.withResolvers<void>()
  const { executeScript } = browser({
    executeScript: async () => [{ frameId, documentId: "target" }],
    sendMessage: async () => ({ _tag: "Success", value: null }),
  })
  type Click = (info: Partial<chrome.contextMenus.OnClickData>, tab: { id: number }) => void
  let click: Click | undefined
  Object.assign(chrome, {
    runtime: { onInstalled: { addListener: () => {} } },
    contextMenus: {
      onClicked: {
        addListener: (listener: Click) => {
          click = listener
        },
      },
    },
    action: { setBadgeText: async () => finished.resolve() },
  })
  installWorker([], [{ ...route, title: "Copy", contexts: ["frame"], ...(frame && { frame }) }])
  if (!click) throw new Error("Missing menu listener")
  click({ menuItemId: route.name, ...info }, { id: 42 })
  await finished.promise
  expect(executeScript).toHaveBeenCalledWith({
    target: { tabId: 42, frameIds: [frameId] },
    files: [route.file],
    world: "ISOLATED",
  })
})
