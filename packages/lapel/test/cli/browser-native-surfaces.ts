import assert from "node:assert/strict"
import { outcomes, popup, project, resources, workspace } from "./browser-surfaces-project.ts"

// Native menus and shortcuts, on a private Xvfb display. Run through tests/browser/native.ts
// for Chrome, or `bun run test:firefox bun packages/lapel/test/cli/browser-native-surfaces.ts`.
assert.equal(process.platform, "linux", "Native input needs the isolated Linux display")
const target = process.env.LAPEL_FIREFOX_NATIVE === "1" ? "firefox" : "chrome"
using tmp = workspace()

const cwd = project(tmp.path, "menus", {
  "popup.ts": popup,
  "resources.ts": `
    import { Action } from "@lapeljs/core"
    ${resources}
    export const Page = Browser.ContentScript("Page", {
      entry: "./page.ts",
      injection: "on-demand",
      world: "isolated",
      actions: { Mark: Action.make({}) },
    })
    export const Mark = Browser.Command(
      "mark",
      // Firefox on Linux already uses Ctrl+Shift+Y.
      { description: "Mark the page", shortcut: { default: "Alt+Shift+Y" } },
      Page.Mark,
    )
    const menu = (name: string, contexts: ("frame" | "selection")[], frame?: "top") =>
      Browser.ContextMenu(name, { title: name, contexts, ...(frame && { frame }) }, Page.Mark)
    export const Inner = menu("inner", ["frame"])
    export const Top = menu("top", ["frame"], "top")
    export const Picked = menu("picked", ["selection"], "top")
  `,
  "page.ts": `
    import { Effect } from "effect"
    import { Page } from "./resources.ts"

    export default Page.implement({
      Mark: { uses: {}, run: () => Effect.sync(() => void (document.body.dataset.marked = "")) },
    })
  `,
  "extension.ts": `
    import { Extension } from "@lapeljs/core"
    import * as Chrome from "@lapeljs/core/chrome"
    import * as Firefox from "@lapeljs/core/firefox"
    import { Effect } from "effect"
    import { Inner, Mark, Panel, Picked, Top } from "./resources.ts"

    const targets = [
      Chrome.Target(),
      Firefox.Target({ id: "surfaces@lapel.example", dataCollection: { required: ["none"] } }),
    ] as const
    export default Extension.make(
      "Menus",
      { name: "Scenario menus", version: "1", targets },
      Effect.all([Panel, Mark, Inner, Top, Picked]),
    )
  `,
  "lapel.tests.ts": `
    import { BrowserTest } from "@lapeljs/core/testing"
    import { Effect } from "effect"
    import { Inner, Mark, Panel, Picked, Pinned, Top } from "./resources.ts"

    // The second frame's opaque origin makes it cross-origin: its parent sees no contentDocument,
    // and activeTab does not reach it. Only an action in the top frame can answer a choice there.
    const html =
      '<p>Top</p><iframe id="same" srcdoc="<p>Same</p>"></iframe>' +
      '<iframe id="frame" sandbox="allow-scripts" ' +
      'srcdoc="<p>Child</p><details><summary>Show</summary>More</details>"></iframe>'
    const marked = "body[data-marked]"
    const inside = { frame: "#frame" }
    const same = { frame: "#same" }

    export default [
      BrowserTest.scenario("frame", {
        target: Inner,
        uses: { page: BrowserTest.Page, menu: BrowserTest.Menu },
        run: ({ page, menu }) =>
          Effect.gen(function* () {
            const doc = yield* page.open({ html })
            yield* menu.choose(Inner, { kind: "frame", selector: "p", ...same })
            yield* doc.expectAttached(marked, same)
            yield* doc.expectAbsent(marked)
          }),
      }),
      BrowserTest.scenario("top", {
        target: Top,
        uses: { page: BrowserTest.Page, menu: BrowserTest.Menu, popup: BrowserTest.Popup },
        run: ({ page, menu, popup }) =>
          Effect.gen(function* () {
            const doc = yield* page.open({ html })
            yield* popup.open(Panel)
            yield* popup.expectText("p", "First")
            yield* popup.close()
            yield* menu.choose(Top, { kind: "frame", selector: "p", ...inside })
            yield* doc.expectAttached(marked)
            yield* doc.expectAbsent(marked, inside)
          }),
      }),
      BrowserTest.scenario("selection", {
        target: Picked,
        uses: { page: BrowserTest.Page, menu: BrowserTest.Menu },
        run: ({ page, menu }) =>
          Effect.gen(function* () {
            const doc = yield* page.open({ html })
            yield* doc.expectAbsent("details[open]", inside)
            yield* doc.click("summary", inside)
            yield* doc.expectAttached("details[open]", inside)
            yield* doc.selectText("p", inside)
            yield* menu.choose(Picked, { kind: "selection", selector: "p", ...inside })
            yield* doc.expectAttached(marked)
            yield* doc.expectAbsent(marked, inside)
          }),
      }),
      BrowserTest.scenario("shortcut", {
        target: Mark,
        uses: { page: BrowserTest.Page, keyboard: BrowserTest.Keyboard, popup: BrowserTest.Popup },
        run: ({ page, keyboard, popup }) =>
          Effect.gen(function* () {
            const doc = yield* page.open({ html })
            yield* popup.open(Panel)
            yield* popup.expectText("p", "First")
            yield* popup.close()
            yield* keyboard.press(Mark)
            yield* doc.expectAttached(marked)
          }),
      }),
      BrowserTest.scenario("popup", {
        target: Panel,
        uses: { page: BrowserTest.Page, popup: BrowserTest.Popup, storage: BrowserTest.Storage },
        run: ({ page, popup, storage }) =>
          Effect.gen(function* () {
            yield* storage.seed({ theme: "light", ["__proto__"]: 1 }, { area: "sync" })
            yield* storage.seed({ note: "seeded", nested: { list: [1] } })
            yield* storage.expectAll({ theme: "light", ["__proto__"]: 1 }, { area: "sync" })
            yield* storage.expectRaw("nested", ["list", 0], 1)
            yield* storage.expectAbsent("theme")
            yield* storage.expectAbsent("note", { area: "sync" })
            yield* page.open({ html })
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
    ]
  `,
})

for (const [id, names] of [
  ["inner", ["frame"]],
  ["top", ["top"]],
  ["picked", ["selection"]],
  ["mark", ["shortcut"]],
  ["Panel", ["popup"]],
] as const) {
  assert.deepEqual(
    await outcomes(cwd, id, target),
    Object.fromEntries(names.map((name) => [name, "passed"])),
    id,
  )
  console.log(`${target}: ${names.join(", ")} passed`)
}
