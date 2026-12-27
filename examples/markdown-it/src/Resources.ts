import { Action } from "@lapeljs/core"
import * as Browser from "@lapeljs/core/browser"
import { Clip, ConversionError } from "./Clip.ts"

export const lastClipKey = "lastClip"
export const LastClip = Browser.Storage(lastClipKey, {
  version: 1,
  schema: Clip,
})

// File paths are resolved from extension.ts at plan time.
export const Page = Browser.ContentScript("Page", {
  entry: "./src/Page.ts",
  injection: "on-demand",
  world: "isolated",
  actions: {
    ReadPage: Action.make({ success: Clip, error: ConversionError }),
    CopyPage: Action.make({}),
    CopySelection: Action.make({}),
    StartPicker: Action.make({}),
  },
})

export const Shortcut = Browser.Command(
  "copy-as-markdown",
  {
    description: "Copy page as Markdown",
    shortcut: { default: "Ctrl+Shift+Y", mac: "Command+Shift+M" },
    shortcutOverrides: { firefox: { linux: "Alt+Shift+Y" } },
  },
  Page.CopyPage,
)

// The content entry also imports this module. Let Bun omit the unused UI services there.
export const Panel = /* @__PURE__ */ Browser.Popup("Panel", {
  entry: "./src/Panel.ts",
  title: "Markdown It",
  styles: ["./src/Panel.css"],
})
