import { BrowserTest } from "@lapeljs/core/testing"
import { Effect } from "effect"
import { commands } from "./popup.ts"
import { Panel, Preferences } from "./resources.ts"

export default [
  BrowserTest.scenario("ChangePace", {
    target: Panel,
    covers: [Preferences, Preferences.Read, Preferences.Save, commands.Load, commands.Save],
    installation: { network: "offline", origins: ["https://journal.example.test"] },
    uses: {
      page: BrowserTest.Page,
      popup: BrowserTest.Popup,
      storage: BrowserTest.Storage,
      background: BrowserTest.Background,
    },
    run: ({ page, popup, storage, background }) =>
      Effect.gen(function* () {
        yield* page.open({ url: "https://journal.example.test/", html: "<title>Journal</title>" })
        yield* popup.open(Panel)
        const estimate = popup.locator("footer")
        yield* estimate.expectText("900 words in 4 min")
        yield* popup.button("180 words per minute").click({ command: commands.Save })
        yield* estimate.expectText("900 words in 5 min")
        yield* storage.expectRaw("wpm", [], 180)
        yield* popup.expectAction(Preferences.Read, { success: 180 })

        // Change storage behind the open popup, then reload the displayed estimate.
        yield* popup.expectAction(Preferences.Save, { payload: 300, success: 300 })
        yield* estimate.expectText("900 words in 5 min")
        yield* popup.button("Refresh").press("Enter", { command: commands.Load })
        yield* estimate.expectText("900 words in 3 min")
        yield* popup.expectNoOverflow()
        yield* popup.screenshot("tempo-popup")
        yield* popup.close()

        yield* background.terminate()
        yield* popup.open(Panel)
        yield* background.expectRunning()
        yield* popup.locator("footer").expectText("900 words in 3 min")
        yield* popup.close()
      }),
  }),
]
