import { Effect, Schema } from "effect"
import { Component, Mount, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { words } from "./count.ts"
import "./details.css"
import { Commands } from "./messages.ts"

/** A mounted element can hold a compute action too. */
const ShowSpans = Mount.make(
  "ShowSpans",
  { args: { code: Schema.String } },
  (node: HTMLElement, { code }) =>
    Effect.gen(function* () {
      const highlight = yield* Commands.Highlighted
      const spans = yield* highlight({ code }).pipe(Effect.orElseSucceed(() => []))
      node.textContent = `${spans.length} spans`
      return Component.noop
    }),
)

export const Details = Html.component({
  name: "Details",
  props: Schema.Struct({ code: Schema.String }),
  model: Schema.Struct({}),
  message: UiSchema.TaggedEnum({ Closed: {} }),
  events: UiSchema.TaggedEnum({ Dismissed: {} }),
}).make({
  init: () => ({}),
  update: { Closed: ($) => $.emit({ _tag: "Dismissed" }) },
  view: (h) =>
    h.section
      .id("details")
      .children(
        h.p.children(`details-from-lazy-module ${words(h.props.code)}`),
        h.output.onMount(ShowSpans({ code: h.props.code })),
        h.button.on("click", { _tag: "Closed" }).children("Close"),
      ),
})
