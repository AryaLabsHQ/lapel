import { expect, test } from "bun:test"
import { Action, Binding } from "@lapeljs/core"
import * as Chrome from "@lapeljs/core/chrome"
import * as ChromeTest from "@lapeljs/core/chrome/testing"
import { Effect, Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"

const positive = Schema.NumberFromString.check(Schema.isGreaterThan(0))
class Refused extends Schema.TaggedError<Refused>()("Refused", { amount: positive }) {}

const Page = Chrome.ContentScript("Page", {
  entry: "./page.ts",
  world: "isolated",
  injection: "on-demand",
  actions: {
    Next: Action.make({ payload: positive, success: positive, error: Refused }),
  },
})
const Total = Chrome.Storage("total", {
  version: 1,
  schema: Schema.NumberFromString.check(Schema.isGreaterThanOrEqualTo(0)),
})
const Save = Binding.make("Save", {
  uses: { copy: Chrome.Clipboard.write, save: Total.write },
  run: ({ copy, save }, amount: number) =>
    copy(String(amount)).pipe(Effect.andThen(() => save(amount))),
})
const Panel = Chrome.Popup("Counter", { title: "Counter", entry: "./popup.ts" })
const M = UiSchema.TaggedEnum({ Click: {}, Result: { value: Schema.String } })
function counterFor(source: typeof Total) {
  const commands = Panel.commands(
    M,
    {
      Next: {
        uses: { read: source.read, next: Page.Next, save: Save },
        run: ({ read, next, save }) =>
          Effect.gen(function* () {
            const value = yield* next(yield* read())
            yield* save(value)
            return String(value)
          }).pipe(
            Effect.match({
              onSuccess: (value) => M.Result({ value }),
              onFailure: (error) =>
                M.Result({
                  value:
                    error._tag === "TransportError"
                      ? error.stage
                      : error instanceof Refused
                        ? `Refused ${error.amount}`
                        : error._tag,
                }),
            }),
          ),
      },
    },
    { onDefect: () => M.Result({ value: "Defect" }) },
  )
  const component = Html.component({
    name: "Counter",
    model: Schema.String,
    message: M,
  }).make({
    init: () => "Ready",
    update: {
      Click: ($) => $.run(commands.Next.make()),
      Result: (_, { value }) => value,
    },
    view: (h, value) => h.button.on("click", M.Click()).children(value),
  })
  return Panel.implement({ component, commands })
}

const counter = counterFor(Total)

const total = ChromeTest.storage(Total, { initial: 2 })
const clipboard = ChromeTest.clipboard()
const increment = ChromeTest.action(Page.Next, (n) => Effect.succeed(n + 1))

test("the real command layer resolves nested bindings, with a fresh host per mount", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const mount = ChromeTest.popup(counter, { bindings: [increment, total, clipboard] })
        const a = yield* mount
        const b = yield* mount
        yield* a.play.click("Ready")
        yield* a.play.click("3")
        expect(a.play.root.model()).toBe("4")
        expect(yield* a.clipboard.writes).toEqual(["3", "4"])
        expect(yield* a.storage.read(Total)).toBe(4)
        expect(yield* b.storage.read(Total)).toBe(2)
        expect(yield* b.clipboard.attempts).toBe(0)
        expect(b.play.root.model()).toBe("Ready")
      }),
    ),
  ))

test("a simulated transport failure follows request validation and prevents delivery", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const blocked = ChromeTest.action(Page.Next, { transportFailure: "send" })
        for (const [initial, stage] of [
          [0, "request"],
          [1, "send"],
        ] as const) {
          const app = yield* ChromeTest.popup(counter, {
            bindings: [blocked, ChromeTest.storage(Total, { initial }), clipboard],
          })
          yield* app.play.click("Ready")
          expect(app.play.root.model()).toBe(stage)
          expect(yield* app.clipboard.attempts).toBe(0)
        }
      }),
    ),
  ))

test("invalid requests never invoke the fixture handler", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        let calls = 0
        const app = yield* ChromeTest.popup(counter, {
          bindings: [
            ChromeTest.action(Page.Next, () => Effect.sync(() => ++calls)),
            ChromeTest.storage(Total, { initial: 0 }),
            clipboard,
          ],
        })
        yield* app.play.click("Ready")
        expect(app.play.root.model()).toBe("request")
        expect(calls).toBe(0)
        expect(yield* app.clipboard.attempts).toBe(0)
      }),
    ),
  ))

test("malformed replies, typed failures and defects remain distinguishable", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        for (const [handler, value] of [
          [() => Effect.succeed(-1), "reply"],
          [() => Effect.fail(new Refused({ amount: 2 })), "Refused 2"],
          [() => Effect.die("private page text"), "ActionDefect"],
        ] as const) {
          const app = yield* ChromeTest.popup(counter, {
            bindings: [ChromeTest.action(Page.Next, handler), total, clipboard],
          })
          yield* app.play.click("Ready")
          expect(app.play.root.model()).toBe(value)
          expect(yield* app.clipboard.attempts).toBe(0)
        }
      }),
    ),
  ))

test("a denied clipboard call counts as one attempt and no successful writes", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const app = yield* ChromeTest.popup(counter, {
          bindings: [increment, total, ChromeTest.clipboard({ failWrites: "WriteFailed" })],
        })
        yield* app.play.click("Ready")
        expect(app.play.root.model()).toBe("ClipboardError")
        expect(yield* app.clipboard.attempts).toBe(1)
        expect(yield* app.clipboard.writes).toEqual([])
        expect(yield* app.storage.read(Total)).toBe(2)
      }),
    ),
  ))

test("write rejection and a storage defect leave the previous value and one clipboard write", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        for (const [failWrites, outcome] of [
          ["WriteFailed", "StorageError"],
          ["Defect", "Defect"],
        ] as const) {
          const app = yield* ChromeTest.popup(counter, {
            bindings: [increment, ChromeTest.storage(Total, { initial: 2, failWrites }), clipboard],
          })
          yield* app.play.click("Ready")
          expect(app.play.root.model()).toBe(outcome)
          expect(yield* app.clipboard.attempts).toBe(1)
          expect(yield* app.clipboard.writes).toEqual(["3"])
          expect(yield* app.storage.read(Total)).toBe(2)
        }
      }),
    ),
  ))

test("missing nested leaves, duplicate mocks and unrelated resources with the same id fail at setup", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const other = Chrome.Storage("total", { version: 1, schema: positive })
        const conflict = yield* Effect.flip(
          ChromeTest.popup(counterFor(other), {
            bindings: [increment, total, ChromeTest.storage(other), clipboard],
          }),
        )
        expect(conflict).toMatchObject({ _tag: "PlanError" })
        for (const [bindings, message] of [
          [[increment, total], "Missing popup fixture: Clipboard/write"],
          [[increment, total, clipboard, clipboard], "Duplicate popup fixture: Clipboard/write"],
          [
            [increment, ChromeTest.storage(other), clipboard],
            "Unplanned popup fixture: Storage/total",
          ],
        ] as const) {
          const error = yield* Effect.flip(ChromeTest.popup(counter, { bindings }))
          expect(error).toMatchObject({ _tag: "FixtureError", message })
        }
        const error = yield* Effect.flip(
          ChromeTest.popup(counter, {
            bindings: [increment, ChromeTest.storage(Total, { initial: -1 }), clipboard],
          }),
        )
        expect(error).toMatchObject({ _tag: "StorageError", reason: "EncodeFailed" })
      }),
    ),
  ))
