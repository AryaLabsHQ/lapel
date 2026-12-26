import { Effect } from "effect"
import * as Chrome from "lapel/chrome"

export const Page = Chrome.ContentScript("Page", {
  entry: import.meta.url,
  injection: "on-demand",
  world: "isolated",
})

export const Mark = Page.action(
  "Mark",
  {},
  Effect.succeed(() =>
    Effect.sync(() => {
      const { dataset } = document.documentElement
      const count = Number(dataset.lapelCount ?? 0) + 1
      dataset.lapelCount = String(count)
      dataset.lapelTitle = document.title
      document.documentElement.style.outline = "4px solid #008265"
    }),
  ),
)
