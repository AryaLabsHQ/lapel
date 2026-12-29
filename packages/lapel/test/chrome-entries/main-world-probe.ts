import * as Chrome from "@lapeljs/core/chrome"
import { Effect } from "effect"

export const Probe = Chrome.ContentScript("Probe", {
  entry: import.meta.url,
  injection: "automatic",
  world: "main",
  matches: ["https://example.test/*"],
  runAt: "document_start",
})

export default Probe.implement(
  Effect.gen(function* () {
    document.title = "started"
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        document.title = "released"
      }),
    )
  }),
)
