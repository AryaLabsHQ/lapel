import { afterEach, expect, mock, test } from "bun:test"
import { Effect, Schema } from "effect"
import { Rpc } from "effect/rpc"
import type { Schemas } from "../../src/action.ts"
import { start } from "../../src/browser/startup.ts"
import {
  acceptWorker,
  invokeScript,
  invokeWorker,
  listenScript,
  listenWorker,
  route,
  type Sender,
} from "../../src/chrome/channel.ts"
import { NewTab } from "../../src/chrome/new-tab.ts"
import type { Reply } from "../../src/protocol.ts"
import { make } from "../../src/resource.ts"

const runtime = {
  id: "extension",
  getManifest: () => ({
    action: { default_popup: "popup.html" },
    background: { service_worker: "worker.js" },
  }),
  getURL: (path: string) => `chrome-extension://extension/${path}`,
}
const popup = { id: runtime.id, url: runtime.getURL("popup.html") }
const page = {
  id: runtime.id,
  url: "https://app.example.test/docs/old",
  origin: "https://app.example.test",
  frameId: 0,
  documentId: "active",
  tab: { id: 3, incognito: false, url: "https://app.example.test/docs/new#anchor" },
}
const panel = make("Browser.Popup", "Panel", Effect.void)
const reader = Object.assign(make("Browser.ContentScript", "Reader", Effect.void), {
  matches: ["https://*.example.test/docs/*", "*://test.localhost/*?id=*1"],
})
const data = Schema.Struct({ index: Schema.NumberFromString })
const procedure = <P = void, S = void, E = never>(id: string, schemas: Schemas<P, S, E>) =>
  Rpc.make(id, schemas)
const rpc = procedure("Capture/Read", { payload: data, success: data, error: data })
const request = { _tag: "lapel/Worker", action: rpc._tag, payload: { index: "2" } }
type Listener = (
  message: unknown,
  sender: Sender,
  respond: (reply: Reply) => void,
) => true | undefined
const globals = ["chrome", "location"].map((key) => ({
  key,
  descriptor: Object.getOwnPropertyDescriptor(globalThis, key),
}))
afterEach(() => {
  for (const { key, descriptor } of globals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor)
    else Reflect.deleteProperty(globalThis, key)
  }
})

function browser() {
  const receivers = new Set<Listener>()
  const send = (sender: Sender, message: unknown) =>
    new Promise<unknown>((resolve, reject) => {
      for (const receiver of receivers) if (receiver(message, sender, resolve)) return
      reject(new Error("unavailable"))
    })
  const sendMessage = mock(
    (tabId: number, message: unknown, options: chrome.tabs.MessageSendOptions) => {
      if (tabId !== 3 || (options.documentId !== "active" && options.frameId !== 0))
        return Promise.reject(new Error("secret"))
      return send({ id: runtime.id, url: runtime.getURL("worker.js") }, message)
    },
  )
  Object.defineProperty(globalThis, "chrome", {
    configurable: true,
    value: {
      runtime: {
        ...runtime,
        onMessage: {
          addListener: (listener: Listener) => receivers.add(listener),
          removeListener: (listener: Listener) => receivers.delete(listener),
        },
        sendMessage: (message: unknown) => send(popup, message),
      },
      tabs: { sendMessage },
    },
  })
  const location = { href: page.url }
  Object.defineProperty(globalThis, "location", { configurable: true, value: location })
  const receiver = () => {
    const [listener] = receivers
    if (!listener) throw new Error("Listener was not installed synchronously")
    return listener
  }
  return { receivers, receiver, sendMessage, location }
}

