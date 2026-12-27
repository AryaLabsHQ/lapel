import { afterEach, expect, mock, test } from "bun:test"
import { Action, Extension } from "@lapeljs/core"
import * as Test from "@lapeljs/core/browser/testing"
import { plan } from "@lapeljs/core/build"
import * as Chrome from "@lapeljs/core/chrome"
import { Effect } from "effect"
import { Bindings, resolve } from "../../src/binding.ts"
import { ContentLifetime, start, startContent } from "../../src/browser/startup.ts"
import type { Sender } from "../../src/chrome/channel.ts"
import type { EntryPlan } from "../../src/chrome/host.ts"
import type { Reply } from "../../src/protocol.ts"
import implementation, { Capture, Reader } from "./automatic-reader.ts"
import worker from "./automatic-worker.ts"
import { automatic, Panel } from "./resources.ts"

type Listener = (
  message: unknown,
  sender: Sender,
  respond: (reply: Reply) => void,
) => true | undefined
const original = ["chrome", "location", "window"].map(
  (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
)
afterEach(() => {
  for (const [key, descriptor] of original) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor)
    else Reflect.deleteProperty(globalThis, key)
  }
})

function browser(incognito = false) {
  const listeners = new Set<Listener>()
  const location = { href: "https://example.test/page" }
  const deliver = (message: unknown, sender: Sender) =>
    new Promise<Reply>((resolve, reject) => {
      for (const listener of listeners) if (listener(message, sender, resolve)) return
      reject(new Error("No matching receiver"))
    })
  const runtime = {
    id: "test-extension",
    getManifest: () => ({ background: { service_worker: "worker.js" } }),
    getURL: (path: string) => `chrome-extension://test-extension/${path}`,
    sendMessage: (message: unknown): Promise<Reply> =>
      deliver(message, {
        id: runtime.id,
        url: location.href,
        frameId: 0,
        documentId: "original",
        tab: { id: 12, incognito: false },
      }),
    onMessage: {
      addListener: (listener: Listener) => listeners.add(listener),
      removeListener: (listener: Listener) => listeners.delete(listener),
    },
  }
  const sender = { id: runtime.id, url: runtime.getURL("worker.js") }
  const executeScript = mock(() => {
    throw new Error("Automatic actions must not inject")
  })
  const sendMessage = mock((_tab: number, message: unknown, _options: unknown) =>
    deliver(message, sender),
  )
  Object.defineProperty(globalThis, "chrome", {
    configurable: true,
    value: {
      runtime,
      extension: { inIncognitoContext: incognito },
      scripting: { executeScript },
      tabs: { sendMessage },
    },
  })
  Object.defineProperty(globalThis, "location", { configurable: true, value: location })
  return { listeners, executeScript, sendMessage, location, runtime }
}

const entries: readonly EntryPlan[] = [
  { id: "PageReader/start", kind: "start", bindings: ["Worker/Recorder/Pause"] },
  { id: Reader.Current.id, kind: "action", bindings: [] },
  { id: Reader.Pause.id, kind: "action", bindings: [] },
  { id: Reader.SetReading.id, kind: "action", bindings: [] },
]
const clients = () =>
  Effect.runSync(
    Effect.provideService(
      resolve({ set: Reader.SetReading, current: Reader.Current, pause: Reader.Pause }, "worker"),
      Bindings,
      {
        mode: "live",
        host: "worker",
        allowed: new Set([
          "ScriptClient/PageReader/Current",
          "ScriptClient/PageReader/Pause",
          "ScriptClient/PageReader/SetReading",
        ]),
      },
    ),
  )
const frame = { tabId: 12, frameId: 0 }

