import * as BrowserTest from "@lapeljs/core/browser/testing"
import * as Chrome from "@lapeljs/core/chrome"
import { Effect, Schema } from "effect"
import { Html } from "effect/ui/html"
import { commands, component, Message, mount, Overlay } from "./fixture.ts"

const prepared = Html.component({
  name: "Prepared",
  props: Schema.Struct({ text: Schema.String }),
  model: Schema.Struct({}),
  message: Message,
}).make({
  init: ($) => $.set({}),
  update: { Ready: ($) => $.model, Failed: ($) => $.model, Navigated: ($) => $.model },
  view: (h) => h.p(h.props.text),
})

// @ts-expect-error A factory must declare its bindings.
Overlay.implement({ component: () => component, commands, mount })
// @ts-expect-error A component cannot consume bindings without a factory.
Overlay.implement({ uses: { page: Chrome.document }, component, commands, mount })
Overlay.implement({
  // @ts-expect-error Content scripts cannot call popup-only bindings.
  uses: { close: Chrome.closePopup },
  component: () => component,
  commands,
  mount,
})
// @ts-expect-error Read requires its typed prefix argument.
commands.Read.make()

Overlay.commands(
  Message,
  {
    Close: {
      // @ts-expect-error Content commands cannot call popup-only bindings either.
      uses: { close: Chrome.closePopup },
      run: () => Effect.never,
    },
  },
  { onDefect: () => Message.Failed() },
)

const uses = { page: Chrome.document }
Overlay.implement({
  uses,
  commands,
  mount,
  prepare: ({ page }) => Effect.succeed(page.title ? { text: page.title } : null),
  component: prepared,
})
const wrong = () => Effect.succeed({ text: 1 })
// @ts-expect-error Preparation must produce the component's props.
Overlay.implement({ uses, commands, mount, prepare: wrong, component: prepared })
const failing = () => Effect.fail("offline")
// @ts-expect-error Preparation handles its own failures.
Overlay.implement({ uses, commands, mount, prepare: failing, component: prepared })
// @ts-expect-error A component with props needs preparation to supply them.
Overlay.implement({ commands, mount, component: prepared })

export const typed = Effect.gen(function* () {
  const implementation = Overlay.implement({
    uses,
    commands,
    mount,
    prepare: () => Effect.succeed({ text: "Ready" }),
    component: prepared,
  })
  const app = yield* BrowserTest.overlay(implementation, { bindings: [] })
  // @ts-expect-error Preparation's props stay the component's.
  app.play.root.setProps({ text: 1 })
})
