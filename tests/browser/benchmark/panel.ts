import { Effect, Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Notes, Panel } from "./resources.ts"

const Message = UiSchema.TaggedEnum({ Loaded: {}, Failed: {} })

const Commands = Panel.commands(
  Message,
  {
    Load: {
      uses: { notes: Notes.read },
      run: ({ notes }) =>
        notes().pipe(
          Effect.match({
            onSuccess: () => Message.Loaded(),
            onFailure: () => Message.Failed(),
          }),
        ),
    },
  },
  { onDefect: () => Message.Failed() },
)

const View = Html.component({
  name: "Panel",
  model: Schema.Boolean,
  message: Message,
}).make({
  init: ($) => $.set(false).run(Commands.Load.make()),
  update: { Loaded: () => true, Failed: () => false },
  // The scenario looks for "Copy", as someone reading the button would.
  view: (h, ready) => h.button.disabled(!ready).children("\n  Copy\n"),
})

export default Panel.implement({ component: View, commands: Commands })
