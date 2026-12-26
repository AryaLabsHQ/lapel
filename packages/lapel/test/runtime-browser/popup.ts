import { Effect, Schema } from "effect"
import * as Chrome from "../../src/chrome/index.ts"
import { Popup } from "../../src/chrome/popup.ts"
import { Binding } from "../../src/index.ts"
import { Page } from "./contract.ts"

const Counter = Chrome.Storage("count", {
  version: 2,
  schema: Schema.NumberFromString,
  migrations: { 1: Schema.Number },
})

export const Panel = Popup(
  "Panel",
  { entry: import.meta.url, title: "Runtime" },
  Effect.gen(function* () {
    const { read, copy, get, set } = yield* Binding.resolve(
      { read: Page.Read, copy: Chrome.Clipboard.write, get: Counter.read, set: Counter.write },
      "popup",
    )
    return (root) =>
      Effect.gen(function* () {
        const count = yield* get()
        root.textContent = `Popup ${count} ${yield* read()}`
        yield* copy(root.textContent)
        yield* set(count + 1)
      })
  }),
)
