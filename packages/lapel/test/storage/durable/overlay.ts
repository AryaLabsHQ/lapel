import { Effect, Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Badge, Preferences, Saved } from "./resources.ts"

const M = UiSchema.TaggedEnum({ Ready: {} })

export default Badge.implement({
  mount: { type: "shadow", host: "badge-host", root: "badge-root" },
  commands: Badge.commands(M),
  component: Html.component({
    name: "Badge",
    props: Schema.Struct({ theme: Schema.String }),
    model: Schema.Null,
    message: M,
  }).make({
    init: () => null,
    update: { Ready: ($) => $.model },
    view: (h) => h.output(),
  }),
  uses: { preferences: Preferences.read, saved: Saved.read },
  prepare: ({ preferences, saved }) =>
    Effect.andThen(saved(), preferences()).pipe(
      Effect.map(({ values }) => ({ theme: values.theme })),
      Effect.catch(() => Effect.succeed(null)),
    ),
})
