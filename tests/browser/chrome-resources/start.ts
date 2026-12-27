import { Effect } from "effect"
import * as Chrome from "lapel/chrome"

export const Start = Chrome.ContentScript("Start", {
  entry: import.meta.url,
  injection: "automatic",
  world: "isolated",
  matches: ["https://fixture.test/read/*"],
  runAt: "document_start",
})

export default Start.implement(
  Effect.sync(() => {
    document.documentElement.dataset.start = document.readyState
  }),
)