test("only a declared toolbar popup can claim a valid worker request", async () => {
  const { receivers, receiver } = browser()
  const run = mock(({ index }: { index: number }) => Effect.succeed({ index: index + 1 }))
  const close = start(listenWorker([route(rpc, run, undefined, [panel])]))
  const listener = receiver()
  const respond = mock()
  try {
    for (const sender of [
      page,
      {},
      { id: runtime.id },
      { ...popup, id: "other" },
      { ...popup, url: `${popup.url}?spoof` },
      { ...popup, frameId: 1 },
      { ...popup, tab: page.tab },
      { ...popup, origin: page.origin },
    ]) {
      expect(listener(request, sender, respond)).toBeUndefined()
    }
    for (const message of [
      null,
      {},
      { ...request, _tag: "lapel/Script" },
      { ...request, action: "Other/Read" },
      { ...request, sender: popup },
      { ...request, payload: { index: 2 } },
      { ...request, payload: { index: "2", admin: true } },
    ]) {
      expect(listener(message, popup, respond)).toBeUndefined()
    }
    expect(run).not.toHaveBeenCalled()
    expect(respond).not.toHaveBeenCalled()
    expect(await Effect.runPromise(invokeWorker(rpc, { index: 2 }))).toEqual({ index: 3 })
    expect(run).toHaveBeenCalledTimes(1)
  } finally {
    close()
  }
  expect(receivers.size).toBe(0)
  expect(listener(request, popup, respond)).toBeUndefined()
})

test("a worker checks browser-supplied URLs and frame, then authorizes decoded input", () => {
  const authorize = mock(
    (sender: Sender, { index }: { index: number }) => !sender.tab?.incognito && index === 2,
  )
  const routes = [
    route(
      rpc,
      (input, sender) =>
        sender.documentId === "active" ? Effect.succeed(input) : Effect.die("secret"),
      authorize,
      [reader],
    ),
  ]
  const accept = (sender: Sender) => acceptWorker(routes, request, sender, runtime)
  for (const sender of [
    popup,
    { ...page, id: "foreign" },
    { ...page, frameId: 1 },
    { ...page, tab: {} },
    { ...page, tab: { ...page.tab, id: -1 } },
    { ...page, origin: "null" },
    { ...page, url: "https://fakeexample.test/docs/" },
    { ...page, url: "http://app.example.test/docs/" },
    { ...page, url: "file:///docs/a" },
    { ...page, url: "https://app.example.test/other/" },
    { ...page, tab: { ...page.tab, url: "https://example.test/docs/" } },
    { ...page, tab: { ...page.tab, url: "https://app.example.test/other/" } },
    { ...page, tab: { ...page.tab, url: "invalid" } },
  ])
    expect(accept(sender)).toBeUndefined()
  expect(authorize).not.toHaveBeenCalled()
  expect(accept({ ...page, tab: { ...page.tab, incognito: true } })).toBeUndefined()
  expect(
    acceptWorker(routes, { ...request, payload: { index: "3" } }, page, runtime),
  ).toBeUndefined()
  const task = accept(page)
  if (!task) throw new Error("Authorized request was dropped")
  expect(Effect.runSync(task)).toEqual({ _tag: "Success", value: { index: "2" } })
  expect(authorize).toHaveBeenLastCalledWith(page, { index: 2 })
  const at = (url: string) =>
    accept({ ...page, url, origin: new URL(url).origin, tab: { ...page.tab, url } })
  expect(at("https://example.test/docs/a")).toBeDefined()
  expect(at("https://example.test/docs")).toBeDefined()
  expect(at("https://example.test/docs#anchor")).toBeDefined()
  expect(at("https://example.test/docs#anchor?")).toBeDefined()
  expect(at("https://example.test/docs?")).toBeUndefined()
  expect(at("https://example.test/docs?#anchor")).toBeUndefined()
  expect(at("https://example.test/docs?query")).toBeUndefined()
  expect(at("https://example.test/docs/?query")).toBeDefined()
  expect(at("https://example.test/docs-neighbor")).toBeUndefined()
  expect(at("https://example.test/doc")).toBeUndefined()
  expect(
    accept({ ...page, tab: { ...page.tab, url: "https://app.example.test/docs?query" } }),
  ).toBeUndefined()
  expect(at("http://test.localhost/p?id=31#ignored")).toBeDefined()
  expect(at("http://test.localhost/p?other=31")).toBeUndefined()
  expect(
    acceptWorker(
      [
        route(
          rpc,
          Effect.succeed,
          () => {
            throw new Error("secret")
          },
          [reader],
        ),
      ],
      request,
      page,
      runtime,
    ),
  ).toBeUndefined()
})

