import { Effect } from "effect"
import { Extension } from "lapel"
import * as Chrome from "lapel/chrome"
import { Page, Panel, Shortcut } from "./src/Resources.ts"

export default Extension.make(
  "MarkdownIt",
  {
    name: "Markdown It",
    version: "1.0.0",
    icons: { 16: "icon-16.png", 32: "icon-32.png", 48: "icon-48.png", 128: "icon-128.png" },
    description: "Copy a page, selection or element as Markdown and save the latest clip.",
  },
  Effect.gen(function* () {
    yield* Shortcut

    yield* Chrome.ContextMenu(
      "copy-page-as-markdown",
      { title: "Copy Page as Markdown", contexts: ["page", "frame"] },
      Page.CopyPage,
    )

    yield* Chrome.ContextMenu(
      "copy-selection-as-markdown",
      { title: "Copy Selection as Markdown", contexts: ["selection"] },
      Page.CopySelection,
    )

    yield* Panel
  }),
)
