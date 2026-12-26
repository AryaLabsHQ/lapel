import { Extension } from "lapel"
import * as Chrome from "lapel/chrome"
import { Page } from "./resources.ts"

const shortcut = Chrome.Command(
  "mark-page",
  {
    description: "Toggle the page outline",
    shortcut: { default: "Ctrl+Shift+Y", mac: "Command+Shift+Y" },
  },
  Page.Mark,
)

export default Extension.make("Outline", { name: "Page Outline", version: "1.0.0" }, shortcut)