test("typed failures and null values round-trip, defects and invalid replies never disclose causes", async () => {
  browser()
  const nullable = procedure("Capture/Next", { success: Schema.Null, error: Schema.Null })
  let fail = false
  const close = start(
    listenWorker([
      route(nullable, () => (fail ? Effect.fail(null) : Effect.succeed(null)), undefined, [panel]),
      route(
        rpc,
        ({ index }) => {
          const invalid = { index, extra: "secret" }
          switch (index) {
            case 1:
              return Effect.fail({ index })
            case 2:
              return Effect.succeed(invalid)
            case 3:
              return Effect.fail(invalid)
            default:
              return Effect.die(new Error("secret"))
          }
        },
        undefined,
        [panel],
      ),
    ]),
  )
  try {
    expect(await Effect.runPromise(invokeWorker(nullable, undefined))).toBeNull()
    fail = true
    expect(await Effect.runPromise(Effect.flip(invokeWorker(nullable, undefined)))).toBeNull()
    const read = (index: number) => Effect.runPromise(Effect.flip(invokeWorker(rpc, { index })))
    expect(await read(1)).toEqual({ index: 1 })
    for (const index of [2, 3, 4]) {
      const error = await read(index)
      expect(error).toMatchObject({ _tag: "ActionDefect", action: rpc._tag })
      expect(String(error)).not.toContain("secret")
      expect(error).not.toHaveProperty("cause")
    }
  } finally {
    close()
  }
})

test("malformed requests fail before send and ambiguous sends are never replayed", () => {
  const invalid = { index: 2, extra: "secret" }
  const exchange = mock(() => Effect.die(new Error("secret")))
  expect(Effect.runSync(Effect.flip(invokeWorker(rpc, invalid, exchange)))).toMatchObject({
    stage: "request",
  })
  expect(exchange).not.toHaveBeenCalled()
  const failed = Effect.runSync(Effect.flip(invokeWorker(rpc, { index: 1 }, exchange)))
  expect(failed).toMatchObject({ _tag: "TransportError", stage: "send" })
  expect(failed).not.toHaveProperty("cause")
  expect(exchange).toHaveBeenCalledTimes(1)
  const value = { index: "1", extra: "secret" }
  for (const reply of [
    null,
    { _tag: "Success", value },
    { _tag: "Failure", error: value },
    { _tag: "Success", value: request.payload, extra: "secret" },
    { _tag: "Defect", message: "secret" },
  ]) {
    const send = mock(() => Effect.succeed(reply))
    const error = Effect.runSync(Effect.flip(invokeWorker(rpc, { index: 1 }, send)))
    expect(error).toMatchObject(
      reply?._tag === "Defect"
        ? { _tag: "ActionDefect" }
        : { _tag: "TransportError", stage: "reply" },
    )
    expect(JSON.stringify(error)).not.toContain("secret")
    expect(error).not.toHaveProperty("cause")
    expect(send).toHaveBeenCalledTimes(1)
  }
})

test("throwing getters fail with a sanitized stage, including before a send", () => {
  const throws = (): never => {
    throw new Error("secret")
  }
  const target = {
    tabId: 3,
    get frameId(): number {
      return throws()
    },
  }
  const payload = {
    get index(): number {
      return throws()
    },
  }
  const exchange = mock(() =>
    Effect.succeed({
      _tag: "Success",
      get value() {
        return throws()
      },
    }),
  )
  const failures = [
    Effect.runSync(Effect.flip(invokeScript(rpc, target, { index: 1 }))),
    Effect.runSync(Effect.flip(invokeWorker(rpc, payload, exchange))),
    Effect.runSync(Effect.flip(invokeWorker(rpc, { index: 1 }, exchange))),
  ]
  expect(failures).toMatchObject(
    ["document", "request", "reply"].map((stage) => ({ _tag: "TransportError", stage })),
  )
  for (const error of failures) expect(error).not.toHaveProperty("cause")
  expect(exchange).toHaveBeenCalledTimes(1)
})

