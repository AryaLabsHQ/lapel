import { expect, test } from "bun:test"
import * as Browser from "@lapeljs/core/browser"
import * as BrowserTest from "@lapeljs/core/browser/testing"
import { Effect, Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"

const Preferences = Browser.Storage.record("Preferences", {
  area: "local",
  fields: {
    enabled: Schema.Boolean,
    count: Schema.NumberFromString.check(Schema.isGreaterThanOrEqualTo(0)),
  },
})
const panel = Browser.Popup("Settings", { title: "Settings", entry: "./popup.ts" })
const M = UiSchema.TaggedEnum({ Click: {}, Result: { text: Schema.String } })
const commands = panel.commands(
  M,
  {
    Increment: {
      uses: { read: Preferences.read, write: Preferences.write },
      run: ({ read, write }) =>
        Effect.gen(function* () {
          const { count } = yield* read()
          yield* write({ count: count._tag === "Present" ? count.value + 1 : 1 })
          return count._tag
        }).pipe(
          Effect.match({
            onSuccess: (text) => M.Result({ text }),
            onFailure: (error) => M.Result({ text: error.reason }),
          }),
        ),
    },
  },
  { onDefect: () => M.Result({ text: "Defect" }) },
)
const component = Html.component({ name: "Preferences", model: Schema.String, message: M }).make({
  init: () => "Ready",
  update: {
    Click: ($) => $.run(commands.Increment.make()),
    Result: (_, { text }) => text,
  },
  view: (h, text) => h.button.on("click", M.Click()).children(text),
})
const popup = panel.implement({ component, commands })
const raw = { enabled: false, count: "invalid" }

test("the popup fixture shares real decoding and isolates raw state across mounts", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const mount = BrowserTest.popup(popup, {
          bindings: [BrowserTest.storageRecord(Preferences, { raw })],
        })
        const first = yield* mount
        const second = yield* mount
        yield* first.play.click("Ready")
        expect(first.play.root.model()).toBe("Malformed")
        yield* first.play.click("Malformed")
        expect(first.play.root.model()).toBe("Present")
        expect(yield* first.storage.readRecord(Preferences)).toEqual({
          enabled: { _tag: "Present", value: false },
          count: { _tag: "Present", value: 2 },
        })
        expect(yield* second.storage.readRecord(Preferences)).toEqual({
          enabled: { _tag: "Present", value: false },
          count: { _tag: "Malformed" },
        })
      }),
    ),
  ))

test("simulated host failures leave the original record intact", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        for (const options of [
          { failReads: "ReadFailed" },
          { failWrites: "WriteFailed" },
          { failWrites: "Defect" },
        ] as const) {
          const app = yield* BrowserTest.popup(popup, {
            bindings: [BrowserTest.storageRecord(Preferences, { raw, ...options })],
          })
          yield* app.play.click("Ready")
          expect(app.play.root.model()).toBe(
            "failReads" in options ? options.failReads : options.failWrites,
          )
          expect((yield* app.storage.readRecord(Preferences)).count._tag).toBe("Malformed")
        }
      }),
    ),
  ))

test("a popup reads one collection entry at a time, including hostile keys", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const Pages = Browser.Storage.collection("Pages", {
          area: "sync",
          prefix: "page:",
          schema: Schema.String,
        })
        const Read = UiSchema.TaggedEnum({
          Open: { key: Schema.String },
          Result: { text: Schema.String },
        })
        const reading = panel.commands(
          Read,
          {
            Open: {
              uses: { read: Pages.read },
              args: { key: Schema.String },
              run: ({ read }, { key }) =>
                read(key).pipe(
                  Effect.match({
                    onSuccess: (field) =>
                      Read.Result({ text: field._tag === "Present" ? field.value : field._tag }),
                    onFailure: ({ reason }) => Read.Result({ text: reason }),
                  }),
                ),
            },
          },
          { onDefect: () => Read.Result({ text: "Defect" }) },
        )
        const view = Html.component({ name: "Pages", model: Schema.String, message: Read }).make({
          init: () => "Ready",
          update: {
            Open: ($, { key }) => $.run(reading.Open.make({ key })),
            Result: (_, { text }) => text,
          },
          view: (h) =>
            h.main.children(
              ["__proto__", "constructor", "absent"].map((key) =>
                h.button.on("click", Read.Open({ key })).children(key),
              ),
            ),
        })
        const app = panel.implement({ component: view, commands: reading })
        const raw = { ["__proto__"]: "stored", constructor: 1 }
        const open = yield* BrowserTest.popup(app, {
          bindings: [BrowserTest.storageCollection(Pages, { raw })],
        })
        for (const [key, text] of [
          ["__proto__", "stored"],
          ["constructor", "Malformed"],
          ["absent", "Missing"],
        ] as const) {
          yield* open.play.click(key)
          expect(open.play.root.model()).toBe(text)
        }
        const rejected = yield* BrowserTest.popup(app, {
          bindings: [BrowserTest.storageCollection(Pages, { raw, failReads: "ReadFailed" })],
        })
        yield* rejected.play.click("__proto__")
        expect(rejected.play.root.model()).toBe("ReadFailed")
        // Inspection still sees the backing state.
        expect((yield* rejected.storage.readCollection(Pages)).size).toBe(2)
      }),
    ),
  ))
