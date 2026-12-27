import assert from "node:assert/strict"
import type { Extension } from "@lapeljs/core"
import * as BrowserTest from "@lapeljs/core/browser/testing"
import { Deferred, Effect, Redacted } from "effect"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Story } from "effect/ui/testing"
import { type Clip, ConversionError } from "../src/Clip.ts"
import Panel, { PanelView } from "../src/Panel.ts"
import { Commands, Expire } from "../src/PanelCommands.ts"
import { PanelMessage as M } from "../src/PanelModel.ts"
import { LastClip, Page, Shortcut } from "../src/Resources.ts"

const saved: Clip = {
  kind: "page",
  title: "Saved",
  markdown: "# Saved",
  url: "https://fixture.test/notes",
  capturedAt: 1000,
}
const draft = { ...saved, title: "Draft", markdown: "# Draft" }
const shortcut = "Command+Shift+M"
const restored = M.Restored({ clip: Redacted.make(saved), shortcut, problem: null })
const partial = M.Copied({ clip: Redacted.make(draft), saved: false })
const warning = "Copied, but couldn’t save the preview."
const button = (name: string) => HtmlLocator.role("button", { name })
const preview = HtmlLocator.role("region", { name: "Markdown preview" })
const alert = HtmlLocator.role("alert")

export function shortcutSettings(target: Extension.Target) {
  return Effect.scoped(
    Effect.gen(function* () {
      for (const assigned of [shortcut, undefined]) {
        const { play, openedShortcuts, clipboard } = yield* BrowserTest.popup(Panel, {
          target,
          bindings: [
            BrowserTest.action(Page.ReadPage, () => Effect.succeed(draft)),
            BrowserTest.action(Page.StartPicker, () => Effect.die("Unexpected picker")),
            BrowserTest.shortcut(Shortcut, assigned),
            BrowserTest.storage(LastClip, { initial: saved, failWrites: "WriteFailed" }),
            BrowserTest.clipboard(),
          ],
        })
        const configure = button(assigned ? `Configure shortcut ${assigned}` : "Configure shortcut")
        yield* play.click(configure)
        const help = "In Safari, open Settings → Extensions → Markdown It to edit the shortcut."
        if (target.name === "safari") {
          yield* play.expect(HtmlLocator.role("status")).toHaveText(help)
          assert.equal(yield* openedShortcuts, 0)
        } else {
          assert.equal(yield* openedShortcuts, 1)
        }
        yield* play.expect(alert).toBeAbsent()
        yield* play.expect(preview).toHaveText("# Saved")
        yield* play.expect(button("Copy page")).toBeEnabled()
        assert.equal(yield* clipboard.attempts, 0)
        if (target.name === "safari") {
          yield* play.click(button("Copy page"))
          yield* play.expect(alert).toHaveText(warning)
          yield* play.click(configure)
          yield* play.expect(alert).toHaveText(`${warning} ${help}`)
          yield* play.expect(preview).toHaveText("# Draft")
          assert.equal(yield* clipboard.attempts, 1)
        }
      }
    }),
  )
}

export const story = Effect.scoped(
  Effect.gen(function* () {
    const panel = yield* Story.make(PanelView, {})
    panel
      .keepPending(Commands.Restore)
      .send(M.ClickedCopy())
      .expectExact(Commands.Restore)
      .resolve(Commands.Restore, restored)
      .send(M.ClickedCopy())
      .keepPending(Commands.CopyPage)
      .send(M.ClickedCopy())
      .send(M.ClickedPick())
      .expectExact(Commands.CopyPage)
      .resolve(Commands.CopyPage, partial)
      .expectNone()
    assert.equal(panel.model.busy, false)
    assert.equal(panel.model.unsaved, true)
    assert.ok(panel.model.clip)
    assert.deepEqual(Redacted.value(panel.model.clip), draft)

    panel
      .send(M.ClickedCopy())
      .resolve(Commands.CopyPage, M.Copied({ clip: partial.clip, saved: true }))
      .resolve(Expire, M.ExpiredConfirmation())
    assert.equal(panel.model.unsaved, false)
    assert.equal(panel.model.copied, false)
  }),
)

export const scene = Effect.scoped(
  Effect.gen(function* () {
    const scene = yield* HtmlScene.make(PanelView, {})
    scene
      .resolve(Commands.Restore, restored)
      .expect(preview)
      .toHaveText("# Saved")
      .click(button("Copy page"))
      .expectExact(Commands.CopyPage)
      .expect(button("Copy page"))
      .toHaveAttribute("aria-disabled", "true")
      .resolve(Commands.CopyPage, partial)
      .expect(alert)
      .toHaveText(warning)
      .expect(preview)
      .toHaveText("# Draft")
      .expect(button("Copy again"))
      .toBeEnabled()
      .expect(button("Download"))
      .toBeEnabled()
  }),
)

export const emptyCopy = Effect.scoped(
  Effect.gen(function* () {
    const scene = yield* HtmlScene.make(PanelView, {})
    const empty = HtmlLocator.role("heading", { name: "Nothing clipped yet" })
    scene
      .expect(empty)
      .toBeAbsent()
      .resolve(Commands.Restore, M.Restored({ clip: null, shortcut, problem: null }))
      .expect(empty)
      .toExist()
      .click(button("Copy page"))
      .expectExact(Commands.CopyPage)
      .expect(HtmlLocator.role("status"))
      .toHaveText("Copying the page…")
      .expect(button("Copy page"))
      .toHaveAttribute("aria-disabled", "true")
      .expect(empty)
      .toExist()
      .resolve(Commands.CopyPage, M.Failed({ reason: "No readable content here." }))
      .expect(alert)
      .toHaveText("No readable content here.")
      .expect(empty)
      .toExist()
      .expect(button("Copy page"))
      .toBeEnabled()
  }),
)

