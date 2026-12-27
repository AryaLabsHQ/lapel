import { BrowserTest, Fixture } from "@lapeljs/core/testing"
import { Effect } from "effect"
import { Commands, Panel } from "./popup.ts"

const origin = "https://notebook.test"
const account = { privateOwner: "PRIVATE_OWNER" }
const saved = { ...account, note: "PRIVATE_BODY" }
const command = { command: Commands.Save }
const cases = ["Compare", "Mismatch", "Preview", "Synthetic", "Unchanged", "Measure"] as const

function scenario(name: "Reference" | (typeof cases)[number]) {
  const fixture = Fixture.compose(
    { origins: [origin] },
    { storage: name === "Unchanged" ? saved : account },
  )
  return BrowserTest.scenario(name, {
    target: Panel,
    covers: [Commands.Save],
    installation: fixture.installation,
    uses: { page: BrowserTest.Page, popup: BrowserTest.Popup, storage: BrowserTest.Storage },
    run: ({ page, popup, storage }) =>
      Effect.gen(function* () {
        yield* fixture.setup({ storage })
        const doc = yield* page.open({ url: origin, html: "<main></main>" })
        if (name === "Reference") {
          const next = yield* doc.history({
            kind: "pushState",
            url: `${origin}/PRIVATE_PAGE`,
            append: { selector: "main", html: "<p>PRIVATE_ARTICLE</p>" },
          })
          yield* next.locator("main p").expectText("PRIVATE_ARTICLE")
        }
        yield* popup.open(Panel)
        const status = popup.locator("#root p")
        const save = popup.button("PRIVATE_SAVE")
        yield* status.expectText("PRIVATE_DRAFT")
        if (name === "Measure") {
          yield* popup.preview({ width: 280, height: 140 })
          yield* popup.expectSize({ width: 281, height: 140 })
          return
        }
        if (name === "Preview") {
          // The named click leaves the saved toolbar unchanged. Only the separate
          // preview starts in the draft state, even though the locator is identical.
          yield* save.click()
          yield* status.expectText("PRIVATE_SAVED")
          yield* save.click(command)
          yield* popup.preview({ width: 280, height: 140 })
          yield* status.expectText("PRIVATE_DRAFT")
          yield* popup.endPreview()
          yield* status.expectText("PRIVATE_SAVED")
          return yield* popup.close()
        }

        if (name === "Reference") yield* status.screenshot("draft")
        if (name === "Synthetic") yield* popup.click("#root button")
        else if (name === "Compare") yield* save.press("Enter", command)
        else yield* save.click(command)
        // Wait for the write to finish without claiming an exact before/after
        // change when the command is meant to be graded on storage alone.
        if (name === "Unchanged" || name === "Compare")
          yield* popup.expectText("#root p", "PRIVATE_SAVED")
        else yield* status.expectText("PRIVATE_SAVED")
        yield* storage.expectAll(saved)
        yield* storage.expectAbsent("privateDraft")
        if (name === "Reference") yield* status.screenshot("saved")
        if (name === "Compare") yield* status.expectScreenshot("saved")
        if (name === "Mismatch") yield* status.expectScreenshot("draft")
        yield* popup.close()
      }),
  })
}

export default process.env.LAPEL_COMPARE ? cases.map(scenario) : [scenario("Reference")]
