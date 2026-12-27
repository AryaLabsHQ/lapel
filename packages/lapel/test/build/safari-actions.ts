import { Effect } from "effect"
import { Action } from "lapel"
import * as Browser from "lapel/browser"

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
