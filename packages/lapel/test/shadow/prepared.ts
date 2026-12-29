import * as Chrome from "@lapeljs/core/chrome"
import { Effect, Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"

export const Prepared = Chrome.Overlay("Prepared", {
  entry: import.meta.url,
  injection: "automatic",
  world: "isolated",
  matches: ["https://example.test/*"],
  runAt: "document_idle",
})

const Message = UiSchema.TaggedEnum({ Break: {} })

const View = Html.component({
  name: "Prepared",
  props: Schema.Struct({ text: Schema.String }),
  model: Schema.Struct({ broken: Schema.Boolean }),
  message: Message,
}).make({
  init: ($) => $.set({ broken: false }),
  update: { Break: ($) => $.evolve({ broken: true }) },
  view: (h, model) => {
    if (model.broken || h.props.text === "explode") throw new Error("Broken view")
    return h.button.on("click", Message.Break()).children(h.props.text)
  },
})

// The fixture page chooses the outcome of preparation through its root element.
export default Prepared.implement({
  uses: { page: Chrome.document },
  commands: Prepared.commands(Message),
  mount: {
    type: "shadow",
    mode: "open",
    host: "prepared-overlay",
    root: "prepared",
    placement: "page",
  },
  prepare: ({ page }) =>
    Effect.gen(function* () {
      const { dataset } = page.documentElement
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          dataset.released = ""
        }),
      )
      if (dataset.mode === "pending")
        return yield* Effect.never.pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              dataset.interrupted = ""
            }),
          ),
        )
      if (dataset.mode === "defect") return yield* Effect.die(new Error("Preparation failed"))
      return dataset.mode === "decline" ? null : { text: dataset.mode ?? "" }
    }),
  component: View,
})
