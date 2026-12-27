import { Effect } from "effect"
import { Reader } from "./resources.ts"

export default Reader.implement(
  Effect.sync(() => {
    document.documentElement.dataset.collector = "ready"
  }),
)
