import { BrowserTest } from "@lapeljs/core/testing"
import { Effect } from "effect"
import { Panel } from "./resources.ts"

export default [
  BrowserTest.scenario("deferred", {
    target: Panel,
    uses: { page: BrowserTest.Page, popup: BrowserTest.Popup },
    run: ({ page, popup }) =>
      Effect.gen(function* () {
        yield* page.open({ html: "<p>Page</p>" })
        yield* popup.open(Panel)
        yield* popup.expectText("#result", "1, TransportError, 2, exported-by-lazy-module 2 words")
      }),
  }),
]
