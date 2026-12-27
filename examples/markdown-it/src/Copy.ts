import { Binding } from "@lapeljs/core"
import * as Browser from "@lapeljs/core/browser"
import { Effect } from "effect"
import type { Clip, ConversionError } from "./Clip.ts"
import { LastClip, lastClipKey } from "./Resources.ts"

// Resolved independently in each host. The focused host writes.
export const CopyAndSave = Binding.make("CopyAndSave", {
  uses: { write: Browser.Clipboard.write, save: LastClip.write },
  run: ({ write, save }, clip: Clip) =>
    Effect.gen(function* () {
      yield* write(clip.markdown)
      // Once copied, even an unexpected storage defect is a partial success.
      yield* Effect.suspend(() => save(clip)).pipe(
        Effect.catchDefect(() =>
          Effect.fail(new Browser.StorageError({ key: lastClipKey, reason: "WriteFailed" })),
        ),
      )
    }),
})

export const shortcutHelp = "Configure the shortcut in your browser’s extension settings."

export function explain(
  error:
    | Browser.ClipboardError
    | Browser.StorageError
    | Browser.TransportError
    | Browser.ActionDefect
    | Browser.PopupError
    | ConversionError,
) {
  switch (error._tag) {
    case "ClipboardError":
      return error.reason === "InsecureContext"
        ? "Try Copy page in the popup on this site."
        : "Couldn’t copy. Keep the page in focus and check clipboard access."
    case "ConversionError":
      if (error.reason === "NoSelection") return "Select some text first."
      return error.reason === "Empty"
        ? "No readable content here."
        : "Couldn’t convert this content."
    case "StorageError":
      return "Copied, but couldn’t save the preview."
    case "TransportError":
      return "Can’t reach this tab. Open a regular web page and try again."
    case "ActionDefect":
      return "The page action stopped unexpectedly."
    case "PopupError":
      return shortcutHelp
  }
}
