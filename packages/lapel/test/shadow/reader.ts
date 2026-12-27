import * as Chrome from "@lapeljs/core/chrome"
import { Effect } from "effect"

export const Reader = Chrome.ContentScript("Reader", {
  entry: import.meta.url,
  injection: "automatic",
  world: "isolated",
  matches: ["https://example.test/*"],
  runAt: "document_start",
})
export default Reader.implement(Effect.void)
