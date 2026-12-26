import { Effect } from "effect"
import { Extension } from "lapel"
import * as Chrome from "lapel/chrome"
import { command } from "./src/Contracts.ts"
import { CopyPage, CopySelection } from "./src/Page.ts"
import { Panel } from "./src/popup/Panel.ts"

export default Extension.make(
  "MarkdownIt",
  {
    name: "Markdown It",
    version: "1.0.0",
    icons: { 16: "icon-16.png", 32: "icon-32.png", 48: "icon-48.png", 128: "icon-128.png" },
    description: "Copy a page, selection or element as Markdown and save the latest clip.",
  },
  Effect.gen(function* () {
    yield* Chrome.Command(
      command,
      {
        description: "Copy page as Markdown",
        shortcut: { default: "Ctrl+Shift+Y", mac: "Command+Shift+M" },
      },
      CopyPage,
    )
    yield* Chrome.ContextMenu(
      "copy-page-as-markdown",
      {
        title: "Copy Page as Markdown",
        contexts: ["page", "frame"],
      },
      CopyPage,
    )
    yield* Chrome.ContextMenu(
      "copy-selection-as-markdown",
      {
        title: "Copy Selection as Markdown",
        contexts: ["selection"],
      },
      CopySelection,
    )
    yield* Panel
  }),
)