test("script calls stay bound to one address and accept only the worker on matching pages", async () => {
  const { receiver, sendMessage, location } = browser()
  const close = start(listenScript([route(rpc, (input) => Effect.succeed(input))], reader.matches))
  const scriptRequest = { ...request, _tag: "lapel/Script" }
  try {
    const input = { index: 2 }
    const listener = receiver()
    const respond = mock()
    for (const sender of [page, popup, { id: "other" }, { id: runtime.id, documentId: "page" }]) {
      expect(listener(scriptRequest, sender, respond)).toBeUndefined()
    }
    expect(listener(request, { id: runtime.id }, respond)).toBeUndefined()
    location.href = "https://app.example.test/outside"
    expect(listener(scriptRequest, { id: runtime.id }, respond)).toBeUndefined()
    location.href = "https://app.example.test/docs?query"
    expect(listener(scriptRequest, { id: runtime.id }, respond)).toBeUndefined()
    location.href = "https://app.example.test/docs?"
    expect(listener(scriptRequest, { id: runtime.id }, respond)).toBeUndefined()
    location.href = "https://app.example.test/docs"
    expect(listener(scriptRequest, { id: runtime.id }, respond)).toBe(true)
    location.href = page.url
    for (const invalid of [
      invokeScript(rpc, { tabId: -1, frameId: 0 }, input),
      invokeScript(rpc, { tabId: 3, frameId: -1 }, input),
      invokeScript(rpc, { tabId: 3, documentId: " " }, input),
      // @ts-expect-error Never broadcast to an entire tab.
      invokeScript(rpc, { tabId: 3 }, input),
      // @ts-expect-error Never choose between conflicting addresses.
      invokeScript(rpc, { tabId: 3, frameId: 0, documentId: "active" }, input),
    ])
      expect(Effect.runSync(Effect.flip(invalid))).toMatchObject({ _tag: "TransportError" })
    expect(sendMessage).not.toHaveBeenCalled()
    for (const options of [{ documentId: "active" }, { frameId: 0 }]) {
      expect(await Effect.runPromise(invokeScript(rpc, { tabId: 3, ...options }, input))).toEqual(
        input,
      )
      expect(sendMessage).toHaveBeenLastCalledWith(3, scriptRequest, options)
    }
    const failed = await Effect.runPromise(
      Effect.flip(invokeScript(rpc, { tabId: 3, documentId: "stale" }, input)),
    )
    expect(failed).toMatchObject({ stage: "send" })
    expect(failed).not.toHaveProperty("cause")
    expect(sendMessage).toHaveBeenCalledTimes(3)
  } finally {
    close()
  }
})

test("closing an entry interrupts pending work and settles the accepted reply once", async () => {
  const { receiver } = browser()
  const result = Promise.withResolvers<Reply>()
  const interrupted = mock()
  const close = start(
    listenWorker([
      route(
        rpc,
        () => Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(interrupted))),
        undefined,
        [panel],
      ),
    ]),
  )
  const respond = mock(result.resolve)
  expect(receiver()(request, popup, respond)).toBe(true)
  close()
  expect(await result.promise).toMatchObject({ _tag: "Defect" })
  expect(interrupted).toHaveBeenCalledTimes(1)
  expect(respond).toHaveBeenCalledTimes(1)
})

