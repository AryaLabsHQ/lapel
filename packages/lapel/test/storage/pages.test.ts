import { expect, test } from "bun:test"
import * as Browser from "@lapeljs/core/browser"
import * as BrowserTest from "@lapeljs/core/browser/testing"
import { Deferred, Effect } from "effect"
import { TestClock } from "effect/testing"
import viewer, {
  Background as ViewerBackground,
  commands as viewerCommands,
  ExpansionStore,
  mount,
  SettingsStore as ViewerSettings,
  titled,
  Viewer,
} from "../chrome-test/viewer.ts"
import everyStore from "../panel/new-tab-page.ts"
import { Background, Settings, Visits, Zoom } from "../panel/new-tab-resources.ts"
import newTab from "./durable/new-tab.ts"
import popup from "./durable/popup.ts"
import { Note, Preferences, Saved, SettingsStore } from "./durable/resources.ts"
import { run } from "./pages.ts"

const openNote = Effect.fnUntraced(function* (
  raw: Record<string, unknown> = {},
  recovery?: Parameters<typeof BrowserTest.documentRecovery>[1],
) {
  const page = yield* BrowserTest.newTab(newTab, {
    bindings: [
      BrowserTest.storageRecord(Saved, { raw }),
      BrowserTest.documentRecovery(Note, recovery),
    ],
  })
  const note = page.document(Note)
  /** What the editor shows. */
  const shown = { content: "" }
  return {
    ...page,
    note,
    shown,
    state: () => page.play.root.model()?.state,
    stored: page.storage.readRecord(Saved),
    attach: (content: string) =>
      note.attach({
        content,
        replace: (content) => {
          shown.content = content
          return true
        },
      }),
  }
})

test("an attached editor's edit is copied at once and saved by the page's timer", () =>
  run(
    Effect.gen(function* () {
      const page = yield* openNote({ note: "Old" })
      expect(page.state()).toMatchObject({ _tag: "Saved", content: "Old" })
      const { edit } = yield* page.attach("Old")
      yield* edit("New")
      expect(yield* page.note.copies).toMatchObject([{ content: "New" }])
      expect(yield* page.stored).toMatchObject({ note: { value: "Old" } })

      yield* TestClock.adjust("1 second")
      expect(yield* page.stored).toMatchObject({ note: { value: "New" } })
      expect(page.state()).toMatchObject({ _tag: "Saved", content: "New" })
      expect(yield* page.note.copies).toEqual([])
    }),
  ))

test("an empty record gets the initial content", () =>
  run(
    Effect.gen(function* () {
      const page = yield* openNote()
      expect(page.state()).toMatchObject({ _tag: "Saved", content: "Welcome" })
      expect(yield* page.stored).toMatchObject({ note: { value: "Welcome" } })
    }),
  ))

test("work a closed page left is recovered before the editor attaches", () =>
  run(
    Effect.gen(function* () {
      const page = yield* openNote(
        { note: "Old" },
        { copies: [{ replaces: ["Old"], content: "Left behind" }] },
      )
      expect(page.state()).toMatchObject({ content: "Left behind" })
      yield* TestClock.adjust("1 second")
      expect(yield* page.stored).toMatchObject({ note: { value: "Left behind" } })
      expect(yield* page.note.copies).toEqual([])
    }),
  ))

test("a conflict keeps both versions until the page chooses", () =>
  run(
    Effect.gen(function* () {
      const page = yield* openNote({ note: "Old" })
      const { edit } = yield* page.attach("Old")
      yield* edit("Mine")
      yield* page.storage.changeRecord(Saved, { note: "Theirs" })
      yield* TestClock.adjust("1 second")
      expect(page.state()).toMatchObject({ _tag: "Conflict", content: "Mine", theirs: "Theirs" })
      expect(yield* page.stored).toMatchObject({ note: { value: "Theirs" } })

      yield* page.play.click("both")
      yield* TestClock.adjust("1 second")
      expect(yield* page.stored).toMatchObject({ note: { value: "Theirs\nMine" } })
      expect(page.state()).toMatchObject({ _tag: "Saved", content: "Theirs\nMine" })
      expect(page.shown.content).toBe("Theirs\nMine")
    }),
  ))

