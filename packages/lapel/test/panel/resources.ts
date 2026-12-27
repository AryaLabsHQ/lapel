import { Action } from "@lapeljs/core"
import * as Chrome from "@lapeljs/core/chrome"
import { Schema } from "effect"

export const Page = Chrome.ContentScript("Page", {
  entry: "./page.ts",
  injection: "on-demand",
  world: "isolated",
  actions: {
    Read: Action.make({ success: Schema.String }),
    Unused: Action.make({ error: Chrome.ClipboardError }),
  },
})

// The content entry also imports this module. Let Bun omit the unused UI services there.
export const Panel = /* @__PURE__ */ Chrome.Popup("Panel", {
  entry: "./popup.ts",
  title: "Read",
  styles: ["./panel.css"],
})
