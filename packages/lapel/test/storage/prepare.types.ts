import * as Browser from "@lapeljs/core/browser"
import * as Chrome from "@lapeljs/core/chrome"
import { Schema } from "effect"
import { Note, Preferences, SettingsStore } from "./durable/resources.ts"
import { commands, component, Unused } from "./durable/unused.ts"

const Size = Browser.Storage("size", { version: 1, schema: Schema.Number })
const Visits = Browser.Storage.collection("Visits", {
  area: "local",
  prefix: "visit:",
  schema: Schema.String,
})

Unused.implement({ component, commands, prepare: [Size.read, SettingsStore.read] })
Unused.implement({
  component,
  commands,
  prepare: [Preferences.read, Preferences.session, Note.session],
})
// @ts-expect-error A write has nothing to prepare.
Unused.implement({ component, commands, prepare: [Size.write] })
// @ts-expect-error Changes start with the page.
Unused.implement({ component, commands, prepare: [SettingsStore.changes] })
// @ts-expect-error A collection's keys aren't known in advance.
Unused.implement({ component, commands, prepare: [Visits.entries] })
// @ts-expect-error An editor needs its page.
Unused.implement({ component, commands, prepare: [Note.editor] })
// @ts-expect-error Copying isn't storage.
Unused.implement({ component, commands, prepare: [Chrome.Clipboard.write] })