test("an edit shows on the page without waiting for a save that is held open", () =>
  run(
    Effect.gen(function* () {
      const saved = BrowserTest.storageRecord(Saved, { raw: { note: "Old" } })
      const held = yield* Deferred.make<void, Browser.StorageError>()
      const page = yield* BrowserTest.newTab(newTab, {
        bindings: [
          {
            ...saved,
            install: (state) =>
              Effect.andThen(
                saved.install(state),
                Effect.sync(() => state.overrides.set(Saved.write, () => Deferred.await(held))),
              ),
          },
          BrowserTest.documentRecovery(Note),
        ],
      })
      const state = () => page.play.root.model()?.state
      const { edit } = yield* page.document(Note).attach({ content: "Old", replace: () => true })
      yield* edit("First")
      expect(state()).toMatchObject({ _tag: "Unsaved", content: "First" })
      yield* TestClock.adjust("1 second")
      yield* edit("Second")
      expect(state()).toMatchObject({ _tag: "Saving", content: "Second", saved: "Old" })
      yield* Deferred.succeed(held, undefined)
    }),
  ))

test("a refused save names its limit, keeps the copy and saves on retry", () =>
  run(
    Effect.gen(function* () {
      const page = yield* openNote({ note: "Old" })
      const { edit } = yield* page.attach("Old")
      yield* page.storage.refuseWrites(Saved, "Space")
      yield* edit("New")
      yield* TestClock.adjust("1 second")
      expect(page.state()).toMatchObject({
        _tag: "Failed",
        recoverable: true,
        failure: { reason: "WriteFailed", limit: "Space" },
      })
      expect(yield* page.note.copies).toMatchObject([{ content: "New" }])
      yield* page.storage.refuseWrites(Saved, null)
      yield* page.play.click("retry")
      expect(page.state()).toMatchObject({ _tag: "Saved", content: "New" })
    }),
  ))

test("a page shown again takes over what another page left", () =>
  run(
    Effect.gen(function* () {
      const page = yield* openNote({ note: "Old" })
      yield* page.attach("Old")
      yield* page.note.leaveCopy({ replaces: ["Old"], content: "Left behind" })
      yield* page.note.visible(false)
      expect(page.state()).toMatchObject({ content: "Old" })
      yield* page.note.visible(true)
      yield* TestClock.adjust("1 second")
      expect(page.shown.content).toBe("Left behind")
      expect(yield* page.stored).toMatchObject({ note: { value: "Left behind" } })
    }),
  ))

test("copies that don't fit leave the edit unrecoverable until it is saved", () =>
  run(
    Effect.gen(function* () {
      const page = yield* openNote({ note: "Old" }, { failWrites: true })
      const { edit } = yield* page.attach("Old")
      yield* page.storage.refuseWrites(Saved, "Failed")
      yield* edit("New")
      yield* TestClock.adjust("1 second")
      expect(page.state()).toMatchObject({ _tag: "Failed", recoverable: false })
      expect(yield* page.note.copies).toEqual([])
    }),
  ))

test("each mounted page has its own document", () =>
  run(
    Effect.gen(function* () {
      const one = yield* openNote({ note: "One" })
      const two = yield* openNote({ note: "Two" })
      const { edit } = yield* one.attach("One")
      yield* edit("Changed")
      yield* TestClock.adjust("1 second")
      expect(one.state()).toMatchObject({ content: "Changed" })
      expect(two.state()).toMatchObject({ content: "Two" })
      expect(yield* two.stored).toMatchObject({ note: { value: "Two" } })
    }),
  ))

