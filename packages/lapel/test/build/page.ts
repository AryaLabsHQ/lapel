import { Effect } from "effect"
import { legacyScript } from "../../src/chrome/script.ts"

if (typeof document !== "undefined") document.title += "content module loaded"

const Page = legacyScript("Page", {
  entry: import.meta.url,
  injection: "on-demand",
  world: "isolated",
})

export const Mark = Page.action(
  "Mark",
  {},
  Effect.succeed(() =>
    Effect.sync(() => {
      document.title += " marked"
    }),
  ),
)
