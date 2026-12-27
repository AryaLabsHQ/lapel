import { Action } from "@lapeljs/core"
import * as Browser from "@lapeljs/core/browser"
import { Effect } from "effect"

export const Page = Browser.ContentScript("Page", {
  entry: import.meta.url,
  injection: "on-demand",
  world: "isolated",
  actions: { Copy: Action.make({ error: Browser.ClipboardError }) },
})

export default Page.implement({
  Copy: {
    uses: { doc: Browser.document, write: Browser.Clipboard.write },
    run: ({ doc, write }) =>
      Effect.gen(function* () {
        const { dataset } = doc.documentElement
        dataset.lapelCount = String(Number(dataset.lapelCount ?? 0) + 1)
        dataset.lapelCopy = "pending"
        yield* write("Lapel Safari fixture").pipe(
          Effect.tapError(({ reason }) =>
            Effect.sync(() => {
              dataset.lapelCopy = reason
            }),
          ),
        )
        dataset.lapelCopy = "copied"
      }),
  },
})
