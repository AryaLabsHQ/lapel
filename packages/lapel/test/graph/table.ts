import { Effect, Schema } from "effect"
import { resolve } from "../../src/binding.ts"
import * as Chrome from "../../src/chrome/index.ts"
import { Popup } from "../../src/chrome/popup.ts"
import { Action, Binding } from "../../src/index.ts"

export const Page = Chrome.ContentScript("Page", {
  entry: "./table.ts",
  injection: "on-demand",
  world: "isolated",
  actions: {
    Read: Action.make({ success: Schema.String }),
    Save: Action.make({}),
    Dormant: Action.make({}),
  },
})
const cache = Chrome.Storage("cache", { version: 1, schema: Schema.String })
export const Save = Binding.make("Save", {
  uses: { write: cache.write },
  run: ({ write }, value: string) => write(value),
})
const Capture = Binding.make("Capture", {
  uses: { read: Page.Read, save: Save, doc: Chrome.document },
  run: ({ read, save }) => Effect.flatMap(read(), save),
})

export default Page.implement({
  Read: { uses: { doc: Chrome.document }, run: ({ doc }) => Effect.succeed(doc.title) },
  Save: { uses: { capture: Capture }, run: ({ capture }) => Effect.ignore(capture()) },
  Dormant: {
    uses: { copy: Chrome.Clipboard.write },
    run: () => {
      throw new Error("Unreachable")
    },
  },
})

export const Panel = Popup(
  "Panel",
  { title: "Reader", entry: "./table.ts" },
  Effect.gen(function* () {
    yield* resolve({ call: Page.Save, save: Save }, "popup")
    return () => Effect.void
  }),
)
