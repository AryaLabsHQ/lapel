import { test } from "bun:test"
import { Effect } from "effect"
import { failedCopy, pickerReady, play, scene, storageDefect, story } from "./Panel.cases.ts"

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
