import * as Chrome from "@lapeljs/core/chrome"
import { Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"

/** An overlay in an extension without documents or preferences. */
export const Plain = Chrome.Overlay("Plain", {
  entry: import.meta.url,
  injection: "automatic",
  world: "isolated",
  matches: ["https://example.test/*"],
  runAt: "document_idle",
})
const M = UiSchema.TaggedEnum({ Ready: {} })

export default Plain.implement({
  mount: { type: "shadow", host: "plain-host", root: "plain-root" },
  commands: Plain.commands(M),
  component: Html.component({ name: "Plain", model: Schema.Null, message: M }).make({
    init: () => null,
    update: { Ready: ($) => $.model },
    view: (h) => h.output(),
  }),
})
