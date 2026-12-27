import * as Chrome from "@lapeljs/core/chrome"
import { Effect } from "effect"

export const Reader = Chrome.ContentScript("Reader", {
  entry: import.meta.url,
  injection: "automatic",
  world: "isolated",
  matches: ["https://notebook.test/read/*"],
  runAt: "document_end",
})

export default Reader.implement({
  uses: {},
  run: () =>
    Effect.sync(() => {
      document.documentElement.dataset.notebook = "ready"
    }),
})
