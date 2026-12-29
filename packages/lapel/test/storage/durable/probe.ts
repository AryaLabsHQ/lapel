import { Effect } from "effect"
import { Note, Probe } from "./resources.ts"

export default Probe.implement(
  Effect.sync(() => {
    document.title = Object.keys(Note).join()
  }),
)
