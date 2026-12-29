import { expect, test } from "bun:test"
import * as Test from "@lapeljs/core/browser/testing"
import * as Chrome from "@lapeljs/core/chrome"
import * as Activation from "@lapeljs/core/chrome/activation"
import * as Firefox from "@lapeljs/core/firefox"
import { Deferred, Effect, Fiber, Schema, type Scope } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Locator } from "effect/ui/testing"
import viewer, {
  Background,
  commands,
  ExpansionStore,
  mount,
  SettingsStore,
  titled,
  Viewer,
} from "./viewer.ts"

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
  Effect.runPromise(Effect.scoped(effect))

/** The DOM is the test's choice. Prepare reads only these two members. */
const page = (text: string) =>
  ({
    location: { href: "https://example.test/data.json" },
    body: { textContent: text },
  }) as unknown as Document

const load = Test.action(Background.Load, (href) => Effect.succeed(href))
const save = Test.action(Background.Save, (text) => Effect.succeed(`saved ${text}`))
const bindings = (text = "{}") => [
  Test.document(page(text)),
  Test.storageRecord(SettingsStore, { raw: { showSizes: true } }),
  Test.storageCollection(ExpansionStore, { raw: {} }),
  load,
  save,
]
const href = "https://example.test/data.json"
const status = Locator.tag("output")

test("prepare reads storage, commands write it and subscriptions follow other pages", () =>
  run(
    Effect.gen(function* () {
      const app = yield* Test.overlay(viewer, { bindings: bindings() })
      expect(yield* app.mounted).toBe(true)
      yield* app.play.expect(Locator.text("sizes shown")).toExist()
      expect(yield* app.active).toEqual({ subscriptions: 2 })

      yield* app.play.click("Expand")
      expect(app.play.root.model()?.status).toBe("stored")
      expect((yield* app.storage.readCollection(ExpansionStore)).get(href)).toEqual({
        _tag: "Present",
        value: ["root"],
      })

      yield* app.storage.changeRecord(SettingsStore, { showSizes: false })
      yield* app.play.expect(Locator.text("sizes hidden")).toExist()
      yield* app.storage.changeCollection(ExpansionStore, { other: ["a"] })
      expect(app.play.root.model()?.expanded).toContain("a")

      yield* app.play.click("Save")
      yield* app.play.expect(status).toHaveText(`saved ${href}`)

      const model = app.play.root.model
      const before = model()
      yield* app.unmount
      expect(yield* app.active).toEqual({ subscriptions: 0 })
      yield* app.storage.changeRecord(SettingsStore, { showSizes: true })
      expect(model()).toEqual(before)
      expect(yield* app.storage.readRecord(SettingsStore)).toMatchObject({
        showSizes: { value: true },
      })
      expect(yield* app.mounted).toBe(true)
    }),
  ))

test("refused storage writes reach the command, and are accepted again", () =>
  run(
    Effect.gen(function* () {
      const app = yield* Test.overlay(viewer, { bindings: bindings() })
      expect(yield* app.mounted).toBe(true)
      yield* app.storage.refuseWrites(ExpansionStore, "WriteRate")
      yield* app.play.click("Expand")
      expect(app.play.root.model()?.status).toBe("WriteFailed")
      expect((yield* app.storage.readCollection(ExpansionStore)).size).toBe(0)
      yield* app.play.click("Save")
      expect(app.play.root.model()?.status).toBe(`saved ${href}`)
      yield* app.storage.refuseWrites(ExpansionStore, null)
      yield* app.play.click("Expand")
      expect(app.play.root.model()?.status).toBe("stored")
      expect((yield* app.storage.readCollection(ExpansionStore)).size).toBe(1)
    }),
  ))

