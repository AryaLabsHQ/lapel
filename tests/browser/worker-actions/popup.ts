import { Effect, Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Panel, Worker } from "./resources.ts"

const Message = UiSchema.TaggedEnum({ Result: { text: Schema.String } })
const commands = Panel.commands(
  Message,
  {
    Mark: {
      uses: { push: Worker.Push },
      run: ({ push }) =>
        push("marked").pipe(
          Effect.match({
            onSuccess: (text) => Message.Result({ text }),
            onFailure: (error) => {
              if (typeof error === "string") return Message.Result({ text: error })
              return Message.Result({
                text:
                  error._tag === "TransportError" ? `TransportError/${error.stage}` : error._tag,
              })
            },
          }),
        ),
    },
  },
  { onDefect: () => Message.Result({ text: "defect" }) },
)
const component = Html.component({
  name: "Mark",
  model: Schema.Struct({ text: Schema.String }),
  message: Message,
}).make({
  init: ($) => $.set({ text: "" }).run(commands.Mark.make()),
  update: { Result: ($, { text }) => $.evolve({ text }) },
  view: (h, { text }) => h.p(text),
})

export default Panel.implement({ commands, component })
