import { expect, test } from "bun:test"
import * as BrowserTest from "@lapeljs/core/browser/testing"
import { Effect, Schema, Stream } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import * as Chrome from "../../src/chrome/index.ts"

const panel = Chrome.Popup("Feed", { title: "Feed", entry: "./popup.ts" })
const Message = UiSchema.TaggedEnum({ Received: { text: Schema.String } })
const onDefect = (name: string) => Message.Received({ text: `defect in ${name}` })

test("a subscription runs for exactly as long as the component", async () => {
  const events: string[] = []
  const commands = panel.commands(
    Message,
    {},
    {
      onDefect,
      subscriptions: {
        Follow: {
          uses: {},
          stream: () =>
            Stream.succeed(Message.Received({ text: "first" })).pipe(
              Stream.concat(Stream.never),
              Stream.onStart(Effect.sync(() => events.push("started"))),
              Stream.ensuring(Effect.sync(() => events.push("stopped"))),
            ),
        },
      },
    },
  )
  const component = Html.component({ name: "Feed", model: Schema.String, message: Message }).make({
    init: () => "Waiting",
    update: { Received: (_, { text }) => text },
    view: (h, text) => h.p(text),
    subscriptions: () => [commands.Follow],
  })
  const feed = panel.implement({ component, commands })
  expect(events).toEqual([])
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const app = yield* BrowserTest.popup(feed, { bindings: [] })
        expect(app.play.root.model()).toBe("first")
        expect(events).toEqual(["started"])
      }),
    ),
  )
  expect(events).toEqual(["started", "stopped"])
})

test("a failing subscription reports its own name once", () => {
  const commands = panel.commands(
    Message,
    {},
    {
      onDefect,
      subscriptions: {
        Broken: {
          uses: {},
          stream: () => {
            throw new Error("private failure")
          },
        },
      },
    },
  )
  const component = Html.component({ name: "Feed", model: Schema.String, message: Message }).make({
    init: () => "Waiting",
    update: { Received: ($, { text }) => `${$.model};${text}` },
    view: (h, text) => h.p(text),
    subscriptions: () => [commands.Broken],
  })
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const app = yield* BrowserTest.popup(panel.implement({ component, commands }), {
          bindings: [],
        })
        expect(app.play.root.model()).toBe("Waiting;defect in Broken")
      }),
    ),
  )
})

test("subscriptions need a defect message and a name of their own", () => {
  const spec = { uses: {}, stream: () => Stream.empty }
  expect(() =>
    // @ts-expect-error JavaScript callers must map defects too.
    panel.commands(Message, {}, { subscriptions: { Follow: spec } }),
  ).toThrow("onDefect")
  expect(() =>
    panel.commands(
      Message,
      { Follow: { uses: {}, run: () => Effect.never } },
      { onDefect, subscriptions: { Follow: spec } },
    ),
  ).toThrow("Duplicate panel service: Feed/Follow")
  expect(() => panel.commands(Message, {}, { onDefect, subscriptions: { "a/b": spec } })).toThrow(
    "Invalid subscription",
  )
})
