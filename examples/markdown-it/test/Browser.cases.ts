import { BrowserTest } from "@lapeljs/core/testing"
import { Effect } from "effect"
import { CopyPageMenu, CopySelectionMenu } from "../extension.ts"
import { LastClip, Panel, Shortcut } from "../src/Resources.ts"

const source = import.meta.url
const copy = {
  page: BrowserTest.Page,
  clipboard: BrowserTest.Clipboard,
  storage: BrowserTest.Storage,
} as const
const fromMenu = { ...copy, menu: BrowserTest.Menu } as const
const fromPopup = { ...copy, popup: BrowserTest.Popup } as const
const picker = '[data-markdown-it="picker"]'

// The same selector exists in all three documents. Only the second frame has the expected clip.
const frames = {
  html: `<title>Parent</title><p>Parent text</p>
    <iframe srcdoc="<title>Sibling</title><p>Sibling text</p>"></iframe>
    <iframe id="notes" srcdoc="<title>Notebook</title><h2>Day two</h2><p>Pack <strong>water</strong>.</p>"></iframe>`,
}
const frame = "#notes"

export default [
  BrowserTest.scenario("CopyShortcut", {
    source,
    target: Shortcut,
    uses: { ...copy, keyboard: BrowserTest.Keyboard, background: BrowserTest.Background },
    run: ({ page, keyboard, background, clipboard, storage }) =>
      Effect.gen(function* () {
        yield* page.open({ html: "<title>Trail</title><h2>Ridge</h2><p>Start <em>early</em>.</p>" })
        yield* background.terminate()
        yield* keyboard.press(Shortcut)
        yield* background.expectRunning()
        const markdown = "## Ridge\n\nStart _early_."
        yield* clipboard.expectText(markdown, { contains: true })
        yield* storage.expectFields(
          LastClip,
          { kind: "page", title: "Trail", markdown },
          { contains: ["markdown"] },
        )
      }),
  }),
  BrowserTest.scenario("CopyPageMenu", {
    source,
    target: CopyPageMenu,
    uses: fromMenu,
    run: ({ page, menu, clipboard, storage }) =>
      Effect.gen(function* () {
        yield* page.open({ html: "<title>Before</title><h2>Old route</h2>" })
        yield* page.navigate({ html: "<title>After</title><h2>New route</h2>" })
        yield* menu.choose(CopyPageMenu, { kind: "page", selector: "h2" })
        yield* clipboard.expectText("## New route", { contains: true })
        yield* storage.expectFields(
          LastClip,
          { kind: "page", title: "After", markdown: "## New route" },
          { contains: ["markdown"] },
        )
      }),
  }),
  BrowserTest.scenario("CopyFrame", {
    source,
    target: CopyPageMenu,
    uses: fromMenu,
    run: ({ page, menu, clipboard, storage }) =>
      Effect.gen(function* () {
        yield* page.open(frames)
        yield* menu.choose(CopyPageMenu, { kind: "frame", selector: "p", frame })
        const markdown = "## Day two\n\nPack **water**."
        yield* clipboard.expectText(markdown, { contains: true })
        yield* storage.expectFields(
          LastClip,
          { kind: "page", title: "Notebook", markdown },
          { contains: ["markdown"] },
        )
      }),
  }),
  BrowserTest.scenario("CopySelection", {
    source,
    target: CopySelectionMenu,
    uses: fromMenu,
    run: ({ page, menu, clipboard, storage }) =>
      Effect.gen(function* () {
        const doc = yield* page.open(frames)
        yield* doc.selectText("p", { frame })
        yield* menu.choose(CopySelectionMenu, { kind: "selection", selector: "p", frame })
        yield* clipboard.expectText("Pack **water**.")
        yield* storage.expectFields(LastClip, {
          kind: "selection",
          title: "Selection from: Notebook",
          markdown: "Pack **water**.",
        })
      }),
  }),
  BrowserTest.scenario("CopyPopup", {
    source,
    target: Panel,
    uses: fromPopup,
    run: ({ page, popup, clipboard, storage }) =>
      Effect.gen(function* () {
        yield* page.open({ html: "<title>Journal</title><h2>Night hike</h2>" })
        yield* popup.open(Panel)
        yield* popup.click("#convert button")
        yield* popup.expectText("pre", "## Night hike", { contains: true })
        yield* popup.close()
        yield* clipboard.expectText("## Night hike", { contains: true })
        yield* storage.expectFields(
          LastClip,
          { kind: "page", title: "Journal", markdown: "## Night hike" },
          { contains: ["markdown"] },
        )
        yield* page.navigate({ html: "<title>Next page</title><h2>Unrelated</h2>" })
        yield* popup.open(Panel)
        yield* popup.expectText(".clip h2", "Journal")
        yield* popup.expectText("pre", "## Night hike", { contains: true })
        yield* popup.close()
      }),
  }),
  BrowserTest.scenario("PickElement", {
    source,
    target: Panel,
    uses: fromPopup,
    run: ({ page, popup, clipboard, storage }) =>
      Effect.gen(function* () {
        const doc = yield* page.open({
          html: '<title>Routes</title><a href="/map"><span id="label">Find the trail</span></a>',
        })
        yield* popup.open(Panel)
        yield* popup.click("#pick button")
        yield* doc.expectAttached(picker)
        yield* doc.click("#label")
        yield* doc.expectAbsent(picker)
        yield* doc.expectAttached("#label")
        yield* clipboard.expectText("[Find the trail](/map)")
        yield* storage.expectFields(LastClip, {
          kind: "element",
          title: "Element from: Routes",
          markdown: "[Find the trail](/map)",
        })
      }),
  }),
  BrowserTest.scenario("NavigatePicker", {
    source,
    target: Panel,
    uses: fromPopup,
    run: ({ page, popup, clipboard, storage }) =>
      Effect.gen(function* () {
        const doc = yield* page.open({ html: "<title>Camp</title><h2>Original</h2>" })
        yield* popup.open(Panel)
        yield* popup.click("#convert button")
        yield* popup.expectText("pre", "## Original", { contains: true })
        yield* popup.click("#pick button")
        yield* doc.expectAttached(picker)
        const next = yield* page.navigate({ html: "<title>Town</title><h2>Replacement</h2>" })
        yield* next.expectAbsent(picker)
        yield* next.click("h2")
        yield* clipboard.expectText("## Original", { contains: true })
        yield* storage.expectFields(
          LastClip,
          { kind: "page", title: "Camp", markdown: "## Original" },
          { contains: ["markdown"] },
        )
      }),
  }),
]
