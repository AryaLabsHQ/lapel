import { Extension } from "lapel"
import * as Browser from "lapel/browser"
import { Page } from "./resources.ts"

export const Shortcut = Browser.Command(
  "mark-page",
  {
    description: "Mark the current page",
    shortcut: { default: "Ctrl+Shift+Y", mac: "Command+Shift+Y" },
  },
  Page.Mark,
)

export default Extension.make("Shortcut", { name: "Lapel Shortcut", version: "1.0.0" }, Shortcut)
