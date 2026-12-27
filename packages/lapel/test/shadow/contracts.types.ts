import * as Chrome from "@lapeljs/core/chrome"
import { Effect } from "effect"
import { commands, component, Message, mount, Overlay } from "./fixture.ts"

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
