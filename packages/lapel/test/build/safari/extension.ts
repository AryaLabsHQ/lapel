import { Extension } from "@lapeljs/core"
import * as Browser from "@lapeljs/core/browser"
import * as Safari from "@lapeljs/core/safari"
import { Effect } from "effect"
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
