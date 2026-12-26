import { Effect } from "effect"
import * as Chrome from "lapel/chrome"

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
      const root = document.documentElement
      root.style.outline = root.style.outline ? "" : "4px solid #008265"
    }),
  ),
)
