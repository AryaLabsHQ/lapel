import { Effect, Schema } from "effect"
import { client as legacyclient, Popup as legacyPopup } from "../../src/chrome/popup.ts"

import { Page, Read } from "./contracts.ts"
import "./style.css"

export const Panel = legacyPopup(
  "Panel",
  { title: "A <title> & text", entry: import.meta.url },
  Effect.gen(function* () {
    const read = yield* legacyclient(Read)
    return (root) =>
      Effect.gen(function* () {
        root.textContent = `popup result ${yield* read(1)}`
      })
  }),
)

const Mismatch = Page.contract("Read", { success: Schema.Boolean })
export const Other = legacyPopup(
  "Other",
  { title: "Wrong contract", entry: import.meta.url },
  Effect.gen(function* () {
    yield* legacyclient(Mismatch)
    return () => Effect.void
  }),
)