test("test hosts plan actual grants, route a round trip and release both listeners", async () => {
  const { listeners, sendMessage } = browser()
  const clearInterval = mock(() => {})
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { setInterval: () => 42, clearInterval, addEventListener: () => {} },
  })
  const recorder = Test.workerHost(Capture, worker)
  const script = Test.scriptHost(Reader, implementation)
  const foreign = Chrome.Worker("Other", {
    entry: "./other.ts",
    actions: { Pause: Action.make({ from: [Reader] }) },
  })
  const { current } = clients()
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* recorder.setup
        yield* script.setup
        expect(listeners.size).toBe(2)
        expect(yield* current.at(frame)()).toBe(true)
        yield* recorder.call(Capture.Pause)
        expect(sendMessage).toHaveBeenLastCalledWith(12, expect.anything(), {
          documentId: "original",
        })
        expect(yield* current.at(frame)()).toBe(false)
        const absent = recorder.from(() => Effect.fail("no worker"))
        expect(yield* Effect.flip(absent.call(Capture.Pause))).toMatchObject({
          _tag: "TransportError",
        })
        expect((yield* Effect.exit(recorder.call(foreign.Pause)))._tag).toBe("Failure")
        expect((yield* Effect.flip(Test.workerHost(foreign, worker).setup))._tag).toBe("PlanError")
      }),
    ),
  )
  expect(listeners.size).toBe(0)
  expect(clearInterval).toHaveBeenCalledWith(42)
})

test("an asynchronous test runner still rejects a suspended startup", async () => {
  browser()
  const suspended = Reader.implement({ uses: {}, run: () => Effect.never })
  const host = Test.scriptHost(Reader, suspended)
  await expect(Effect.runPromise(Effect.scoped(host.setup))).rejects.toThrow(
    "Setup must be synchronous",
  )
})

test("startup without actions inherits the content lifetime and only resolves planned bindings", () => {
  const { listeners } = browser()
  const patterns = ["https://example.test/*"]
  const script = Chrome.ContentScript("Plain", { ...automatic, matches: patterns })
  patterns.push("https://another.test/*")
  expect(script.matches).toEqual(["https://example.test/*"])
  const released = mock(() => {})
  const active = () => true
  const plain = script.implement({
    uses: { context: Chrome.context },
    run: ({ context }) =>
      Effect.gen(function* () {
        expect(context.active).toBe(active)
        yield* Effect.addFinalizer(() => Effect.sync(released))
      }),
  })
  const setup = (bindings: string[]) =>
    Effect.provideService(
      plain.setup([{ id: "Plain/start", kind: "start", bindings }]),
      ContentLifetime,
      { active, close: () => {} },
    )
  expect(() => start(setup([]))).toThrow("Unplanned binding")
  const stop = start(setup(["ContentContext"]))
  stop()
  expect(released).toHaveBeenCalledTimes(1)
  expect(listeners.size).toBe(0)
})

test("the compiled bindings route a pause through the worker to the same document without injection permissions", async () => {
  const extension = Extension.at(
    Extension.make("ReaderDemo", { name: "Reader Demo", version: "1" }, Reader),
    import.meta.url,
  )
  const graph = await Effect.runPromise(plan(extension))
  const scriptEntries = graph.scripts[0]?.entries
  const workerEntries = graph.worker?.entries
  if (!scriptEntries || !workerEntries) throw new Error("Expected script and worker plans")
  expect(scriptEntries).toEqual(expect.arrayContaining(entries))
  expect(graph.bindings).toContainEqual(
    expect.objectContaining({
      from: "PageReader/start",
      operation: "worker-rpc",
      to: "Recorder/Pause",
    }),
  )
  expect(graph.bindings).toContainEqual(
    expect.objectContaining({
      from: "Recorder/Pause",
      operation: "script-rpc",
      to: "PageReader/SetReading",
    }),
  )
  expect(graph.manifest.permissions).toEqual([])
  expect(graph.manifest.content_scripts?.[0]?.js).toEqual(["content/PageReader.js"])
  const { sendMessage } = browser()
  const { pause, current } = clients()
  const stopReader = start(implementation.setup(scriptEntries))
  try {
    expect(await Effect.runPromise(Effect.flip(pause.at(frame)()))).toBe("Offline")
    const stopWorker = start(worker.setup(workerEntries))
    try {
      await Effect.runPromise(pause.at(frame)())
      expect(sendMessage).toHaveBeenCalledWith(12, expect.anything(), { documentId: "original" })
      expect(await Effect.runPromise(current.at(frame)())).toBe(false)
    } finally {
      stopWorker()
    }
  } finally {
    stopReader()
  }
})

