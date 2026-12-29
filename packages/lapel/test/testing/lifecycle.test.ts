import { expect, test } from "bun:test"
import * as Chrome from "@lapeljs/core/chrome"
import { BrowserTest } from "@lapeljs/core/testing"
import { Effect, Option, Schema } from "effect"
import { storageLimit } from "../../src/chrome/storage-area.ts"
import { usesSharedProfile } from "../../src/cli/browser-driver.ts"
import { refusals } from "../../src/cli/fixture-fault.ts"
import type { TestRef } from "../../src/cli/protocol.ts"
import { BrowserStep, chromeOnly } from "../../src/testing/protocol.ts"
import { runScenario } from "../../src/testing/session.ts"

const Page = Chrome.NewTab("NewTab", { title: "New tab", entry: "./new-tab.ts" })
const Panel = Chrome.Popup("Panel", { title: "Panel", entry: "./panel.ts" })
const spec = {
  target: Page,
  uses: {
    newTab: BrowserTest.NewTab,
    page: BrowserTest.Page,
    popup: BrowserTest.Popup,
    browser: BrowserTest.Browser,
  },
}
const html = { html: "<p></p>" }

/** Run a scenario whose last operation is refused. */
async function attempt(item: Parameters<typeof runScenario>[0]) {
  const steps: BrowserStep[] = []
  const failure = await Effect.runPromise(
    Effect.flip(runScenario(item, (step) => Effect.sync(() => void steps.push(step)))),
  )
  return { steps, failure }
}

test("a closing click ends the handle and closing the popup again sends nothing", async () => {
  const { steps, failure } = await attempt(
    BrowserTest.scenario("Lifecycle", {
      ...spec,
      run: ({ page, popup, newTab }) =>
        Effect.gen(function* () {
          const tab = yield* newTab.open(Page)
          yield* tab.byRole("button", "Save").click({ close: true })
          yield* page.open(html)
          yield* popup.open(Panel)
          yield* popup.click("#save", { close: true })
          yield* popup.close()
          yield* popup.open(Panel)
          yield* popup.close()
          const other = yield* newTab.open(Page)
          yield* other.click("#save", { close: true })
          yield* other.click("#save")
        }),
    }),
  )
  expect(steps).toEqual([
    { op: "newTab.open", newTab: "NewTab", token: 1 },
    {
      op: "newTab.control",
      token: 1,
      control: { kind: "click", locator: { role: "button", name: "Save" }, close: true },
    },
    { op: "page.open", ...html },
    { op: "popup.open", popup: "Panel" },
    { op: "popup.click", selector: "#save", close: true },
    { op: "popup.open", popup: "Panel" },
    { op: "popup.close" },
    { op: "newTab.open", newTab: "NewTab", token: 2 },
    { op: "newTab.click", token: 2, selector: "#save", close: true },
  ])
  expect(failure).toMatchObject({ detail: "This new tab is not open." })
})

test("a restart closes every handle and a restore returns the tabs that were open", async () => {
  const { steps, failure } = await attempt(
    BrowserTest.scenario("Lifecycle", {
      ...spec,
      run: ({ page, newTab, browser }) =>
        Effect.gen(function* () {
          const first = yield* newTab.open(Page)
          yield* newTab.open(Page)
          yield* first.leave()
          yield* newTab.open(Page)
          const [second, third, none] = yield* browser.restore(Page)
          expect(none).toBeUndefined()
          yield* second!.reload()
          yield* third!.close()
          yield* page.open(html)
          yield* browser.restart()
          yield* page.open(html)
          yield* second!.reload()
        }),
    }),
  )
  expect(steps.slice(4)).toEqual([
    { op: "browser.restore", newTab: "NewTab", tokens: [4, 5] },
    { op: "newTab.reload", token: 4 },
    { op: "newTab.close", token: 5 },
    { op: "page.open", ...html },
    { op: "browser.restart" },
    { op: "page.open", ...html },
  ])
  expect(failure).toMatchObject({ detail: "This new tab is not open." })
})

