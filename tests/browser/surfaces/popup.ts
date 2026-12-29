import { Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Panel } from "./resources.ts"

const Message = UiSchema.TaggedEnum({ Ready: {} })
const View = Html.component({
  name: "Panel",
  model: Schema.Struct({}),
  message: Message,
}).make({
  init: ($) => $.set({}),
  update: ($) => $.model,
  view: (h) => h.p("Settings"),
})

export default Panel.implement({ component: View, commands: Panel.commands(Message) })