test("an activation's value reaches prepare without running the activation", () =>
  run(
    Effect.gen(function* () {
      const detect = Activation.make<string>(() => Effect.die("The fixture starts the full script"))
      const Detected = Chrome.Overlay("Detected", {
        entry: "./viewer.ts",
        activation: { entry: "./detect.ts", load: "inline" },
        injection: "automatic",
        world: "isolated",
        matches: ["https://example.test/*"],
        runAt: "document_idle",
      })
      const Message = UiSchema.TaggedEnum({ Clicked: {} })
      const Label = Html.component({
        name: "Label",
        props: Schema.Struct({ text: Schema.String }),
        model: Schema.Struct({}),
        message: Message,
      }).make({
        init: ($) => $.set({}),
        update: { Clicked: ($) => $.model },
        view: (h) => h.output(h.props.text),
      })
      const detected = Detected.implement({
        mount,
        commands: Detected.commands(Message),
        component: Label,
        uses: { found: Chrome.activated(detect) },
        prepare: ({ found }) => Effect.succeed(found === "html" ? null : { text: found }),
      })
      const app = yield* Test.overlay(detected, { bindings: [Test.activated(detect, "json")] })
      expect(yield* app.mounted).toBe(true)
      yield* app.play.expect(status).toHaveText("json")
      const other = yield* Test.overlay(detected, { bindings: [Test.activated(detect, "html")] })
      expect(yield* other.mounted).toBe(false)
    }),
  ))

test("a declined page mounts nothing and says so to every step", () =>
  run(
    Effect.gen(function* () {
      const app = yield* Test.overlay(viewer, { bindings: bindings("<html>") })
      expect(yield* app.mounted).toBe(false)
      const message = "Overlay Viewer declined this page: prepare returned null"
      for (const step of [
        app.play.click("Expand"),
        app.play.press("j"),
        app.play.expect(status).toExist(),
      ]) {
        expect(yield* Effect.flip(step)).toMatchObject({ _tag: "FixtureError", message })
      }
      expect(() => app.play.root).toThrow(message)
      expect(yield* app.active).toEqual({ subscriptions: 0 })
    }),
  ))

test("a prepare that dies closes the overlay and is described without page data", () =>
  run(
    Effect.gen(function* () {
      const app = yield* Test.overlay(viewer, { bindings: bindings("{broken") })
      const error = yield* Effect.flip(app.mounted)
      expect(error._tag).toBe("FixtureError")
      expect(error.message).toStartWith("Overlay Viewer could not start: Error\n    at ")
      expect(error.message).not.toContain("broken")
      expect(yield* Effect.flip(app.play.click("Expand"))).toMatchObject({
        _tag: "FixtureError",
        message: error.message,
      })
      expect(yield* app.active).toEqual({ subscriptions: 0 })
    }),
  ))

/** Holds preparation at its worker call until the test lets it go. */
const gate = Effect.gen(function* () {
  const release = yield* Deferred.make<void>()
  const asked = yield* Deferred.make<void>()
  let interrupted = false
  const held = Test.action(Background.Load, (value) =>
    Deferred.succeed(asked, undefined).pipe(
      Effect.andThen(Deferred.await(release)),
      Effect.as(value),
      Effect.onInterrupt(() =>
        Effect.sync(() => {
          interrupted = true
        }),
      ),
    ),
  )
  return {
    release: Deferred.succeed(release, undefined),
    asked: Deferred.await(asked),
    interrupted: () => interrupted,
    bindings: [...bindings().filter((fixture) => fixture !== load), held],
  }
})

test("mounted and early steps wait for a slow prepare", () =>
  run(
    Effect.gen(function* () {
      const slow = yield* gate
      const app = yield* Test.overlay(viewer, { bindings: slow.bindings })
      yield* slow.asked
      expect(() => app.play.root).toThrow("still preparing")
      const mounted = yield* Effect.forkChild(app.mounted, { startImmediately: true })
      const early = yield* Effect.forkChild(app.play.click("Expand"), { startImmediately: true })
      const assertion = yield* Effect.forkChild(app.play.expect(status).toHaveText("stored"), {
        startImmediately: true,
      })
      expect(mounted.pollUnsafe()).toBeUndefined()
      expect(early.pollUnsafe()).toBeUndefined()
      yield* slow.release
      expect(yield* Fiber.join(mounted)).toBe(true)
      yield* Fiber.join(early)
      yield* Fiber.join(assertion)
    }),
  ))