test("a worker addresses the ready reader once, sharing state until the entry scope closes", async () => {
  const { listeners, executeScript, sendMessage } = browser()
  const { set, current } = clients()
  const stop = start(implementation.setup(entries))
  try {
    expect(listeners.size).toBe(1)
    expect(await Effect.runPromise(set.at(frame)({ read: false }))).toBe(true)
    expect(sendMessage).toHaveBeenCalledWith(12, expect.anything(), { frameId: 0 })
    expect(await Effect.runPromise(current.at({ tabId: 12, documentId: "doc" })())).toBe(false)
    expect(sendMessage).toHaveBeenCalledWith(12, expect.anything(), { documentId: "doc" })
  } finally {
    stop()
  }
  expect(listeners.size).toBe(0)
  expect(await Effect.runPromise(Effect.flip(current.at(frame)()))).toMatchObject({
    _tag: "TransportError",
    stage: "send",
  })
  expect(sendMessage).toHaveBeenCalledTimes(3)
  expect(executeScript).not.toHaveBeenCalled()
})

test("a reader refuses calls after navigating away or losing extension context", async () => {
  const { location, runtime } = browser()
  const { set, current } = clients()
  const stop = start(implementation.setup(entries))
  try {
    location.href = "https://another.test/"
    expect(await Effect.runPromise(Effect.flip(set.at(frame)({ read: false })))).toMatchObject({
      _tag: "TransportError",
    })
    location.href = "https://example.test/page"
    expect(await Effect.runPromise(current.at(frame)())).toBe(true)
    runtime.id = ""
    expect(await Effect.runPromise(Effect.flip(current.at(frame)()))).toMatchObject({
      _tag: "TransportError",
    })
  } finally {
    stop()
  }
})

test("returning null closes an incognito document before installing message listeners or lifecycle timers", () => {
  const { listeners } = browser(true)
  const setInterval = mock(() => 1)
  const addEventListener = mock(() => {})
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { setInterval, addEventListener },
  })
  const released = mock(() => {})
  const guarded = Reader.implement({
    uses: { context: Chrome.context },
    run: ({ context }) =>
      Effect.gen(function* () {
        yield* Effect.addFinalizer(() => Effect.sync(released))
        if (context.incognito) return null
        return {
          Current: () => Effect.succeed(true),
          SetReading: ({ read }) => Effect.succeed(read),
          Pause: () => Effect.void,
        }
      }),
  })
  startContent(
    guarded.setup(
      entries.map((entry) =>
        entry.kind === "start" ? { ...entry, bindings: ["ContentContext"] } : entry,
      ),
    ),
  )
  expect(released).toHaveBeenCalledTimes(1)
  expect(listeners.size).toBe(0)
  expect(setInterval).not.toHaveBeenCalled()
  expect(addEventListener).not.toHaveBeenCalled()
})

test("an incomplete plan, suspended setup or incomplete handlers never leave a listener", () => {
  const { listeners } = browser()
  expect(() => start(implementation.setup(entries.slice(1)))).toThrow("Missing startup plan")
  expect(() => start(implementation.setup(entries.slice(0, 1)))).toThrow("Unplanned")
  const suspended = Reader.implement({ uses: {}, run: () => Effect.never })
  expect(() => start(suspended.setup(entries))).toThrow("synchronous")
  const incomplete = Reader.implement({
    uses: {},
    // @ts-expect-error JavaScript callers must supply all handlers too.
    run: () => Effect.succeed({ Current: () => Effect.succeed(true) }),
  })
  expect(() => start(incomplete.setup(entries))).toThrow("exactly these handlers")
  expect(listeners.size).toBe(0)
})

test("an automatic action cannot impersonate startup or declare worker caller grants", () => {
  for (const actions of [{ start: Action.make({}) }, { Stop: Action.make({ from: [Panel] }) }]) {
    expect(() => Chrome.ContentScript("Invalid", { ...automatic, actions })).toThrow(
      "Invalid automatic action declaration",
    )
  }
})
