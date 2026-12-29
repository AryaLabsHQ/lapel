import { Action } from "@lapeljs/core"
import * as Browser from "@lapeljs/core/browser"
import type { ActionDefect, TransportError } from "@lapeljs/core/browser"
import * as BrowserTest from "@lapeljs/core/browser/testing"
import { Effect, Schema } from "effect"
import { Component } from "effect/ui"
import { Html } from "effect/ui/html"
import { Message } from "./messages.ts"
import { Highlighter, Page, TooLong } from "./resources.ts"

const Exporter = Browser.lazy("Exporter", () => import("./exporter.ts"))
Exporter satisfies Effect.Effect<typeof import("./exporter.ts"), Browser.LazyModuleError>
// @ts-expect-error The loaded module keeps its own types.
Effect.map(Exporter, ({ exportNote }) => exportNote(1, () => Effect.void))
// @ts-expect-error A missing module is still a compile error.
Browser.lazy("Missing", () => import("./missing.ts"))

const text = Schema.NumberFromString
const Counter = Browser.ComputeWorker("Counter", {
  entry: "./counter.ts",
  actions: { add: Action.make({ payload: text, success: text }), reset: Action.make({}) },
})
Counter.implement({
  // Handlers receive decoded values.
  add: (value) => Effect.succeed(value.toFixed().length),
  reset: () => Effect.void,
})
// @ts-expect-error Every action needs a handler.
Counter.implement({ reset: () => Effect.void })
// @ts-expect-error The result must match the success schema.
Counter.implement({ add: () => Effect.succeed("1"), reset: () => Effect.void })
// @ts-expect-error A failure must be declared by the action.
Counter.implement({ add: () => Effect.fail("no"), reset: () => Effect.void })
Counter.implement({
  // @ts-expect-error Services are not available in a worker.
  add: () => Effect.service(Schema.Never as never) as Effect.Effect<number, never, "Service">,
  reset: () => Effect.void,
})

const commands = Page.commands(
  Message,
  {
    Highlight: {
      uses: { highlight: Highlighter.highlight },
      run: ({ highlight }) => {
        highlight satisfies (payload: {
          readonly code: string
        }) => Effect.Effect<
          readonly { readonly from: number; readonly to: number }[],
          typeof TooLong.Type | TransportError | ActionDefect
        >
        // @ts-expect-error The payload is typed.
        highlight({ code: 1 })
        return Effect.succeed(Message.Showed({ result: "" }))
      },
    },
  },
  { onDefect: () => Message.Showed({ result: "" }) },
)
BrowserTest.action(Highlighter.highlight, () => Effect.succeed([]))

// Requirements cross the dynamic import. Details mounts with a service this table leaves out.
const Details = Component.lazy("Details", () =>
  import("./details.ts").then((module) => module.Details),
)
const component = Html.component({
  name: "Incomplete",
  model: Schema.Struct({}),
  message: Message,
}).make({
  init: ($) => $.set({}),
  update: ($) => $.model,
  view: (h) =>
    Details(h, {
      props: { code: "" },
      onEmit: { Dismissed: () => Message.Showed({ result: "" }) },
      fallback: () => h.p.children(""),
    }),
})
// @ts-expect-error The lazy component needs the Highlighted mount service.
Page.implement({ component, commands })
