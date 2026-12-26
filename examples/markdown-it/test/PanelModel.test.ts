import { expect, test } from "bun:test"
import { Effect, Layer, Redacted } from "effect"
import { TestClock } from "effect/testing"
import { MessageLog } from "effect/ui"
import { HtmlFiles } from "effect/ui/html"
import { TestHtmlHost } from "effect/ui/html/testing"
import { Story, TestHost } from "effect/ui/testing"
import { PanelView } from "../src/Panel.ts"
import { Commands as C } from "../src/PanelCommands.ts"
import { PanelMessage as M } from "../src/PanelModel.ts"

const clip = Redacted.make({
  kind: "selection" as const,
  title: "Private title",
  url: "https://private.example/session",
  markdown: "Private Markdown",
  capturedAt: 1000,
})

test("without a preview, recopy and download cannot issue commands", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const panel = yield* Story.make(PanelView, {})
        panel
          .resolve(C.Restore, M.Restored({ clip: null, shortcut: "", problem: null }))
          .send(M.ClickedRecopy())
          .send(M.ClickedDownload())
          .expectNone()
        expect(panel.model.busy).toBe(false)
      }),
    ),
  ))

// Replace the browser services while keeping the component's timer and file commands.
const mount = TestHost.mount(PanelView, {}).pipe(
  Effect.provide(
    Layer.mergeAll(
      C.Restore.toLayer(() => Effect.succeed(M.Restored({ clip, shortcut: "", problem: null }))),
      C.CopyPage.toLayer(() => Effect.succeed(M.Copied({ clip, saved: false }))),
      C.Recopy.toLayer(() => Effect.succeed(M.Recopied())),
      C.StartPicker.toLayer(() => Effect.succeed(M.StartedPicker())),
      C.OpenShortcuts.toLayer(() => Effect.succeed(M.OpenedShortcuts())),
    ),
  ),
)

test("a newer confirmation gets two full seconds and expiry preserves the unsaved clip", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const panel = yield* mount
      yield* TestHost.settle
      panel.send(M.ClickedCopy())
      yield* TestHost.settle
      for (let repeat = 0; repeat < 2; repeat++) {
        panel.send(M.ClickedRecopy())
        yield* TestHost.settle
        yield* TestClock.adjust("1 second")
        yield* TestHost.settle
        expect(panel.model()?.copied).toBe(true)
      }
      yield* TestClock.adjust("1 second")
      yield* TestHost.settle
      expect(panel.model()).toMatchObject({ copied: false, unsaved: true, clip })
      expect(panel.text()).toContain("Copied, but couldn’t save the preview.")
    }).pipe(
      Effect.provide(Layer.mergeAll(TestClock.layer(), TestHost.layer(), TestHtmlHost.layer())),
      Effect.scoped,
    ),
  ))

test("download defects leave the clip available and the encoded UI log hides its contents", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const panel = yield* mount
      yield* TestHost.settle
      panel.send(M.ClickedRecopy())
      yield* TestHost.settle
      panel.send(M.ClickedDownload())
      yield* TestHost.settle
      expect(panel.model()).toMatchObject({
        busy: false,
        clip,
        problem: "Couldn’t start the download.",
      })
      expect(panel.text()).toContain("Private Markdown")

      const wire = JSON.stringify(panel.log().map(MessageLog.makeEncoder().encode))
      expect(wire).toContain("Panel/Recopy")
      expect(wire).toContain("Panel/Download")
      expect(wire).toContain('"~redacted":true')
      expect(wire).not.toContain("Private title")
      expect(wire).not.toContain("Private Markdown")
      expect(wire).not.toContain("private.example")
    }).pipe(
      Effect.provideService(HtmlFiles.Files, {
        pick: () => Effect.never,
        download: () => Effect.die("Private title"),
      }),
      Effect.provide(Layer.merge(TestHost.layer(), TestHtmlHost.layer())),
      Effect.scoped,
    ),
  ))
