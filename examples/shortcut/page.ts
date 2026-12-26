import { Effect } from "effect"
import * as Chrome from "lapel/chrome"
import { Page } from "./resources.ts"

export default Page.implement({
  ReadTitle: {
    uses: { doc: Chrome.document },
    run: ({ doc }) => Effect.sync(() => doc.title),
  },
  Mark: {
    uses: { doc: Chrome.document, read: Page.ReadTitle },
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
