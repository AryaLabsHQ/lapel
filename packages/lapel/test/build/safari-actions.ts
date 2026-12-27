import { Action } from "@lapeljs/core"
import * as Browser from "@lapeljs/core/browser"
import { Effect } from "effect"

export const Methods = Browser.ContentScript("Methods", {
  entry: import.meta.url,
  injection: "on-demand",
  world: "isolated",
  actions: { Mark: Action.make({}), mark: Action.make({}), Read: Action.make({}) },
})

export default Methods.implement({
  Mark: { uses: { read: Methods.Read }, run: ({ read }) => read() },
  mark: { uses: {}, run: () => Effect.void },
  Read: { uses: {}, run: () => Effect.void },
})
