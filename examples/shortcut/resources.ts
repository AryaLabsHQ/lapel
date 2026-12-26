import { Schema } from "effect"
import { Action } from "lapel"
import * as Chrome from "lapel/chrome"

export const Page = Chrome.ContentScript("Page", {
  entry: "./page.ts",
  injection: "on-demand",
  world: "isolated",
  actions: {
    ReadTitle: Action.make({ success: Schema.String }),
    Mark: Action.make({}),
  },
})
