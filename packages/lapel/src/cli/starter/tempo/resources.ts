import { Action } from "@lapeljs/core"
import * as Chrome from "@lapeljs/core/chrome"
import { Schema } from "effect"
import { readers } from "./readers.ts"

export const Panel = Chrome.Popup("Panel", {
  entry: "./popup.ts",
  title: "Tempo",
  styles: ["./popup.css"],
})

export const speeds = [180, 240, 300] as const
export const Speed = Schema.Literals(speeds)
export const Preferences = Chrome.Worker("Preferences", {
  entry: "./worker.ts",
  actions: {
    Read: Action.make({
      from: [Panel, ...readers],
      success: Speed,
      error: Schema.Literal("ReadFailed"),
    }),
    Save: Action.make({
      from: [Panel],
      payload: Speed,
      success: Speed,
      error: Schema.Literal("SaveFailed"),
    }),
  },
})