test("a document needs its own fixture", () =>
  run(
    Effect.gen(function* () {
      const missing = yield* Effect.flip(
        BrowserTest.newTab(newTab, { bindings: [BrowserTest.storageRecord(Saved)] }),
      )
      expect(missing.message).toContain("Saved")
      const page = yield* BrowserTest.popup(popup, {
        bindings: [BrowserTest.storageRecord(SettingsStore)],
      })
      const absent = yield* Effect.flip(page.document(Note).copies)
      expect(absent.message).toStartWith("No documentRecovery fixture: ")
    }),
  ))

const openSettings = (options?: Parameters<typeof BrowserTest.storageRecord>[1]) =>
  BrowserTest.popup(popup, { bindings: [BrowserTest.storageRecord(SettingsStore, options)] })

test("a popup shows defaults, saves edits and follows other contexts", () =>
  run(
    Effect.gen(function* () {
      const page = yield* openSettings({ raw: { size: "huge" } })
      const state = () => page.play.root.model()?.state
      expect(state()).toEqual({
        values: { theme: "system", size: 1 },
        malformed: ["size"],
        unsaved: [],
        failure: null,
      })
      yield* page.play.click("Larger")
      expect(state()).toMatchObject({ values: { size: 2 }, malformed: [], unsaved: [] })
      expect(yield* page.storage.readRecord(SettingsStore)).toMatchObject({
        theme: { _tag: "Missing" },
        size: { value: 2 },
      })
      yield* page.storage.changeRecord(SettingsStore, { theme: "dark" })
      expect(state()).toMatchObject({ values: { theme: "dark", size: 2 } })
    }),
  ))

test("a popup keeps a refused edit and saves it on retry", () =>
  run(
    Effect.gen(function* () {
      const page = yield* openSettings()
      const state = () => page.play.root.model()?.state
      yield* page.storage.refuseWrites(SettingsStore, "WriteRate")
      yield* page.play.click("Larger")
      expect(state()).toMatchObject({
        values: { size: 2 },
        unsaved: ["size"],
        failure: { reason: "WriteFailed", limit: "WriteRate" },
      })
      yield* page.storage.refuseWrites(SettingsStore, null)
      yield* page.play.click("Retry")
      expect(state()).toMatchObject({ values: { size: 2 }, unsaved: [], failure: null })
      expect(yield* page.storage.readRecord(SettingsStore)).toMatchObject({ size: { value: 2 } })
    }),
  ))

test("a popup that can't read shows defaults and why", () =>
  run(
    Effect.gen(function* () {
      const page = yield* openSettings({ failReads: "ReadFailed" })
      expect(page.play.root.model()?.state).toMatchObject({
        values: Preferences.defaults,
        unsaved: [],
        failure: { reason: "ReadFailed" },
      })
    }),
  ))

const visit = BrowserTest.action(Background.Visit, () => Effect.succeed(7))
const openEveryStore = (failWrites: "WriteFailed" | "Defect") =>
  BrowserTest.newTab(everyStore, {
    bindings: [
      BrowserTest.storageRecord(Settings, { failWrites }),
      BrowserTest.storage(Zoom, { initial: 1, failWrites }),
      BrowserTest.storageCollection(Visits, { failWrites }),
      BrowserTest.clipboard(),
      visit,
    ],
  })

test("a new tab opened with refused writes recovers one store at a time", () =>
  run(
    Effect.gen(function* () {
      const page = yield* openEveryStore("WriteFailed")
      const status = () => page.play.root.model()?.status
      for (const store of [Settings, Zoom, Visits]) {
        yield* page.play.click("Save")
        expect(status()).toBe("WriteFailed")
        yield* page.storage.refuseWrites(store, null)
      }
      expect(yield* page.storage.read(Zoom)).toBe(2)
      expect((yield* page.storage.readCollection(Visits)).size).toBe(0)
      yield* page.play.click("Save")
      expect(status()).toBe("saved")
      expect((yield* page.storage.readCollection(Visits)).size).toBe(1)
    }),
  ))

