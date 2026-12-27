import { Extension } from "@lapeljs/core"
import * as Browser from "@lapeljs/core/browser"
import * as Chrome from "@lapeljs/core/chrome"
import * as Firefox from "@lapeljs/core/firefox"
import * as Safari from "@lapeljs/core/safari"
import { Effect } from "effect"
import { Page, Panel, Shortcut } from "./src/Resources.ts"

export const CopyPageMenu = Browser.ContextMenu(
  "copy-page-as-markdown",
  { title: "Copy Page as Markdown", contexts: ["page", "frame"] },
  Page.CopyPage,
)

export const CopySelectionMenu = Browser.ContextMenu(
  "copy-selection-as-markdown",
  { title: "Copy Selection as Markdown", contexts: ["selection"] },
  Page.CopySelection,
)

export const targets = [
  Chrome.Target(),
  Firefox.Target({
    id: "markdown-it@lapel.example",
    dataCollection: { required: ["none"] },
  }),
  Safari.Target(),
] as const

export default Extension.make(
  "MarkdownIt",
  {
    name: "Markdown It",
    version: "1.0.0",
    targets,
    icons: { 16: "icon-16.png", 32: "icon-32.png", 48: "icon-48.png", 128: "icon-128.png" },
    description: "Copy a page, selection or element as Markdown and save the latest clip.",
  },
  Effect.gen(function* () {
    yield* Shortcut
    yield* CopyPageMenu
    yield* CopySelectionMenu
    yield* Panel
  }),
)
