import * as Chrome from "@lapeljs/core/chrome"
import { Effect, Schema, Stream } from "effect"
import { Subscription, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"

export const Panel = Chrome.Popup("Lifecycle", {
  title: "Lifecycle",
  entry: import.meta.url,
  styles: [new URL("./panel.css", import.meta.url).href],
})

const Message = UiSchema.TaggedEnum({ Failed: {}, Ready: {} })
const mark = (event: string) =>
  Effect.sync(() => {
    const root = document.documentElement
    root.setAttribute(event, String(1 + Number(root.getAttribute(event))))
  })
const wait = (name: string) =>
  mark(`${name}-started`).pipe(
    Effect.andThen(Effect.never),
    Effect.ensuring(mark(`${name}-stopped`)),
  )

export const commands = Panel.commands(
  Message,
  {
    Crash: {
      uses: {},
      run: () => {
        throw new Error("private failure")
      },
    },
    Await: {
      uses: {},
      run: () => wait("command"),
    },
  },
  {
    onDefect: () => Message.Failed(),
  },
)

const component = Html.component({
  name: "Lifecycle",
  message: Message,
  model: Schema.Struct({ failed: Schema.Boolean }),
}).make({
  init: ($) => $.set({ failed: false }).run(commands.Await.make(), commands.Crash.make()),
  update: {
    Failed: ($) => $.evolve({ failed: true }),
    Ready: ($) => $.model,
  },
  subscriptions: () => [Subscription.make("observe", Stream.fromEffect(wait("subscription")))],
  view: (h, model) => h.p(model.failed ? "Recovered" : "Working"),
})

export default Panel.implement({ commands, component })
