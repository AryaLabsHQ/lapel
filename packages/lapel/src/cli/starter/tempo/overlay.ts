import * as Chrome from "@lapeljs/core/chrome"
import { Effect, Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import css from "./overlay.css" with { type: "text" }
import { Reader } from "./readers.ts"
import { Preferences } from "./resources.ts"

const Message = UiSchema.TaggedEnum({ Refresh: {}, Result: { text: Schema.String } })
const failed = () => Message.Result({ text: "Pace unavailable" })
export const commands = Reader.commands(
  Message,
  {
    Estimate: {
      uses: { doc: Chrome.document, read: Preferences.Read },
      mode: "switch",
      run: ({ doc, read }) => {
        // biome-ignore lint/performance/useDomNodeTextContent: Only count visible article text.
        const text = doc.querySelector("article")?.innerText.trim()
        if (!text) return Effect.succeed(Message.Result({ text: "No article found" }))
        const words = text.split(/\s+/).length
        return read().pipe(
          Effect.match({
            onFailure: failed,
            onSuccess: (wpm) => Message.Result({ text: `${Math.ceil(words / wpm)} min read` }),
          }),
        )
      },
    },
  },
  { onDefect: failed },
)

const component = Html.component({
  name: "ReadingTime",
  message: Message,
  model: Schema.Struct({ text: Schema.String }),
}).make({
  init: ($) => $.set({ text: "Checking pace…" }).run(commands.Estimate.make()),
  update: {
    Refresh: ($) => $.evolve({ text: "Checking pace…" }).run(commands.Estimate.make()),
    Result: ($, { text }) => $.evolve({ text }),
  },
  view: (h, { text }) =>
    h.aside(
      h.strong("Tempo"),
      h.span.attr("role", "status").children(text),
      // Chrome has no custom element registry in the isolated script world.
      h.button.on("click", Message.Refresh()).children("Recalculate"),
    ),
})

export default Reader.implement({
  commands,
  component,
  mount: { type: "shadow", host: "tempo-reader", root: "tempo", styles: [css] },
})
