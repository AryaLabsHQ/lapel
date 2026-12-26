import { Effect, Schema } from "effect"
import * as Chrome from "../../src/chrome/index.ts"
import { Page, Read } from "./contracts.ts"
import "./style.css"

export const Panel = Chrome.Popup(
  "Panel",
  { title: "A <title> & text", entry: import.meta.url },
  Effect.gen(function* () {
    const read = yield* Chrome.client(Read)
    return (root) =>
      Effect.gen(function* () {
        root.textContent = `popup result ${yield* read(1)}`
      })
  }),
)

const Mismatch = Page.contract("Read", { success: Schema.Boolean })
export const Other = Chrome.Popup(
  "Other",
  { title: "Wrong contract", entry: import.meta.url },
  Effect.gen(function* () {
    yield* Chrome.client(Mismatch)
    return () => Effect.void
  }),
)
