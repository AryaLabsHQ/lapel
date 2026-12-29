import * as Browser from "@lapeljs/core/browser"
import { Effect, Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { count } from "./mark.ts"
import { Viewer } from "./resources.ts"

// Planning imports this module without a page.
if (globalThis.document) count("viewerModule")

const Message = UiSchema.TaggedEnum({ Clicked: {} })

const View = Html.component({
  name: "Viewer",
  props: Schema.Struct({ text: Schema.String }),
  model: Schema.Struct({ clicks: Schema.Int }),
  message: Message,
}).make({
  init: ($) => $.set({ clicks: 0 }),
  update: { Clicked: ($) => $.evolve({ clicks: $.model.clicks + 1 }) },
  view: (h, model) =>
    h.button.on("click", Message.Clicked()).children(`${h.props.text} ${model.clicks}`),
})

export default Viewer.implement({
  mount: { type: "shadow", host: "json-viewer", root: "viewer", mode: "open", placement: "page" },
  commands: Viewer.commands(Message),
  component: View,
  uses: { document: Browser.document },
  prepare: ({ document }) =>
    Effect.sync(() => ({ text: `Viewing ${document.body.textContent?.trim()}` })),
})
