import { expect, test } from "bun:test"
import { Action } from "@lapeljs/core"
import * as Browser from "@lapeljs/core/browser"
import * as Chrome from "@lapeljs/core/chrome"
import { BrowserTest } from "@lapeljs/core/testing"
import { Effect, Schema } from "effect"
import { BrowserStep, matchesArea } from "../../src/testing/protocol.ts"
import { runScenario } from "../../src/testing/session.ts"

const Page = Chrome.NewTab("NewTab", { title: "New tab", entry: "./new-tab.ts" })
const Panel = Chrome.Popup("Panel", { title: "Panel", entry: "./panel.ts" })
const Article = Chrome.ContentScript("Article", {
  entry: "./article.ts",
  injection: "on-demand",
  world: "isolated",
  actions: { Copy: Action.make({}) },
})
const Menu = Browser.ContextMenu("copy", { title: "Copy", contexts: ["page"] }, Article.Copy)
const Theme = Browser.Storage("theme", { version: 1, schema: Schema.String, area: "sync" })
const Note = Browser.Storage("note", { version: 1, schema: Schema.String })

async function record(item: Parameters<typeof runScenario>[0]) {
  const steps: BrowserStep[] = []
  await Effect.runPromise(
    runScenario(item, (step) =>
      Effect.sync(() => {
        steps.push(step)
      }),
    ),
  )
  return steps
}

test("two new tabs are addressed by token and only the sync area is named on the wire", async () => {
  const item = BrowserTest.scenario("Tabs", {
    target: Page,
    uses: { newTab: BrowserTest.NewTab, storage: BrowserTest.Storage },
    run: ({ newTab, storage }) =>
      Effect.gen(function* () {
        yield* storage.seed({ theme: "a" }, { area: "sync" })
        yield* storage.seed({ note: "b" }, { area: "local" })
        const first = yield* newTab.open(Page)
        const second = yield* newTab.open(Page)
        yield* first.fill("input", "")
        yield* second.expectText("p", "x", { contains: true })
        yield* storage.expect(Theme, "a")
        yield* storage.expect(Note, "b")
        yield* first.close()
        yield* second.reload()
      }),
  })
  const steps = await record(item)
  expect(steps.slice(0, 6)).toEqual([
    { op: "storage.seed", area: "sync", values: { theme: "a" } },
    { op: "storage.seed", values: { note: "b" } },
    { op: "newTab.open", newTab: "NewTab", token: 1 },
    { op: "newTab.open", newTab: "NewTab", token: 2 },
    { op: "newTab.fill", token: 1, selector: "input", value: "" },
    { op: "newTab.expectText", token: 2, selector: "p", text: "x", contains: true },
  ])
  expect(steps[6]).toMatchObject({ op: "storage.expect", area: "sync", key: "theme" })
  expect(steps[7]).not.toHaveProperty("area")
  expect(steps.slice(8)).toEqual([
    { op: "newTab.close", token: 1 },
    { op: "newTab.reload", token: 2 },
  ])
  expect(Schema.is(BrowserStep)({ op: "storage.seed", area: "local", values: { a: 1 } })).toBe(
    false,
  )
})

test("a popup may be opened beside a menu target", async () => {
  const item = BrowserTest.scenario("MenuPopup", {
    target: Menu,
    uses: { page: BrowserTest.Page, popup: BrowserTest.Popup },
    run: ({ page, popup }) =>
      Effect.gen(function* () {
        yield* page.open({ html: "<p></p>" })
        yield* popup.open(Panel)
        yield* popup.close()
      }),
  })
  expect((await record(item)).map((step) => step.op)).toEqual([
    "page.open",
    "popup.open",
    "popup.close",
  ])
})

test("a refused operation says why and never reaches the driver", async () => {
  const uses = { newTab: BrowserTest.NewTab, page: BrowserTest.Page, popup: BrowserTest.Popup }
  const spec = { target: Page, uses }
  const cases = [
    {
      reason: "This new tab is not open.",
      dispatched: 2,
      item: BrowserTest.scenario("Closed", {
        ...spec,
        run: ({ newTab }) =>
          Effect.gen(function* () {
            const tab = yield* newTab.open(Page)
            yield* tab.close()
            yield* tab.click("button")
          }),
      }),
    },
    {
      reason: "Close the popup first.",
      dispatched: 2,
      item: BrowserTest.scenario("Covered", {
        ...spec,
        run: ({ newTab, page, popup }) =>
          Effect.gen(function* () {
            yield* page.open({ html: "<p></p>" })
            yield* popup.open(Panel)
            yield* newTab.open(Page)
          }),
      }),
    },
    {
      reason: "Only an installed scenario can set a fixture url or responses.",
      dispatched: 0,
      item: BrowserTest.scenario("Routed", {
        ...spec,
        run: ({ page }) => page.open({ url: "https://site.test/", html: "<p></p>" }),
      }),
    },
  ]
  for (const { reason, dispatched, item } of cases) {
    let calls = 0
    const error = await Effect.runPromise(
      Effect.flip(runScenario(item, () => Effect.sync(() => void calls++))),
    )
    expect(error).toMatchObject({ reason: "InvalidStep", detail: reason, message: reason })
    expect(calls).toBe(dispatched)
  }
})

test("area expectations compare one whole storage area", () => {
  const values = { theme: { version: 1, value: "a" }, note: "b" }
  type Read = Parameters<typeof matchesArea>[0]
  const matches = (step: object) =>
    matchesArea(Schema.decodeUnknownSync(BrowserStep)(step) as Read, values)
  expect(matches({ op: "storage.expectAll", values })).toBe(true)
  expect(matches({ op: "storage.expectAll", values: { note: "b" } })).toBe(false)
  expect(matches({ op: "storage.expectAbsent", key: "missing" })).toBe(true)
  expect(matches({ op: "storage.expectAbsent", key: "note" })).toBe(false)
  expect(matches({ op: "storage.expectRaw", key: "theme", path: ["value"], expected: "a" })).toBe(
    true,
  )
  expect(matches({ op: "storage.expectRaw", key: "theme", path: ["value"], expected: "b" })).toBe(
    false,
  )
  expect(matches({ op: "storage.expect", key: "theme", record: values.theme })).toBe(true)
  expect(matches({ op: "storage.expect", key: "theme", record: { version: 1, value: "b" } })).toBe(
    false,
  )
})

// Type-only: a literal-id new tab page is a target and opens, and is not a popup.
BrowserTest.scenario("Types", {
  target: Chrome.NewTab("Literal", { title: "Literal", entry: "./new-tab.ts" }),
  uses: { newTab: BrowserTest.NewTab, popup: BrowserTest.Popup },
  run: ({ newTab, popup }) => {
    void newTab.open(Page)
    // @ts-expect-error a popup is not a new tab page
    void newTab.open(Panel)
    // @ts-expect-error a new tab page is not a popup
    void popup.open(Page)
    return Effect.void
  },
})
