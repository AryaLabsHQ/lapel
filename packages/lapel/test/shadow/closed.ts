import { Schema } from "effect"
import { Html } from "effect/ui/html"
import { commands, Message, Private } from "./shared.ts"

const component = Html.component({
  name: "Private",
  message: Message,
  model: Schema.Struct({}),
}).make({
  init: ($) => $.set({}).run(commands.Read.make()),
  update: ($) => $.model,
  view: (h) => h.p("Widget rendered"),
})

export default Private.implement({
  component,
  commands,
  mount: { type: "shadow", host: "private-overlay", root: "notes" },
})
