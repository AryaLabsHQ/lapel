import { Action } from "@lapeljs/core"
import * as Chrome from "@lapeljs/core/chrome"
import { Schema } from "effect"

export const Panel = Chrome.Popup("Panel", { title: "Mark", entry: "./popup.ts" })
export const Reader = Chrome.ContentScript("Reader", {
  entry: "./reader.ts",
  injection: "automatic",
  world: "isolated",
  matches: ["https://fixture.test/guide/*", "https://foreign.test/*"],
  runAt: "document_end",
  actions: { Mark: Action.make({ payload: Schema.String, success: Schema.String }) },
})
export const Worker = Chrome.Worker("Worker", {
  entry: "./worker.ts",
  actions: {
    Register: Action.make({ from: [Reader] }),
    Push: Action.make({
      from: [Panel],
      payload: Schema.String,
      success: Schema.String,
      error: Schema.String,
    }),
  },
})
