import * as Chrome from "@lapeljs/core/chrome"
import { Effect } from "effect"
import { Highlighter } from "./resources.ts"

export const Reader = Chrome.ContentScript("DeferredReader", {
  entry: "./invalid-reader.ts",
  injection: "automatic",
  world: "isolated",
  matches: ["https://example.test/*"],
  runAt: "document_idle",
})

export default Reader.implement({
  // @ts-expect-error A content script runs on the website's origin, which cannot start the worker.
  uses: { highlight: Highlighter.highlight },
  run: () => Effect.void,
})
