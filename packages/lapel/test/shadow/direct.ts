import * as Chrome from "@lapeljs/core/chrome"
import { Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"

export const Direct = Chrome.Overlay("Direct", {
  entry: import.meta.url,
  injection: "automatic",
  world: "isolated",
  matches: ["https://example.test/*"],
  runAt: "document_idle",
})

const Message = UiSchema.TaggedEnum({ Break: {} })

const View = Html.component({
  name: "Direct",
  model: Schema.Struct({ broken: Schema.Boolean }),
  message: Message,
}).make({
  init: ($) => $.set({ broken: document.documentElement.dataset.mode === "explode" }),
  update: { Break: ($) => $.evolve({ broken: true }) },
  view: (h, model) => {
    if (model.broken) throw new Error("Broken view")
    return h.button.on("click", Message.Break()).children("Break")
  },
})

export default Direct.implement({
  commands: Direct.commands(Message),
  mount: {
    type: "shadow",
    mode: "open",
    host: "direct-overlay",
    root: "direct",
    placement: "page",
  },
  component: View,
})
