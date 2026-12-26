import { Effect } from "effect"
import * as Chrome from "lapel/chrome"
import { Clip, ConversionError } from "./Clip.ts"

export const command = "copy-as-markdown"
export const lastClip = Chrome.Storage("lastClip", { version: 1, schema: Clip })

export const Page = Chrome.ContentScript("Page", {
  entry: new URL("./Page.ts", import.meta.url).href,
  injection: "on-demand",
  world: "isolated",
})
export const readPage = Page.contract("ReadPage", { success: Clip, error: ConversionError })
export const startPicker = Page.contract("StartPicker", {})

// Bind in both hosts so the focused document always owns its clipboard write.
export const copyClip = Effect.gen(function* () {
  const copy = yield* Chrome.Clipboard.write
  const save = yield* lastClip.write
  return (clip: Clip) => copy(clip.markdown).pipe(Effect.andThen(() => save(clip)))
})

export function explain(error: Chrome.ClipboardError | ConversionError | Chrome.StorageError) {
  switch (error._tag) {
    case "ClipboardError":
      return error.reason === "InsecureContext"
        ? "Copy this page from the Markdown It popup. This site has no clipboard access."
        : "Couldn’t copy to the clipboard. Keep the page in focus and check clipboard access."
    case "ConversionError":
      if (error.reason === "NoSelection") return "Select some text, then right-click the selection."
      return error.reason === "Empty"
        ? "No readable content here."
        : "Couldn’t convert this content."
    case "StorageError":
      return "Copied, but couldn’t save the preview."
  }
}
