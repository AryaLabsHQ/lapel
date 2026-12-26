import { Schema } from "effect"
import { Action } from "lapel"
import * as Browser from "lapel/browser"

export const Page = Browser.ContentScript("Page", {
  entry: "./page.ts",
  injection: "on-demand",
  world: "isolated",
  actions: {
    ReadTitle: Action.make({ success: Schema.String }),
    Mark: Action.make({}),
  },
})
