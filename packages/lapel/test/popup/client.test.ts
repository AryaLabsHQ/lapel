import { afterEach, expect, mock, test } from "bun:test"
import { Effect } from "effect"
import { Bindings } from "../../src/binding.ts"
import { installPopup } from "../../src/browser/popup.ts"
import * as Chrome from "../../src/chrome/index.ts"
import { client as legacyclient, shortcut as legacyshortcut } from "../../src/chrome/popup.ts"
import { Read } from "./contracts.ts"

const globals = ["chrome", "document", "window"].map((key) => ({
  key,
  original: Object.getOwnPropertyDescriptor(globalThis, key),
}))

afterEach(() => {
  for (const { key, original } of globals) {
    if (original) Object.defineProperty(globalThis, key, original)
    else Reflect.deleteProperty(globalThis, key)
  }
})

function browser() {
  const query = mock(async () => [{ id: 8 }])
  const sendMessage = mock(async (): Promise<unknown> => ({ _tag: "Success", value: "5" }))
  const executeScript = mock(async () => [{ frameId: 0, documentId: "article" }])
  const create = mock(async () => ({}))
  const popup = new EventTarget()
  const close = mock(() => {})
  const getAll = mock(async () => [{ name: "copy", shortcut: "Ctrl+Shift+Y" }])
  Object.defineProperties(globalThis, {
    chrome: {
      configurable: true,
      value: {
        tabs: { query, sendMessage, create },
        scripting: { executeScript },
        commands: { getAll },
      },
    },
    window: { configurable: true, value: Object.assign(popup, { close }) },
    document: { configurable: true, value: { getElementById: () => ({}) } },
  })
  return { query, sendMessage, executeScript, create, popup, close }
}

const lookup = (tab: Effect.Effect<number | undefined, unknown>) =>
  Effect.runSync(
    Effect.provideService(legacyclient(Read), Bindings, {
      mode: "live",
      host: "popup",
      allowed: new Set(["Client/Article/Read"]),
      tab,
    }),
  )

test("clients validate and transform input, success and declared failure", async () => {
  const { sendMessage } = browser()
  const read = lookup(Effect.succeed(12))
  expect(await Effect.runPromise(read(4))).toBe(5)
  expect(sendMessage).toHaveBeenCalledWith(
    12,
    { _tag: "lapel/Action", action: "Article/Read", payload: "4" },
    { documentId: "article" },
  )
  sendMessage.mockResolvedValueOnce({ _tag: "Failure", error: "-1" })
  expect(await Effect.runPromise(Effect.flip(read(4)))).toBe(-1)
  for (const invalid of [
    { _tag: "Failure", error: 2 },
    { _tag: "Success", value: 2 },
  ]) {
    sendMessage.mockResolvedValueOnce(invalid)
    expect(await Effect.runPromise(Effect.flip(read(4)))).toMatchObject({
      _tag: "TransportError",
      stage: "reply",
    })
  }
})

test("a missing or denied tab never starts injection", async () => {
  const { executeScript } = browser()
  for (const tab of [Effect.succeed(undefined), Effect.fail("denied")]) {
    const read = lookup(tab)
    expect(await Effect.runPromise(Effect.flip(read(1)))).toMatchObject({
      _tag: "TransportError",
      stage: "tab",
    })
  }
  expect(executeScript).not.toHaveBeenCalled()
})

test("one popup captures one tab and frees scoped resources on pagehide", async () => {
  const { query, popup, sendMessage } = browser()
  const mounted = Promise.withResolvers<void>()
  const tornDown = Promise.withResolvers<void>()
  installPopup(
    Effect.gen(function* () {
      const read = yield* legacyclient(Read)
      return () =>
        Effect.gen(function* () {
          yield* Effect.addFinalizer(() => Effect.sync(tornDown.resolve))
          yield* read(1)
          yield* read(2)
          mounted.resolve()
        })
    }),
    ["Client/Article/Read"],
  )
  await mounted.promise
  expect(query).toHaveBeenCalledTimes(1)
  expect(sendMessage).toHaveBeenCalledTimes(2)
  popup.dispatchEvent(new Event("pagehide"))
  await tornDown.promise
})

test("popup operations read the assigned shortcut and open its settings without a tab lookup", async () => {
  const { query, create, close, popup } = browser()
  const mounted = Promise.withResolvers<(string | undefined)[]>()
  installPopup(
    Effect.gen(function* () {
      const shortcut = yield* legacyshortcut
      const open = yield* Chrome.openShortcuts
      const finish = yield* Chrome.closePopup
      return () =>
        Effect.gen(function* () {
          const results = [yield* shortcut("copy"), yield* shortcut("unassigned")]
          yield* open()
          yield* finish()
          mounted.resolve(results)
        })
    }),
    ["Popup/shortcut", "Popup/openShortcuts", "Popup/close"],
  )
  expect(await mounted.promise).toEqual(["Ctrl+Shift+Y", undefined])
  expect(query).not.toHaveBeenCalled()
  expect(create).toHaveBeenCalledWith({ url: "chrome://extensions/shortcuts" })
  expect(close).toHaveBeenCalledTimes(1)
  popup.dispatchEvent(new Event("pagehide"))
})
