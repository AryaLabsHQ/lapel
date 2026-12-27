import { Effect } from "effect"
import { Panel } from "./resources.ts"

export default Panel.mount((root) =>
  Effect.sync(() => {
    root.textContent = "Pending items"
  }),
)
