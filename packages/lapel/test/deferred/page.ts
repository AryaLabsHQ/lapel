import { Schema } from "effect"
import { Component } from "effect/ui"
import { Html } from "effect/ui/html"
import { words } from "./count.ts"
import { Commands, Message } from "./messages.ts"
import { Page } from "./resources.ts"

const Details = Component.lazy("Details", () =>
  import("./details.ts").then((module) => module.Details),
)

const Editor = Html.component({
  name: "Editor",
  model: Schema.Struct({ code: Schema.String, result: Schema.String, details: Schema.Boolean }),
  message: Message,
}).make({
  init: ($) => $.set({ code: 'const a = "b"', result: "ready", details: false }),
  update: {
    Typed: ($, { code }) => $.evolve({ code }),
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
  view: (h, { code, result, details }) =>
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
      details &&
        Details(h, {
          props: { code },
          onEmit: { Dismissed: () => Message.Showed({ result: "dismissed" }) },
          fallback: ({ _tag }) => h.p.children(_tag === "Failure" ? "Could not load" : "Loading"),
        }),
    ),
})

export default Page.implement({ component: Editor, commands: Commands })
