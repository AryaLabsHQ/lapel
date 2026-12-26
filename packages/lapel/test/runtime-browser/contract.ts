import { Schema } from "effect"
import * as Chrome from "../../src/chrome/index.ts"

export const Page = Chrome.ContentScript("Page", {
  entry: new URL("./page.ts", import.meta.url).href,
  injection: "on-demand",
  world: "isolated",
})

export const Read = Page.contract("Read", { success: Schema.String })
