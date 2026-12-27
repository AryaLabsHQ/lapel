import { Action } from "@lapeljs/core"
import * as Chrome from "@lapeljs/core/chrome"
import { Schema } from "effect"

export const Panel = Chrome.Popup("Panel", { entry: "./popup.ts", title: "Queue" })
export const Reader = Chrome.ContentScript("Reader", {
  entry: "./reader.ts",
  injection: "automatic",
  world: "isolated",
  matches: ["https://collector.test/read/*"],
  runAt: "document_end",
})
export const Capture = Chrome.Worker("Capture", {
  entry: "./worker.ts",
  permissions: { webNavigation: "Observe the neutral wake page" },
  actions: {
    Add: Action.make({
      from: [Reader],
      payload: Schema.String,
      success: Schema.Int,
      error: Schema.Literal("PRIVATE_DUPLICATE"),
    }),
    Resume: Action.make({ from: [Panel], success: Schema.Boolean, error: Schema.String }),
  },
})
