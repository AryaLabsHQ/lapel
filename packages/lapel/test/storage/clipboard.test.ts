import { afterEach, expect, mock, test } from "bun:test"
import { Effect, Schema } from "effect"
import { Bindings, discover } from "../../src/binding.ts"
import { Clipboard, ClipboardError } from "../../src/chrome/clipboard.ts"
import { legacyScript as ContentScript } from "../../src/chrome/script.ts"
import { Extension } from "../../src/index.ts"
import { plan } from "../../src/plan.ts"

const originals = ["document", "navigator", "isSecureContext"].map((key) => ({
  key,
  descriptor: Object.getOwnPropertyDescriptor(globalThis, key),
}))
afterEach(() => {
  for (const { key, descriptor } of originals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor)
    else Reflect.deleteProperty(globalThis, key)
  }
})

function browser({ secure = true, focused = true, available = true } = {}) {
  const writeText = mock(async (_text: string) => {})
  Object.defineProperties(globalThis, {
    isSecureContext: { configurable: true, value: secure },
    document: { configurable: true, value: { hasFocus: () => focused } },
    navigator: { configurable: true, value: available ? { clipboard: { writeText } } : {} },
  })
  return writeText
}

const Page = ContentScript("Page", {
  entry: import.meta.url,
  injection: "on-demand",
  world: "isolated",
})
const Copy = Page.action("Copy", { payload: Schema.String, error: ClipboardError }, Clipboard.write)

test("clipboard errors cross the action boundary without retrying or disclosing the text", async () => {
  const writeText = browser()
  writeText.mockRejectedValueOnce(new Error("Cannot copy private text"))
  const endpoint = Copy.endpoint(["Clipboard/write"])
  expect(await Effect.runPromise(endpoint.handle("private text"))).toEqual({
    _tag: "Failure",
    error: { _tag: "ClipboardError", reason: "WriteFailed" },
  })
  expect(writeText).toHaveBeenCalledTimes(1)
  expect(writeText).toHaveBeenCalledWith("private text")
})

test("the focused secure host is checked on each invocation", async () => {
  const write = Effect.runSync(
    Effect.provideService(Clipboard.write, Bindings, {
      mode: "live",
      host: "popup",
      allowed: new Set(["Clipboard/write"]),
    }),
  )
  const copy = write("selection")
  const insecure = browser({ secure: false })
  expect(await Effect.runPromise(Effect.flip(copy))).toMatchObject({ reason: "InsecureContext" })
  expect(insecure).not.toHaveBeenCalled()
  const unfocused = browser({ focused: false })
  expect(await Effect.runPromise(Effect.flip(copy))).toMatchObject({ reason: "Unfocused" })
  expect(unfocused).not.toHaveBeenCalled()
  browser({ available: false })
  expect(await Effect.runPromise(Effect.flip(copy))).toMatchObject({ reason: "Unavailable" })
  const focused = browser()
  await Effect.runPromise(copy)
  expect(focused).toHaveBeenCalledWith("selection")
})

test("clipboard planning only requests write access and never calls the browser", async () => {
  const writeText = browser()
  const popup = discover("Preview", "popup", Clipboard.write)
  const extension = Extension.make("Reader", { name: "Reader", version: "1" }, popup)
  const graph = await Effect.runPromise(plan(extension))
  expect(graph.manifest.permissions).toEqual(["clipboardWrite"])
  expect(writeText).not.toHaveBeenCalled()
})
