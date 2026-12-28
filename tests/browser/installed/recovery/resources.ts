import { Action } from "@lapeljs/core"
import * as Chrome from "@lapeljs/core/chrome"
import { Schema } from "effect"

export const Panel = Chrome.Popup("Panel", { title: "Notebook", entry: "./popup.ts" })
export const Draft = Chrome.Storage("privateDraft", { schema: Schema.String, version: 1 })
export const History = Chrome.Storage.record("History", {
  area: "local",
  fields: { privateSaves: Schema.Int },
})
const from = [Panel]
export const Notes = Chrome.Worker("Notes", {
  entry: "./worker.ts",
  permissions: { webNavigation: "Wake for a new page" },
  actions: {
    Save: Action.make({ from, payload: Schema.String, error: Schema.Literal("NotSaved") }),
    SaveLater: Action.make({ from, payload: Schema.String }),
    Online: Action.make({ from, success: Schema.Boolean }),
    Read: Action.make({
      from,
      success: Schema.String,
      error: Schema.Literals(["Empty", "Damaged", "Unavailable"]),
    }),
  },
})