test("a worker tells the new tab apart from every other extension page", () => {
  const overridden = {
    ...runtime,
    getManifest: () => ({
      ...runtime.getManifest(),
      chrome_url_overrides: { newtab: "newtab.html" },
    }),
  }
  const newTab = NewTab("NewTab", { title: "New tab", entry: "./new-tab.ts" })
  const own = { id: runtime.id, url: runtime.getURL("newtab.html") }
  const accepts = (
    caller: typeof panel,
    sender: Sender,
    identity: Parameters<typeof acceptWorker>[3] = overridden,
  ) =>
    acceptWorker([route(rpc, Effect.succeed, undefined, [caller])], request, sender, identity) !==
    undefined
  const tab = (url: string) => ({ ...own, tab: { id: 3, incognito: false, url } })
  for (const sender of [
    own,
    { ...own, frameId: 0, origin: "chrome-extension://extension" },
    tab("chrome://newtab/"),
    tab(own.url),
  ])
    expect(accepts(newTab, sender)).toBe(true)
  for (const sender of [
    popup,
    page,
    { ...own, id: "other" },
    { ...own, url: runtime.getURL("options.html") },
    { ...own, url: `${own.url}?spoof` },
    { ...own, url: "chrome://newtab/" },
    { ...own, frameId: 1 },
    { ...own, origin: page.origin },
    tab(page.url),
    tab(popup.url),
  ])
    expect(accepts(newTab, sender)).toBe(false)
  expect(accepts(newTab, own, runtime)).toBe(false)
  // Only the new tab is shown to the user under Chrome's own address.
  expect(accepts(panel, own)).toBe(false)
  expect(accepts(panel, popup)).toBe(true)
  expect(accepts(panel, { ...popup, tab: tab("chrome://newtab/").tab })).toBe(false)
})

const local = "file:///tmp/data/a.json"
const fileSender = {
  id: runtime.id,
  url: local,
  origin: "null",
  frameId: 0,
  tab: { id: 3, incognito: false, url: local },
}
const caller = (matches: readonly string[], extra: object = {}) =>
  Object.assign(make("Browser.ContentScript", "Local", Effect.void), { matches, ...extra })
const accepted = (source: ReturnType<typeof caller>, sender: Sender) =>
  acceptWorker([route(rpc, Effect.succeed, undefined, [source])], request, sender, runtime) !==
  undefined
const reason = { broadAccess: "Opens local files" }

test.each([["file:///*"], ["file:///tmp/data/*"], ["<all_urls>"]])(
  "a script matching %s may call from a local file",
  (pattern) => {
    const script = caller([pattern], reason)
    for (const sender of [
      fileSender,
      { ...fileSender, origin: "file://" },
      { id: runtime.id, url: local, frameId: 0, tab: { id: 3, incognito: true } },
      { ...fileSender, url: `${local}#top`, tab: { ...fileSender.tab, url: `${local}?q` } },
    ])
      expect(accepted(script, sender)).toBe(true)
    for (const sender of [
      { ...fileSender, origin: "https://app.example.test" },
      { ...fileSender, origin: "chrome-extension://extension" },
      { ...fileSender, frameId: 1 },
      { ...fileSender, tab: { ...fileSender.tab, url: page.url } },
      { ...fileSender, tab: { ...fileSender.tab, url: "chrome://settings/" } },
      { ...fileSender, url: "data:text/html,x" },
    ])
      expect(accepted(script, sender)).toBe(false)
    // Without its reason the declaration never passed planning.
    expect(accepted(caller([pattern]), fileSender)).toBe(false)
  },
)

test("local senders are rejected without a matching file pattern", () => {
  for (const script of [
    caller(["https://*.example.test/docs/*"]),
    caller(["*://*/*"], reason),
    caller(["file:///srv/*"], reason),
  ])
    expect(accepted(script, fileSender)).toBe(false)
})

test("a script in the page's own world can never call the worker", () => {
  const matches = ["https://*.example.test/docs/*"]
  expect(accepted(caller(matches), page)).toBe(true)
  expect(accepted(caller(matches, { world: "main" }), page)).toBe(false)
})
