import * as Chrome from "@lapeljs/core/chrome"
import { Effect, Schema, Stream } from "effect"
import { Head, Subscription, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import css from "./overlay.css" with { type: "text" }

export const Overlay = Chrome.Overlay("Overlay", {
  entry: import.meta.url,
  injection: "automatic",
  world: "isolated",
  matches: ["https://example.test/*"],
  runAt: "document_start",
})

export const Message = UiSchema.TaggedEnum({
  Ready: { title: Schema.String },
  Failed: {},
  Navigated: { hash: Schema.String },
})

export const commands = Overlay.commands(
  Message,
  {
    Read: {
      uses: { page: Chrome.document },
      args: { prefix: Schema.String },
      mode: "switch",
      run: ({ page }, { prefix }) => Effect.succeed(Message.Ready({ title: prefix + page.title })),
    },
    Write: {
      uses: {},
      mode: "queue",
      run: () =>
        Effect.never.pipe(
          Effect.ensuring(
            Effect.sync(() => {
              const html = document.documentElement
              html.dataset.stopped = String(1 + Number(html.dataset.stopped ?? 0))
            }),
          ),
        ),
    },
  },
  { onDefect: () => Message.Failed() },
)

const overlay = (urls: Stream.Stream<string>) =>
  Html.component({
    name: "Overlay",
    message: Message,
    model: Schema.Struct({ text: Schema.String, hash: Schema.String }),
  }).make({
    init: ($) =>
      $.set({ text: "Starting", hash: "" }).run(
        commands.Read.make({ prefix: "Read " }),
        commands.Write.make(),
      ),
    subscriptions: () => [
      Subscription.make(
        "Pages",
        urls.pipe(Stream.map((url) => Message.Navigated({ hash: new URL(url).hash }))),
      ),
    ],
    update: {
      Ready: ($, { title }) => $.evolve({ text: title }),
      Failed: ($) => $.evolve({ text: "Failed" }),
      Navigated: ($, { hash }) => $.evolve({ hash }),
    },
    head: () => [Head.title("Overlay title")],
    view: (h, model) => h.button(model.text + model.hash),
  })

export const component = overlay(Stream.empty)

export const mount = {
  type: "shadow",
  // The browser fixture inspects rendered controls and their computed styles.
  mode: "open",
  host: "fixture-overlay",
  root: "fixture-root",
  styles: [css],
} as const

export default Overlay.implement({
  uses: { navigation: Chrome.navigation },
  component: ({ navigation }) => overlay(navigation.urls),
  commands,
  mount,
})
