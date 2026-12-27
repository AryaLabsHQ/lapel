import * as Chrome from "@lapeljs/core/chrome"
import { Effect } from "effect"
import { UiSchema } from "effect/ui"

export const Background = Chrome.Worker("Background", { entry: "./worker.ts" })
export const Private = Chrome.Overlay("Private", {
  entry: "./closed.ts",
  injection: "automatic",
  world: "isolated",
  matches: ["https://example.test/*"],
  runAt: "document_idle",
})

// Both entries evaluate this shared module. Creating a command never needs a DOM.
export const Message = UiSchema.TaggedEnum({ Ready: {}, Failed: {} })
export const commands = Private.commands(
  Message,
  {
    Read: {
      uses: { page: Chrome.document },
      run: ({ page }) =>
        Effect.sync(() => {
          page.documentElement.dataset.mounted = "yes"
          return Message.Ready()
        }),
    },
  },
  { onDefect: () => Message.Failed() },
)
