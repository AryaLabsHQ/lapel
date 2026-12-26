import { Effect } from "effect"
import { Binding } from "lapel"
import * as Chrome from "lapel/chrome"
import type { Clip, ConversionError } from "./Clip.ts"
import { LastClip, lastClipKey } from "./Resources.ts"

// Resolved independently in each host. The focused host writes.
export const CopyAndSave = Binding.make("CopyAndSave", {
  uses: { write: Chrome.Clipboard.write, save: LastClip.write },
  run: ({ write, save }, clip: Clip) =>
    Effect.gen(function* () {
      yield* write(clip.markdown)
      // Once copied, even an unexpected storage defect is a partial success.
      yield* Effect.suspend(() => save(clip)).pipe(
        Effect.catchDefect(() =>
          Effect.fail(new Chrome.StorageError({ key: lastClipKey, reason: "WriteFailed" })),
        ),
      )
    }),
})

export function explain(
  error:
    | Chrome.ClipboardError
    | Chrome.StorageError
    | Chrome.TransportError
    | Chrome.ActionDefect
    | Chrome.PopupError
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
      return "Open chrome://extensions/shortcuts to configure the shortcut."
  }
}
