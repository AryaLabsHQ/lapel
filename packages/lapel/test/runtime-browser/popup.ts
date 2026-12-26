import { Effect, Schema } from "effect"
import * as Chrome from "../../src/chrome/index.ts"
import { Read } from "./contract.ts"

const Counter = Chrome.Storage("count", {
  version: 2,
  schema: Schema.NumberFromString,
  migrations: { 1: Schema.Number },
})

export const Panel = Chrome.Popup(
  "Panel",
  { entry: import.meta.url, title: "Runtime" },
  Effect.gen(function* () {
    const read = yield* Chrome.client(Read)
    const copy = yield* Chrome.Clipboard.write
    const get = yield* Counter.read
    const set = yield* Counter.write
    return (root) =>
      Effect.gen(function* () {
        const count = yield* get()
        root.textContent = `Popup ${count} ${yield* read()}`
        yield* copy(root.textContent)
        yield* set(count + 1)
      })
  }),
)
