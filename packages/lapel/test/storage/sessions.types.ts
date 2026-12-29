import * as Browser from "@lapeljs/core/browser"
import * as BrowserTest from "@lapeljs/core/browser/testing"
import * as Chrome from "@lapeljs/core/chrome"
import { Effect, Schema, Stream } from "effect"
import { UiSchema } from "effect/ui"
import { resolve } from "../../src/binding.ts"

const Settings = Browser.Storage.record("Settings", {
  area: "sync",
  fields: { theme: Schema.Literals(["light", "dark"]), size: Schema.NumberFromString },
})
const Saved = Browser.Storage.record("Saved", {
  area: "local",
  fields: { note: Schema.Struct({ text: Schema.String }) },
})
const Preferences = Browser.Storage.preferences(Settings, {
  defaults: { theme: "light", size: 1 },
})
const Note = Browser.Storage.document(Saved, "note")

// @ts-expect-error Every field needs a default.
Browser.Storage.preferences(Settings, { defaults: { theme: "light" } })
// @ts-expect-error Defaults are decoded values.
Browser.Storage.preferences(Settings, { defaults: { theme: "light", size: "1" } })
// @ts-expect-error The record declares its fields.
Browser.Storage.document(Saved, "text")

const M = UiSchema.TaggedEnum({
  ChangedNote: { state: Note.State },
  ChangedPreferences: { state: Preferences.State },
})
Schema.Struct({ note: Schema.NullOr(Note.State), preferences: Preferences.State })

const describe = (state: Browser.DocumentState<{ readonly text: string }>): string => {
  if (state._tag === "Conflict") return state.theirs.text
  if (state._tag === "Failed") return state.failure.limit ?? state.failure.reason
  // @ts-expect-error Only a conflict has another version.
  return state.theirs
}

Effect.gen(function* () {
  const { note, editor, preferences, read } = yield* resolve(
    {
      note: Note.session,
      editor: Note.editor,
      preferences: Preferences.session,
      read: Preferences.read,
    },
    "newtab",
  )
  const states: Stream.Stream<string, Browser.StorageError> = note
    .open({
      initial: { text: "" },
      merge: (stored, recovered) => ({ text: stored.text + recovered.text }),
    })
    .pipe(
      Stream.tap((state) => Effect.sync(() => M.ChangedNote({ state }))),
      Stream.map(describe),
    )
  yield* Stream.runDrain(states)
  // @ts-expect-error Recovered work needs a way to combine it.
  note.open({ initial: { text: "" } })
  const settled: boolean = yield* note.resolve((mine, theirs) => ({
    text: mine.text + theirs.text,
  }))
  yield* note.resolve("mine")
  // @ts-expect-error Only an attached editor reports edits.
  void note.edit

  const { edit } = yield* editor.attach({
    content: { text: "" },
    replace: ({ text }, { undoable }) => undoable && text !== "",
  })
  const reported: Effect.Effect<void> = edit({ text: "new" })
  yield* reported
  // @ts-expect-error An edit reports the field's decoded type.
  yield* edit("new")

  const followed: Stream.Stream<
    Browser.PreferencesState<{
      readonly theme: "light" | "dark"
      readonly size: number
    }>
  > = preferences.states
  yield* Stream.runForEach(followed, (state) => Effect.sync(() => M.ChangedPreferences({ state })))
  const saved: Effect.Effect<void, Browser.StorageError> = preferences.edit({ size: 2 })
  yield* saved
  // @ts-expect-error An edit uses the decoded type.
  yield* preferences.edit({ size: "2" })
  // @ts-expect-error An undeclared field can't be edited.
  yield* preferences.edit({ width: 2 })
  const { values, unsaved } = yield* read()
  const size: number = values.size
  return [size, settled, unsaved.includes("theme")]
})

// @ts-expect-error A document belongs to a page.
resolve({ note: Note.session }, "content")
// @ts-expect-error A worker has no page session, only `read`.
resolve({ preferences: Preferences.session }, "worker")

const page = Chrome.NewTab("Notes", { title: "Notes", entry: "./notes.ts" })
const onDefect = () => M.ChangedPreferences({ state: Effect.runSync(Effect.die("unused")) })
page.commands(M, {}, { onDefect, services: { Note: Note.editor } })
// @ts-expect-error Sessions go through commands and subscriptions.
page.commands(M, {}, { onDefect, services: { Note: Note.session } })

BrowserTest.documentRecovery(Note, { copies: [{ replaces: [], content: { text: "left" } }] })
// @ts-expect-error A copy holds stored JSON.
BrowserTest.documentRecovery(Note, { copies: [{ replaces: [], content: () => "left" }] })
