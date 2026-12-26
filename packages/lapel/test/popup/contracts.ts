import { Schema } from "effect"
import * as Chrome from "../../src/chrome/index.ts"

export const Page = Chrome.ContentScript("Article", {
  entry: new URL("./page.ts", import.meta.url).href,
  injection: "on-demand",
  world: "isolated",
})

export const Read = Page.contract("Read", {
  payload: Schema.NumberFromString,
  success: Schema.NumberFromString,
  error: Schema.NumberFromString,
})
