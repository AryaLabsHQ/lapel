import { test } from "bun:test"
import { Effect } from "effect"
import { targets } from "../extension.ts"
import {
  emptyCopy,
  failedCopy,
  pickerReady,
  play,
  scene,
  shortcutSettings,
  storageDefect,
  story,
  unreachable,
} from "./Panel.cases.ts"

for (const target of targets) {
  test(`Play handles assigned and unassigned shortcuts in ${target.name}`, () =>
    Effect.runPromise(shortcutSettings(target)))
}

test("Story ignores duplicate work and clears the warning after a successful save", () =>
  Effect.runPromise(story))
test("Scene offers recopy and download on the unsaved preview", () => Effect.runPromise(scene))
test("Play never replays the clipboard write when the preview fails to save", () =>
  Effect.runPromise(play))
test("Play waits for an explicit recopy after a storage defect", () =>
  Effect.runPromise(storageDefect))
test("Play preserves the previous clip after a failed read or denied clipboard", () =>
  Effect.runPromise(failedCopy))
test("Play closes the popup only once the picker is ready", () => Effect.runPromise(pickerReady))
test("Scene keeps the empty view while copying and announces a failed copy", () =>
  Effect.runPromise(emptyCopy))
test("Play preserves the empty preview and skips the clipboard when the tab is unreachable", () =>
  Effect.runPromise(unreachable))
