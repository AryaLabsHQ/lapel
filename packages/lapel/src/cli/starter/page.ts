import * as Browser from "@lapeljs/core/browser"
import { Effect } from "effect"
import { Page } from "./resources.ts"

export default Page.implement({
  Mark: {
    uses: { doc: Browser.document },
    run: ({ doc }) =>
      Effect.sync(() => {
        const root = doc.documentElement
        root.style.outline = root.style.outline ? "" : "4px solid #008265"
      }),
  },
})
