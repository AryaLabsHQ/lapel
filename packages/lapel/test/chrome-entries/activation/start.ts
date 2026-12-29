import * as Activation from "@lapeljs/core/chrome/activation"
import { Effect } from "effect"

/** Reads only the title, then hands it to the full script. */
export default Activation.make<string>(({ start }) =>
  Effect.sync(() => {
    if (document.title) start(document.title)
  }),
)
