import { Action } from "@lapeljs/core"
import * as Browser from "@lapeljs/core/browser"
import { Schema } from "effect"

export const Page = Browser.ContentScript("Page", {
  entry: "./page.ts",
  injection: "on-demand",
  world: "isolated",
  actions: {
    ReadTitle: Action.make({ success: Schema.String }),
    Mark: Action.make({}),
  },
})
