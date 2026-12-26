import { Schema } from "effect"
import { legacyScript } from "../../src/chrome/script.ts"

export const Page = legacyScript("Article", {
  entry: new URL("./page.ts", import.meta.url).href,
  injection: "on-demand",
  world: "isolated",
})

export const Read = Page.contract("Read", {
  payload: Schema.NumberFromString,
  success: Schema.NumberFromString,
  error: Schema.NumberFromString,
})
