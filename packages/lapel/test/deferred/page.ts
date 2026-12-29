import { Schema } from "effect"
import { Component } from "effect/ui"
import { Html } from "effect/ui/html"
import { words } from "./count.ts"
import { Commands, Message } from "./messages.ts"
import { Notes, Page } from "./resources.ts"

const Details = Component.lazy("Details", () =>
  import("./details.ts").then((module) => module.Details),
)

const Editor = Html.component({
  name: "Editor",
  model: Schema.Struct({
    code: Schema.String,
    result: Schema.String,
    details: Schema.Boolean,
    exported: Schema.Int,
  }),
  message: Message,
}).make({
  init: ($) =>
    $.set({ code: 'const a = "b"', result: "ready", details: false, exported: 0 }).run(
      Commands.Load.make(),
    ),
  update: {
    Typed: ($, { code }) => $.evolve({ code }),
    Loaded: ($, { exported }) => $.evolve({ exported }),
    Showed: ($, { result }) => $.evolve({ result, details: false }),
    Clicked: ($, { command }) => {
      const { code, details } = $.model
      switch (command) {
        case "highlight":
          return $.run(Commands.Highlight.make({ code }))
        case "export":
          return $.run(Commands.Export.make({ code }))
        case "wait":
          return $.run(Commands.Wait.make())
        case "die":
        case "crash":
          return $.run(Commands.Fail.make({ how: command }))
        case "details":
          return $.evolve({ details: !details })
      }
    },
  },
  view: (h, { code, result, details, exported }) =>
    h.main.children(
      h.textarea
        .attr("aria-label", "Code")
        .value(code)
        .on("input", ({ value }) => Message.Typed({ code: value })),
      ...(["highlight", "export", "details", "wait", "die", "crash"] as const).map((command) =>
        h.button.on("click", Message.Clicked({ command })).children(command),
      ),
      h.output.id("count").children(words(code)),
      h.output.id("result").children(result),
      h.output.id("exported").children(`exported ${exported}`),
      details &&
        Details(h, {
          props: { code },
          onEmit: { Dismissed: () => Message.Showed({ result: "dismissed" }) },
          fallback: ({ _tag }) => h.p.children(_tag === "Failure" ? "Could not load" : "Loading"),
        }),
    ),
})

// The saved record is read while this script loads. Nothing else on the page waits for it.
export default Page.implement({ component: Editor, commands: Commands, prepare: [Notes.read] })
