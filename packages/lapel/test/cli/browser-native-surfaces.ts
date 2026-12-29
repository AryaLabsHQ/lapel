import assert from "node:assert/strict"
import { join } from "node:path"
import { openBrowser } from "../../src/cli/browser-driver.ts"
import { launchBrowser } from "../../src/cli/dev/browser.ts"
import { openDisplay } from "../../src/cli/native-display.ts"
import {
  newTab,
  outcomes,
  popup,
  project,
  resources,
  workspace,
} from "./browser-surfaces-project.ts"

// Native menus and shortcuts, on a private Xvfb display. Run through tests/browser/native.ts
// for Chrome, or `bun run test:firefox bun packages/lapel/test/cli/browser-native-surfaces.ts`.
assert.equal(process.platform, "linux", "Native input needs the isolated Linux display")
const target = process.env.LAPEL_FIREFOX_NATIVE === "1" ? "firefox" : "chrome"
// Only Chrome can restart. The other cases of the group keep the shared browser open meanwhile.
const chrome = target === "chrome"
// Name a resource, or isolation, to run that group alone.
const only = process.argv[2]
using tmp = workspace()

const cwd = project(tmp.path, "menus", {
  "popup.ts": popup,
  ...(chrome && { "new-tab.ts": newTab }),
  "resources.ts": `
    import { Action } from "@lapeljs/core"
    ${resources}
    export const Page = Browser.ContentScript("Page", {
      entry: "./page.ts",
      injection: "on-demand",
      world: "isolated",
      actions: { Mark: Action.make({}), Copy: Action.make({}) },
    })
    export const Mark = Browser.Command(
      "mark",
      // Firefox on Linux already uses Ctrl+Shift+Y.
      { description: "Mark the page", shortcut: { default: "Alt+Shift+Y" } },
      Page.Mark,
    )
    export const Copy = Browser.Command(
      "copy",
      { description: "Copy", shortcut: { default: "Alt+Shift+U" } },
      Page.Copy,
    )
    const menu = (name: string, contexts: ("frame" | "selection")[], frame?: "top") =>
      Browser.ContextMenu(name, { title: name, contexts, ...(frame && { frame }) }, Page.Mark)
    export const Inner = menu("inner", ["frame"])
    export const Top = menu("top", ["frame"], "top")
    export const Picked = menu("picked", ["selection"], "top")
  `,
  "page.ts": `
    import * as Browser from "@lapeljs/core/browser"
    import { Effect } from "effect"
    import { Page } from "./resources.ts"

    export default Page.implement({
      Mark: { uses: {}, run: () => Effect.sync(() => void (document.body.dataset.marked = "")) },
      Copy: {
        uses: { write: Browser.Clipboard.write },
        run: ({ write }) => Effect.orDie(write("copied")),
      },
    })
  `,
  "extension.ts": `
    import { Extension } from "@lapeljs/core"
    import * as Chrome from "@lapeljs/core/chrome"
    import * as Firefox from "@lapeljs/core/firefox"
    import { Effect } from "effect"
    import { Copy, Inner, Mark, NewTab, Panel, Picked, Top } from "./resources.ts"

    const targets = [
      Chrome.Target(),
      Firefox.Target({ id: "surfaces@lapel.example", dataCollection: { required: ["none"] } }),
    ] as const
    export default Extension.make(
      "Menus",
      { name: "Scenario menus", version: "1", targets },
      Effect.all([Panel, Mark, Copy, Inner, Top, Picked, ...(${chrome} ? [NewTab] : [])]),
    )
  `,
  "lapel.tests.ts": `
    import { BrowserTest } from "@lapeljs/core/testing"
    import { Effect } from "effect"
    import { Copy, Inner, Mark, NewTab, Panel, Picked, Pinned, Top } from "./resources.ts"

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
      ...(${chrome} ? [
        // Native input before and after each way to start Chrome again, with storage kept.
        BrowserTest.scenario("shortcut-restarts", {
          target: Mark,
          uses: {
            page: BrowserTest.Page, keyboard: BrowserTest.Keyboard, popup: BrowserTest.Popup,
            storage: BrowserTest.Storage, browser: BrowserTest.Browser,
            newTab: BrowserTest.NewTab,
          },
          run: ({ page, keyboard, popup, storage, browser, newTab }) =>
            Effect.gen(function* () {
              const mark = Effect.gen(function* () {
                const doc = yield* page.open({ html })
                yield* doc.expectAbsent(marked)
                yield* keyboard.press(Mark)
                yield* doc.expectAttached(marked)
              })
              yield* mark
              yield* popup.open(Panel)
              yield* popup.click("#pin")
              yield* popup.expectText("#status", "saved")
              yield* popup.close()
              yield* browser.restart()
              yield* storage.expect(Pinned, true)
              yield* mark
              const tab = yield* newTab.open(NewTab)
              yield* tab.expectText("#status", "ready")
              const [restored] = yield* browser.restore(NewTab)
              yield* restored.expectText("#status", "ready")
              yield* storage.expect(Pinned, true)
              yield* mark
            }),
        }),
        BrowserTest.scenario("clipboard-restarts", {
          target: Copy,
          uses: {
            page: BrowserTest.Page, keyboard: BrowserTest.Keyboard,
            clipboard: BrowserTest.Clipboard, browser: BrowserTest.Browser,
          },
          run: ({ page, keyboard, clipboard, browser }) =>
            Effect.gen(function* () {
              const copy = Effect.gen(function* () {
                yield* page.open({ html })
                yield* keyboard.press(Copy)
                yield* clipboard.expectText("copied")
              })
              yield* copy
              yield* browser.restart()
              yield* copy
              yield* browser.restart()
              yield* copy
            }),
        }),
        BrowserTest.scenario("menu-restarts", {
          target: Top,
          uses: { page: BrowserTest.Page, menu: BrowserTest.Menu, browser: BrowserTest.Browser },
          run: ({ page, menu, browser }) =>
            Effect.gen(function* () {
              const choose = Effect.gen(function* () {
                const doc = yield* page.open({ html })
                yield* menu.choose(Top, { kind: "frame", selector: "p", ...inside })
                yield* doc.expectAttached(marked)
                yield* doc.expectAbsent(marked, inside)
              })
              yield* choose
              yield* browser.restart()
              yield* choose
            }),
        }),
      ] : []),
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
  ["top", chrome ? ["top", "menu-restarts"] : ["top"]],
  ["picked", ["selection"]],
  ["mark", chrome ? ["shortcut", "shortcut-restarts"] : ["shortcut"]],
  ...(chrome ? [["copy", ["clipboard-restarts"]] as const] : []),
  ["Panel", ["popup"]],
] as const) {
  if (only && only !== id) continue
  assert.deepEqual(
    await outcomes(cwd, id, target),
    Object.fromEntries(names.map((name) => [name, "passed"])),
    id,
  )
  console.log(`${target}: ${names.join(", ")} passed`)
}

// Keys and copies of a case with its own browser reach neither the shared browser nor the
// display this process was started from, before and after a restart.
if (chrome && (!only || only === "isolation")) {
  const cli = join(import.meta.dir, "../../src/cli/lapel.ts")
  const built = Bun.spawnSync([process.execPath, cli, "build"], { cwd })
  assert.equal(built.exitCode, 0, built.stderr.toString())

  await using desktop = await openDisplay()
  await using user = await launchBrowser(false, desktop.env)
  const typed = await user.newPage()
  await typed.setContent("<input autofocus>")
  await typed.bringToFront()
  await typed.locator("input").focus()
  await desktop.keys("a")
  await typed.waitForFunction(() => document.querySelector("input")?.value === "a")
  const before = { DISPLAY: process.env.DISPLAY, XAUTHORITY: process.env.XAUTHORITY }
  Object.assign(process.env, {
    DISPLAY: desktop.env.DISPLAY,
    XAUTHORITY: desktop.env.XAUTHORITY,
  })
  try {
    const own = {
      id: "mark",
      layer: "browser",
      file: "",
      uses: ["page", "keyboard", "clipboard", "browser"],
    }
    const other = { ...own, uses: ["page", "keyboard", "clipboard"] }
    await using session = await openBrowser("chrome", join(cwd, "dist"), true, [], [own, other])
    assert.equal(session.native, true)
    await using shared = await session.scenario(other)
    await using owned = await session.scenario(own)
    const html = "<p>Page</p>"
    const marked = { op: "page.expectAttached", selector: "body[data-marked]" } as const
    const unmarked = { op: "page.expectAbsent", selector: "body[data-marked]" } as const
    const copied = (text: string) => ({ op: "clipboard.expectText", text }) as const
    await shared.step({ op: "page.open", html })
    for (const restart of [false, true]) {
      if (restart) await owned.step({ op: "browser.restart" })
      await owned.step({ op: "page.open", html })
      await owned.step({ op: "keyboard.press", command: "mark" })
      await owned.step(marked)
      // Each launch starts with an empty clipboard, so the text is always a new copy.
      await owned.step(copied(""))
      await owned.step({ op: "keyboard.press", command: "copy" })
      await owned.step(copied("copied"))
      await shared.step(unmarked)
      await shared.step(copied(""))
      assert.equal(await typed.locator("input").inputValue(), "a")
    }
    // The shared browser does answer its own keys.
    await shared.step({ op: "keyboard.press", command: "mark" })
    await shared.step(marked)
  } finally {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
  console.log("chrome: native input stayed in its own browser")
}
