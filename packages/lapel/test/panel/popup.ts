import { Effect, Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Page, Panel } from "./resources.ts"

const M = UiSchema.TaggedEnum({ Read: { title: Schema.String }, Failed: {} })
const commands = Panel.commands(
  M,
  {
    Read: {
      uses: { read: Page.Read },
      run: ({ read }) =>
        read().pipe(
          Effect.match({
            onSuccess: (title) => M.Read({ title }),
            onFailure: () => M.Failed(),
          }),
        ),
    },
  },
  { onDefect: () => M.Failed() },
)
const component = Html.component({
  name: "Read",
  model: Schema.Struct({ title: Schema.String }),
  message: M,
}).make({
  init: ($) => $.set({ title: "" }).run(commands.Read.make()),
  update: {
    Read: ($, { title }) => $.evolve({ title }),
    Failed: ($) => $.evolve({ title: "failed" }),
  },
  view: (h, { title }) => h.p(title),
})

export default Panel.implement({ commands, component })
