import { Effect, Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Panel, Zoom } from "./new-tab-resources.ts"

const Message = UiSchema.TaggedEnum({ Read: {}, Done: {} })
const commands = Panel.commands(
  Message,
  {
    Read: {
      uses: { zoom: Zoom.read },
      run: ({ zoom }) => Effect.ignore(zoom()).pipe(Effect.as(Message.Done())),
    },
  },
  { onDefect: () => Message.Done() },
)
const View = Html.component({
  name: "Panel",
  model: Schema.Struct({}),
  message: Message,
}).make({
  init: ($) => $.set({}),
  update: {
    Read: ($) => $.run(commands.Read.make()),
    Done: ($) => $.model,
  },
  view: (h) => h.button.on("click", Message.Read()).children("Zoom"),
})

export default Panel.implement({ component: View, commands })
