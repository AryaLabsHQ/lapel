import { BrowserTest } from "@lapeljs/core/testing"
import { Effect } from "effect"
import { essay, journal } from "./fixture.ts"
import { commands } from "./overlay.ts"
import paceCases from "./pace-case.ts"
import { Reader } from "./readers.ts"
import { Preferences } from "./resources.ts"

export default [
  ...paceCases,
  BrowserTest.scenario("ReadEssay", {
    target: Reader,
    covers: [Preferences.Read, commands.Estimate],
    installation: journal.installation,
    uses: { page: BrowserTest.Page, storage: BrowserTest.Storage },
    run: (api) =>
      Effect.gen(function* () {
        yield* journal.setup(api)
        const article = yield* api.page.open(essay)
        yield* article.expectScript(Reader)
        const badge = article.overlay("tempo-reader")
        const estimate = badge.locator('[role="status"]')
        yield* estimate.expectText("2 min read")
        yield* article.expectAction(Reader, Preferences.Read, { success: 180 })
        yield* article.screenshot("tempo-essay")

        yield* api.storage.seed({ wpm: 300 })
        yield* estimate.expectText("2 min read")
        yield* badge.button("Recalculate").click({ command: commands.Estimate })
        yield* estimate.expectText("1 min read")
      }),
  }),
]
