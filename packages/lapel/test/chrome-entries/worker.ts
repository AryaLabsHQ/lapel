import { Effect } from "effect"
import { Capture } from "./resources.ts"

export let started = false
export default Capture.implement(
  Effect.sync(() => {
    started = true
  }),
)
