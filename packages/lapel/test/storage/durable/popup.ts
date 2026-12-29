import { Effect, Schema, Stream } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Popup, Preferences } from "./resources.ts"

const M = UiSchema.TaggedEnum({
  Changed: { state: Preferences.State },
  Theme: { value: Schema.String },
  Size: { value: Schema.Finite },
  Retry: {},
  Settled: {},
  Refused: {},
})

// The state already carries the failure.
const ended = { onSuccess: () => M.Settled(), onFailure: () => M.Refused() }
const commands = Popup.commands(
  M,
  {
    Edit: {
      uses: { preferences: Preferences.session },
      args: { theme: Schema.optionalKey(Schema.String), size: Schema.optionalKey(Schema.Finite) },
      run: ({ preferences }, patch) => Effect.match(preferences.edit(patch), ended),
    },
    Retry: {
      uses: { preferences: Preferences.session },
      run: ({ preferences }) => Effect.match(preferences.retry(), ended),
    },
  },
  {
    onDefect: () => M.Settled(),
    subscriptions: {
      Follow: {
        uses: { preferences: Preferences.session },
        stream: ({ preferences }) =>
          Stream.map(preferences.states, (state) => M.Changed({ state })),
      },
    },
  },
)

const component = Html.component({
  name: "Preferences",
  model: Schema.Struct({ state: Schema.NullOr(Preferences.State) }),
  message: M,
}).make({
  init: () => ({ state: null }),
  update: {
    Changed: ($, { state }) => $.evolve({ state }),
    Theme: ($, { value }) => $.run(commands.Edit.make({ theme: value })),
    Size: ($, { value }) => $.run(commands.Edit.make({ size: value })),
    Retry: ($) => $.run(commands.Retry.make()),
    Settled: ($) => $.model,
    Refused: ($) => $.model,
  },
  view: (h, { state }) =>
    h.main.children(
      h.output.id("values").children(state ? JSON.stringify(state.values) : "Loading"),
      h.output.id("unsaved").children(state ? state.unsaved.join(" ") : "Loading"),
      h.output.id("failure").children(state?.failure?.limit ?? state?.failure?.reason ?? ""),
      h.input.id("theme").on("input", ({ value }) => M.Theme({ value })),
      h.button
        .id("larger")
        .on("click", M.Size({ value: (state?.values.size ?? 0) + 1 }))
        .children("Larger"),
      h.button.id("retry").on("click", M.Retry()).children("Retry"),
    ),
  subscriptions: () => [commands.Follow],
})

export default Popup.implement({ component, commands, prepare: [Preferences.session] })
