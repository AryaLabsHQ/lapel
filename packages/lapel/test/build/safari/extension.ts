import { Effect } from "effect"
import { Extension } from "lapel"
import * as Browser from "lapel/browser"
import * as Safari from "lapel/safari"
import { Page } from "./page.ts"

export default Extension.make(
  "SafariFixture",
  { name: "Lapel Safari fixture", version: "1.0.0", targets: [Safari.Target()] },
  Effect.all([
    Browser.Command(
      "copy-sample",
      { description: "Copy Lapel sample", shortcut: { default: "Ctrl+Shift+Y" } },
      Page.Copy,
    ),
    Browser.ContextMenu(
      "copy-menu",
      { title: "Copy Lapel sample", contexts: ["page", "selection", "frame"] },
      Page.Copy,
    ),
  ]),
)
