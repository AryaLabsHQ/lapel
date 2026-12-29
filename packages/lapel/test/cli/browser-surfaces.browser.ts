import assert from "node:assert/strict"
import {
  metadata,
  newTabOnly,
  newTab,
  outcomes,
  popup,
  project,
  resources,
  workspace,
} from "./browser-surfaces-project.ts"

// Scenarios run through the CLI against a real headless Chromium with a private profile.
using tmp = workspace()

const full = project(tmp.path, "full", {
  "resources.ts": resources,
  "new-tab.ts": newTab,
  "popup.ts": popup,
  "extension.ts": `
    import { Extension } from "@lapeljs/core"
    import { Effect } from "effect"
    import { NewTab, Panel } from "./resources.ts"
    const roots = Effect.all([NewTab, Panel])
    export default Extension.make("Surfaces", ${metadata}, roots)
  `,
  "lapel.tests.ts": `
    import { BrowserTest } from "@lapeljs/core/testing"
    import { Effect } from "effect"
    import { NewTab, Panel, Pinned } from "./resources.ts"

    export default [
      BrowserTest.scenario("tabs", {
        target: NewTab,
        uses: { newTab: BrowserTest.NewTab, storage: BrowserTest.Storage },
        run: ({ newTab, storage }) =>
          Effect.gen(function* () {
            yield* storage.seed({ theme: "light" }, { area: "sync" })
            yield* storage.seed({ note: "seeded", ["__proto__"]: 1 })
            const first = yield* newTab.open(NewTab)
            yield* first.expectText("#status", "ready")
            yield* first.expectText("#theme", "light")
            const second = yield* newTab.open(NewTab)
            yield* second.expectText("#theme", "light")
            yield* first.click("button")
            yield* first.expectText("#theme", "dark")
            yield* second.expectText("#theme", "dark")
            yield* storage.expectAll({ theme: "dark" }, { area: "sync" })
            yield* second.fill("textarea", "typed")
            yield* second.expectText("#status", "sav", { contains: true })
            yield* storage.expectRaw("note", [], "typed")
            yield* storage.expectAbsent("note", { area: "sync" })
            yield* storage.expectAbsent("theme")
            yield* first.expectAttached("textarea")
            yield* first.expectAbsent("#missing")
            yield* first.reload()
            yield* first.expectText("#theme", "dark")
            yield* first.close()
            yield* second.expectAttached("textarea")
          }),
      }),
      BrowserTest.scenario("popup", {
        target: Panel,
        uses: { page: BrowserTest.Page, popup: BrowserTest.Popup, storage: BrowserTest.Storage },
        run: ({ page, popup, storage }) =>
          Effect.gen(function* () {
            yield* page.open({ html: "<p>Fixture</p>" })
            yield* popup.open(Panel)
            yield* popup.expectText("p", "First")
            yield* popup.click("#pin")
            yield* popup.expectText("#status", "saved")
            yield* storage.expect(Pinned, true)
            yield* popup.click("#close")
            yield* popup.close()
            yield* popup.open(Panel)
            yield* popup.expectText("p", "First")
            yield* popup.close()
          }),
      }),
      BrowserTest.scenario("refused", {
        target: Panel,
        uses: { page: BrowserTest.Page, popup: BrowserTest.Popup, newTab: BrowserTest.NewTab },
        run: ({ page, popup, newTab }) =>
          Effect.gen(function* () {
            yield* page.open({ html: "<p>Fixture</p>" })
            yield* popup.open(Panel)
            yield* newTab.open(NewTab)
          }),
      }),
    ]
  `,
})

const alone = newTabOnly(tmp.path)

assert.deepEqual(await outcomes(full, "NewTab"), { tabs: "passed" })
assert.deepEqual(await outcomes(full, "Panel"), {
  popup: "passed",
  refused: { operation: "newTab.open", reason: "Close the popup first." },
})
// This process has a network, so the installed driver must refuse before it starts Chrome.
// new-tab-installed.browser.ts runs the same scenario in the offline container.
assert.deepEqual(await outcomes(alone, "NewTab"), {
  alone: "passed",
  installed: "LAPEL_INSTALLATION_OFFLINE",
})
console.log(
  "Chrome drove two new tabs, a worker-free new tab, both storage areas, popups and refusals",
)
