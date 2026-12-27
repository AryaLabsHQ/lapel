# Verify a command in the installed UI

Use a command journey when you need to show what a user can do in the packaged extension. Choose an [offline Chrome scenario](installed.md), list the command in `covers`, then name it on the control that triggers it. Check a change a user can see or a value the extension saves.

## Save from a popup

Suppose the counter starts at 1 and **Save** writes 2. Import the same command object the popup uses. Register this case in `lapel.tests.ts` with your project's module paths.

```ts
import { BrowserTest } from "@lapeljs/core/testing"
import { Effect } from "effect"
import { Panel } from "./resources.ts"
import { Commands } from "./popup.ts"

export default [
  BrowserTest.scenario("SaveCounter", {
    target: Panel,
    covers: [Commands.Save],
    installation: { network: "offline", origins: ["https://example.test"] },
    uses: { page: BrowserTest.Page, popup: BrowserTest.Popup },
    run: ({ page, popup }) =>
      Effect.gen(function* () {
        yield* page.open({ url: "https://example.test/", html: "<main>Counter</main>" })
        yield* popup.open(Panel)
        const counter = popup.locator("p")
        yield* counter.expectText("Success 1")
        yield* popup.button("Save").click({ command: Commands.Save })
        yield* counter.expectText("Success 2")
        yield* popup.close()
      }),
  }),
]
```

With the [offline Chrome runner](offline.md), select the browser group that covers `Panel/Save`. The group includes other browser cases registered on the same owner. Use the second command for the full report.

```sh
bun lapel test --offline --id Panel/Save --layer browser --json
bun lapel verify --offline --json
```

For a keyboard path, use `popup.button("Save").press("Enter", { command: Commands.Save })`. Named presses support Enter and Space on a located control. For an overlay, first confirm that the automatic script ran in this document with `yield* article.expectScript(Reader)`. Use controls on `article.overlay("reader-panel")` and a command belonging to that script.

## Choose an outcome

- **Rendered change**. Check the same locator before and after the input. Use different exact text or values, a change in checked, selected or disabled state, or a transition between visible and absent. A substring can match both states, so it cannot establish a change. Use the locator's method for both checks.
- **Storage change**. Declare `BrowserTest.Storage` and follow the input with a storage expectation such as `yield* storage.expectRaw("counter", [], 2)`. The driver samples storage just before the input. Only a newly satisfied expectation earns credit. A checkpoint proving that a value stayed unchanged cannot establish the effect of the click.

Check storage **before** calling `popup.close()`, even when the control closes its own popup. An explicit close can run teardown code that writes to storage, so Lapel stops attributing changes to the input at that step. You can check the value again after closing to verify that it persists.

An observation such as [`network.expectPending(route)`](fixtures.md#restart-a-worker-during-a-request) can sit between the input and the outcome. It confirms a pending worker request and leaves the journey open. Replacing the route with `network.service(...)` changes the fixture and resets the journey.

Start the pair again after another input, navigation, fixture change, preview or direct action request. In upgrade tests, make the claim on the current build. Screenshots and preview checks can test appearance independently.

## Interpret the evidence

The report records a declared command ID, the input and the observed outcome. For rendered changes, the receipt uses case-local numbers for each locator and property (`probe`) and each distinct matched value (`state`). Those numbers have no meaning across cases. Locators, text and payloads stay out of the step metadata.

A journey establishes that a change followed the input. Another event, such as a poll, can also update the display. The receipt cannot identify which internal handler ran or which worker request it sent. For example, a `Panel/Status` query may contact the worker on mount. To check a user refresh, put the exported `Status` query in `covers`, check the stale display, press **Refresh** with `{ command: Status }` and check the updated display. To test a worker reply separately, use `popup.expectAction`. It sends a new request and can repeat a write.

A case must prove every command it declares. In a Chrome plan, `coverage.unverifiedCommands` lists affected commands before execution. After verification, inspect `VerifyUnverifiedCommands` for remaining gaps, even when the run passes. A toolbar fixture can check the popup without exercising a named command in an installed scenario.