test("leaving during preparation interrupts it and mounts nothing", () =>
  run(
    Effect.gen(function* () {
      const slow = yield* gate
      const app = yield* Test.overlay(viewer, { bindings: slow.bindings })
      yield* slow.asked
      yield* app.unmount
      yield* slow.release
      expect(yield* app.mounted).toBe(false)
      expect(slow.interrupted()).toBe(true)
      expect(yield* Effect.flip(app.play.click("Expand"))).toMatchObject({
        message: "Overlay Viewer was closed before it mounted",
      })
      expect(yield* app.active).toEqual({ subscriptions: 0 })
    }),
  ))

test("a command result that arrives after leaving does nothing", () =>
  run(
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>()
      let delivered = false
      const late = Test.action(Background.Save, () =>
        Deferred.await(release).pipe(
          Effect.andThen(
            Effect.sync(() => {
              delivered = true
              return "late"
            }),
          ),
        ),
      )
      const app = yield* Test.overlay(viewer, {
        bindings: [...bindings().filter((fixture) => fixture !== save), late],
      })
      expect(yield* app.mounted).toBe(true)
      yield* app.play.click("Save")
      expect(app.play.root.pending()).toHaveLength(1)
      const model = app.play.root.model
      yield* app.unmount
      yield* Deferred.succeed(release, undefined)
      yield* Effect.yieldNow
      expect(delivered).toBe(false)
      expect(model()?.status).not.toBe("late")
    }),
  ))

test("each mount gets fresh state from the same fixture definitions", () =>
  run(
    Effect.gen(function* () {
      const mounted = Test.overlay(viewer, { bindings: bindings() })
      const first = yield* mounted
      const second = yield* mounted
      expect(yield* first.mounted).toBe(true)
      expect(yield* second.mounted).toBe(true)
      yield* first.play.click("Expand")
      expect((yield* first.storage.readCollection(ExpansionStore)).size).toBe(1)
      expect((yield* second.storage.readCollection(ExpansionStore)).size).toBe(0)
    }),
  ))

test("missing, unplanned and duplicate fixtures fail before the entry runs", () =>
  run(
    Effect.gen(function* () {
      const all = bindings()
      for (const [fixtures, message] of [
        [all.slice(1), "Missing overlay fixture: Document"],
        [[...all, Test.clipboard()], "Unplanned overlay fixture: Clipboard/write"],
        [[...all, load], `Duplicate overlay fixture: ${load.name}`],
      ] as const) {
        const error = yield* Effect.flip(Test.overlay(viewer, { bindings: fixtures }))
        expect(error).toMatchObject({ _tag: "FixtureError", message })
      }
    }),
  ))

test("an entry without prepare mounts at once, with or without bindings", () =>
  run(
    Effect.gen(function* () {
      const plain = Viewer.implement({
        mount,
        commands,
        component: titled("plain"),
      })
      const app = yield* Test.overlay(plain, {
        bindings: [Test.storageRecord(SettingsStore), Test.storageCollection(ExpansionStore), save],
      })
      expect(yield* app.mounted).toBe(true)
      yield* app.play.click("Save")
      yield* app.play.expect(status).toHaveText("saved plain")

      const factory = Viewer.implement({
        mount,
        commands,
        uses: { document: Chrome.document },
        component: ({ document }) => titled(document.body.textContent ?? ""),
      })
      const made = yield* Test.overlay(factory, {
        bindings: bindings("from the factory").filter((fixture) => fixture !== load),
      })
      expect(yield* made.mounted).toBe(true)
      yield* made.play.click("Save")
      yield* made.play.expect(status).toHaveText("saved from the factory")
    }),
  ))

test("the target is planned as a build would, so only Chrome mounts an overlay", () =>
  run(
    Effect.gen(function* () {
      const app = yield* Test.overlay(viewer, { bindings: bindings(), target: Chrome.Target() })
      expect(yield* app.mounted).toBe(true)
      const firefox = Firefox.Target({ id: "viewer@example.test" })
      expect(
        yield* Effect.flip(Test.overlay(viewer, { bindings: bindings(), target: firefox })),
      ).toMatchObject({ _tag: "PlanError", details: { code: "LAPEL_TARGET_UNSUPPORTED" } })
    }),
  ))
