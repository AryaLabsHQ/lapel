import { Extension } from "@lapeljs/core"
import * as Browser from "@lapeljs/core/browser"
import { Page } from "./resources.ts"

export const shortcut = Browser.Command(
  "mark-page",
  {
    description: "Toggle the page outline",
    shortcut: { default: "Ctrl+Shift+Y", mac: "Command+Shift+Y" },
  },
  Page.Mark,
)

export default Extension.make("Outline", { name: "Page Outline", version: "1.0.0" }, shortcut)