test("accepting writes doesn't lift a defect", () =>
  run(
    Effect.gen(function* () {
      const page = yield* openEveryStore("Defect")
      yield* page.storage.refuseWrites(Settings, null)
      yield* page.play.click("Save")
      expect(page.play.root.model()?.status).toBe("defect in Save")
      expect(yield* page.storage.readRecord(Settings)).toMatchObject({ theme: { _tag: "Missing" } })
    }),
  ))

test("a limit replaces the refusal a popup opened with, and both can be lifted", () =>
  run(
    Effect.gen(function* () {
      const page = yield* openSettings({ failWrites: "WriteFailed" })
      const state = () => page.play.root.model()?.state
      yield* page.play.click("Larger")
      expect(state()?.failure).toMatchObject({ reason: "WriteFailed" })
      expect(state()?.failure).not.toHaveProperty("limit")
      yield* page.storage.refuseWrites(SettingsStore, "ItemSize")
      yield* page.play.click("Retry")
      expect(state()).toMatchObject({ unsaved: ["size"], failure: { limit: "ItemSize" } })
      yield* page.storage.refuseWrites(SettingsStore, null)
      yield* page.play.click("Retry")
      expect(state()).toMatchObject({ values: { size: 2 }, unsaved: [], failure: null })
    }),
  ))

const viewerPage = () =>
  // The overlay's prepare reads only these two members.
  BrowserTest.document({
    location: { href: "https://example.test/data.json" },
    body: { textContent: "{}" },
  } as unknown as Document)
const load = BrowserTest.action(ViewerBackground.Load, (href) => Effect.succeed(href))
const save = BrowserTest.action(ViewerBackground.Save, (text) => Effect.succeed(text))

test("an overlay opened with refused writes recovers", () =>
  run(
    Effect.gen(function* () {
      const app = yield* BrowserTest.overlay(viewer, {
        bindings: [
          viewerPage(),
          BrowserTest.storageRecord(ViewerSettings),
          BrowserTest.storageCollection(ExpansionStore, { failWrites: "WriteFailed" }),
          load,
          save,
        ],
      })
      expect(yield* app.mounted).toBe(true)
      yield* app.play.click("Expand")
      expect(app.play.root.model()?.status).toBe("WriteFailed")
      yield* app.storage.refuseWrites(ExpansionStore, null)
      yield* app.play.click("Expand")
      expect(app.play.root.model()?.status).toBe("stored")
      expect((yield* app.storage.readCollection(ExpansionStore)).size).toBe(1)
    }),
  ))

const ViewerPreferences = Browser.Storage.preferences(ViewerSettings, {
  defaults: { showSizes: true },
})

test("preferences an overlay can't read before it mounts fail as storage errors", () =>
  run(
    Effect.gen(function* () {
      const seen: unknown[] = []
      const implementation = Viewer.implement({
        mount,
        commands: viewerCommands,
        component: titled("Preferences"),
        uses: { read: ViewerPreferences.read },
        prepare: ({ read }) =>
          read().pipe(
            Effect.map(({ values }) => values),
            // Fails to compile if `read` stops being a typed failure.
            Effect.catch((error: Browser.StorageError) => Effect.succeed(error)),
            Effect.map((found) => {
              seen.push(found)
              return {}
            }),
          ),
      })
      for (const options of [
        { failReads: "ReadFailed" },
        { raw: { showSizes: false } },
        {},
      ] as const) {
        const app = yield* BrowserTest.overlay(implementation, {
          bindings: [
            BrowserTest.storageRecord(ViewerSettings, options),
            BrowserTest.storageCollection(ExpansionStore),
            save,
          ],
        })
        expect(yield* app.mounted).toBe(true)
      }
      expect(seen).toMatchObject([
        { _tag: "StorageError", reason: "ReadFailed" },
        { showSizes: false },
        { showSizes: true },
      ])
    }),
  ))
