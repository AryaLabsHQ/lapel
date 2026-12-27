import * as Browser from "@lapeljs/core/browser"
import { Effect } from "effect"
import { Page } from "./resources.ts"

export default Page.implement({
  ReadTitle: {
    uses: { doc: Browser.document },
    run: ({ doc }) => Effect.sync(() => doc.title),
  },
  Mark: {
    uses: { doc: Browser.document, read: Page.ReadTitle },
    run: ({ doc, read }) =>
      Effect.gen(function* () {
        const title = yield* read()
        const root = doc.documentElement
        root.dataset.lapelCount = String(Number(root.dataset.lapelCount ?? 0) + 1)
        root.dataset.lapelTitle = title
        root.style.outline = "4px solid #008265"
      }),
  },
})
