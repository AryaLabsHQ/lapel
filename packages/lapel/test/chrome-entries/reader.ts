import { Effect } from "effect"
import { Reader } from "./resources.ts"

export let started = false
export default Reader.implement(
  Effect.sync(() => {
    started = true
    document.title = "Ready"
  }),
)
