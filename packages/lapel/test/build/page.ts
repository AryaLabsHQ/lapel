import { Effect } from "effect"
import * as Chrome from "../../src/chrome/index.ts"

if (typeof document !== "undefined") document.title += "content module loaded"

const Page = Chrome.ContentScript("Page", {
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
