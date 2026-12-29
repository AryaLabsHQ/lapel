import { Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Bare } from "./new-tab-resources.ts"

const Message = UiSchema.TaggedEnum({ Ready: {} })
const View = Html.component({
  name: "Bare",
  model: Schema.Struct({}),
  message: Message,
}).make({
  init: ($) => $.set({}),
  update: ($) => $.model,
  view: (h) => h.p("Bare"),
})

export default Bare.implement({ component: View, commands: Bare.commands(Message) })