function saveFailure(failWrites: "WriteFailed" | "Defect") {
  return Effect.scoped(
    Effect.gen(function* () {
      const { play, clipboard, storage, files } = yield* BrowserTest.popup(Panel, {
        bindings: [
          BrowserTest.action(Page.ReadPage, () => Effect.succeed(draft)),
          BrowserTest.action(Page.StartPicker, () => Effect.void),
          BrowserTest.shortcut(Shortcut, shortcut),
          BrowserTest.storage(LastClip, { initial: saved, failWrites }),
          BrowserTest.clipboard(),
        ],
      })
      yield* play.expect(preview).toHaveText("# Saved")
      yield* play.click(button("Copy page"))
      yield* play.expect(alert).toHaveText(warning)
      yield* play.expect(preview).toHaveText("# Draft")
      assert.equal(yield* clipboard.attempts, 1)
      assert.deepEqual(yield* clipboard.writes, ["# Draft"])
      assert.deepEqual(yield* storage.read(LastClip), saved)

      yield* play.click(button("Download"))
      const [file] = files.downloads()
      assert.ok(file)
      assert.equal(file.name, "Draft.md")
      assert.equal(yield* Effect.promise(() => file.text()), "# Draft")
      assert.equal(yield* clipboard.attempts, 1)
      yield* play.click(button("Copy again"))
      assert.deepEqual(yield* clipboard.writes, ["# Draft", "# Draft"])
      assert.deepEqual(yield* storage.read(LastClip), saved)
    }),
  )
}

export const play = saveFailure("WriteFailed")
export const storageDefect = saveFailure("Defect")

export const failedCopy = Effect.scoped(
  Effect.gen(function* () {
    let empty = true
    const { play, clipboard, storage } = yield* BrowserTest.popup(Panel, {
      bindings: [
        BrowserTest.action(Page.ReadPage, () =>
          empty ? Effect.fail(new ConversionError({ reason: "Empty" })) : Effect.succeed(draft),
        ),
        BrowserTest.action(Page.StartPicker, () => Effect.void),
        BrowserTest.shortcut(Shortcut, undefined),
        BrowserTest.storage(LastClip, { initial: saved }),
        BrowserTest.clipboard({ failWrites: "WriteFailed" }),
      ],
    })
    yield* play.click(button("Copy page"))
    yield* play.expect(alert).toHaveText("No readable content here.")
    assert.equal(yield* clipboard.attempts, 0)
    empty = false
    yield* play.click(button("Copy page"))
    yield* play
      .expect(alert)
      .toHaveText("Couldn’t copy. Keep the page in focus and check clipboard access.")
    yield* play.expect(preview).toHaveText("# Saved")
    assert.equal(yield* clipboard.attempts, 1)
    assert.deepEqual(yield* clipboard.writes, [])
    assert.deepEqual(yield* storage.read(LastClip), saved)
  }),
)

export const pickerReady = Effect.scoped(
  Effect.gen(function* () {
    const ready = yield* Deferred.make<void>()
    let unavailable = true
    const { play, closed } = yield* BrowserTest.popup(Panel, {
      bindings: [
        BrowserTest.action(Page.ReadPage, () => Effect.die("Unexpected conversion")),
        BrowserTest.action(Page.StartPicker, () =>
          unavailable ? Effect.die("Picker unavailable") : Deferred.await(ready),
        ),
        BrowserTest.shortcut(Shortcut, shortcut),
        BrowserTest.storage(LastClip),
        BrowserTest.clipboard(),
      ],
    })
    yield* play.click(button("Pick element"))
    yield* play.expect(alert).toHaveText("The page action stopped unexpectedly.")
    assert.equal(yield* closed, 0)
    unavailable = false
    yield* play.click(button("Pick element"))
    yield* play.expect(HtmlLocator.role("status")).toHaveText("Opening the element picker…")
    assert.equal(yield* closed, 0)
    yield* Deferred.succeed(ready, undefined)
    yield* play.expect(button("Copy page")).toBeEnabled()
    assert.equal(yield* closed, 1)
  }),
)

export const unreachable = Effect.scoped(
  Effect.gen(function* () {
    const { play, clipboard } = yield* BrowserTest.popup(Panel, {
      bindings: [
        BrowserTest.action(Page.ReadPage, { transportFailure: "inject" }),
        BrowserTest.action(Page.StartPicker, () => Effect.void),
        BrowserTest.shortcut(Shortcut, shortcut),
        BrowserTest.storage(LastClip),
        BrowserTest.clipboard(),
      ],
    })
    yield* play.click(button("Copy page"))
    yield* play
      .expect(alert)
      .toHaveText("Can’t reach this tab. Open a regular web page and try again.")
    yield* play.expect(HtmlLocator.role("heading", { name: "Nothing clipped yet" })).toExist()
    yield* play.expect(button("Copy page")).toBeEnabled()
    assert.equal(yield* clipboard.attempts, 0)
  }),
)
