import * as Chrome from "@lapeljs/core/chrome"
import { Effect } from "effect"

export const BroadReader = Chrome.ContentScript("BroadReader", {
  entry: import.meta.url,
  injection: "automatic",
  world: "isolated",
  matches: ["file:///*", "*://*/*"],
  broadAccess: "Opens pages saved on this computer",
  runAt: "document_start",
})

export default BroadReader.implement(Effect.void)