test("going back returns to the earlier page's handle", async () => {
  const { steps, failure } = await attempt(
    BrowserTest.scenario("Lifecycle", {
      ...spec,
      run: ({ page }) =>
        Effect.gen(function* () {
          const first = yield* page.open({ body: "{}", contentType: "application/json" })
          const second = yield* page.navigate(html)
          yield* second.back()
          yield* first.press("Mod+k")
          yield* first.back()
        }),
    }),
  )
  expect(steps.map((step) => step.op)).toEqual([
    "page.open",
    "page.navigate",
    "page.back",
    "page.press",
  ])
  expect(failure).toMatchObject({ detail: "There is no earlier page to go back to." })
})

test("lifecycle operations say why they cannot run", async () => {
  const cases = [
    {
      reason: "Open a new tab before restoring the session.",
      item: BrowserTest.scenario("Restore", {
        ...spec,
        run: ({ browser }) => browser.restore(Page),
      }),
    },
    {
      reason: "Close the popup first.",
      item: BrowserTest.scenario("Refused", {
        ...spec,
        run: ({ page, popup }) =>
          Effect.gen(function* () {
            const doc = yield* page.open(html)
            yield* popup.open(Panel)
            yield* doc.expectText("p", "x")
            yield* doc.reload()
          }),
      }),
    },
    {
      reason: "Name the popup command that opens the shortcut settings.",
      item: BrowserTest.scenario("Refused", {
        ...spec,
        run: ({ page, popup }) =>
          Effect.gen(function* () {
            yield* page.open(html)
            yield* popup.open(Panel)
            yield* popup.click("#shortcuts")
            yield* popup.expectShortcutSettings()
          }),
      }),
    },
    {
      reason:
        "A fault was never confirmed. After the write or reply it affects, call its expectInjected().",
      item: BrowserTest.scenario("Refused", {
        ...spec,
        run: ({ newTab }) =>
          Effect.gen(function* () {
            const tab = yield* newTab.open(Page)
            yield* tab.refuseWrites()
          }),
      }),
    },
  ]
  for (const { reason, item } of cases)
    expect((await attempt(item)).failure).toMatchObject({ reason: "InvalidStep", detail: reason })
})

test("the wire accepts one page source, one fault description and only a true close", () => {
  const decode = Schema.decodeUnknownOption(BrowserStep, { onExcessProperty: "error" })
  const valid = (step: unknown) => Option.isSome(decode(step))
  const body = { body: "{}", contentType: "application/json" }
  const refuse = { op: "popup.fault", fault: 1, action: "refuse" }
  for (const step of [
    { op: "page.open", ...body, status: 404, secure: false },
    { ...refuse, limit: "Space" },
    { ...refuse, area: "sync", limit: "WriteRate" },
    { op: "newTab.click", token: 1, selector: "a", close: true },
    { op: "browser.restore", newTab: "NewTab", tokens: [1, 2] },
  ])
    expect([step, valid(step)]).toEqual([step, true])
  for (const step of [
    { op: "page.open", ...body, ...html },
    { op: "page.open", body: "{}" },
    // Only the sync area limits single items and rates.
    { ...refuse, limit: "WriteRate" },
    { op: "popup.fault", fault: 1, action: "recover", limit: "Space" },
    { op: "newTab.click", token: 1, selector: "a", close: false },
    { op: "page.back", fromCache: false },
    { op: "browser.restore", newTab: "NewTab", tokens: [1, 1] },
  ])
    expect([step, valid(step)]).toEqual([step, false])
})

test("only Chrome's driver performs page lifecycle steps", () => {
  const steps: BrowserStep[] = [
    { op: "browser.restart" },
    { op: "page.back" },
    { op: "page.open", body: "{}", contentType: "application/json" },
  ]
  expect(steps.map(chromeOnly)).toEqual([true, true, true])
  expect(chromeOnly({ op: "page.open", ...html })).toBe(false)
})

test("a refused write uses words that name its limit", () => {
  for (const [limit, message] of Object.entries(refusals))
    expect<string | undefined>(storageLimit(new Error(message))).toBe(limit)
})

test("a scenario that restarts Chrome never opens the shared profile", () => {
  const ref: TestRef = { id: "NewTab", layer: "browser", file: "lapel.tests.ts", name: "a" }
  expect(usesSharedProfile([{ ...ref, uses: ["newTab"] }])).toBe(true)
  expect(usesSharedProfile([{ ...ref, uses: ["newTab", "browser"] }])).toBe(false)
})
