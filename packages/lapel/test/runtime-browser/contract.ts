import { Schema } from "effect"
import * as Chrome from "../../src/chrome/index.ts"
import { Action } from "../../src/index.ts"

export const Page = Chrome.ContentScript("Page", {
  entry: new URL("./page.ts", import.meta.url).href,
  injection: "on-demand",
  world: "isolated",
  actions: {
    Read: Action.make({ success: Schema.String }),
    Copy: Action.make({ error: Chrome.ClipboardError }),
  },
})
