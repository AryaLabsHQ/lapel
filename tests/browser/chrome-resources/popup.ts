import * as Browser from "@lapeljs/core/browser"
import { Effect } from "effect"

export const Panel = Browser.Popup("Panel", {
  entry: import.meta.url,
  title: "Reader",
  styles: [new URL("./popup.css", import.meta.url).href],
})

export default Panel.mount((root) =>
  Effect.gen(function* () {
    root.textContent = "Reading"
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        root.replaceChildren()
        await chrome.storage.local.set({ popup: "closed" })
      }),
    )
    yield* Effect.promise(() => chrome.storage.local.set({ popup: "open" }))
  }),
)
