import { Action } from "lapel"
import * as Chrome from "lapel/chrome"

export const Page = Chrome.ContentScript("Page", {
  entry: "./page.ts",
  injection: "on-demand",
  world: "isolated",
  actions: { Mark: Action.make({}) },
})
