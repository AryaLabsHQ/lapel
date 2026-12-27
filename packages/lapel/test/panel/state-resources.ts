import { Action } from "@lapeljs/core"
import * as Chrome from "@lapeljs/core/chrome"
import { Schema } from "effect"

export const Panel = Chrome.Popup("Panel", { title: "Counter", entry: "./state-popup.ts" })
export const Worker = Chrome.Worker("Counter", {
  entry: "./state-worker.ts",
  actions: {
    Get: Action.make({ from: [Panel], success: Schema.NumberFromString }),
    Set: Action.make({
      from: [Panel],
      payload: Schema.Struct({
        amount: Schema.NumberFromString,
        label: Schema.optionalKey(Schema.String),
      }),
      success: Schema.Boolean,
      error: Schema.String,
    }),
  },
})
