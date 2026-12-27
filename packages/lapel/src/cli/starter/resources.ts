import { Action } from "@lapeljs/core"
import * as Browser from "@lapeljs/core/browser"

export const Page = Browser.ContentScript("Page", {
  entry: "./page.ts",
  injection: "on-demand",
  world: "isolated",
  actions: { Mark: Action.make({}) },
})
