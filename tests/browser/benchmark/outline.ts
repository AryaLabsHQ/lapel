import { Effect, Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Outline } from "./resources.ts"

const Message = UiSchema.TaggedEnum({ Ready: {} })

const View = Html.component({
  name: "Outline",
  props: Schema.Struct({ headings: Schema.Array(Schema.String) }),
  model: Schema.Struct({}),
  message: Message,
}).make({
  init: ($) => $.set({}),
  update: ($) => $.model,
  view: (h) => h.ul.children(...h.props.headings.map((heading) => h.li(heading))),
})

export default Outline.implement({
  uses: {},
  commands: Outline.commands(Message),
  mount: { type: "shadow", host: "article-outline", root: "outline" },
  prepare: () =>
    Effect.sync(() => ({
      headings: [...document.querySelectorAll("h2")].map((heading) => heading.textContent),
    })),
  component: View,
})
